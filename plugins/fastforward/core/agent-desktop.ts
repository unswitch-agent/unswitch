import { beginDesktopScope, captureWinLiveWindow, readLiveActionState, runDesktopBatch, type WinLiveWindowCapture } from "./agent-desktop-cli.ts";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { MAX_DESKTOP_BATCH_ACTIONS, type DesktopBatchAction, type DesktopBatchResult } from "../../../server/broker/desktop-batch.ts";
import { parseCommitGateChallenge, type CommitGateChallenge } from "../../../server/broker/desktop-commit-gate.ts";
import { liveWindowAllowed, validateLiveWindowIds } from "../../../server/broker/gemini-live-protocol.ts";
import type { DesktopModelConsent } from "../../../server/connectors/health-consent.ts";
import { recordDesktopStepTiming } from "../../../server/desktop/telemetry.ts";
import { brandCopy, ownPorts } from "../../../shared/brand.ts";
import { detectHostPlatform } from "../../../shared/host-platform.ts";
import {
  appDisplayName,
  cleanText,
  isBlockedAppName,
  isBlockedBundleId,
  isBrowserApp,
  isUnswitchWindowTitle,
  normalizeAppName,
  scrubCardNumbers,
  SELF_TAB_WINDOW_TITLE,
} from "../../../server/desktop/guardrails.ts";
import { type ADNode, type ADResult, locateAgentDesktop, runADCommand, eraseDesktopState } from "./agent-desktop-cli.ts";
import {
  appBrandName,
  blockedReason,
  bundleIdsByPid,
  confirmResultTarget,
  type DesktopTarget,
  isUsableWindow,
  type ListedWindow,
  LIST_WINDOWS_FIRST,
  OWN_WINDOW_REASON,
  parseWindowBounds,
  parseWindowList,
  type RefMetadata,
  renderSnapshotTree,
  type TargetPolicy,
  type TargetResolution,
  type UsableWindow,
} from "../../../server/desktop/agent-desktop-parse.ts";
import type { LiveActionState } from "../../../server/desktop/live-action-state.ts";
import { sameWindowDocument } from "../../../server/desktop/window-title.ts";
export {
  type ADNode,
  type ADResult,
  type AgentDesktopCheck,
  type WindowBounds,
  scrubbedAgentDesktopEnv,
  locateAgentDesktop,
  parseADResult,
  runADCommand,
  checkAgentDesktop,
} from "./agent-desktop-cli.ts";
export {
  renderSnapshotTree,
  type RefMetadata,
  type DesktopTarget,
  type ListedWindow,
  type UsableWindow,
  type TargetPolicy,
  type TargetResolution,
  bundleIdsByPid,
  parseWindowList,
  isBrowserTabRole,
  isUsableWindow,
  confirmResultTarget,
} from "../../../server/desktop/agent-desktop-parse.ts";

// Preserve the helper's failure code for Live. A policy refusal alone does not
// establish that an OS permission is missing or that no input was sent.
export class DesktopCommandError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

export const LIVE_PROTECTED_BROWSER =
  "The Unswitch tab is protected. To switch tabs, use desktop_list_windows and desktop_click with another tab's full ref. Do not use keyboard shortcuts.";

/** Only Windows Live has the separate selected-window checks for a browser hosting Unswitch. */
const keysStayInWindow = (live: boolean) => live && detectHostPlatform() === "win32";

// Typed session-isolated wrapper around Vercel's cross-platform `agent-desktop` CLI (v1.2+ / envelope v2.6).
// Handles binary discovery, permissions self-check, per-chat session lifecycle with visual cursor overlay,
// --stdin text delivery, ADParser envelope/disposition decoding, qualified ref_id (@<snap>:eN) indexing,
// harness-verified window targeting, per-chat read consent, and guarded global --headed physical fallback.

function ownAppReason(app: string, hasOtherWindow = true): string {
  const name = cleanText(app, 60);
  if (!hasOtherWindow) {
    return `${name}’s open window is currently showing ${appBrandName()} itself, which Computer Use cannot inspect or operate. Ask the user to move the target tabs into a separate ${name} window (or open ${appBrandName()} in another browser), then call desktop_list_windows and pass that window’s window_id.`;
  }
  return `${name} currently has a window showing ${appBrandName()} itself, so it cannot be targeted by app name. Choose a specific other window: call desktop_list_windows and pass its window_id.`;
}

const CURSOR_ACCENT = "#4299FF";
const CURSOR_IDLE_LABEL = `${appBrandName()} · Operating`;
/**
 * agent-desktop fades its macOS cursor overlay after 6s with no instruction.
 * Refresh at 3.5s (safely within the 6s window) only when idle or before slow observations so the
 * second cursor stays continuously visible without spawning redundant overlays between burst actions.
 */
const DEFAULT_CURSOR_KEEPALIVE_MS = 3_500;

export interface DesktopSessionState {
  active: boolean;
  label: string;
  sessionCount: number;
}

export interface DesktopSessionManagerOptions {
  /** A Live manager cannot start ordinary work even after a Live grant is revoked. */
  liveOnly?: boolean;
  keepaliveMs?: number;
  runCommand?: typeof runADCommand;
  runBatch?: typeof runDesktopBatch;
  locateBinary?: typeof locateAgentDesktop;
  onStateChange?: (state: DesktopSessionState) => void;
  /** True when the broker's DesktopAuthority performs atomic target re-verification inside `prepare()` (default when using `runADCommand`, `F22`). */
  brokerVerifiesTargets?: boolean;
  /** Suppresses `agent-desktop cursor-overlay` 3.5s keepalive spawns when the native macOS overlay / fast executor is active. */
  suppressCursorKeepalive?: boolean;
}

/** Ceiling on desktop actions in one chat turn (reset by endRun, not by ending the desktop session). */
export const MAX_DESKTOP_STEPS_PER_TURN = 120;
/** Raised per-turn desktop action ceiling when Full Control consent is active for this chat. */
export const MAX_FULL_CONTROL_STEPS_PER_TURN = 200;
export const WINDOW_NOT_FOCUSED_ERROR = "The selected window does not have keyboard focus.";
const MAX_CONSENT_CHATS = 200;
const MAX_APP_NAME_CHARS = 80;
const SESSION_LIFETIME_MS = 9 * 60_000;
type QuietInventoryOptions = { chatId?: string | null; signal?: AbortSignal; policy: TargetPolicy };
type RunningApp = { app: string; bundleId?: string };

interface DesktopSessionEntry {
  scope: string;
  binary: string;
  sessionId?: string;
  /** The last app/window the harness itself inspected or focused for this chat. */
  last?: DesktopTarget;
  /** Windows the harness saw in a `list-windows` result for this chat (blocked and Unswitch windows excluded). */
  windows: Map<string, DesktopTarget>;
  /** Last observed focus flags keyed by window_id from `list-windows` / `verifyTarget`. */
  windowFocus?: Map<string, boolean>;
  /** True after `listWindows(..., { record: true })` has populated `windows` at least once in this chat. */
  listedWindows?: boolean;
  /** Apps (normalized names) that had an Unswitch-titled window in that listing. */
  selfApps: Set<string>;
  /** Browser siblings may be invisible to window inventory once another tab is active. */
  protectedBrowserApps: Set<string>;
  selfTitles: string[];
  inflight: Set<Promise<unknown>>;
  refs: Map<string, RefMetadata>;
  pauseDepth: number;
  currentLabel: string;
  expires: number;
  lastCursorTouchAt: number;
  ended: boolean;
  keepaliveTimer?: ReturnType<typeof setTimeout>;
  keepaliveAbort?: AbortController;
  keepaliveInFlight?: Promise<void>;
  keepaliveFailures?: number;
  cursorOverlayUnavailable?: boolean;
}

export interface DesktopReadConsentRecord {
  id: string;
  label: string;
  appKey: string;
  bundleId?: string;
}

/** Per-chat isolated agent-desktop session with persistent cursor overlay, live status hooks, ref tracking, harness-verified window targeting, and cleanup. */
export class DesktopSessionManager {
  private sessions = new Map<string, DesktopSessionEntry>();
  private starting = new Map<string, Promise<{ binary: string; sessionId?: string }>>();
  /** Before the first tool, Live holds the same broker scope without a cursor or an active CLI session. */
  private quietLiveScopes = new Map<string, { scope: string; expires: number }>();
  private quietInventory = new Map<string, Promise<unknown>>();
  /** Desktop actions taken in the current turn of each chat. Survives end(); cleared by endRun(). */
  private turnSteps = new Map<string, number>();
  /** Structured per-app read consents per chat (single atomic record per app+bundleId). Survives end(). */
  private readConsent = new Map<string, DesktopReadConsentRecord[]>();
  /** Per-chat, per-app session auto-approve grants for `ask-every` mutating desktop actions. Survives end() until revoked or chat ends. */
  private sessionActionConsent = new Map<string, DesktopReadConsentRecord[]>();
  /** Per-chat Full Control upfront consent (also survives end() until chat/toggle reset). */
  private fullControlConsent = new Map<string, DesktopModelConsent>();
  /** Per-chat Live Desktop selected-app consent granted via the dedicated Live Desktop consent modal. */
  private liveDesktopConsent = new Map<string, { sessionId: string; apps: Set<string>; windows?: readonly string[] }>();
  private readonly liveOnly: boolean;
  private readonly keepaliveMs: number;
  private readonly execCommand: typeof runADCommand;
  private readonly execBatch: typeof runDesktopBatch;
  private readonly findBinary: typeof locateAgentDesktop;
  private readonly onStateChange?: (state: DesktopSessionState) => void;
  private readonly brokerVerifiesTargets: boolean;
  private cursorKeepaliveSuppressed: boolean;
  private lastEmittedState: { active: boolean; label: string } = { active: false, label: "" };

