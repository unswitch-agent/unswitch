// Broker-owned validation and execution engine for single-window desktop action batches (`desktop_act_batch`).
// Security invariants:
// - Maximum 25 non-commit actions per batch, all targeting one verified window.
// - Never permits app launches, app switches, commit keys (`return`, `space`, `cmd+return`, `ctrl+return`),
//   blocked keys, blocked apps, or Unswitch's own window/tab.
// - Re-verifies target window identity, exclusive focus, title stability, modal dialog count, secure input,
//   physical user input, voice hold, and commit gate immediately before EVERY sub-action.
// - Stops at the first failure, change, commit action, dialog, user input, or voice hold, reporting exactly
//   what completed and what did not.

import { performance } from "node:perf_hooks";
import type { HostPlatform } from "../../shared/host-platform.ts";
import type { DesktopTarget, WindowBounds } from "../desktop/agent-desktop-parse.ts";
import { LIVE_BATCH_ACTIONS, LIVE_BATCH_KEYS, LIVE_BATCH_MAX, LIVE_BATCH_MIN, LIVE_BATCH_MODIFIERS } from "../desktop/live-batch-policy.ts";
import {
  cleanText,
  isBlockedAppName,
  isBlockedBundleId,
  isBrowserApp,
  isUnswitchWindowTitle,
  matchBlockedMenuPhrase,
  matchDestructivePhrase,
  normalizeAppName,
  parseKeyCombo,
} from "../desktop/guardrails.ts";
import { sameWindowDocument } from "../desktop/window-title.ts";
import { agentDesktopKey, ALLOWED_POINTER_MODIFIERS, type DesktopCommand, type NormalizedPoint, type PointerModifier } from "./desktop-command.ts";
import { evaluateDesktopCommit, identifiedLiveControl, unverifiedLiveClick, type CommitElementInspection } from "./desktop-commit-gate.ts";
import { toScreenXY } from "./desktop-inventory.ts";
import { isDesktopScope } from "./desktop-state.ts";
import type { DesktopInputHelperClient, VerifyWindowResult } from "./desktop-input-helper.ts";

export const MAX_DESKTOP_BATCH_ACTIONS = 25;

const COMMIT_BATCH_KEYS = new Set(["return", "enter", "space", "cmd+return", "ctrl+return", "cmd+enter", "ctrl+enter"]);
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

export type DesktopBatchAction =
  | {
      action: "click" | "double_click" | "triple_click" | "right_click";
      x: number;
      y: number;
      modifiers?: PointerModifier[];
    }
  | {
      action: "hover";
      x: number;
      y: number;
    }
  | {
      action: "drag";
      x: number;
      y: number;
      to_x: number;
      to_y: number;
      duration?: number;
      dropDelay?: number;
    }
  | {
      action: "scroll";
      x: number;
      y: number;
      direction: "up" | "down" | "left" | "right";
      amount: number;
    }
  | {
      action: "press";
      keys: string;
    };

export interface ParsedDesktopBatchRequest {
  scope: string;
  windowId: string;
  app?: string;
  actions: DesktopBatchAction[];
}

/** Only broker-parsed actions enter this check. Never infer a Live target from focus. */
export function isLiveBatchAllowed(req: ParsedDesktopBatchRequest, selectedApps: readonly string[]): boolean {
  return req.actions.length >= LIVE_BATCH_MIN && req.actions.length <= LIVE_BATCH_MAX &&
    selectedApps.some((app) => app.toLowerCase() === req.app?.toLowerCase()) &&
    req.actions.every((step) =>
      LIVE_BATCH_ACTIONS.includes(step.action) &&
      (step.action !== "press" || LIVE_BATCH_KEYS.includes(step.keys)) &&
      (step.action !== "scroll" || step.amount <= 10) &&
      (!("modifiers" in step) || !step.modifiers?.length ||
        (step.action === "click" && step.modifiers.every((m) => LIVE_BATCH_MODIFIERS.includes(m)))),
    );
}

export type DesktopBatchStopReason =
  | "completed"
  | "focus_changed"
  | "title_changed"
  | "dialog_appeared"
  | "user_input"
  | "voice_hold"
  | "secure_input"
  | "commit_action"
  | "control_unverified"
  | "target_blocked"
  | "window_closed"
  | "aborted"
  | "action_failed";

export interface DesktopBatchStepSummary {
  index: number;
  action: DesktopBatchAction["action"];
  detail: string;
}

