import { GEMINI_LIVE_MODEL_ID } from "../../server/broker/gemini-live-protocol.ts";
import type { PluginContext } from "../../server/core/plugins.ts";
import type { ToolContext, ToolOutcome, ToolSpec } from "../../server/core/tools.ts";
import {
  cleanText,
  isBlockedAppName,
  isBlockedBundleId,
  isBrowserApp,
  isUnswitchWindowTitle,
  normalizeAppName,
} from "../../server/desktop/guardrails.ts";
import type {
  LiveDesktopCapturedFrame,
  LiveDesktopRuntimeHooks,
} from "../../server/desktop/live-stream.ts";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import { describeLiveActionState, type LiveActionState } from "../../server/desktop/live-action-state.ts";
import { liveDesktopDispatch, liveFillFields, type LiveDesktopToolExecOutcome } from "../../server/desktop/live-stream-tools.ts";
import { recordDesktopStepTiming } from "../../server/desktop/telemetry.ts";
import { LIVE_TARGET_NOTICES, liveTargetNotice, sameWindowDocument } from "../../server/desktop/window-title.ts";
import { findChat, LOCAL_USER, user } from "../../server/store/db.ts";
import { DesktopCommandError, LIVE_PROTECTED_BROWSER, type ADNode, type DesktopSessionManager, type DesktopTarget } from "./core/agent-desktop.ts";
import { needsUnredactedCapture, OWN_PORTS, sleepAbortable, type DesktopToolDeps } from "./desktop-review.ts";
import { desktopTools } from "./desktop-tools.ts";
import { observerBridge } from "./observer-bridge.ts";
import type { LiveDesktopIndicator } from "./live-desktop-indicator.ts";
import { listLiveDesktopApps } from "./live-desktop-picker.ts";
import { currentSettings } from "./settings.ts";
import { targetPolicy } from "./tools/common.ts";

// Live frames may only originate from the on-demand native command, which scans
// before and after capture. The ordinary observer's rolling buffer is ineligible.
const liveCaptureDeps: DesktopToolDeps = {
  nativeCaptureReady: () => observerBridge.isComputerUseCaptureReady,
  captureRedacted: async (maxSide, target) => {
    if (!target?.app) return null;
    const result = await observerBridge.captureWindowScreenshot({ ...target, maxSide });
    if (!result) return null;
    return result.ok ? result.capture : { errorCode: result.errorCode, message: result.message };
  },
};

/** On Windows the launcher takes the picture under the chat's own Live grant, with the same scans before and after. */
function windowsCaptureDeps(sessions: DesktopSessionManager, chatId: string, signal: AbortSignal): DesktopToolDeps {
  return {
    // The launcher checks the sharing indicator, Esc and password scan on every capture.
    nativeCaptureReady: () => true,
    captureRedacted: async (maxSide, target) => {
      if (!target?.app) return null;
      if (!target.windowId) return { errorCode: "WINDOW_NOT_FOUND", message: "That app has no open window." };
      const shot = await sessions.captureLiveWindow(chatId, { windowId: target.windowId, app: target.app }, maxSide, signal).catch(() => null);
      return !shot || shot.ok ? shot : { errorCode: shot.errorCode, message: "That window could not be captured safely." };
    },
  };
}

// After an action the picture stays on that window for a moment. Otherwise it follows the user.
const ACTED_WINDOW_TTL_MS = 3_000;
const USER_WINDOW_TTL_MS = 1_500;
const ACTION_SETTLE_MS = 120;
const TAB_SETTLE_STEPS = 3;
const EXPIRED_REF = "That element ref expired, so nothing was done.";
const VERIFY_HINT = "Verify the effect in a fresh Live frame of this window or desktop_snapshot before reporting success.";
const COMMIT_BLOCKED = "This session does not allow this action. Leave it for the user to finish manually. Do not retry or use another method.";
// Pointer moves and scrolls show their effect in the next frame only.
const STATE_TOOLS = new Set([
  "desktop_click", "desktop_select_cell", "desktop_press", "desktop_type", "desktop_fill_fields", "desktop_act_batch", "desktop_switch_app",
]);
const INVALIDATING_CAPTURE_ERRORS = new Set(["WINDOW_NOT_FOUND", "WINDOW_OFF_SPACE", "WINDOW_COVERED", "WINDOW_MISMATCH", "WINDOW_CHANGED", "WINDOW_TOO_SMALL", "UNSWITCH_WINDOW"]);
const FALLTHROUGH_CAPTURE_ERRORS = new Set(["WINDOW_NOT_FOUND", "WINDOW_OFF_SPACE", "WINDOW_COVERED", "WINDOW_TOO_SMALL", "UNSWITCH_WINDOW", "REDACTION_INCOMPLETE", "REDACTION_AMBIGUOUS", "WINDOW_CHANGED"]);
const OBSERVER_SYNC_RETRY_MS = 5_000;
const PERMISSION_REFRESH_RETRY_MS = 10_000;
type CaptureHint = Pick<DesktopTarget, "app" | "bundleId" | "windowId"> & { inFront?: boolean };