  constructor(opts: DesktopSessionManagerOptions = {}) {
    this.liveOnly = opts.liveOnly === true;
    this.keepaliveMs = opts.keepaliveMs ?? DEFAULT_CURSOR_KEEPALIVE_MS;
    this.execCommand = opts.runCommand ?? runADCommand;
    this.execBatch = opts.runBatch ?? runDesktopBatch;
    this.findBinary = opts.locateBinary ?? locateAgentDesktop;
    this.onStateChange = opts.onStateChange;
    this.brokerVerifiesTargets = opts.brokerVerifiesTargets ?? (this.execCommand === runADCommand);
    this.cursorKeepaliveSuppressed = opts.suppressCursorKeepalive === true;
  }

  /** Disables or re-enables `agent-desktop cursor-overlay` periodic keepalive spawns (e.g. while macOS native overlay / fast executor is active). */
  setCursorKeepaliveSuppressed(suppressed: boolean): void {
    this.cursorKeepaliveSuppressed = suppressed;
    if (suppressed) {
      for (const entry of this.sessions.values()) {
        this.pauseKeepalive(entry);
      }
    }
  }

  get activeState(): DesktopSessionState {
    const activeEntries = [...this.sessions.values()].filter((e) => !e.ended);
    if (!activeEntries.length) {
      return { active: false, label: "", sessionCount: 0 };
    }
    const latest = activeEntries[activeEntries.length - 1];
    return { active: true, label: latest.currentLabel || CURSOR_IDLE_LABEL, sessionCount: activeEntries.length };
  }

  /** Chat IDs with an active or starting Computer Use session (for scoping hardware Escape abort). */
  activeChatIds(): string[] {
    const active = [...this.sessions.entries()].filter(([, e]) => !e.ended).map(([chatId]) => chatId);
    return [...new Set([...active, ...this.starting.keys()])];
  }

  /** Lists all active per-chat desktop read consents so Connections can inspect and revoke them. */
  listReadConsents(): { chatId: string; targets: { id: string; label: string }[] }[] {
    return [...this.readConsent.entries()]
      .filter(([, list]) => list.length > 0)
      .map(([chatId, list]) => ({
        chatId,
        targets: [...list]
          .sort((a, b) => a.label.localeCompare(b.label))
          .map(({ id, label }) => ({ id, label })),
      }));
  }

  /** Revokes one app record (both app name & bundle ID atomically) or all desktop read consents for a chat. */
  revokeReadConsent(chatId: string, target?: string): boolean {
    const list = this.readConsent.get(chatId);
    if (!list?.length) {
      if (!target) this.forgetSessionActionConsent(chatId);
      return false;
    }
    if (!target) {
      this.readConsent.delete(chatId);
      this.forgetSessionActionConsent(chatId);
      return true;
    }
    const needle = target.trim().toLowerCase();
    const matchesTarget = (rec: DesktopReadConsentRecord) =>
      rec.id === needle ||
      rec.appKey === needle ||
      `app:${rec.appKey}` === needle ||
      Boolean(rec.bundleId && (rec.bundleId === needle || `bundle:${rec.bundleId}` === needle));
    const next = list.filter((rec) => !matchesTarget(rec));
    if (next.length === list.length) return false;
    if (next.length === 0) this.readConsent.delete(chatId);
    else this.readConsent.set(chatId, next);
    const actionList = this.sessionActionConsent.get(chatId);
    if (actionList?.length) {
      const nextActions = actionList.filter((rec) => !matchesTarget(rec));
      if (nextActions.length === 0) this.sessionActionConsent.delete(chatId);
      else this.sessionActionConsent.set(chatId, nextActions);
    }
    return true;
  }

  private emitState(): void {
    const next = this.activeState;
    if (this.lastEmittedState.active === next.active && this.lastEmittedState.label === next.label) return;
    this.lastEmittedState = { active: next.active, label: next.label };
    this.onStateChange?.(next);
  }

  private formatLabel(activity?: string): string {
    const trimmed = activity ? cleanText(activity, 42) : "";
    if (!trimmed) return CURSOR_IDLE_LABEL;
    const name = appBrandName();
    return trimmed.toLowerCase().startsWith(name.toLowerCase()) ? trimmed : `${name} · ${trimmed}`;
  }

  /** Updates the live operation label shown on the visual cue and cursor overlay for an active session. */
  setActivity(chatId: string, activity?: string): void {
    const entry = this.sessions.get(chatId);
    if (!entry || entry.ended) return;
    entry.currentLabel = this.formatLabel(activity);
    this.emitState();
  }

  private pauseKeepalive(entry: DesktopSessionEntry): void {
    if (entry.keepaliveTimer) {
      clearTimeout(entry.keepaliveTimer);
      entry.keepaliveTimer = undefined;
    }
    if (entry.keepaliveAbort) {
      entry.keepaliveAbort.abort();
      entry.keepaliveAbort = undefined;
    }
  }

  private scheduleKeepalive(entry: DesktopSessionEntry): void {
    if (entry.ended || !entry.sessionId || entry.pauseDepth > 0 || entry.cursorOverlayUnavailable || this.cursorKeepaliveSuppressed || this.keepaliveMs <= 0) return;
    if (entry.keepaliveTimer) {
      clearTimeout(entry.keepaliveTimer);
      entry.keepaliveTimer = undefined;
    }
    const failures = entry.keepaliveFailures ?? 0;
    const interval = failures > 0 ? Math.min(30_000, this.keepaliveMs * 2 ** Math.min(failures, 4)) : this.keepaliveMs;
    const elapsed = entry.lastCursorTouchAt > 0 ? Date.now() - entry.lastCursorTouchAt : interval;
    const delay = failures > 0 ? interval : Math.max(0, interval - elapsed);
    const timer = setTimeout(() => {
      entry.keepaliveTimer = undefined;
      if (entry.ended || !entry.sessionId || entry.pauseDepth > 0 || entry.cursorOverlayUnavailable) return;
      const abort = new AbortController();
      entry.keepaliveAbort = abort;
      const label = entry.currentLabel || CURSOR_IDLE_LABEL;
      const task = this.execCommand(
        entry.binary,
        ["cursor-overlay", "enable", "--label", label, "--accent", CURSOR_ACCENT],
        { scope: entry.scope, sessionId: entry.sessionId, timeoutMs: 2_500, signal: abort.signal },
      )
        .then((res) => {
          entry.lastCursorTouchAt = Date.now();
          if (res?.data?.rendered === false) {
            entry.cursorOverlayUnavailable = true;
          } else if (res?.ok) {
            entry.keepaliveFailures = 0;
          } else if (!abort.signal.aborted) {
            entry.keepaliveFailures = (entry.keepaliveFailures ?? 0) + 1;
          }
        })
        .catch(() => {
          entry.lastCursorTouchAt = Date.now();
          if (!abort.signal.aborted) {
            entry.keepaliveFailures = (entry.keepaliveFailures ?? 0) + 1;
          }
        })
        .finally(() => {
          if (entry.keepaliveAbort === abort) entry.keepaliveAbort = undefined;
          if (entry.keepaliveInFlight === task) entry.keepaliveInFlight = undefined;
          if (!entry.ended && entry.pauseDepth === 0 && !entry.cursorOverlayUnavailable) this.scheduleKeepalive(entry);
        }) as Promise<void>;
      entry.keepaliveInFlight = task;
    }, delay);
    timer.unref();
    entry.keepaliveTimer = timer;
  }

  private async withCommand<T>(
    chatId: string,
    fn: (entry: DesktopSessionEntry) => Promise<T>,
    opts: { activityLabel?: string; refreshAfter?: boolean; refreshBeforeIfStale?: boolean; quiet?: boolean } = {},
  ): Promise<T> {
    // The broker admits one operation per scope. A concurrent frame lookup must
    // finish before the next foreground action can safely use the same scope.
    const inventory = !opts.quiet && this.quietInventory.get(chatId);
    if (inventory) await inventory.catch(() => undefined);
    await this.ensure(chatId, { activityLabel: opts.activityLabel });
    // A frame lookup may have started while ensure() resolved an existing session.
    const concurrent = !opts.quiet && this.quietInventory.get(chatId);
    if (concurrent) await concurrent.catch(() => undefined);
    const entry = this.sessions.get(chatId);
    if (!entry || entry.ended) throw new Error("Desktop session was closed.");
    // The broker keeps a Live scope alive while its session is in use. Match that here, because
    // starting over would drop every window and element ref in the middle of a task.
    if (this.hasLiveDesktopConsent(chatId)) entry.expires = Date.now() + SESSION_LIFETIME_MS;
    const prevLabel = entry.currentLabel;
    if (opts.activityLabel) {
      entry.currentLabel = this.formatLabel(opts.activityLabel);
      this.emitState();
    }
    // Pause and drain keepalive around every desktop command so cursor refreshes never collide
    // with the broker's one-operation-per-scope lock (`F21`).
    entry.pauseDepth++;
    this.pauseKeepalive(entry);
    if (entry.keepaliveInFlight) {
      await entry.keepaliveInFlight.catch(() => undefined);
    }
    if (entry.ended) {
      entry.pauseDepth = Math.max(0, entry.pauseDepth - 1);
      throw new Error("Desktop session was closed.");
    }
    const staleThresholdMs = Math.max(10, Math.floor(this.keepaliveMs * 0.7));
    if (
      opts.refreshBeforeIfStale &&
      entry.sessionId &&
      !entry.cursorOverlayUnavailable &&
      !this.cursorKeepaliveSuppressed &&
      this.keepaliveMs > 0 &&
      Date.now() - entry.lastCursorTouchAt >= staleThresholdMs
    ) {
      const label = entry.currentLabel || CURSOR_IDLE_LABEL;
      const touch = await this.execCommand(
        entry.binary,
        ["cursor-overlay", "enable", "--label", cleanText(label, 48), "--accent", CURSOR_ACCENT],
        { scope: entry.scope, sessionId: entry.sessionId, timeoutMs: 2_500 },
      ).catch(() => null);
      if (touch?.data?.rendered === false) entry.cursorOverlayUnavailable = true;
      else if (touch?.ok) entry.lastCursorTouchAt = Date.now();
      if (entry.ended) {
        entry.pauseDepth = Math.max(0, entry.pauseDepth - 1);
        throw new Error("Desktop session was closed.");
      }
    }
    const pending = fn(entry);
    (entry.inflight ??= new Set()).add(pending);
    try {
      return await pending;
    } finally {
      entry.inflight.delete(pending);
      if (opts.activityLabel && !entry.ended) {
        entry.currentLabel = prevLabel || CURSOR_IDLE_LABEL;
        this.emitState();
      }
      if (opts.refreshAfter && !entry.ended) {
        entry.lastCursorTouchAt = 0;
      }
      entry.pauseDepth = Math.max(0, entry.pauseDepth - 1);
      if (entry.pauseDepth === 0 && !entry.ended) this.scheduleKeepalive(entry);
    }
  }