export interface DesktopBatchResult {
  ok: boolean;
  windowId: string;
  app: string;
  bundleId?: string;
  windowTitle?: string;
  bounds?: WindowBounds;
  completed: DesktopBatchStepSummary[];
  notRun: DesktopBatchStepSummary[];
  stoppedReason: DesktopBatchStopReason;
  stoppedMessage?: string;
  usedFastHelper: boolean;
  timings: { totalMs: number; avgStepMs?: number };
}

function finiteNorm(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) return null;
  return v;
}

function safeStr(v: unknown, max = 512): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > max || /^[-@]/.test(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

/** Validates one raw batch sub-action; shared by plugin `review()` and broker `runBatch()`. */
export function parseBatchAction(
  raw: unknown,
  hostPlatform: HostPlatform,
): { ok: true; value: DesktopBatchAction } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "Each batch action must be an object." };
  }
  const obj = raw as Record<string, unknown>;
  const action = typeof obj.action === "string" ? obj.action.trim() : "";

  if (action === "launch" || action === "open_app" || action === "switch_to" || action === "focus_window") {
    return { ok: false, reason: "App launch and window switching are not allowed inside desktop_act_batch." };
  }

  if (action === "click" || action === "double_click" || action === "triple_click" || action === "right_click") {
    const x = finiteNorm(obj.x);
    const y = finiteNorm(obj.y);
    if (x === null || y === null) {
      return { ok: false, reason: `Action "${action}" requires normalized x and y coordinates between 0.0 and 1.0.` };
    }
    const modifiers: PointerModifier[] = [];
    if (obj.modifiers !== undefined) {
      if (!Array.isArray(obj.modifiers)) {
        return { ok: false, reason: "Modifiers must be an array of cmd, shift, alt, or ctrl." };
      }
      for (const m of obj.modifiers) {
        if (typeof m !== "string" || !ALLOWED_POINTER_MODIFIERS.has(m.trim().toLowerCase())) {
          return { ok: false, reason: `Unsupported modifier in "${action}". Use cmd, shift, alt, or ctrl.` };
        }
        const norm = m.trim().toLowerCase() as PointerModifier;
        if (!modifiers.includes(norm)) modifiers.push(norm);
      }
    }
    return {
      ok: true,
      value: { action, x, y, ...(modifiers.length ? { modifiers } : {}) },
    };
  }

  if (action === "hover") {
    const x = finiteNorm(obj.x);
    const y = finiteNorm(obj.y);
    if (x === null || y === null) {
      return { ok: false, reason: 'Action "hover" requires normalized x and y coordinates between 0.0 and 1.0.' };
    }
    return { ok: true, value: { action: "hover", x, y } };
  }

  if (action === "drag") {
    const x = finiteNorm(obj.x);
    const y = finiteNorm(obj.y);
    const toX = finiteNorm(obj.to_x);
    const toY = finiteNorm(obj.to_y);
    if (x === null || y === null || toX === null || toY === null) {
      return { ok: false, reason: 'Action "drag" requires normalized x, y, to_x, and to_y coordinates between 0.0 and 1.0.' };
    }
    const duration =
      typeof obj.duration === "number" && Number.isFinite(obj.duration)
        ? Math.max(60, Math.min(4_000, Math.round(obj.duration)))
        : undefined;
    const dropDelay =
      typeof obj.dropDelay === "number" && Number.isFinite(obj.dropDelay)
        ? Math.max(0, Math.min(1_500, Math.round(obj.dropDelay)))
        : undefined;
    return {
      ok: true,
      value: {
        action: "drag",
        x,
        y,
        to_x: toX,
        to_y: toY,
        ...(duration !== undefined ? { duration } : {}),
        ...(dropDelay !== undefined ? { dropDelay } : {}),
      },
    };
  }

  if (action === "scroll") {
    const direction = typeof obj.direction === "string" ? obj.direction.trim().toLowerCase() : "down";
    if (!SCROLL_DIRECTIONS.has(direction)) {
      return { ok: false, reason: 'Action "scroll" requires direction up, down, left, or right.' };
    }
    const x = obj.x === undefined ? 0.5 : finiteNorm(obj.x);
    const y = obj.y === undefined ? 0.5 : finiteNorm(obj.y);
    if (x === null || y === null) {
      return { ok: false, reason: 'Action "scroll" coordinates must be between 0.0 and 1.0.' };
    }
    const rawAmount = obj.amount === undefined ? 5 : Number(obj.amount);
    if (!Number.isFinite(rawAmount)) return { ok: false, reason: 'Action "scroll" amount must be a finite number.' };
    const amount = Math.max(1, Math.min(30, Math.round(rawAmount)));
    return {
      ok: true,
      value: { action: "scroll", x, y, direction: direction as "up" | "down" | "left" | "right", amount },
    };
  }

  if (action === "press") {
    if (typeof obj.keys !== "string" || !obj.keys.trim()) {
      return { ok: false, reason: 'Action "press" requires a non-empty `keys` value.' };
    }
    let parsed: ReturnType<typeof parseKeyCombo>;
    try {
      parsed = parseKeyCombo(obj.keys, hostPlatform);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : "Invalid key combination." };
    }
    if (parsed.blocked) {
      return { ok: false, reason: `Key "${parsed.normalized}" is blocked for safety.` };
    }
    const normLower = parsed.normalized.toLowerCase();
    if (parsed.submits || COMMIT_BATCH_KEYS.has(normLower)) {
      return {
        ok: false,
        reason: `Commit key "${parsed.normalized}" cannot run inside a batch. Use desktop_press directly so it can be reviewed.`,
      };
    }
    return { ok: true, value: { action: "press", keys: parsed.normalized } };
  }

  return {
    ok: false,
    reason: `Unsupported batch action "${cleanText(action, 32)}". Use click, double_click, triple_click, right_click, hover, drag, scroll, or press.`,
  };
}