function mapCaptureErrorToPauseReason(code: string): string {
  const lower = code.toLowerCase();
  if (lower.includes("perm_denied") || lower.includes("screen_recording")) return "screen_recording_permission";
  if (lower.includes("accessibility_denied")) return "accessibility_permission";
  if (lower.includes("window_off_space") || lower.includes("window_covered")) return "window_off_space";
  if (lower.includes("window_not_found") || lower.includes("window_too_small")) return "window_not_found";
  if (lower.includes("secure_input")) return "secure_input";
  if (lower.includes("blocked")) return "blocked_app";
  if (lower.includes("unswitch")) return "unswitch_window";
  if (lower.includes("redact") || lower.includes("secure_field") || lower.includes("ambiguous") || lower.includes("incomplete")) {
    return "redaction_unverified";
  }
  return "unavailable";
}

function normalizeLiveToolCall(name: string, args: Record<string, unknown>): { toolName: string; toolArgs: Record<string, unknown> } {
  if (name === "desktop_select_cell") return { toolName: "desktop_click", toolArgs: { window_id: args.window_id } };
  if (name === "desktop_fill_fields") return { toolName: "desktop_type", toolArgs: args };
  if (name === "desktop_scroll") {
    return {
      toolName: "desktop_select",
      toolArgs: { ...args, action: "scroll" },
    };
  }
  return { toolName: name, toolArgs: args };
}

function liveCommandIssue(code: string | undefined, physicalEnabled: boolean): LiveDesktopToolExecOutcome["issue"] {
  switch (code) {
    case "COMMIT_DENIED": return "declined";
    case "ACCESSIBILITY_DENIED": return "accessibility";
    case "SCREEN_RECORDING_DENIED": return "screenRecording";
    case "PHYSICAL_INPUT_REQUIRED": return physicalEnabled ? undefined : "pointer";
  }
}

function excelAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const match = /^([a-z]{1,3})([1-9][0-9]{0,6})$/i.exec(value.trim());
  if (!match || Number(match[2]) > 1_048_576) return;
  const column = match[1]!.toUpperCase();
  if (column.length === 3 && column > "XFD") return;
  return column + match[2];
}

function isExcelWindow(target: DesktopTarget, windowId: unknown): boolean {
  // Windows apps have no bundle ID. The broker names them by their executable.
  return target.windowId === windowId && ["com.microsoft.excel", "app:excel"].includes(target.bundleId?.toLowerCase() ?? "");
}

// Bind the click to the structured, unique result of this search. A cell's
// value, rendered text or an earlier ref cannot identify the address.
function cellRef(node: ADNode, address: string, byName: boolean): string | undefined {
  const ref = node.ref_id ?? node.ref;
  if (!ref || !/^@[a-z0-9_-]+:e\d+$/i.test(ref) || !/^(?:AX)?cell$/i.test(node.role ?? "")) return;
  const id = "native_id" in node ? node.native_id : undefined;
  const name = node.name ?? node.title ?? node.label;
  if (byName && (excelAddress(name) !== address || excelAddress(node.value) === address)) return;
  return excelAddress(id ?? name) === address ? ref : undefined;
}