  async ensure(
    chatId: string,
    opts: { activityLabel?: string } = {},
  ): Promise<{ binary: string; sessionId?: string }> {
    const liveSessionId = this.liveDesktopConsent.get(chatId)?.sessionId;
    if (this.liveOnly && !liveSessionId) throw new Error("Live Desktop is no longer active.");
    let existing = this.sessions.get(chatId);
    if (existing && existing.expires <= Date.now()) {
      await this.end(chatId);
      existing = undefined;
    }
    if (this.liveDesktopConsent.get(chatId)?.sessionId !== liveSessionId) throw new Error("Desktop scope expired.");
    if (existing?.ended) throw new Error("Desktop session is closing.");
    if (existing) {
      return { binary: existing.binary, sessionId: existing.sessionId };
    }
    const pending = this.starting.get(chatId);
    if (pending) return pending;

    const task = (async () => {
      const binary = this.findBinary();
      if (!binary) {
        throw new Error("agent-desktop CLI is not installed on this computer. Install it first, then try again.");
      }

      const initialLabel = this.formatLabel(opts.activityLabel);
      const quiet = this.quietLiveScopes.get(chatId);
      this.quietLiveScopes.delete(chatId);
      const reuse = quiet && quiet.expires > Date.now() && this.hasLiveDesktopConsent(chatId);
      if (quiet && !reuse) await eraseDesktopState({ scope: quiet.scope });
      const scope = reuse ? quiet.scope : await beginDesktopScope(chatId, undefined, false, liveSessionId);
      const started = await this.execCommand(binary, ["session", "start", "--name", "Unswitch", "--cursor"], {
        scope, timeoutMs: 8_000,
      }).catch(() => null);
      const sessionId =
        typeof started?.data?.session_id === "string"
          ? started.data.session_id
          : typeof started?.data?.id === "string"
            ? started.data.id
            : undefined;
      let cursorOverlayUnavailable = started?.data?.rendered === false;

      if (sessionId && !cursorOverlayUnavailable && !this.cursorKeepaliveSuppressed) {
        const enabledOverlay = await this.execCommand(
          binary,
          ["cursor-overlay", "enable", "--label", initialLabel, "--accent", CURSOR_ACCENT],
          { scope, sessionId, timeoutMs: 4_000 },
        ).catch(() => null);
        if (enabledOverlay?.data?.rendered === false) {
          cursorOverlayUnavailable = true;
        }
      }

      const entry: DesktopSessionEntry = {
        scope,
        binary,
        sessionId,
        windows: new Map(),
        selfApps: new Set(),
        protectedBrowserApps: new Set(),
        selfTitles: [],
        inflight: new Set(),
        refs: new Map(),
        pauseDepth: 0,
        currentLabel: initialLabel,
        expires: reuse ? quiet.expires : Date.now() + SESSION_LIFETIME_MS,
        lastCursorTouchAt: Date.now(),
        ended: false,
        cursorOverlayUnavailable,
      };
      this.sessions.set(chatId, entry);
      this.emitState();
      this.scheduleKeepalive(entry);
      return { binary, sessionId };
    })().finally(() => {
      this.starting.delete(chatId);
    });

    this.starting.set(chatId, task);
    return task;
  }

  /** Runs a non-act agent-desktop command within the chat session, pausing cursor keepalive for the command's duration. */
  async run(
    chatId: string,
    args: string[],
    opts: { timeoutMs?: number; signal?: AbortSignal; activityLabel?: string } = {},
  ): Promise<ADResult> {
    const isScreenshot = args[0] === "screenshot";
    return this.withCommand(
      chatId,
      (entry) =>
        this.execCommand(entry.binary, args, {
          scope: entry.scope, sessionId: entry.sessionId,
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
        }),
      {
        activityLabel: opts.activityLabel,
        refreshAfter: isScreenshot,
        refreshBeforeIfStale: !isScreenshot,
      },
    );
  }

  refInfo(chatId: string, ref: string): RefMetadata | undefined {
    return this.sessions.get(chatId)?.refs.get(ref);
  }

  setLastTarget(chatId: string, target: DesktopTarget): void {
    const entry = this.sessions.get(chatId);
    if (entry) entry.last = { ...target };
  }

  recordProtectedBrowser(chatId: string, app: string): void {
    this.sessions.get(chatId)?.protectedBrowserApps.add(normalizeAppName(app));
  }

  invalidateBrowserPage(chatId: string, target: DesktopTarget, dispatched: boolean): void {
    const entry = this.sessions.get(chatId);
    const windowId = target.windowId;
    if (!entry || !windowId) return;
    // A tab change reuses the OS window. Its previous page, title and all its
    // element refs are stale until the destination has been inspected.
    for (const [ref, meta] of entry.refs) {
      if (meta.windowId === windowId) entry.refs.delete(ref);
    }
    // Ambiguous delivery also invalidates refs, but cannot clear a protected window flag.
    if (!dispatched) return;
    const win = entry.windows.get(windowId);
    const next = { app: target.app, bundleId: target.bundleId, windowId, bounds: target.bounds ?? win?.bounds };
    if (win) entry.windows.set(windowId, next);
    entry.last = next;
  }

  /** Stores element refs together with what the harness established about the window they belong to. */
  recordRefs(
    chatId: string,
    refs: Map<string, Omit<RefMetadata, "app" | "bundleId" | "windowId" | "windowTitle">>,
    target: DesktopTarget,
    tabLabels?: ReadonlyMap<string, string>,
  ): void {
    const entry = this.sessions.get(chatId);
    if (!entry) return;
    const isSelfTab = target.selfTabActive === true || target.windowTitle === SELF_TAB_WINDOW_TITLE;
    const normalized: DesktopTarget = {
      app: target.app,
      bundleId: target.bundleId,
      windowId: target.windowId,
      windowTitle: target.windowTitle,
      ...(target.bounds ? { bounds: target.bounds } : {}),
      ...(isSelfTab ? { selfTabActive: true } : {}),
    };
    entry.last = normalized;
    if (normalized.windowId && entry.windows.has(normalized.windowId)) {
      entry.windows.set(normalized.windowId, normalized);
    }
    for (const [ref, meta] of refs) {
      // Only broker-verified browser chrome or the protected window's synthetic
      // tab strip can be used for tab switching. A page radio button is not a tab.
      const tabLabel = tabLabels?.get(ref) ?? (isSelfTab && meta.role === "tab" ? meta.label : undefined);
      entry.refs.set(ref, {
        ...meta,
        ...(tabLabel ? { tabLabel, readonly: true } : {}),
        app: normalized.app,
        bundleId: normalized.bundleId,
        windowId: normalized.windowId,
        windowTitle: normalized.windowTitle,
        ...(isSelfTab ? { selfTabActive: true } : {}),
      });
    }
  }

  // ---------- Read consent (per chat, per app) ----------

  /** True when the user allowed this chat to read the app, matched by its name or (when known) its bundle ID. */
  hasReadConsent(chatId: string, app: string | undefined, bundleId?: string): boolean {
    const list = this.readConsent.get(chatId);
    if (!list?.length) return false;
    const key = normalizeAppName(app);
    const bundle = bundleId?.trim().toLowerCase();
    return list.some((rec) => (Boolean(key) && rec.appKey === key) || (Boolean(bundle) && rec.bundleId === bundle));
  }

  grantReadConsent(chatId: string, app: string, bundleId?: string): void {
    const key = normalizeAppName(app);
    if (!key) return;
    const bundle = bundleId?.trim().toLowerCase() || undefined;
    const label = cleanText(app, 60) || app.trim();
    let list = this.readConsent.get(chatId);
    if (!list) {
      if (this.readConsent.size >= MAX_CONSENT_CHATS) {
        const oldest = this.readConsent.keys().next().value;
        if (oldest !== undefined) this.readConsent.delete(oldest);
      }
      list = [];
      this.readConsent.set(chatId, list);
    }
    const existing = list.find((rec) => rec.appKey === key || (bundle !== undefined && rec.bundleId === bundle));
    if (existing) {
      if (bundle && !existing.bundleId) existing.bundleId = bundle;
      if (label && existing.label === existing.appKey) existing.label = label;
      return;
    }
    list.push({ id: key, label, appKey: key, ...(bundle ? { bundleId: bundle } : {}) });
  }

  /** Forgets read consent for one chat (for example when it is deleted), or for every chat. */
  forgetReadConsent(chatId?: string): void {
    if (chatId === undefined) this.readConsent.clear();
    else this.readConsent.delete(chatId);
    this.forgetSessionActionConsent(chatId);
    this.forgetFullControlConsent(chatId);
    this.revokeLiveDesktopConsent(chatId);
  }