export function parseDesktopBatchRequest(
  raw: Record<string, unknown>,
  hostPlatform: HostPlatform,
): { ok: true; value: ParsedDesktopBatchRequest } | { ok: false; reason: string } {
  const scope = typeof raw.scope === "string" ? raw.scope : "";
  if (!isDesktopScope(scope)) return { ok: false, reason: "Invalid desktop session." };
  const windowId = safeStr(raw.windowId, 128);
  if (!windowId) return { ok: false, reason: "Choose a listed window (window_id) for desktop_act_batch." };
  const app = raw.app !== undefined ? (safeStr(raw.app, 128) ?? undefined) : undefined;
  if (raw.app !== undefined && !app) return { ok: false, reason: "Invalid target app name." };
  if (!Array.isArray(raw.actions) || raw.actions.length === 0) {
    return { ok: false, reason: `Provide between 1 and ${MAX_DESKTOP_BATCH_ACTIONS} actions in \`actions\`.` };
  }
  if (raw.actions.length > MAX_DESKTOP_BATCH_ACTIONS) {
    return { ok: false, reason: `desktop_act_batch accepts at most ${MAX_DESKTOP_BATCH_ACTIONS} actions per call.` };
  }
  const actions: DesktopBatchAction[] = [];
  for (let i = 0; i < raw.actions.length; i++) {
    const parsed = parseBatchAction(raw.actions[i], hostPlatform);
    if (!parsed.ok) return { ok: false, reason: `Action #${i + 1}: ${parsed.reason}` };
    actions.push(parsed.value);
  }
  return { ok: true, value: { scope, windowId, ...(app ? { app } : {}), actions } };
}

export function describeBatchAction(action: DesktopBatchAction): string {
  switch (action.action) {
    case "click":
    case "double_click":
    case "triple_click":
    case "right_click": {
      const mods = action.modifiers?.length ? `${action.modifiers.join("+")}+` : "";
      return `${mods}${action.action} (${action.x.toFixed(3)}, ${action.y.toFixed(3)})`;
    }
    case "hover":
      return `hover (${action.x.toFixed(3)}, ${action.y.toFixed(3)})`;
    case "drag":
      return `drag (${action.x.toFixed(3)}, ${action.y.toFixed(3)}) -> (${action.to_x.toFixed(3)}, ${action.to_y.toFixed(3)})`;
    case "scroll":
      return `scroll ${action.direction} ${action.amount} at (${action.x.toFixed(3)}, ${action.y.toFixed(3)})`;
    case "press":
      return `press ${action.keys}`;
  }
}