export function createFastForwardLiveDesktopHooks(opts: {
  sessions: DesktopSessionManager;
  pluginEnabled: () => boolean;
  localContext: () => PluginContext;
  deps?: DesktopToolDeps;
  indicator: Pick<LiveDesktopIndicator, "start" | "update" | "end">;
  onSessionActiveChange?: (chatId: string, active: boolean) => void;
  onApprovalWaiting?: (chatId: string, waiting: boolean) => void;
}): LiveDesktopRuntimeHooks {
  const captureDepsFor = (chatId: string, signal: AbortSignal): DesktopToolDeps =>
    opts.deps ?? (detectHostPlatform() === "win32" ? windowsCaptureDeps(opts.sessions, chatId, signal) : liveCaptureDeps);
  // Only a routing hint, never pixels, redaction results or permission decisions.
  const captureHints = new Map<string, { until: number; target: CaptureHint; aimed?: boolean }>();
  // The selected window the user was last in, for when Unswitch or an unselected app is in front.
  const userWindows = new Map<string, string>();
  const observerSyncRetryAt = new Map<string, number>();
  const permissionRefreshAt = new Map<string, number>();
  const lastFrameDiag = new Map<string, string>();

  const isEnabled = () => {
    if (!opts.pluginEnabled()) return false;
    const s = currentSettings(opts.localContext());
    return s.computerUseEnabled && !s.paused && s.computerUseAccess === "full-control" && s.liveStreamingEnabled;
  };

  const logFrameDiag = (chatId: string, diagKey: string, message: string) => {
    if (lastFrameDiag.get(chatId) === diagKey) return;
    lastFrameDiag.set(chatId, diagKey);
    if (!opts.deps) console.warn(`[live-desktop] ${message}`);
  };

  const resolveCaptureCandidates = async (
    chatId: string,
    selectedApps: readonly string[],
    signal: AbortSignal,
    optsResolve: { bypassCache?: boolean } = {},
  ): Promise<CaptureHint[]> => {
    const selectedClean = selectedApps.map((app) => app.trim()).filter(Boolean);
    const selectedNorm = selectedClean.map((app) => normalizeAppName(app)).filter(Boolean);
    if (selectedNorm.length === 0) return [];
    const selectedNormSet = new Set(selectedNorm);
    const cached = optsResolve.bypassCache ? undefined : captureHints.get(chatId);
    if (cached && Date.now() < cached.until && selectedNormSet.has(normalizeAppName(cached.target.app)) &&
      opts.sessions.liveWindowAllowed(chatId, cached.target.windowId)) {
      return [cached.target];
    }
    const listed = await opts.sessions
      .listWindowsQuiet({
        chatId,
        policy: targetPolicy(currentSettings(opts.localContext())),
        signal,
        target: selectedClean.length === 1 ? { app: selectedClean[0] } : undefined,
      })
      .catch(() => null);
    if (signal.aborted || (!optsResolve.bypassCache && captureHints.get(chatId) !== cached)) return [];

    const candidates: CaptureHint[] = [];
    const seenWindows = new Set<string>();
    const appsWithListedWindows = new Set<string>();
    const pushWindow = (win: { app: string; id?: string; bundleId?: string; focused?: boolean }) => {
      const widKey = win.id ? `id:${win.id}` : `app:${normalizeAppName(win.app)}`;
      if (seenWindows.has(widKey)) return;
      seenWindows.add(widKey);
      appsWithListedWindows.add(normalizeAppName(win.app));
      candidates.push({ app: win.app, windowId: win.id, bundleId: win.bundleId, inFront: win.focused });
    };

    if (listed) {
      const matching = listed.usable.filter(
        (win) =>
          !win.selfTabActive &&
          selectedNormSet.has(normalizeAppName(win.app)) &&
          (!win.bounds || (win.bounds.width >= 4 && win.bounds.height >= 4)),
      );
      const focused = matching.find((w) => w.focused);
      if (focused?.id) userWindows.set(chatId, focused.id);
      if (focused) pushWindow(focused);
      const lastUserWin = matching.find((w) => w.id !== undefined && w.id === userWindows.get(chatId));
      if (lastUserWin) pushWindow(lastUserWin);
      // Preserve macOS front-to-back z-order across all remaining matching selected windows so
      // a visible selected app right behind Unswitch is picked immediately instead of getting
      // stuck on an off-Space or Unswitch-only first entry in selectedApps.
      for (const win of matching) pushWindow(win);
    }

    // A missing selected window never authorizes a different window of that app.
    if (!opts.sessions.liveWindowAllowed(chatId)) return candidates;
    // Voice Mode itself may be in front or a selected app may live on another Space or be temporarily
    // omitted while inventory is busy. Add app-level fallbacks for selected apps not already listed.
    for (const app of selectedClean) {
      const norm = normalizeAppName(app);
      if (!norm || appsWithListedWindows.has(norm)) continue;
      appsWithListedWindows.add(norm);
      candidates.push({ app });
    }
    return candidates;
  };

  return {
    isEnabled,

    getBlockedApps: () => currentSettings(opts.localContext()).extraBlockedBundleIds,

    checkCapturePermissions: async () => {
      if (process.platform !== "darwin") return undefined;
      const perms = await observerBridge.permissions().catch(() => null);
      if (!perms || !perms.supported) return undefined;
      const missing: string[] = [];
      if (!perms.screenRecording) missing.push("Screen Recording");
      if (!perms.accessibility) missing.push("Accessibility");
      if (missing.length === 0) return undefined;
      const appLabel = perms.responsibleAppName ? ` for ${perms.responsibleAppName}` : "";
      return `Grant macOS ${missing.join(" and ")} permission${appLabel} in System Settings → Privacy & Security so Live Desktop can see your apps.`;
    },

    listSelectableApps: (_chatId, signal) =>
      listLiveDesktopApps(opts.sessions, targetPolicy(currentSettings(opts.localContext())), signal),

    beforeConnect: (chatId, signal) => opts.indicator.start(chatId, signal),
    onSharingState: (chatId, state) => opts.indicator.update(chatId, state),
    onSessionStarted: async (chatId, selectedApps, sessionId, signal, windowIds) => {
      if (!isEnabled()) throw new Error("Live Desktop requires Computer Use in Full control.");
      await opts.sessions.startLiveDesktop(chatId, selectedApps, sessionId, signal, windowIds);
      signal?.throwIfAborted();
      captureHints.delete(chatId);
      userWindows.delete(chatId);
      observerSyncRetryAt.delete(chatId);
      permissionRefreshAt.delete(chatId);
      lastFrameDiag.delete(chatId);
      opts.onSessionActiveChange?.(chatId, true);
    },

    onInstruction: (chatId) => opts.sessions.resetTurnSteps(chatId),

    aimCapture: (chatId, windowId) => {
      if (!windowId) {
        captureHints.delete(chatId);
        return true;
      }
      const resolved = opts.sessions.resolveTarget(chatId, { windowId }, targetPolicy(currentSettings(opts.localContext())));
      if (!resolved.ok || resolved.target.selfTabActive || !opts.sessions.hasLiveDesktopConsent(chatId, resolved.target.app)) return false;
      const { app, bundleId } = resolved.target;
      captureHints.set(chatId, { until: Date.now() + ACTED_WINDOW_TTL_MS, target: { app, bundleId, windowId }, aimed: true });
      return true;
    },

    onSessionEnded: async (chatId) => {
      captureHints.delete(chatId);
      userWindows.delete(chatId);
      observerSyncRetryAt.delete(chatId);
      permissionRefreshAt.delete(chatId);
      lastFrameDiag.delete(chatId);
      opts.sessions.revokeLiveDesktopConsent(chatId);
      try {
        await opts.sessions.end(chatId);
      } finally {
        opts.indicator.end(chatId);
        opts.onSessionActiveChange?.(chatId, false);
      }
    },

    onApprovalWaiting: (chatId, waiting) => {
      opts.onApprovalWaiting?.(chatId, waiting);
    },

    captureFreshRedactedFrame: async (chatId, selectedApps, signal): Promise<LiveDesktopCapturedFrame> => {
      if (signal.aborted || !isEnabled() || !opts.sessions.hasLiveDesktopConsent(chatId)) {
        return { ok: false, pauseReason: "unavailable" };
      }
      const s = currentSettings(opts.localContext());
      const captureDeps = captureDepsFor(chatId, signal);
      const now = Date.now();
      if (
        !opts.deps &&
        process.platform === "darwin" &&
        !observerBridge.isComputerUseCaptureReady &&
        s.computerUseEnabled &&
        !s.paused &&
        now >= (observerSyncRetryAt.get(chatId) ?? 0)
      ) {
        observerSyncRetryAt.set(chatId, now + OBSERVER_SYNC_RETRY_MS);
        await observerBridge.sync(true, s).catch(() => undefined);
      }
      if (needsUnredactedCapture(undefined, s, captureDeps)) {
        if (!opts.deps && process.platform === "darwin") {
          const perms = await observerBridge.permissions().catch(() => null);
          if (perms?.supported && !perms.screenRecording) {
            logFrameDiag(chatId, "perm:screen_recording", "frame paused: macOS Screen Recording permission not granted");
            return { ok: false, pauseReason: "screen_recording_permission" };
          }
          if (perms?.supported && !perms.accessibility) {
            logFrameDiag(chatId, "perm:accessibility", "frame paused: macOS Accessibility permission not granted");
            return { ok: false, pauseReason: "accessibility_permission" };
          }
        }
        logFrameDiag(chatId, "observer:not_ready", "frame paused: native redacted capture helper not ready");
        return { ok: false, pauseReason: "redaction_unverified" };
      }

      const cachedEntry = captureHints.get(chatId);
      const fromCache = Boolean(cachedEntry && Date.now() < cachedEntry.until);
      let candidates = await resolveCaptureCandidates(chatId, selectedApps, signal);
      if (candidates.length === 0 || signal.aborted || !isEnabled()) {
        return { ok: false, pauseReason: "unselected_app" };
      }

      const tryCandidate = async (
        target: CaptureHint,
      ): Promise<{ frame: LiveDesktopCapturedFrame; errorCode?: string; retryable?: boolean }> => {
        if (signal.aborted || !isEnabled() || !opts.sessions.hasLiveDesktopConsent(chatId, target.app) ||
          !opts.sessions.liveWindowAllowed(chatId, target.windowId)) {
          return { frame: { ok: false, pauseReason: "unselected_app" } };
        }
        const hintEntry = { until: Date.now() + USER_WINDOW_TTL_MS, target, aimed: cachedEntry?.target === target && cachedEntry.aimed };
        if (cachedEntry?.target !== target) {
          captureHints.set(chatId, hintEntry);
        }
        const started = performance.now();
        const { inFront, ...captureTarget } = target;
        const raw = await captureDeps.captureRedacted(1280, captureTarget);
        if (!raw || signal.aborted || !isEnabled() || captureHints.get(chatId)?.target !== target) {
          return { frame: { ok: false, pauseReason: "unavailable" } };
        }
        if ("errorCode" in raw) {
          if (INVALIDATING_CAPTURE_ERRORS.has(raw.errorCode)) {
            captureHints.delete(chatId);
          }
          if (
            !opts.deps &&
            process.platform === "darwin" &&
            (raw.errorCode === "PERM_DENIED" || raw.errorCode === "ACCESSIBILITY_DENIED") &&
            Date.now() >= (permissionRefreshAt.get(chatId) ?? 0)
          ) {
            // macOS caches TCC status per process; probe a fresh child and restart the helper if now granted.
            permissionRefreshAt.set(chatId, Date.now() + PERMISSION_REFRESH_RETRY_MS);
            void observerBridge.permissions().catch(() => null);
          }
          const pauseReason = mapCaptureErrorToPauseReason(raw.errorCode);
          return {
            frame: { ok: false, pauseReason },
            errorCode: raw.errorCode,
            retryable: FALLTHROUGH_CAPTURE_ERRORS.has(raw.errorCode),
          };
        }
        if (!raw.jpegBase64 || !raw.app?.trim() || !raw.bundleId?.trim() || !raw.windowId?.trim() || typeof raw.windowTitle !== "string") {
          captureHints.delete(chatId);
          return { frame: { ok: false, pauseReason: "redaction_unverified" }, errorCode: "INCOMPLETE_METADATA" };
        }
        const app = raw.app.trim();
        const blocked = currentSettings(opts.localContext()).extraBlockedBundleIds;
        if (isBlockedBundleId(raw.bundleId, blocked) || isBlockedAppName(app, blocked)) {
          captureHints.delete(chatId);
          return { frame: { ok: false, pauseReason: "blocked_app" }, errorCode: "BLOCKED" };
        }
        if (isUnswitchWindowTitle(raw.windowTitle, OWN_PORTS)) {
          captureHints.delete(chatId);
          return { frame: { ok: false, pauseReason: "unswitch_window" }, errorCode: "UNSWITCH_WINDOW", retryable: true };
        }
        const matchesTargetApp =
          normalizeAppName(app) === normalizeAppName(target.app) ||
          Boolean(target.bundleId && target.bundleId.toLowerCase() === raw.bundleId.toLowerCase());
        if (!matchesTargetApp || (!opts.sessions.hasLiveDesktopConsent(chatId, app) && !opts.sessions.hasLiveDesktopConsent(chatId, target.app))) {
          captureHints.delete(chatId);
          return { frame: { ok: false, pauseReason: "unselected_app" }, errorCode: "UNSELECTED_APP" };
        }
        if (
          !opts.sessions.liveWindowAllowed(chatId, raw.windowId) ||
          (target.bundleId && target.bundleId.toLowerCase() !== raw.bundleId.toLowerCase()) ||
          (target.windowId && target.windowId.replace(/^w-/, "") !== raw.windowId.replace(/^w-/, ""))
        ) {
          captureHints.delete(chatId);
          return { frame: { ok: false, pauseReason: "redaction_unverified" }, errorCode: "TARGET_MISMATCH" };
        }
        recordDesktopStepTiming({
          tool: "desktop_live_frame",
          outcome: "ok",
          durations: {
            captureMs: performance.now() - started,
            captureShareableMs: raw.timingsMs?.shareableMs,
            capturePreScanMs: raw.timingsMs?.preScanMs,
            captureImageMs: raw.timingsMs?.captureMs,
            capturePostScanMs: raw.timingsMs?.postScanMs,
            captureEncodeMs: raw.timingsMs?.encodeMs,
          },
        });
        if (lastFrameDiag.get(chatId) !== "ok") {
          lastFrameDiag.set(chatId, "ok");
          if (!opts.deps) console.info("[live-desktop] redacted screen frames streaming");
        }
        const resolvedApp = opts.sessions.hasLiveDesktopConsent(chatId, app) ? app : target.app;
        return {
          frame: {
            ok: true,
            jpegBase64: raw.jpegBase64,
            app: resolvedApp,
            bundleId: raw.bundleId,
            windowId: raw.windowId,
            windowTitle: raw.windowTitle,
            ...(inFront === undefined ? {} : { inFront }),
            redacted: true,
            prePostVerified: true,
          },
        };
      };

      const triedKeys = new Set<string>();
      const candidateKey = (c: CaptureHint) => (c.windowId ? `id:${c.windowId}` : `app:${normalizeAppName(c.app)}`);
      let lastResult: { frame: LiveDesktopCapturedFrame; errorCode?: string; retryable?: boolean } | undefined;

      for (let pass = 0; pass < 2; pass++) {
        for (const candidate of candidates) {
          const ck = candidateKey(candidate);
          if (triedKeys.has(ck)) continue;
          triedKeys.add(ck);
          const attempt = await tryCandidate(candidate);
          if (attempt.frame.ok) return attempt.frame;
          lastResult = attempt;
          if (!attempt.retryable || (fromCache && pass === 0 && cachedEntry?.aimed)) {
            const diagCode = attempt.errorCode ?? attempt.frame.pauseReason;
            logFrameDiag(chatId, `err:${diagCode}`, `frame paused (${attempt.frame.pauseReason}, code=${diagCode})`);
            return attempt.frame;
          }
        }
        // If we started from an expired/stale un-aimed cached hint and it failed retryably,
        // refresh the full selected-window list once in this cycle so other selected apps get a chance.
        if (pass === 0 && fromCache && !cachedEntry?.aimed) {
          captureHints.delete(chatId);
          candidates = await resolveCaptureCandidates(chatId, selectedApps, signal, { bypassCache: true });
          if (candidates.length > 0) continue;
        }
        break;
      }

      const fallbackFrame = lastResult?.frame ?? { ok: false as const, pauseReason: "unavailable" };
      if (!fallbackFrame.ok) {
        const diagCode = lastResult?.errorCode ?? fallbackFrame.pauseReason;
        logFrameDiag(chatId, `err:${diagCode}`, `frame paused (${fallbackFrame.pauseReason}, code=${diagCode})`);
      }
      return fallbackFrame;
    },

    reviewAndExecuteTool: async (chatId, call, execCtx) => {
      const dispatch = liveDesktopDispatch(call);
      const current = () => !execCtx.signal.aborted && execCtx.canDispatch() && isEnabled() &&
        execCtx.selectedApps.length > 0 && execCtx.selectedApps.every((app) => opts.sessions.hasLiveDesktopConsent(chatId, app));
      const available = current();
      if (!available || (dispatch !== "read" && dispatch !== "action")) {
        return {
          ok: false,
          issue: available ? "invalid" : "interrupted",
          output: "Choose an available Live Desktop tool and its declared arguments.",
          summary: "Live Desktop request refused",
          isError: true,
        };
      }
      const ctx = opts.localContext();
      const captureDeps = captureDepsFor(chatId, execCtx.signal);
      let mutated = false;
      let acted: DesktopTarget | undefined;
      const cell = call.name === "desktop_select_cell" ? excelAddress(call.args.cell) : undefined;
      const cellLookup: { node?: ADNode | null; target?: DesktopTarget } = {};
      let batchIssue: LiveDesktopToolExecOutcome["issue"];
      const rememberTarget = ({ app, windowId, bundleId }: DesktopTarget) => {
        if (execCtx.signal.aborted || !opts.sessions.hasLiveDesktopConsent(chatId, app)) return;
        if (windowId) captureHints.set(chatId, { until: Date.now() + ACTED_WINDOW_TTL_MS, target: { app, windowId, bundleId }, aimed: true });
        else captureHints.delete(chatId);
      };
      const tools = desktopTools(ctx, opts.sessions, {
        ...captureDeps,
        liveDesktop: {
          selectedApps: execCtx.selectedApps,
          onInspected: rememberTarget,
          onCellLookup: cell ? (node, target) => {
            cellLookup.node = node;
            cellLookup.target = target;
          } : undefined,
          onBatchStopped: reason => {
            if (reason === "control_unverified") batchIssue = "unverifiedControl";
            if (reason === "commit_action") batchIssue = "commit";
          },
          onDispatched: (target, completed) => {
            if (completed <= 0) return;
            mutated = true;
            acted = target;
            rememberTarget(target);
          },
        },
      });
      const { toolName, toolArgs } = normalizeLiveToolCall(call.name, call.args);
      // A broker refusal can retire the ref before the error reaches us. Keep the
      // attested window for recovery instead of inspecting an unrelated recent frame.
      const ref = typeof toolArgs.ref === "string" ? toolArgs.ref.trim() : undefined;
      const targetRef = ref ? opts.sessions.refInfo(chatId, ref) : undefined;
      const clicked = call.name === "desktop_click" && (!toolArgs.action || toolArgs.action === "click") ? targetRef : undefined;
      const tabAttempt = Boolean(clicked?.tabLabel || (call.name === "desktop_click" && ref?.startsWith("@t")));
      const requestedApp = typeof toolArgs.app === "string" ? toolArgs.app.trim() : undefined;
      if ([requestedApp, targetRef?.app].some(app => app && !opts.sessions.hasLiveDesktopConsent(chatId, app))) {
        return { ok: false, isError: true, issue: "unselected", tabAttempt, summary: "App outside Live selection",
          output: "Use the exact selected app name from desktop_list_windows. To switch tabs, pass only the listed tab ref to desktop_click." };
      }
      const spec = tools.find((tool) => tool.name === toolName);
      if (!spec) {
        return {
          ok: false,
          issue: "unavailable",
          output: `Desktop tool "${call.name}" is not available.`,
          summary: `Unavailable tool ${call.name}`,
          isError: true,
        };
      }

      const state = user(LOCAL_USER);
      const chat = findChat(state, chatId);
      const toolCtx: ToolContext = {
        userId: LOCAL_USER,
        chatId,
        chatTitle: chat?.title ?? "Live Desktop",
        projectId: chat?.projectId ?? null,
        memoryAllowed: Boolean(state.settings.memoryEnabled && !chat?.memoryPaused),
        model: { provider: "google", id: GEMINI_LIVE_MODEL_ID },
        // The broker enforces the session's app, window and consequential action permissions.
      };

      // The only execution path for Live desktop steps, including helper reads and each
      // field in a form. Bind reviewed arguments to a one-use closure. The broker rechecks
      // the window and ref immediately before dispatch.
      const reviewStep = (tool: ToolSpec | undefined, input: Record<string, unknown>) => {
        if (!current() || tool?.app !== "desktop" || !tool.review || !tool.dispatchPolicyKey) {
          return { ok: false as const, reason: "This Live Desktop step is not authorized." };
        }
        const args = structuredClone(input);
        const policy = tool.dispatchPolicyKey(toolCtx);
        const review = tool.review(args, toolCtx);
        if (review.outcome !== "allow") {
          return { ok: false as const, reason: review.outcome === "refuse" ? review.reason : "This step requires separate review." };
        }
        let used = false;
        return { ok: true as const, run: async () => {
          if (used || !current() || policy !== tool.dispatchPolicyKey?.(toolCtx)) throw new Error("Live Desktop permission changed.");
          used = true;
          return tool.run(args, toolCtx, execCtx.signal);
        } };
      };

      const snapshotOf = async (windowId: string): Promise<string | undefined> => {
        const step = reviewStep(tools.find((tool) => tool.name === "desktop_snapshot"), { window_id: windowId });
        if (!step.ok) return;
        const read = await step.run();
        return read.isError ? undefined : read.text;
      };

      /** Nothing was sent because the window moved on. Return the current page instead of a bare refusal. */
      const moved = async (reason: string, kind: ReturnType<typeof liveTargetNotice>): Promise<LiveDesktopToolExecOutcome> => {
        const windowId = typeof call.args.window_id === "string" ? call.args.window_id.trim() :
          targetRef?.windowId ?? acted?.windowId ?? (ref ? undefined : captureHints.get(chatId)?.target.windowId);
        const page = kind !== "unfocused" && windowId ? await snapshotOf(windowId).catch(() => undefined) : undefined;
        const next = kind === "unfocused"
          ? "Bring it to the front with desktop_switch_app, then try again."
          : page
            ? "This is what it shows now. Use these refs."
            : "Call desktop_list_windows for the current windows and tabs. Use desktop_snapshot only if needed for fresh refs.";
        return {
          ok: false, isError: true, targetChanged: true, mutated, issue: "changed", tabAttempt,
          summary: "The window changed first",
          output: `${reason} ${next}${page ? `\n\n${page}` : ""}`,
        };
      };

      const stateOf = async (windowId: string | undefined, settleMs: number): Promise<LiveActionState | null> => {
        if (!windowId) return null;
        if (settleMs > 0) await sleepAbortable(settleMs, execCtx.signal);
        if (!current()) return null;
        return opts.sessions.liveActionState(chatId, windowId, execCtx.signal);
      };
      const settleMs = captureDeps.postActionSettleMs ?? ACTION_SETTLE_MS;

      /** Add what the window shows now. The action already ran, so failing to read it must not look like a failed action. */
      const withState = async (text: string): Promise<string> => {
        if (!STATE_TOOLS.has(call.name) || call.args.action === "hover") return `${text} ${VERIFY_HINT}`;
        const typed = call.name === "desktop_type" || call.name === "desktop_fill_fields";
        const started = performance.now();
        const state = await stateOf(acted?.windowId, typed ? 0 : settleMs).catch(() => null);
        recordDesktopStepTiming({ tool: call.name, outcome: "ok", durations: { liveResultMs: performance.now() - started } });
        return state ? `${text}\n${describeLiveActionState(state)} Check the picture for the effect before reporting success.` : `${text} ${VERIFY_HINT}`;
      };

      /** Wait for a clicked tab's page, then return its refs so the next call can use them. */
      const openedTab = async (label: string, before: string | undefined): Promise<string | undefined> => {
        const windowId = acted?.windowId;
        if (!windowId) return;
        const app = acted?.app ?? "";
        for (let step = 0; step < TAB_SETTLE_STEPS; step++) {
          const state = await stateOf(windowId, settleMs * 2 ** step);
          if (!state || sameWindowDocument(state.title, label, app, isBrowserApp(app)) ||
              !sameWindowDocument(state.title, before, app, isBrowserApp(app))) break;
        }
        return snapshotOf(windowId);
      };

      const fillFields = async (): Promise<LiveDesktopToolExecOutcome> => {
        const fields = (liveFillFields(call.args) ?? []).map(({ ref, text }) => ({
          args: { ref, text },
          name: cleanText(opts.sessions.refInfo(chatId, ref)?.label || ref, 60),
          known: Boolean(opts.sessions.refInfo(chatId, ref)),
        }));
        if (fields.some((field) => !field.known)) return moved(EXPIRED_REF, "changed");
        const windows = new Set(fields.map((field) => opts.sessions.refInfo(chatId, field.args.ref)?.windowId));
        if (windows.size !== 1 || !windows.has(String(call.args.window_id).trim())) {
          return { ok: false, isError: true, summary: "Fields refused", output: "Nothing was filled. Every field must belong to the given window_id." };
        }
        // Review every field before filling any, so a refusal never leaves a half-filled form.
        const steps: (() => Promise<ToolOutcome>)[] = [];
        for (const field of fields) {
          const step = reviewStep(spec, field.args);
          if (!step.ok) return { ok: false, isError: true, summary: step.reason, output: `Nothing was filled. "${field.name}": ${step.reason}` };
          steps.push(step.run);
        }
        const list = (items: typeof fields) => items.map((field) => `"${field.name}"`).join(", ");
        for (const [index, field] of fields.entries()) {
          let problem: string;
          try {
            execCtx.signal.throwIfAborted();
            const res = await steps[index]!();
            if (!res.isError) continue;
            problem = res.text;
          } catch (err) {
            if (err instanceof DesktopCommandError && err.code === "LIVE_COMMIT_BLOCKED") {
              const summary = `Filled ${index} of ${fields.length} fields.`;
              return { ok: false, isError: true, issue: "commit", mutated, summary, output: `${summary} ${COMMIT_BLOCKED}` };
            }
            problem = err instanceof Error ? err.message : "The field could not be filled.";
          }
          // An interruption here is reported as a partial result, so fields already filled are never forgotten.
          const filled = fields.slice(0, index);
          const left = fields.slice(index + 1);
          const notice = liveTargetNotice(problem);
          const report = [
            `Stopped at "${field.name}": ${problem}`,
            `Filled: ${filled.length ? list(filled) : "none"}.`,
            notice ? "" : `Check "${field.name}" before trying it again.`,
            left.length ? `Not attempted: ${list(left)}.` : "",
          ].filter(Boolean).join(" ");
          // After an interruption the model receives only the summary, so it names the filled fields too.
          const summary = `Filled ${filled.length} of ${fields.length} fields${filled.length ? `: ${list(filled)}` : ""}.` +
            (notice ? "" : ` Check "${field.name}".`);
          if (notice && !execCtx.signal.aborted) return { ...(await moved(report, notice)), summary };
          return { ok: false, isError: true, mutated, summary, output: report };
        }
        return {
          ok: true, mutated, summary: `Filled ${list(fields)}`,
          output: await withState(`Entered text in ${list(fields)}.`),
        };
      };

      const runTool = async (): Promise<LiveDesktopToolExecOutcome> => {
        if (call.name === "desktop_fill_fields") return fillFields();
        if (ref && !targetRef) return moved(EXPIRED_REF, "changed");
        if (call.name === "desktop_select_cell") {
          const find = tools.find((tool) => tool.name === "desktop_find");
          const windowId = String(toolArgs.window_id);
          const resolved = opts.sessions.resolveTarget(chatId, { windowId }, targetPolicy(currentSettings(ctx)));
          if (!cell || !resolved.ok || !isExcelWindow(resolved.target, windowId)) {
            return { ok: false, isError: true, issue: "invalid", summary: "Cell lookup refused", output: "Choose one A1 address and a listed, selected Excel window." };
          }
          let matchedCell: string | undefined;
          // Excel can expose A1 addresses as names instead of AXIdentifiers. Only
          // a confirmed empty ID search permits another read, never another click.
          for (const key of ["native_id", "name"]) {
            const lookup = reviewStep(find, { window_id: windowId, role: "cell", [key]: cell, exact: true });
            if (!lookup.ok) return { ok: false, isError: true, issue: "invalid", summary: "Cell lookup refused", output: lookup.reason };
            execCtx.signal.throwIfAborted();
            const result = await lookup.run();
            execCtx.signal.throwIfAborted();
            if (result.isError) return { ok: false, isError: true, summary: result.summary, output: result.text };
            const { node, target } = cellLookup;
            if (target && (!isExcelWindow(target, windowId) ||
                !sameWindowDocument(resolved.target.windowTitle, target.windowTitle, target.app, false))) {
              return { ok: false, isError: true, targetChanged: true, issue: "changed", summary: "Excel window changed", output: LIVE_TARGET_NOTICES.changed };
            }
            if (node === null) continue;
            if (node) matchedCell = cellRef(node, cell, key === "name");
            break;
          }
          if (!matchedCell) {
            return {
              ok: false, isError: true, issue: "cellNotFound", summary: "No unique Excel cell found",
              output: "No unique accessible cell was found. Nothing was clicked. Confirm the address and visibility with the user.",
            };
          }
          toolArgs.ref = matchedCell;
          if (call.args.add_to_selection === true) {
            if (cellLookup.node?.states?.includes("selected")) {
              return { ok: true, mutated: false, summary: "Cell already selected", output: "Already selected. No click was needed." };
            }
            toolArgs.modifiers = [detectHostPlatform() === "win32" ? "ctrl" : "cmd"];
          }
        }
        const step = reviewStep(spec, toolArgs);
        if (!step.ok) return { ok: false, output: step.reason, summary: step.reason, isError: true,
          issue: step.reason === LIVE_PROTECTED_BROWSER ? "protected" : "invalid", tabAttempt };

        execCtx.signal.throwIfAborted();
        const res = await step.run();
        if (clicked?.tabLabel && mutated && !res.isError) {
          const page = await openedTab(clicked.tabLabel, clicked.windowTitle).catch(() => undefined);
          return {
            ok: true,
            mutated,
            tabSwitch: clicked.tabLabel,
            summary: "Clicked a browser tab",
            output: page
              ? `Tab click dispatched. Previous refs expired. Check that this is the intended page, then use these refs.\n\n${page}`
              : "Tab click dispatched. Take a fresh desktop_snapshot of this window to verify the destination. Previous refs expired. Use fresh destination field refs.",
          };
        }
        return {
          ok: !res.isError,
          issue: batchIssue,
          output: mutated && !res.isError ? await withState(res.text) : res.text,
          summary: res.summary,
          mutated,
          isError: res.isError,
        };
      };

      try {
        return await runTool();
      } catch (err) {
        if (err instanceof DesktopCommandError && err.code === "LIVE_CONTROL_UNVERIFIED") {
          const summary = "Live could not verify the control";
          return { ok: false, isError: true, issue: "unverifiedControl", mutated, summary, output: `${summary}. This click was not sent. Do not retry.` };
        }
        if (err instanceof DesktopCommandError && err.code === "LIVE_COMMIT_BLOCKED") {
          const summary = mutated ? "Earlier input was sent. The next step is blocked" : "Desktop action blocked";
          return { ok: false, isError: true, issue: "commit", tabAttempt, mutated, summary, output: `${summary}. ${COMMIT_BLOCKED}` };
        }
        const notice = err instanceof Error && !execCtx.signal.aborted ? liveTargetNotice(err.message) : undefined;
        if (notice) return moved(LIVE_TARGET_NOTICES[notice], notice);
        if (!mutated && !execCtx.signal.aborted && err instanceof DesktopCommandError) {
          if (err.code === "STALE_REF" || err.code === "SNAPSHOT_NOT_FOUND" || err.code === "ELEMENT_NOT_FOUND") return moved(EXPIRED_REF, "changed");
          const issue = liveCommandIssue(err.code, currentSettings(ctx).allowPhysicalInput);
          if (issue || tabAttempt) {
            return { ok: false, isError: true, issue: issue ?? "failed", tabAttempt, mutated: false,
              summary: tabAttempt ? "Tab switch could not be confirmed" : "Desktop action failed",
              output: issue ? err.message : "Could not confirm the tab switch. Check desktop_list_windows before trying again." };
          }
        }
        if (!mutated) throw err;
        // Input already reached the app. Report that, so it is never repeated as if it had not.
        return {
          ok: false, isError: true, mutated, summary: "Action sent, result unknown",
          output: `${err instanceof Error ? err.message : "Desktop action failed."} The action was already sent. Check the window before repeating it.`,
        };
      }
    },
  };
}