  hasSessionActionConsent(chatId: string, app: string | undefined, bundleId?: string): boolean {
    const list = this.sessionActionConsent.get(chatId);
    if (!list?.length) return false;
    const key = normalizeAppName(app);
    const bundle = bundleId?.trim().toLowerCase();
    return list.some((rec) => (Boolean(key) && rec.appKey === key) || (Boolean(bundle) && rec.bundleId === bundle));
  }

  grantSessionActionConsent(chatId: string, app: string, bundleId?: string): void {
    const key = normalizeAppName(app);
    if (!key) return;
    const bundle = bundleId?.trim().toLowerCase() || undefined;
    const label = cleanText(app, 60) || app.trim();
    let list = this.sessionActionConsent.get(chatId);
    if (!list) {
      if (this.sessionActionConsent.size >= MAX_CONSENT_CHATS) {
        const oldest = this.sessionActionConsent.keys().next().value;
        if (oldest !== undefined) this.sessionActionConsent.delete(oldest);
      }
      list = [];
      this.sessionActionConsent.set(chatId, list);
    }
    const existing = list.find((rec) => rec.appKey === key || (bundle !== undefined && rec.bundleId === bundle));
    if (existing) {
      if (bundle && !existing.bundleId) existing.bundleId = bundle;
      if (label && existing.label === existing.appKey) existing.label = label;
      return;
    }
    list.push({ id: key, label, appKey: key, ...(bundle ? { bundleId: bundle } : {}) });
  }

  forgetSessionActionConsent(chatId?: string): void {
    if (chatId === undefined) this.sessionActionConsent.clear();
    else this.sessionActionConsent.delete(chatId);
  }

  hasFullControlConsent(chatId: string): boolean {
    return this.fullControlConsent.has(chatId);
  }

  fullControlGrant(chatId: string): DesktopModelConsent | undefined {
    return this.fullControlConsent.get(chatId);
  }

  grantFullControlConsent(chatId: string, destination?: string, escalationDestination?: string): void {
    if (!chatId) return;
    const destinations =
      destination && escalationDestination && escalationDestination !== destination
        ? ([destination, escalationDestination] as const)
        : undefined;
    const existing = this.fullControlConsent.get(chatId);
    const sameDestinations =
      (!existing?.destinations?.length && !destinations?.length) ||
      (Boolean(existing?.destinations && destinations) &&
        existing!.destinations!.length === destinations!.length &&
        existing!.destinations!.every((d, i) => d === destinations![i]));
    if (existing && existing.destination === destination && sameDestinations) return;
    if (!this.fullControlConsent.has(chatId) && this.fullControlConsent.size >= MAX_CONSENT_CHATS) {
      const oldest = this.fullControlConsent.keys().next().value;
      if (oldest !== undefined) this.fullControlConsent.delete(oldest);
    }
    this.fullControlConsent.set(chatId, {
      id: randomUUID(),
      destination,
      ...(destinations ? { destinations } : {}),
    });
  }

  forgetFullControlConsent(chatId?: string): void {
    if (chatId === undefined) this.fullControlConsent.clear();
    else this.fullControlConsent.delete(chatId);
    this.forgetSessionActionConsent(chatId);
    this.revokeLiveDesktopConsent(chatId);
  }

  /** A new spoken instruction in Live is a new turn. */
  resetTurnSteps(chatId: string): void {
    this.turnSteps.delete(chatId);
  }

  /** Title, focus and dialog of one Live window. Null when unknown, so callers never read it as proof. */
  async liveActionState(chatId: string, windowId: string, signal?: AbortSignal): Promise<LiveActionState | null> {
    const entry = this.sessions.get(chatId);
    if (!entry?.scope || entry.ended || !this.brokerVerifiesTargets || !this.liveWindowAllowed(chatId, windowId)) return null;
    return readLiveActionState({ scope: entry.scope, windowId }, signal).catch(() => null);
  }

  /** Windows only: one masked picture under the Live grant this chat already holds. Null without one. */
  async captureLiveWindow(
    chatId: string,
    target: { windowId: string; app: string },
    maxSide: number,
    signal?: AbortSignal,
  ): Promise<WinLiveWindowCapture | null> {
    const entry = this.sessions.get(chatId);
    const scope = entry && !entry.ended ? entry.scope : this.quietLiveScopes.get(chatId)?.scope;
    if (!scope || !this.brokerVerifiesTargets || !this.hasLiveDesktopConsent(chatId, target.app) ||
      !this.liveWindowAllowed(chatId, target.windowId)) return null;
    return captureWinLiveWindow({ scope, ...target, maxSide }, signal);
  }

  async startLiveDesktop(chatId: string, apps: readonly string[], sessionId: string, signal?: AbortSignal, windowIds?: readonly string[]): Promise<void> {
    // Never inherit ordinary refs or a broker scope. A failed start leaves no Live grant.
    this.revokeLiveDesktopConsent(chatId);
    this.resetTurnSteps(chatId);
    await this.end(chatId);
    signal?.throwIfAborted();
    if (!sessionId) throw new Error("Missing Live Desktop session.");
    const windows = validateLiveWindowIds(windowIds);
    if (this.brokerVerifiesTargets) {
      const scope = await beginDesktopScope(chatId, signal, false, sessionId);
      if (signal?.aborted) {
        await eraseDesktopState({ scope });
        signal.throwIfAborted();
      }
      this.quietLiveScopes.set(chatId, { scope, expires: Date.now() + SESSION_LIFETIME_MS });
    }
    this.grantLiveDesktopConsent(chatId, apps, sessionId, windows);
  }

  private grantLiveDesktopConsent(chatId: string, apps: readonly string[], sessionId: string, windows?: readonly string[]): void {
    if (!chatId) return;
    const keys = new Set(apps.map((a) => a.trim().toLowerCase()).filter(Boolean));
    if (keys.size === 0) return;
    if (!this.liveDesktopConsent.has(chatId) && this.liveDesktopConsent.size >= MAX_CONSENT_CHATS) {
      const oldest = this.liveDesktopConsent.keys().next().value;
      if (oldest !== undefined) this.liveDesktopConsent.delete(oldest);
    }
    this.liveDesktopConsent.set(chatId, { sessionId, apps: keys, windows });
  }

  /** Passing no window is permitted only for whole-app sharing. */
  liveWindowAllowed(chatId: string, windowId?: string): boolean {
    const grant = this.liveDesktopConsent.get(chatId);
    return Boolean(grant && liveWindowAllowed(grant.windows, windowId));
  }

  hasLiveDesktopConsent(chatId: string, app?: string): boolean {
    const keys = this.liveDesktopConsent.get(chatId)?.apps;
    if (!keys || keys.size === 0) return false;
    return app === undefined || keys.has(app.trim().toLowerCase());
  }

  revokeLiveDesktopConsent(chatId?: string): void {
    if (chatId === undefined) this.liveDesktopConsent.clear();
    else this.liveDesktopConsent.delete(chatId);
  }

  listFullControlConsents(): { chatId: string; destination?: string; destinations?: readonly string[] }[] {
    return [...this.fullControlConsent.entries()].map(([chatId, grant]) => ({
      chatId,
      destination: grant.destination,
      ...(grant.destinations?.length ? { destinations: grant.destinations } : {}),
    }));
  }

  revokeFullControlConsent(chatId: string): boolean {
    return this.fullControlConsent.delete(chatId);
  }

  // ---------- Window targeting ----------

  /** Keep the picker on one short-lived scope. During Live, transfer the
   * session-bound scope to ensure() when the first visible tool starts. */
  private async withQuietInventory<T>(
    opts: QuietInventoryOptions,
    work: (run: (args: string[]) => Promise<ADResult>) => Promise<T>,
  ): Promise<T> {
    const chatId = opts.chatId;
    if (chatId && this.liveOnly && !this.hasLiveDesktopConsent(chatId)) throw new Error("Live Desktop is no longer active.");
    if (chatId && (this.starting.has(chatId) || this.quietInventory.has(chatId))) {
      throw new Error("Desktop inventory is busy.");
    }
    const execute = async () => {
      const existing = chatId && this.sessions.get(chatId);
      const run = (binary: string, scope?: string, sessionId?: string) => (args: string[]) =>
        this.execCommand(binary, args, {
          scope, sessionId, timeoutMs: args[0] === "list-apps" ? 8_000 : 10_000, signal: opts.signal,
        });
      if (existing && chatId && !existing.ended && existing.expires > Date.now()) {
        if (existing.pauseDepth > 0) throw new Error("Desktop inventory is busy.");
        return this.withCommand(chatId, (entry) => work(run(entry.binary, entry.scope, entry.sessionId)), { quiet: true });
      }
      const binary = this.findBinary();
      if (!binary) throw new Error("agent-desktop CLI is not installed on this computer.");
      if (!this.brokerVerifiesTargets) return work(run(binary));
      const liveSessionId = chatId ? this.liveDesktopConsent.get(chatId)?.sessionId : undefined;
      if (chatId && liveSessionId) {
        let quiet = this.quietLiveScopes.get(chatId);
        if (!quiet || quiet.expires <= Date.now()) {
          // Reacquire a lapsed scope under the current Full control policy.
          const scope = await beginDesktopScope(chatId, opts.signal, false, liveSessionId);
          if (opts.signal?.aborted || this.liveDesktopConsent.get(chatId)?.sessionId !== liveSessionId) {
            await eraseDesktopState({ scope });
            throw new Error("Desktop scope expired.");
          }
          quiet = { scope, expires: 0 };
          this.quietLiveScopes.set(chatId, quiet);
        }
        quiet.expires = Date.now() + SESSION_LIFETIME_MS;
        return work(run(binary, quiet.scope));
      }
      const scope = await beginDesktopScope(chatId || "live-apps", opts.signal);
      try {
        opts.signal?.throwIfAborted();
        return await work(run(binary, scope));
      } finally {
        await eraseDesktopState({ scope }).catch(() => undefined);
      }
    };
    const pending = execute();
    if (!chatId) return pending;
    this.quietInventory.set(chatId, pending);
    try {
      return await pending;
    } finally {
      this.quietInventory.delete(chatId);
    }
  }