function toCommitCommand(action: DesktopBatchAction, windowId: string): DesktopCommand {
  switch (action.action) {
    case "click":
    case "double_click":
    case "triple_click":
    case "right_click":
      return {
        verb: "mouse-click",
        access: "operate",
        headed: true,
        requiresFocus: true,
        window: windowId,
        relPoint: { x: action.x, y: action.y },
        button: action.action === "right_click" ? "right" : "left",
        count: action.action === "triple_click" ? 3 : action.action === "double_click" ? 2 : 1,
        ...(action.modifiers?.length ? { modifiers: action.modifiers } : {}),
      };
    case "hover":
      return { verb: "hover", access: "operate", headed: true, requiresFocus: true, window: windowId, relPoint: { x: action.x, y: action.y } };
    case "drag":
      return {
        verb: "drag",
        access: "operate",
        headed: true,
        requiresFocus: true,
        window: windowId,
        fromRelPoint: { x: action.x, y: action.y },
        toRelPoint: { x: action.to_x, y: action.to_y },
      };
    case "scroll": {
      const dx = action.direction === "right" ? action.amount : action.direction === "left" ? -action.amount : 0;
      const dy = action.direction === "up" ? action.amount : action.direction === "down" ? -action.amount : 0;
      return {
        verb: "mouse-wheel",
        access: "operate",
        headed: true,
        requiresFocus: true,
        window: windowId,
        relPoint: { x: action.x, y: action.y },
        wheel: { dx, dy },
      };
    }
    case "press":
      return { verb: "press", access: "operate", headed: true, requiresFocus: true, window: windowId, normalizedKey: action.keys };
  }
}

function buildFallbackCliArgs(action: DesktopBatchAction, bounds: WindowBounds, windowId: string): string[] {
  switch (action.action) {
    case "click":
    case "double_click":
    case "triple_click":
    case "right_click": {
      const pt = toScreenXY(bounds, { x: action.x, y: action.y });
      const button = action.action === "right_click" ? "right" : "left";
      const count = action.action === "triple_click" ? 3 : action.action === "double_click" ? 2 : 1;
      return [
        "--headed",
        "mouse-click",
        `--xy=${pt.x},${pt.y}`,
        ...(button !== "left" ? ["--button", button] : []),
        ...(count > 1 ? ["--count", String(count)] : []),
        ...(action.modifiers ?? []).flatMap((m) => ["--modifiers", m]),
      ];
    }
    case "hover": {
      const pt = toScreenXY(bounds, { x: action.x, y: action.y });
      return ["--headed", "hover", `--xy=${pt.x},${pt.y}`];
    }
    case "drag": {
      const fromPt = toScreenXY(bounds, { x: action.x, y: action.y });
      const toPt = toScreenXY(bounds, { x: action.to_x, y: action.to_y });
      return [
        "--headed",
        "drag",
        `--from-xy=${fromPt.x},${fromPt.y}`,
        `--to-xy=${toPt.x},${toPt.y}`,
        ...(action.duration !== undefined ? ["--duration", String(action.duration)] : []),
        ...(action.dropDelay !== undefined ? ["--drop-delay", String(action.dropDelay)] : []),
      ];
    }
    case "scroll": {
      const pt = toScreenXY(bounds, { x: action.x, y: action.y });
      const dx = action.direction === "right" ? action.amount : action.direction === "left" ? -action.amount : 0;
      const dy = action.direction === "up" ? action.amount : action.direction === "down" ? -action.amount : 0;
      return ["--headed", "mouse-wheel", `--x=${pt.x}`, `--y=${pt.y}`, `--dx=${dx}`, `--dy=${dy}`];
    }
    case "press":
      return ["--headed", "press", agentDesktopKey(action.keys), "--window-id", windowId];
  }
}

export interface ExecuteDesktopBatchDeps {
  req: ParsedDesktopBatchRequest;
  live?: boolean;
  hostPlatform: HostPlatform;
  blockedApps: readonly string[];
  ownPorts: readonly number[];
  commitGateEnabled: boolean;
  fullControl: boolean;
  hasSessionCommitGrant: (appKey: string) => boolean;
  hasSelfSiblingApp: (app: string, windowId: string) => boolean;
  validateScope: () => void;
  getPhysicalInputSeq: () => number;
  isVoiceHeld: () => boolean;
  waitWhileVoiceHeld: (signal: AbortSignal) => Promise<void>;
  fastHelper?: DesktopInputHelperClient;
  verifyWindowFallback: (windowId: string, signal: AbortSignal) => Promise<VerifyWindowResult | null>;
  inspectTargetFallback: (
    req: { pid: number; bundleId?: string; appName?: string; windowTitle?: string; bounds?: WindowBounds; x?: number; y?: number },
    signal: AbortSignal,
  ) => Promise<CommitElementInspection>;
  runFallbackCli: (args: string[], signal: AbortSignal) => Promise<boolean>;
  signal: AbortSignal;
}

export async function executeDesktopBatch(deps: ExecuteDesktopBatchDeps): Promise<DesktopBatchResult> {
  const started = performance.now();
  const { req, hostPlatform, blockedApps, ownPorts, signal } = deps;
  const completed: DesktopBatchStepSummary[] = [];
  const remainingFrom = (idx: number): DesktopBatchStepSummary[] =>
    req.actions.slice(idx).map((act, off) => ({
      index: idx + off,
      action: act.action,
      detail: describeBatchAction(act),
    }));

  const startPhysicalSeq = deps.getPhysicalInputSeq();
  let helperActive = Boolean(deps.fastHelper?.available && hostPlatform === "darwin");
  let usedFastHelper = false;

  const verifyLive = async (): Promise<VerifyWindowResult | null> => {
    if (helperActive && deps.fastHelper) {
      const fast = await deps.fastHelper.verifyWindow(req.windowId, signal);
      if (fast !== null) {
        usedFastHelper = true;
        return fast;
      }
      // Fail closed from fast helper to standard fallback verifier.
      helperActive = false;
    }
    // The generic fallback cannot verify secure input and modal dialogs.
    return deps.live ? null : deps.verifyWindowFallback(req.windowId, signal);
  };

  let initialTarget: DesktopTarget | null = null;
  let initialTitle: string | undefined;
  let initialDialogCount = 0;
  let liveWindow: VerifyWindowResult | undefined;
  const sameTitle = (win: VerifyWindowResult, other: string | undefined): boolean =>
    sameWindowDocument(win.title, other, win.app ?? "", isBrowserApp(win.app, win.bundleId));
  const matchesLiveWindow = (win: VerifyWindowResult | null): boolean => Boolean(
    win?.ok && win.focused && !win.secureInput && win.dialogCount === 0 &&
    win.pid && win.bundleId && win.windowId === req.windowId && win.app?.toLowerCase() === req.app?.toLowerCase() &&
    win.bounds && win.bounds.width > 0 && win.bounds.height > 0 && typeof win.title === "string" &&
    (!liveWindow || (win.pid === liveWindow.pid && sameTitle(win, liveWindow.title) && win.bundleId === liveWindow.bundleId &&
      win.bounds.x === liveWindow.bounds?.x && win.bounds.y === liveWindow.bounds.y &&
      win.bounds.width === liveWindow.bounds.width && win.bounds.height === liveWindow.bounds.height)),
  );

  const finish = (
    stoppedReason: DesktopBatchStopReason,
    stoppedIndex: number,
    stoppedMessage?: string,
  ): DesktopBatchResult => {
    const totalMs = Math.round((performance.now() - started) * 100) / 100;
    return {
      ok: stoppedReason === "completed",
      windowId: req.windowId,
      app: initialTarget?.app ?? req.app ?? "",
      ...(initialTarget?.bundleId ? { bundleId: initialTarget.bundleId } : {}),
      ...(initialTitle !== undefined ? { windowTitle: initialTitle } : {}),
      ...(initialTarget?.bounds ? { bounds: initialTarget.bounds } : {}),
      completed,
      notRun: remainingFrom(stoppedIndex),
      stoppedReason,
      ...(stoppedMessage ? { stoppedMessage } : {}),
      usedFastHelper,
      timings: {
        totalMs,
        ...(completed.length ? { avgStepMs: Math.round((totalMs / completed.length) * 100) / 100 } : {}),
      },
    };
  };
  const blockedLiveCommit = (index: number) =>
    finish("commit_action", index, `Live blocked action #${index + 1}. Leave this step to the user. Do not retry.`);

  for (let i = 0; i < req.actions.length; i++) {
    const action = req.actions[i]!;
    if (signal.aborted) {
      return finish("aborted", i, "Batch stopped because the operation was cancelled.");
    }
    try {
      deps.validateScope();
    } catch (err) {
      return finish("aborted", i, err instanceof Error ? err.message : "Desktop session is no longer active.");
    }

    if (deps.isVoiceHeld()) {
      if (deps.live) return finish("voice_hold", i, "Batch stopped because you started speaking.");
      try {
        await deps.waitWhileVoiceHeld(signal);
      } catch {
        return finish("voice_hold", i, "Batch paused and cancelled because you started speaking.");
      }
      if (deps.isVoiceHeld()) {
        return finish("voice_hold", i, "Batch stopped because voice barge-in held desktop actions.");
      }
      if (signal.aborted) {
        return finish("aborted", i, "Batch stopped because the operation was cancelled.");
      }
    }

    if (deps.getPhysicalInputSeq() !== startPhysicalSeq) {
      return finish("user_input", i, "Batch stopped because physical mouse or keyboard input was detected.");
    }

    const live = await verifyLive();
    if (signal.aborted) {
      return finish("aborted", i, "Batch stopped because the operation was cancelled.");
    }
    if (!live || !live.ok) {
      if (live?.secureInput || live?.errorCode === "SECURE_INPUT") {
        return finish("secure_input", i, "Batch stopped because macOS Secure Input is active.");
      }
      return finish("window_closed", i, "Batch stopped because the target window could not be verified.");
    }
    if (live.secureInput) {
      return finish("secure_input", i, "Batch stopped because Secure Input turned on.");
    }
    if (deps.live) {
      if (live.dialogCount !== 0) return finish("dialog_appeared", i, "Batch stopped because a dialog is open.");
      if (liveWindow && !sameTitle(live, liveWindow.title)) return finish("title_changed", i, "Batch stopped because the window title changed.");
      if (!matchesLiveWindow(live)) return finish("focus_changed", i, "Batch stopped because the selected window could not be verified.");
      liveWindow = live;
    }
    const liveApp = live.app?.trim() ?? "";
    const liveBundle = live.bundleId?.trim() ?? "";
    const liveTitle = live.title ?? "";
    if (
      !liveApp ||
      isBlockedAppName(liveApp, blockedApps) ||
      isBlockedBundleId(liveBundle, blockedApps) ||
      isUnswitchWindowTitle(liveTitle, ownPorts)
    ) {
      return finish("target_blocked", i, "Batch stopped because the target window is blocked or protected.");
    }
    if (req.app && normalizeAppName(liveApp) !== normalizeAppName(req.app)) {
      return finish("focus_changed", i, `Batch stopped because window ${req.windowId} now belongs to ${cleanText(liveApp, 60)}.`);
    }
    if (!live.focused) {
      return finish("focus_changed", i, "Batch stopped because the target window lost keyboard focus.");
    }
    if (action.action === "press" && deps.hasSelfSiblingApp(liveApp, req.windowId)) {
      return finish("target_blocked", i, "Batch stopped because keyboard shortcuts are blocked while this app hosts an Unswitch window.");
    }

    if (!initialTarget) {
      initialTarget = {
        app: liveApp,
        bundleId: liveBundle || undefined,
        windowId: req.windowId,
        windowTitle: liveTitle,
        bounds: live.bounds,
      };
      initialTitle = liveTitle;
      initialDialogCount = live.dialogCount;
    } else {
      if (
        normalizeAppName(liveApp) !== normalizeAppName(initialTarget.app) ||
        (initialTarget.bundleId && liveBundle && liveBundle.toLowerCase() !== initialTarget.bundleId.toLowerCase())
      ) {
        return finish("focus_changed", i, "Batch stopped because the target application changed.");
      }
      if (deps.live ? !sameTitle(live, initialTitle) : liveTitle !== initialTitle) {
        return finish("title_changed", i, `Batch stopped because the window title changed to "${cleanText(liveTitle, 80)}".`);
      }
      if (live.dialogCount > initialDialogCount) {
        return finish("dialog_appeared", i, "Batch stopped because a new dialog or sheet appeared in the window.");
      }
      const prevTarget: DesktopTarget = initialTarget;
      initialTarget = { ...prevTarget, bounds: live.bounds ?? prevTarget.bounds };
    }

    const bounds = live.bounds ?? initialTarget.bounds;
    if (!bounds && action.action !== "press") {
      return finish("window_closed", i, "Batch stopped because the target window bounds could not be read.");
    }

    // Commit gate check before EVERY sub-action: batches NEVER execute a committing or uninspected action.
    const cmd = toCommitCommand(action, req.windowId);
    const screenPoint: NormalizedPoint | undefined =
      bounds && (action.action === "click" || action.action === "double_click" || action.action === "triple_click" || action.action === "right_click")
        ? toScreenXY(bounds, { x: action.x, y: action.y })
        : undefined;

    if ((deps.live || deps.commitGateEnabled) && (action.action !== "hover" && action.action !== "scroll" && action.action !== "drag")) {
      let inspection: CommitElementInspection | undefined;
      if (cmd.verb === "mouse-click" && screenPoint) {
        if (helperActive && deps.fastHelper && live.pid) {
          const fastInspect = await deps.fastHelper.inspectTarget(
            { pid: live.pid, bundleId: liveBundle, windowId: req.windowId, x: screenPoint.x, y: screenPoint.y },
            signal,
          );
          if (fastInspect) {
            inspection = fastInspect;
          } else if (deps.live) {
            return finish("action_failed", i, "Batch stopped because the click target could not be inspected.");
          } else {
            helperActive = false;
            inspection = await deps.inspectTargetFallback(
              {
                pid: live.pid,
                bundleId: liveBundle,
                appName: liveApp,
                windowTitle: liveTitle,
                bounds,
                x: screenPoint.x,
                y: screenPoint.y,
              },
              signal,
            );
          }
        } else if (hostPlatform === "darwin" && live.pid) {
          inspection = await deps.inspectTargetFallback(
            {
              pid: live.pid,
              bundleId: liveBundle,
              appName: liveApp,
              windowTitle: liveTitle,
              bounds,
              x: screenPoint.x,
              y: screenPoint.y,
            },
            signal,
          );
        }
      }
      const input = { cmd, target: initialTarget, hostPlatform, inspection, screenPoint };
      const decision = evaluateDesktopCommit(input);
      if (decision.outcome === "refuse") {
        return finish("target_blocked", i, decision.reason);
      }
      if (decision.outcome === "confirm") {
        if (deps.live) {
          if (decision.reasonCode === "inspection_failed" || decision.reasonCode === "coordinate_uninspected") {
            return finish("target_blocked", i, "Batch stopped because the click target could not be inspected.");
          }
          return blockedLiveCommit(i);
        }
        const appKey = (liveBundle || normalizeAppName(liveApp)).trim().toLowerCase();
        if (!deps.fullControl || !deps.hasSessionCommitGrant(appKey)) {
          const labelHint = decision.targetLabel ? ` ("${cleanText(decision.targetLabel, 50)}")` : "";
          return finish(
            "commit_action",
            i,
            `Batch stopped before action #${i + 1}${labelHint}. This action needs separate review.`,
          );
        }
      }
      if (deps.live && screenPoint) {
        if (!inspection?.ok || inspection.pid !== live.pid || !sameTitle(live, inspection.windowTitle)) {
          return finish("target_blocked", i, "Batch stopped because the click target could not be verified.");
        }
        if (!identifiedLiveControl(inspection)) {
          if (!unverifiedLiveClick(input, decision)) return blockedLiveCommit(i);
          return finish("control_unverified", i, `Live could not identify the control for action #${i + 1}. This click was not sent.`);
        }
        if (!matchesLiveWindow(await verifyLive())) {
          return finish("focus_changed", i, "Batch stopped because the window changed during click inspection.");
        }
      }
    } else if (deps.live && action.action === "drag" && bounds && helperActive && deps.fastHelper && live.pid) {
      for (const pt of [toScreenXY(bounds, { x: action.x, y: action.y }), toScreenXY(bounds, { x: action.to_x, y: action.to_y })]) {
        const insp = await deps.fastHelper.inspectTarget({ pid: live.pid, bundleId: liveBundle, windowId: req.windowId, x: pt.x, y: pt.y }, signal);
        if (!insp?.ok || insp.isSecure || !identifiedLiveControl(insp) || insp.pid !== live.pid || !sameTitle(live, insp.windowTitle)) {
          return finish("target_blocked", i, "Batch stopped because the drag target could not be verified.");
        }
        if (matchBlockedMenuPhrase(cleanText(insp.label ?? "", Infinity), insp.role)) {
          return finish("target_blocked", i, "Batch stopped because the drag target is blocked for safety.");
        }
        if (matchDestructivePhrase(cleanText(insp.label ?? "", Infinity))) return blockedLiveCommit(i);
      }
      if (!matchesLiveWindow(await verifyLive())) {
        return finish("focus_changed", i, "Batch stopped because the window changed during drag inspection.");
      }
    }

    // Re-check physical input and voice hold one last time right before dispatching.
    if (deps.live) {
      try {
        deps.validateScope();
      } catch {
        return finish("aborted", i, "Live Desktop is paused or no longer active.");
      }
    }
    if (deps.getPhysicalInputSeq() !== startPhysicalSeq) {
      return finish("user_input", i, "Batch stopped because physical mouse or keyboard input was detected.");
    }
    if (deps.isVoiceHeld()) {
      return finish("voice_hold", i, "Batch stopped because you started speaking.");
    }

    let dispatched = false;
    if (helperActive && deps.fastHelper) {
      if (action.action === "click" || action.action === "double_click" || action.action === "triple_click" || action.action === "right_click") {
        dispatched = await deps.fastHelper.mouseClick(
          {
            x: screenPoint!.x,
            y: screenPoint!.y,
            button: action.action === "right_click" ? "right" : "left",
            count: action.action === "triple_click" ? 3 : action.action === "double_click" ? 2 : 1,
            modifiers: action.modifiers,
          },
          signal,
        );
      } else if (action.action === "hover") {
        const pt = toScreenXY(bounds!, { x: action.x, y: action.y });
        dispatched = await deps.fastHelper.hover(pt, signal);
      } else if (action.action === "drag") {
        const fromPt = toScreenXY(bounds!, { x: action.x, y: action.y });
        const toPt = toScreenXY(bounds!, { x: action.to_x, y: action.to_y });
        dispatched = await deps.fastHelper.drag(
          {
            fromX: fromPt.x,
            fromY: fromPt.y,
            toX: toPt.x,
            toY: toPt.y,
            durationMs: action.duration,
            dropDelayMs: action.dropDelay,
          },
          signal,
        );
      } else if (action.action === "scroll") {
        const pt = toScreenXY(bounds!, { x: action.x, y: action.y });
        const dx = action.direction === "right" ? action.amount : action.direction === "left" ? -action.amount : 0;
        const dy = action.direction === "up" ? action.amount : action.direction === "down" ? -action.amount : 0;
        dispatched = await deps.fastHelper.mouseWheel({ x: pt.x, y: pt.y, dx, dy }, signal);
      } else if (action.action === "press") {
        dispatched = await deps.fastHelper.press({ key: action.keys }, signal);
      }
      if (dispatched) {
        usedFastHelper = true;
      } else if (signal.aborted) {
        return finish("aborted", i, "Batch stopped because the operation was cancelled.");
      } else if (deps.live) {
        // A missing acknowledgement cannot prove the action did not happen.
        await deps.fastHelper.cancelAndRelease();
        return finish("action_failed", i, "Input could not be confirmed. Inspect the window before continuing.");
      } else if (action.action === "drag") {
        // Never blindly retry a failed/crashed mid-drag without re-observing; release inputs and stop.
        helperActive = false;
        await deps.fastHelper.cancelAndRelease();
        return finish("action_failed", i, `Batch stopped because drag action #${i + 1} did not complete.`);
      } else {
        // Helper failed/crashed before completing a non-drag action: fail closed to fallback path only if target is still unchanged.
        helperActive = false;
        const reverify = await deps.verifyWindowFallback(req.windowId, signal);
        if (
          !reverify?.ok ||
          !reverify.focused ||
          reverify.secureInput ||
          (reverify.title ?? "") !== initialTitle ||
          reverify.dialogCount > initialDialogCount
        ) {
          return finish("focus_changed", i, "Batch stopped after input helper fallback because the window state changed.");
        }
        const fallbackBounds = reverify.bounds ?? bounds;
        if (!fallbackBounds && action.action !== "press") {
          return finish("action_failed", i, `Action #${i + 1} could not fall back without window bounds.`);
        }
        dispatched = await deps.runFallbackCli(
          buildFallbackCliArgs(action, fallbackBounds ?? { x: 0, y: 0, width: 1, height: 1 }, req.windowId),
          signal,
        );
      }
    } else {
      dispatched = await deps.runFallbackCli(
        buildFallbackCliArgs(action, bounds ?? { x: 0, y: 0, width: 1, height: 1 }, req.windowId),
        signal,
      );
    }

    if (!dispatched) {
      if (signal.aborted) {
        return finish("aborted", i, "Batch stopped because the operation was cancelled.");
      }
      return finish("action_failed", i, `Action #${i + 1} (${describeBatchAction(action)}) failed.`);
    }

    completed.push({ index: i, action: action.action, detail: describeBatchAction(action) });
  }

  return finish("completed", req.actions.length);
}