  /** Inventory without a cursor overlay, a visible Computer Use cue or a focus change. */
  async listWindowsQuiet(opts: QuietInventoryOptions & {
    target?: { app?: string; windowId?: string };
    includeRunning?: boolean;
  }): Promise<{ usable: UsableWindow[]; running: RunningApp[] }> {
    const cliArgs = ["list-windows"];
    const hintApp = opts.target?.app?.trim();
    const hintWindow = opts.target?.windowId?.trim();
    if (hintApp && !hintApp.startsWith("-") && !isBlockedAppName(hintApp, opts.policy.extraBlocked)) {
      cliArgs.push("--app", hintApp);
    }
    if (hintWindow && !hintWindow.startsWith("-")) cliArgs.push("--window-id", hintWindow);
    return this.withQuietInventory(opts, async (run) => {
      // Both reads use the same broker scope. Keep the running-app result
      // even when the window inventory is unavailable on this Space.
      const res = await run(cliArgs).catch(() => null);
      if (!res?.ok && !opts.includeRunning) throw new Error(res?.error?.message ?? "Could not list open windows.");
      const allowNonMacFallback = detectHostPlatform() !== "darwin";
      let all = res?.ok ? parseWindowList(res.data, opts.policy, undefined, { allowNonMacFallback }) : [];
      const needsOwners = all.some((win) => !win.bundleId);
      const apps = opts.includeRunning || needsOwners ? await run(["list-apps"]).catch(() => null) : null;
      if (needsOwners && apps?.ok && res?.ok) {
        all = parseWindowList(res.data, opts.policy, bundleIdsByPid(apps.data), { allowNonMacFallback });
      }
      const usable = all.filter(isUsableWindow);
      const chatId = opts.chatId;
      return {
        usable: chatId && this.hasLiveDesktopConsent(chatId)
          ? usable.filter(win => this.liveWindowAllowed(chatId, win.id))
          : usable,
        running: this.runningApps(apps, opts.policy),
      };
    });
  }

  async listRunningAppsQuiet(opts: QuietInventoryOptions): Promise<RunningApp[]> {
    return this.withQuietInventory(opts, async (run) => this.runningApps(await run(["list-apps"]), opts.policy)).catch(() => []);
  }

  private runningApps(res: ADResult | null, policy: TargetPolicy): RunningApp[] {
    if (!res?.ok || !res.data || !Array.isArray(res.data.apps)) return [];
    const seen = new Set<string>();
    const out: Array<{ app: string; bundleId?: string }> = [];
    for (const item of res.data.apps as Array<Record<string, unknown>>) {
      if (!item || typeof item !== "object") continue;
      // On macOS, policy === 0 is NSApplicationActivationPolicyRegular (user-facing apps with Dock icons).
      if (typeof item.policy === "number" && item.policy !== 0) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      const bundleId = typeof item.bundle_id === "string" ? item.bundle_id.trim() : undefined;
      if (!name) continue;
      if (isBlockedAppName(name, policy.extraBlocked) || isBlockedBundleId(bundleId, policy.extraBlocked)) continue;
      if (name.toLowerCase().includes("unswitch")) continue;
      const key = normalizeAppName(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ app: name, ...(bundleId ? { bundleId } : {}) });
    }
    return out;
  }

  /**
   * Runs `list-windows` and returns every window plus the ones that may be targeted. With `record`,
   * the usable windows become this chat's record of acceptable window ids; windows of blocked apps
   * and Unswitch's own windows never enter it.
   */
  async listWindows(
    chatId: string,
    opts: {
      policy: TargetPolicy;
      signal?: AbortSignal;
      record?: boolean;
      activityLabel?: string;
      target?: { app?: string; windowId?: string };
      liveSelectedApps?: readonly string[];
    },
  ): Promise<{ all: ListedWindow[]; usable: UsableWindow[]; selfApps: string[] }> {
    const cliArgs = ["list-windows"];
    const hintApp = opts.target?.app?.trim() ?? (opts.liveSelectedApps?.length === 1 ? opts.liveSelectedApps[0] : undefined);
    const hintWindow = opts.target?.windowId?.trim();
    if (hintApp && !hintApp.startsWith("-") && !isBlockedAppName(hintApp, opts.policy.extraBlocked)) {
      cliArgs.push("--app", hintApp);
    }
    if (hintWindow && !hintWindow.startsWith("-")) {
      cliArgs.push("--window-id", hintWindow);
    }
    const started = performance.now();
    const res = await this.run(chatId, cliArgs, {
      timeoutMs: 10_000,
      signal: opts.signal,
      activityLabel: opts.activityLabel,
    });
    recordDesktopStepTiming({
      tool: "desktop_list_windows",
      outcome: res.ok ? "ok" : "error",
      durations: {
        inventoryMs: res.timings?.inventoryMs ?? performance.now() - started,
        brokerPrepareMs: res.timings?.prepareMs,
        totalMs: performance.now() - started,
      },
    });
    if (!res.ok) throw new DesktopCommandError(res.error?.message ?? "Could not list open windows.", res.errorCode);
    const allowNonMacFallback = detectHostPlatform() !== "darwin";
    let all = parseWindowList(res.data, opts.policy, undefined, { allowNonMacFallback });
    if (all.some(w => !w.bundleId)) {
      const inventory = await this.run(chatId, ["list-apps"], { timeoutMs: 10_000, signal: opts.signal });
      all = parseWindowList(res.data, opts.policy, bundleIdsByPid(inventory.data), { allowNonMacFallback });
    }
    // The CLI hint is only an optimization. Scope the records and the model-visible
    // results independently, including protected browser hints returned by the broker.
    const selected = opts.liveSelectedApps && new Set(opts.liveSelectedApps.map((app) => app.trim().toLowerCase()));
    const inScope = (app: string) => !selected || (selected.has(app.trim().toLowerCase()) && this.hasLiveDesktopConsent(chatId, app));
    if (selected) all = all.filter((win) => win.app && inScope(win.app) && this.liveWindowAllowed(chatId, win.id));
    const usable = all.filter(isUsableWindow);
    const brokerSelfApps = Array.isArray((res.data as { self_apps?: unknown } | undefined)?.self_apps)
      ? ((res.data as { self_apps: unknown[] }).self_apps).filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      : [];
    const selfApps = [...new Set([...all.filter((w) => w.self && w.app).map((w) => w.app!), ...brokerSelfApps.filter(inScope)])];
    if (opts.record) {
      const entry = this.sessions.get(chatId);
      if (entry && !entry.ended) {
        entry.listedWindows = true;
        entry.windows = new Map();
        entry.windowFocus = new Map();
        for (const w of usable) {
          if (w.id) {
            if (w.selfTabActive) entry.protectedBrowserApps.add(normalizeAppName(w.app));
            entry.windows.set(w.id, {
              app: w.app,
              bundleId: w.bundleId,
              windowId: w.id,
              windowTitle: w.title,
              ...(w.selfTabActive ? { selfTabActive: true } : {}),
              ...(w.bounds ? { bounds: w.bounds } : {}),
            });
            entry.windowFocus.set(w.id, w.focused);
          }
        }
        entry.selfTitles = all.filter(w => w.self && w.title).map(w => w.title!.normalize("NFKC").toLowerCase());
        entry.selfApps = new Set(selfApps.map((app) => normalizeAppName(app)));
        if (selected) {
          // A manual browser tab change also leaves the OS window id intact.
          for (const [ref, meta] of entry.refs) {
            if (!meta.windowId || !isBrowserApp(meta.app, meta.bundleId)) continue;
            const current = entry.windows.get(meta.windowId);
            if (!current || current.bundleId !== meta.bundleId || !sameWindowDocument(current.windowTitle, meta.windowTitle, meta.app ?? "", true)) entry.refs.delete(ref);
          }
          if (entry.last?.windowId && isBrowserApp(entry.last.app, entry.last.bundleId)) {
            const current = entry.windows.get(entry.last.windowId);
            if (current?.bundleId !== entry.last.bundleId || !sameWindowDocument(current?.windowTitle, entry.last.windowTitle, entry.last.app, true)) entry.last = undefined;
          }
        }
        for (const w of usable) {
          if (!w.id || !w.safeTabs?.length) continue;
          for (const [existingRef, meta] of entry.refs) {
            if (existingRef.startsWith("@t") && meta.tabLabel && meta.windowId === w.id) {
              entry.refs.delete(existingRef);
            }
          }
          for (const tab of w.safeTabs) {
            if (entry.refs.size >= 4096) break;
            entry.refs.set(tab.refId, {
              role: "tab",
              label: tab.name,
              secure: false,
              disabled: false,
              readonly: true,
              tabLabel: tab.name,
              app: w.app,
              bundleId: w.bundleId,
              windowId: w.id,
              windowTitle: w.title,
              ...(w.selfTabActive ? { selfTabActive: true } : {}),
            });
          }
        }
      }
    }
    return { all, usable, selfApps };
  }

  /** Returns true when `windowId` was exclusively focused in the most recent window inventory for `chatId`. */
  isWindowFocused(chatId: string, windowId: string): boolean {
    const focusMap = this.sessions.get(chatId)?.windowFocus;
    if (!focusMap || focusMap.get(windowId) !== true) return false;
    let focusedCount = 0;
    for (const v of focusMap.values()) if (v) focusedCount++;
    return focusedCount === 1;
  }

  containsProtectedTitle(chatId: string, query: string): boolean {
    const needle = query.normalize("NFKC").trim().toLowerCase();
    return !!needle && Boolean(this.sessions.get(chatId)?.selfTitles?.some(title => title.includes(needle)));
  }

  /**
   * Works out which app/window a tool call is aimed at, from the harness's own records only.
   * Synchronous, so review() can use it. A model-supplied window_id counts only when this chat's
   * `list-windows` record has it; an element ref decides its own window; `app` and `window_id`
   * must agree. The result is what gets checked, shown on the approval card and stored with refs.
   */
  resolveTarget(
    chatId: string,
    req: { app?: string; windowId?: string; ref?: string; allowLast?: boolean; press?: boolean; allowNoWindow?: boolean },
    policy: TargetPolicy,
  ): TargetResolution {
    const entry = this.sessions.get(chatId);
    const fail = (reason: string, retryable = false): TargetResolution => ({ ok: false, reason, ...(retryable ? { retryable: true } : {}) });
    const windowId = req.windowId?.trim() || undefined;
    const appArg = req.app?.trim() || undefined;
    const ref = req.ref?.trim() || undefined;
    const appKey = appArg ? normalizeAppName(appArg) : "";
    if (appArg && (!appKey || appKey.length > MAX_APP_NAME_CHARS || appKey.startsWith("-") || /[\p{Cc}\p{Cf}]/u.test(appKey))) return fail("Provide a valid application name.", true);

    let target: DesktopTarget;
    let implicit = false;
    if (ref) {
      const meta = entry?.refs.get(ref);
      if (!meta) {
        return fail(`Element ${cleanText(ref, 40)} was not recorded in a recent desktop_snapshot. Take a fresh desktop_snapshot before acting.`, true);
      }
      if (!meta.app) {
        return fail(`The app that element ${cleanText(ref, 40)} belongs to could not be determined. Take a fresh desktop_snapshot of a window_id from desktop_list_windows.`, true);
      }
      if ((windowId && windowId !== meta.windowId) || (appKey && appKey !== normalizeAppName(meta.app))) {
        return fail(`Element ${cleanText(ref, 40)} belongs to ${cleanText(meta.app, 60)}, which does not match the app or window_id given.`, true);
      }
      target = {
        app: meta.app,
        bundleId: meta.bundleId,
        windowId: meta.windowId,
        windowTitle: meta.windowTitle,
        ...(meta.selfTabActive ? { selfTabActive: true } : {}),
      };
    } else if (windowId) {
      const known = entry?.windows.get(windowId);
      if (!known) {
        return fail(`window_id ${cleanText(windowId, 40)} was not returned by desktop_list_windows in this chat. ${LIST_WINDOWS_FIRST}`, true);
      }
      if (appKey && appKey !== normalizeAppName(known.app)) {
        return fail(`window_id ${cleanText(windowId, 40)} belongs to ${cleanText(known.app, 60)}, not ${cleanText(appDisplayName(appArg), 60)}. Pass the matching app or leave app out.`, true);
      }
      target = { ...known };
    } else if (appArg) {
      if (isBlockedAppName(appArg, policy.extraBlocked)) return fail(blockedReason(appDisplayName(appArg)));
      const listed = entry ? [...entry.windows.values()].find((w) => normalizeAppName(w.app) === appKey) : undefined;
      if (!listed && entry?.listedWindows && !req.allowNoWindow && !entry.selfApps.has(appKey)) {
        return fail(`No accessible open window belongs to ${cleanText(appDisplayName(appArg), 60)}. Call desktop_list_windows first, or open it with desktop_switch_app (action: "open_app").`, true);
      }
      target = { app: listed?.app ?? appDisplayName(appArg), bundleId: listed?.bundleId };
    } else if (req.allowLast && entry?.last) {
      target = { ...entry.last };
      implicit = true;
    } else {
      return fail("No target app or window was given. Call desktop_list_windows, then pass app or window_id.", true);
    }

    if (isBlockedBundleId(target.bundleId, policy.extraBlocked) || isBlockedAppName(target.app, policy.extraBlocked)) {
      return fail(blockedReason(target.app));
    }
    if (isUnswitchWindowTitle(target.windowTitle, policy.ownPorts)) return fail(OWN_WINDOW_REASON);
    if (entry && (entry.selfApps.has(normalizeAppName(target.app)) || entry.protectedBrowserApps.has(normalizeAppName(target.app)))) {
      const live = this.hasLiveDesktopConsent(chatId, target.app);
      if (req.press && (target.selfTabActive || !keysStayInWindow(live))) return fail(live && isBrowserApp(target.app, target.bundleId)
        ? LIVE_PROTECTED_BROWSER
        : `Keyboard input is blocked while this app shows an ${brandCopy().name} window.`);
      if (!target.windowId) {
        const hasOtherWindow = [...entry.windows.values()].some((w) => normalizeAppName(w.app) === normalizeAppName(target.app));
        return fail(ownAppReason(target.app, hasOtherWindow));
      }
    }
    if (req.press && !target.windowId) {
      const matching = [...(entry?.windows.values() ?? [])].filter(w => normalizeAppName(w.app) === normalizeAppName(target.app));
      if (matching.length !== 1) return fail("Choose a listed window for this keyboard action.", true);
      target = matching[0];
    }
    if (this.hasLiveDesktopConsent(chatId) && !this.liveWindowAllowed(chatId, target.windowId)) {
      return fail("Choose a shared window_id from desktop_list_windows.");
    }
    return { ok: true, target, implicit };
  }

  /**
   * Checks a target against blocklists and Unswitch-window rules before it is read or acted on.
   * When `brokerVerifiesTargets` is true (the production broker path), `DesktopAuthority.prepare()`
   * performs the live `list-windows` re-check atomically for `windowId` targets unless the caller
   * explicitly requests a pre-check via `requireFocus`; otherwise this method runs a fresh `list-windows`
   * itself and fails closed if the window is gone, reassigned, blocked, or now shows Unswitch.
   */
  async verifyTarget(
    chatId: string,
    target: DesktopTarget,
    opts: { policy: TargetPolicy; signal?: AbortSignal; allowNoWindow?: boolean; press?: boolean; requireFocus?: boolean; forceVerify?: boolean },
  ): Promise<DesktopTarget> {
    const key = normalizeAppName(target.app);
    if (!key) throw new Error(`The target app could not be determined, so nothing was done. ${LIST_WINDOWS_FIRST}`);
    if (isBlockedBundleId(target.bundleId, opts.policy.extraBlocked) || isBlockedAppName(target.app, opts.policy.extraBlocked)) {
      throw new Error(blockedReason(target.app));
    }
    if (isUnswitchWindowTitle(target.windowTitle, opts.policy.ownPorts)) throw new Error(OWN_WINDOW_REASON);
    // In production (`brokerVerifiesTargets: true`), DesktopAuthority re-verifies every window, bundle ID,
    // blocklist, focus state, and ref atomically inside `prepare()`, unless the caller explicitly requests focus or live verification.
    if (this.brokerVerifiesTargets && target.windowId && !opts.requireFocus && !opts.forceVerify) return target;
    const focusStarted = performance.now();
    const { all, selfApps = [] } = await this.listWindows(chatId, {
      policy: opts.policy,
      signal: opts.signal,
      target: { app: target.app, windowId: target.windowId },
    });
    if (opts.requireFocus) {
      recordDesktopStepTiming({
        tool: "desktop_focus_check",
        outcome: "ok",
        durations: { focusCheckMs: performance.now() - focusStarted },
      });
    }
    const entry = this.sessions.get(chatId);
    if (entry && !entry.ended) {
      entry.windowFocus = new Map();
      for (const item of all) {
        if (item.id && !item.blocked && !item.self) entry.windowFocus.set(item.id, item.focused);
      }
    }
    const hasSelfApp = selfApps.some((app) => normalizeAppName(app) === key);

    const keysCouldReachUnswitch = keysStayInWindow(this.hasLiveDesktopConsent(chatId, target.app))
      ? all.some(w => w.id === target.windowId && (w.self || w.selfTabActive))
      : hasSelfApp || entry?.protectedBrowserApps.has(key) || all.some(w => w.self && (normalizeAppName(w.app) === key || (target.bundleId && w.bundleId === target.bundleId)));
    if (opts.press && keysCouldReachUnswitch) throw new Error(`Keyboard input is blocked while this app shows an ${brandCopy().name} window.`);
    if (target.windowId) {
      const windowId = target.windowId;
      const refuse = (reason: string): never => {
        entry?.windows.delete(windowId);
        throw new Error(reason);
      };
      const live = all.find((w) => w.id === windowId);
      if (!live) return refuse(`Window ${cleanText(windowId, 40)} is no longer open, so nothing was done. ${LIST_WINDOWS_FIRST}`);
      if (!live.app || typeof live.title !== "string") {
        return refuse(`Window ${cleanText(windowId, 40)} could not be identified, so nothing was done. ${LIST_WINDOWS_FIRST}`);
      }
      if (normalizeAppName(live.app) !== key || (target.bundleId && live.bundleId?.toLowerCase() !== target.bundleId.toLowerCase())) {
        return refuse(`Window ${cleanText(windowId, 40)} now belongs to ${cleanText(live.app, 60)}, not ${cleanText(target.app, 60)}, so nothing was done. ${LIST_WINDOWS_FIRST}`);
      }
      if (live.blocked) return refuse(blockedReason(live.app));
      if (live.self) return refuse(OWN_WINDOW_REASON);
      if (opts.requireFocus && (!live.focused || all.filter(w => w.focused).length !== 1)) throw new Error(WINDOW_NOT_FOCUSED_ERROR);
      const verified: DesktopTarget = {
        app: live.app,
        bundleId: live.bundleId,
        windowId,
        windowTitle: live.title,
        ...(live.selfTabActive ? { selfTabActive: true } : {}),
        ...(live.bounds ? { bounds: live.bounds } : target.bounds ? { bounds: target.bounds } : {}),
      };
      if (entry?.windows.has(windowId)) entry.windows.set(windowId, verified);
      return verified;
    }

    const matches = all.filter((w) => w.app && normalizeAppName(w.app) === key);
    if (!matches.length) {
      if (hasSelfApp) {
        entry?.selfApps.add(key);
        throw new Error(ownAppReason(target.app, false));
      }
      if (opts.allowNoWindow) {
        if (isBlockedAppName(target.app, opts.policy.extraBlocked) || isBlockedBundleId(target.bundleId, opts.policy.extraBlocked)) throw new Error(blockedReason(target.app));
        // Closed-app bundle-ID resolution and custom-blocklist enforcement happen inside the broker
        // (`DesktopAuthority`) before `/usr/bin/open -b` runs (`F111`).
        return target;
      }
      throw new Error(`No open window belongs to an app named ${cleanText(target.app, 60)}, so nothing was done. ${LIST_WINDOWS_FIRST}`);
    }
    if (matches.some((w) => w.blocked)) throw new Error(blockedReason(target.app));
    if (hasSelfApp || matches.some((w) => w.self)) {
      entry?.selfApps.add(key);
      throw new Error(ownAppReason(target.app, matches.some((w) => !w.self)));
    }
    if (matches.some((w) => typeof w.title !== "string")) {
      throw new Error(`A window of ${cleanText(target.app, 60)} could not be identified, so it cannot be targeted by app name. ${LIST_WINDOWS_FIRST}`);
    }
    const bundleIds = new Set(matches.map((w) => w.bundleId?.toLowerCase()));
    if (bundleIds.size !== 1) throw new Error("Multiple applications have this name. Choose a specific window.");
    return {
      app: matches[0].app!,
      bundleId: bundleIds.size === 1 ? matches[0].bundleId : undefined,
      windowId: matches.length === 1 ? matches[0].id : undefined,
      windowTitle: matches.length === 1 ? matches[0].title : undefined,
    };
  }

  /**
   * Snapshots exactly the target the harness chose (--root, --window-id or --app). There is no
   * fallback to "whatever is focused": a failed scope is an error, not a reason to read another window.
   */
  async snapshot(
    chatId: string,
    opts: {
      /** Harness-verified target; decides the scope and what the recorded refs are stored under. */
      target?: DesktopTarget;
      app?: string;
      windowId?: string;
      root?: string;
      surface?: string;
      skeleton?: boolean;
      includeAll?: boolean;
      live?: boolean;
      signal?: AbortSignal;
      policy?: TargetPolicy;
    },
  ): Promise<{ result: ADResult; appName?: string; windowTitle?: string; windowId?: string; rendered: string }> {
    const scopeApp = opts.target?.app ?? opts.app;
    const scopeWindowId = opts.target ? opts.target.windowId : opts.windowId;
    const policy = opts.policy ?? { extraBlocked: [], ownPorts: ownPorts() };
    const label = scopeApp ? `Inspecting ${cleanText(scopeApp, 30)}` : "Inspecting window";
    return this.withCommand(
      chatId,
      async (state) => {
      const { binary, sessionId, scope } = state;
      const args = ["snapshot", ...(opts.includeAll ? [] : ["-i"]), "--compact", ...(opts.live ? ["--include-bounds"] : []), "--timeout-ms", "8000"];
      if (opts.skeleton && !opts.root && !opts.surface) args.push("--skeleton");
      if (opts.root) args.push("--root", opts.root);
      if (opts.surface && !opts.root) args.push("--surface", opts.surface);
      if (!opts.root) {
        if (scopeWindowId) args.push("--window-id", scopeWindowId);
        else if (scopeApp) args.push("--app", scopeApp);
        else throw new Error(`No target app or window was given. ${LIST_WINDOWS_FIRST}`);
      }

      const lastRes = await this.execCommand(binary, args, { scope, sessionId, timeoutMs: 15_000, signal: opts.signal });
      if (!lastRes.ok) {
        const suggestion = lastRes.error?.suggestion ? ` ${lastRes.error.suggestion}` : "";
        const hint = opts.live
          ? " Use desktop_find or inspect a fresh Live frame of the matching window."
          : lastRes.detailKind === "identity_unproven"
            ? " That container ref could not be drilled reliably; take a fresh whole-window desktop_snapshot or use desktop_screenshot with coordinates."
            : opts.root
              ? " If this app's subtree is too large or opaque to Accessibility (such as a spreadsheet grid), use desktop_screenshot with window_id and act via normalized coordinates."
              : "";
        throw new DesktopCommandError(`${lastRes.error?.message ?? `Desktop snapshot failed (${lastRes.errorCode ?? "unknown"}).`}${suggestion}${hint}`, lastRes.errorCode);
      }

      // Decide what was actually read before anything from it is rendered or recorded.
      const expected = opts.target ?? (scopeApp && !opts.root ? { app: scopeApp, windowId: scopeWindowId } : undefined);
      const confirmed = confirmResultTarget(lastRes.data, expected, policy, { requireWindowId: !opts.root && Boolean(expected?.windowId) });
      if (confirmed.selfTabActive || lastRes.data?.protected_browser_sibling === true) {
        this.recordProtectedBrowser(chatId, confirmed.app);
      }
      const appName = confirmed.app;
      const windowTitle = confirmed.windowTitle !== undefined ? scrubCardNumbers(cleanText(confirmed.windowTitle, 120)) : undefined;
      const windowId = confirmed.windowId;
      const tree = (lastRes.data?.tree ?? lastRes.data?.nodes ?? lastRes.data?.root) as ADNode | ADNode[] | undefined;
      const shown = lastRes.data?.window;
      const view = opts.live
        ? parseWindowBounds(shown && typeof shown === "object" && "bounds" in shown ? shown.bounds : undefined) ?? confirmed.bounds
        : undefined;
      const { lines, refMap } = renderSnapshotTree(tree, { view });
      const rawSafeTabs = Array.isArray(lastRes.data?.safe_tabs)
        ? (lastRes.data.safe_tabs as Array<{ ref_id?: unknown; name?: unknown }>)
            .filter((t): t is { ref_id: string; name: string } => typeof t?.ref_id === "string" && typeof t?.name === "string" && Boolean(t.ref_id) && Boolean(t.name))
        : [];
      for (const tab of rawSafeTabs) {
        if (!refMap.has(tab.ref_id)) {
          refMap.set(tab.ref_id, { role: "tab", label: tab.name, secure: false, disabled: false, readonly: true });
        }
      }
      if (!opts.root && confirmed.windowId) {
        for (const [id, meta] of state.refs) {
          if (meta.windowId === confirmed.windowId) state.refs.delete(id);
        }
      }
      this.recordRefs(chatId, refMap, confirmed, new Map(rawSafeTabs.map((tab) => [tab.ref_id, tab.name])));

      const completeNote = lastRes.data?.complete === false
        ? opts.live
          ? " [partial — use desktop_find or inspect a fresh Live frame of this window]"
          : " [partial — use desktop_screenshot for grids/canvases or --root @ref to drill in]"
        : "";
      const tabsHeader = rawSafeTabs.length
        ? [`Browser tabs (click ref to switch): ${rawSafeTabs.slice(0, 20).map((t) => `${t.ref_id} "${cleanText(t.name, 60)}"`).join(", ")}`]
        : [];
      const header = [
        `App: ${appName}${windowTitle ? ` — ${windowTitle}` : ""}${windowId && state.windows.has(windowId) ? ` [window_id: ${windowId}]` : ""}`,
        ...(typeof lastRes.data?.snapshot_id === "string"
          ? [`Snapshot: ${lastRes.data.snapshot_id} (${refMap.size} addressable refs)${completeNote}`]
          : []),
        ...tabsHeader,
      ].join("\n");

      return {
        result: lastRes,
        appName,
        windowTitle,
        windowId,
        rendered: `${header}\n${lines.length ? lines.join("\n") : "(empty tree)"}`,
      };
    }, { activityLabel: label, refreshBeforeIfStale: true });
  }

  /** Runs an interaction command with dynamic timeout and guarded global `--headed` fallback. */
  async act(
    chatId: string,
    args: string[],
    opts: {
      cursorLabel?: string;
      stdinText?: string;
      allowPhysicalInput?: boolean;
      requireHeaded?: boolean;
      physicalFallbackArgs?: string[];
      beforeInput?: () => Promise<void>;
      beforePhysicalInput?: () => Promise<void>;
      confirmCommit?: (challenge: CommitGateChallenge) => Promise<{ approved: true; allowSession?: boolean } | { approved: false; reason: string }>;
      openApp?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<ADResult> {
    // App launch and window focus can take several seconds and do not animate a click ripple/caret,
    // so keep the cursor keepalive running continuously during them.
    const isWindowLevelAction = opts.openApp === true || args[0] === "launch" || args[0] === "focus-window";
    return this.withCommand(
      chatId,
      async (entry) => {
        const { binary, sessionId, scope } = entry;
        // Counted per chat turn, not per desktop session: ending a session (which any connector
        // tool call does) must not hand the model a fresh allowance.
        const steps = (this.turnSteps.get(chatId) ?? 0) + 1;
        this.turnSteps.set(chatId, steps);
        const maxSteps = this.hasFullControlConsent(chatId) ? MAX_FULL_CONTROL_STEPS_PER_TURN : MAX_DESKTOP_STEPS_PER_TURN;
        if (steps > maxSteps) {
          throw new Error(`Stopped after reaching the ${maxSteps}-step desktop action safety ceiling for this turn.`);
        }

        if (opts.requireHeaded && !opts.allowPhysicalInput) {
          throw new Error(
            'This action requires physical input (--headed), which is turned off in Skills → Computer Use & Fast-Forward ("Allow pointer & keyboard control").',
          );
        }

        if (
          sessionId &&
          opts.cursorLabel &&
          !entry.cursorOverlayUnavailable &&
          !this.cursorKeepaliveSuppressed &&
          this.keepaliveMs > 0 &&
          Date.now() - entry.lastCursorTouchAt >= this.keepaliveMs
        ) {
          const res = await this.execCommand(
            binary,
            ["cursor-overlay", "enable", "--label", cleanText(opts.cursorLabel, 48), "--accent", CURSOR_ACCENT],
            { scope, sessionId, timeoutMs: 2_500 },
          ).catch(() => null);
          if (res?.data?.rendered === false) entry.cursorOverlayUnavailable = true;
          else if (res?.ok) entry.lastCursorTouchAt = Date.now();
        }

        const textLen = opts.stdinText?.length ?? 0;
        const timeoutMs = ((opts.openApp ? 20 : 12) + 0.06 * textLen) * 1000;
        const initialArgs = opts.requireHeaded ? ["--headed", ...args] : args;
        if (entry.ended) throw new Error("Desktop session was closed.");
        await opts.beforeInput?.();
        if (opts.requireHeaded) await opts.beforePhysicalInput?.();
        if (entry.ended) throw new Error("Desktop session was closed.");
        const runWithCommitGate = async (cmdArgs: string[], headed: boolean): Promise<ADResult> => {
          const initial = await this.execCommand(binary, cmdArgs, {
            scope,
            sessionId,
            stdinText: opts.stdinText,
            timeoutMs,
            signal: opts.signal,
          });
          if (initial.ok || initial.errorCode !== "COMMIT_CONFIRMATION_REQUIRED") {
            return initial;
          }
          const challenge = parseCommitGateChallenge(initial.error?.details);
          if (!challenge || !opts.confirmCommit) {
            return initial;
          }
          const verdict = await opts.confirmCommit(challenge);
          if (!verdict.approved) {
            return {
              ok: false,
              retrySafe: false,
              needsFreshSnapshot: false,
              errorCode: "COMMIT_DENIED",
              error: { code: "COMMIT_DENIED", message: verdict.reason },
              rawStdout: "",
            };
          }
          if (entry.ended) throw new Error("Desktop session was closed.");
          // Approving on screen may have shifted focus to Unswitch; restore window focus before retrying.
          await opts.beforeInput?.();
          if (headed) await opts.beforePhysicalInput?.();
          if (entry.ended) throw new Error("Desktop session was closed.");
          return this.execCommand(binary, cmdArgs, {
            scope,
            sessionId,
            commitToken: challenge.token,
            ...(verdict.allowSession ? { allowSessionCommit: true } : {}),
            stdinText: opts.stdinText,
            timeoutMs,
            signal: opts.signal,
          });
        };

        const first = await runWithCommitGate(initialArgs, Boolean(opts.requireHeaded));

        const nonRetryableDetailKind =
          first.detailKind === "post_action_verification" ||
          first.detailKind === "secure_field" ||
          first.detailKind === "focus_unreadable";
        const isCommitRefusal =
          first.errorCode === "LIVE_CONTROL_UNVERIFIED" ||
          first.errorCode === "LIVE_COMMIT_BLOCKED" ||
          first.errorCode === "COMMIT_CONFIRMATION_REQUIRED" ||
          first.errorCode === "COMMIT_DENIED" ||
          first.errorCode === "BLOCKED_ACTION";
        // agent-desktop v1.4+ returns POLICY_DENIED (with delivery: "not_delivered", retry: "safe")
        // when a semantic headless action requires `--headed` physical input or focus. Allow the
        // guarded `--headed` retry only when physical input is explicitly enabled, retry is safe,
        // and the refusal is not a secure-field / unreadable-focus / post-action verification failure.
        const shouldTryPhysical =
          !first.ok &&
          !isCommitRefusal &&
          !opts.requireHeaded &&
          opts.allowPhysicalInput &&
          opts.physicalFallbackArgs &&
          first.retrySafe &&
          !nonRetryableDetailKind &&
          !first.needsFreshSnapshot;

        if (shouldTryPhysical) {
          if (sessionId && !entry.cursorOverlayUnavailable && !this.cursorKeepaliveSuppressed && Date.now() - entry.lastCursorTouchAt >= this.keepaliveMs) {
            const touch = await this.execCommand(
              binary,
              ["cursor-overlay", "enable", "--label", cleanText(opts.cursorLabel || entry.currentLabel, 48), "--accent", CURSOR_ACCENT],
              { scope, sessionId, timeoutMs: 2_500 },
            ).catch(() => null);
            if (touch?.data?.rendered === false) entry.cursorOverlayUnavailable = true;
            else if (touch?.ok) entry.lastCursorTouchAt = Date.now();
          }
          if (entry.ended) throw new Error("Desktop session was closed.");
          await opts.beforeInput?.();
          await opts.beforePhysicalInput?.();
          if (entry.ended) throw new Error("Desktop session was closed.");
          const retried = await runWithCommitGate(["--headed", ...opts.physicalFallbackArgs!], true);
          return retried;
        }
        if (first.ok && !isWindowLevelAction && !opts.requireHeaded) entry.lastCursorTouchAt = Date.now();
        return first;
      },
      {
        activityLabel: opts.cursorLabel,
        refreshBeforeIfStale: isWindowLevelAction,
      },
    );
  }

  /** Runs up to MAX_DESKTOP_BATCH_ACTIONS verified non-commit actions in one window through the broker, counting every sub-action against the turn budget. */
  async actBatch(
    chatId: string,
    req: { windowId: string; app?: string; actions: DesktopBatchAction[] },
    opts: {
      cursorLabel?: string;
      allowPhysicalInput?: boolean;
      beforePhysicalInput?: () => Promise<void>;
      signal?: AbortSignal;
    } = {},
  ): Promise<DesktopBatchResult> {
    return this.withCommand(
      chatId,
      async (entry) => {
        const count = req.actions.length;
        if (count < 1 || count > MAX_DESKTOP_BATCH_ACTIONS) {
          throw new Error(`desktop_act_batch accepts between 1 and ${MAX_DESKTOP_BATCH_ACTIONS} actions per call.`);
        }
        const currentSteps = this.turnSteps.get(chatId) ?? 0;
        const maxSteps = this.hasFullControlConsent(chatId) ? MAX_FULL_CONTROL_STEPS_PER_TURN : MAX_DESKTOP_STEPS_PER_TURN;
        if (currentSteps + count > maxSteps) {
          throw new Error(`Stopped before exceeding the ${maxSteps}-step desktop action safety ceiling for this turn (${currentSteps}/${maxSteps} used, batch needs ${count}).`);
        }
        if (!opts.allowPhysicalInput) {
          throw new Error(
            'Batch pointer and keyboard actions require physical input (--headed), which is turned off in Skills → Computer Use & Fast-Forward ("Allow pointer & keyboard control").',
          );
        }
        if (entry.ended) throw new Error("Desktop session was closed.");
        await opts.beforePhysicalInput?.();
        if (entry.ended) throw new Error("Desktop session was closed.");

        const started = performance.now();
        let charged = false;
        try {
          const result = await this.execBatch(
            { scope: entry.scope, windowId: req.windowId, ...(req.app ? { app: req.app } : {}), actions: req.actions },
            opts.signal,
          );
          const stepsUsed = result.ok ? result.completed.length : Math.min(count, result.completed.length + 1);
          this.turnSteps.set(chatId, currentSteps + Math.max(1, stepsUsed));
          charged = true;
          recordDesktopStepTiming({
            tool: "desktop_act_batch",
            outcome: result.ok ? "ok" : "error",
            durations: {
              dispatchMs: result.timings?.totalMs ?? performance.now() - started,
              totalMs: performance.now() - started,
            },
          });
          return result;
        } finally {
          if (!charged) {
            this.turnSteps.set(chatId, currentSteps + 1);
          }
        }
      },
      { activityLabel: opts.cursorLabel },
    );
  }

  /** Returns the current turn's consumed desktop step count for a chat (useful for budget telemetry & tests). */
  turnStepCount(chatId: string): number {
    return this.turnSteps.get(chatId) ?? 0;
  }

  async end(chatId: string): Promise<void> {
    const inventory = this.quietInventory.get(chatId);
    if (inventory) await inventory.catch(() => undefined);
    const quiet = this.quietLiveScopes.get(chatId);
    if (quiet) {
      this.quietLiveScopes.delete(chatId);
      await eraseDesktopState({ scope: quiet.scope });
    }
    const pending = this.starting.get(chatId);
    if (pending) {
      await pending.catch(() => undefined);
    }
    const entry = this.sessions.get(chatId);
    if (!entry) {
      this.emitState();
      return;
    }
    entry.ended = true;
    this.pauseKeepalive(entry);
    this.emitState();
    if (entry.keepaliveInFlight) {
      await entry.keepaliveInFlight.catch(() => undefined);
    }
    if (entry.inflight) await Promise.allSettled(entry.inflight);
    if (this.sessions.get(chatId) === entry) this.sessions.delete(chatId);
    if (!entry.sessionId) return eraseDesktopState({ scope: entry.scope });
    await this.execCommand(entry.binary, ["cursor-overlay", "disable"], {
      scope: entry.scope, sessionId: entry.sessionId,
      timeoutMs: 3_000,
    }).catch(() => undefined);
    await this.execCommand(entry.binary, ["session", "end", entry.sessionId], { scope: entry.scope, timeoutMs: 5_000 }).catch(() => undefined);
    await eraseDesktopState({ scope: entry.scope });
  }

  /** The chat turn is over: end the desktop session and start the next turn with a fresh step allowance. */
  async endRun(chatId: string): Promise<void> {
    this.turnSteps.delete(chatId);
    await this.end(chatId);
  }

  async endAll(): Promise<void> {
    const ids = new Set([...this.sessions.keys(), ...this.starting.keys(), ...this.quietLiveScopes.keys(), ...this.quietInventory.keys()]);
    await Promise.allSettled([...ids].map((id) => this.end(id)));
  }
}
