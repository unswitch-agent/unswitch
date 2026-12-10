import { ownPorts } from "../../../shared/brand.ts";
import { detectHostPlatform, type HostPlatform } from "../../../shared/host-platform.ts";
import type { WinCaptureWindowOptions, WinCaptureWindowResult, WinObservationWatchOptions } from "../../../server/broker/win-host-bridge.ts";
import type { FastForwardSettings } from "../settings.ts";
import {
  beginDesktopScope,
  captureWinWindow,
  eraseDesktopState,
  locateAgentDesktop,
  refreshDesktopLocation,
  runADCommand,
  setWinObservationWatch,
  type ADNode,
  type ADResult,
  type WindowBounds,
} from "./agent-desktop-cli.ts";
import {
  bundleIdsByPid,
  confirmResultTarget,
  isUsableWindow,
  parseWindowList,
  renderSnapshotTree,
  type TargetPolicy,
  type UsableWindow,
} from "../../../server/desktop/agent-desktop-parse.ts";
import type { ActivityEvent, Episode, KeyframeTrigger, RecordedScreen } from "./episode.ts";
import { cleanText, isBlockedAppName, isBlockedBundleId, isUnswitchWindowTitle, scrubCardNumbers, scrubSensitiveText } from "../../../server/desktop/guardrails.ts";

export type FallbackEpisodeFailure = "no-binary" | "list-failed" | "only-protected" | "snapshot-empty";

export interface FallbackEpisodeResult {
  episode: Episode;
  failure?: FallbackEpisodeFailure;
  detail?: string;
}

export function isSnapshotTree(value: unknown): value is ADNode | ADNode[] {
  return (typeof value === "object" && value !== null) || Array.isArray(value);
}

/** Extracts screen bounding rectangles of secure/password nodes in a UIA tree for pixel redaction. */
export function extractSecureBounds(tree: ADNode | ADNode[] | undefined): WindowBounds[] {
  const out: WindowBounds[] = [];
  const visit = (node: ADNode | undefined) => {
    if (!node || typeof node !== "object" || out.length >= 64) return;
    const role = typeof node.role === "string" ? node.role : "";
    const subrole = typeof node.subrole === "string" ? node.subrole : "";
    const states = Array.isArray(node.states) ? node.states.map((s) => String(s).toLowerCase()) : [];
    const secure =
      /secure|password/i.test(role) ||
      /secure|password/i.test(subrole) ||
      states.includes("secure") ||
      states.includes("protected");
    const b = node.bounds;
    if (
      secure &&
      b &&
      typeof b.x === "number" &&
      typeof b.y === "number" &&
      typeof b.width === "number" &&
      typeof b.height === "number" &&
      Number.isFinite(b.x) &&
      Number.isFinite(b.y) &&
      b.width > 0 &&
      b.height > 0
    ) {
      out.push({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) });
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  if (Array.isArray(tree)) {
    for (const item of tree) visit(item);
  } else if (tree) {
    visit(tree);
  }
  return out;
}

/** Finds the most specific non-secure interactive/labeled UIA element containing screen coordinates `(x, y)`. */
export function findNodeLabelAtPoint(tree: ADNode | ADNode[] | undefined, x: number, y: number): string | null {
  if (!tree || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  for (const sb of extractSecureBounds(tree)) {
    if (x >= sb.x && x <= sb.x + sb.width && y >= sb.y && y <= sb.y + sb.height) {
      return null;
    }
  }
  const containerRoles = /^(window|desktop|application|pane|scrollarea|group)$/i;
  let bestLabel: string | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  const visit = (node: ADNode | undefined) => {
    if (!node || typeof node !== "object") return;
    const role = typeof node.role === "string" ? node.role.trim() : "";
    const states = Array.isArray(node.states) ? node.states.map((s) => String(s).toLowerCase()) : [];
    const secure = /secure|password/i.test(role) || states.includes("secure") || states.includes("protected");
    if (secure) return;
    const b = node.bounds;
    if (
      b &&
      typeof b.x === "number" &&
      typeof b.y === "number" &&
      typeof b.width === "number" &&
      typeof b.height === "number" &&
      b.width > 0 &&
      b.height > 0 &&
      x >= b.x &&
      x <= b.x + b.width &&
      y >= b.y &&
      y <= b.y + b.height
    ) {
      if (!containerRoles.test(role)) {
        const rawLabel = node.name ?? node.title ?? node.label ?? node.description ?? "";
        const cleaned = scrubCardNumbers(cleanText(String(rawLabel), 80));
        const area = b.width * b.height;
        if (cleaned && area <= bestArea) {
          bestArea = area;
          bestLabel = role ? `${role} "${cleaned}"` : `"${cleaned}"`;
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  if (Array.isArray(tree)) {
    for (const item of tree) visit(item);
  } else {
    visit(tree);
  }
  return bestLabel;
}

/**
 * Selects up to `maxApps` distinct non-blocked apps for Accessibility fallback, always excluding
 * Unswitch's own browser tab (`selfTabActive`) and sorting the currently focused window first.
 */
export function selectFallbackWindows<T extends { app?: string; focused?: boolean; selfTabActive?: boolean }>(
  windows: T[],
  maxApps = 1,
): T[] {
  const ordered = windows
    .filter((w) => !w.selfTabActive)
    .sort((a, b) => Number(b.focused === true) - Number(a.focused === true));
  const seenApps = new Set<string>();
  const selected: T[] = [];
  for (const win of ordered) {
    const key = (win.app ?? "").trim().toLowerCase();
    if (!key || seenApps.has(key)) continue;
    seenApps.add(key);
    selected.push(win);
    if (selected.length >= maxApps) break;
  }
  return selected;
}

export type RunADFn = (
  binary: string,
  args: string[],
  opts?: { scope?: string; sessionId?: string; stdinText?: string; timeoutMs?: number; signal?: AbortSignal },
) => Promise<ADResult>;

export interface UsableWindowsListResult {
  ok: boolean;
  windows: UsableWindow[];
  rawCount: number;
  failure?: "list-failed" | "only-protected";
  detail?: string;
}

export async function listUsableDesktopWindows(params: {
  binary: string;
  scope: string;
  policy: TargetPolicy;
  hostPlatform: HostPlatform;
  runCommand: RunADFn;
  signal?: AbortSignal;
}): Promise<UsableWindowsListResult> {
  const { binary, scope, policy, hostPlatform, runCommand, signal } = params;
  const winsRes = await runCommand(binary, ["list-windows"], { scope, timeoutMs: 8_000, signal }).catch(() => null);
  if (!winsRes?.ok || !winsRes.data) {
    return {
      ok: false,
      windows: [],
      rawCount: 0,
      failure: "list-failed",
      detail: winsRes?.error?.message,
    };
  }

  const allowNonMacFallback = hostPlatform !== "darwin";
  let windows = parseWindowList(winsRes.data, policy, undefined, { allowNonMacFallback });
  if (windows.some((w) => !w.bundleId)) {
    const inventory = await runCommand(binary, ["list-apps"], { scope, timeoutMs: 8_000, signal }).catch(() => null);
    if (inventory?.ok && inventory.data) {
      windows = parseWindowList(winsRes.data, policy, bundleIdsByPid(inventory.data), { allowNonMacFallback });
    }
  }
  const nonBlocked = windows
    .filter(isUsableWindow)
    .filter((w) => !w.selfTabActive && !!w.id && (!!w.bundleId || !policy.extraBlocked.length));

  if (nonBlocked.length === 0) {
    return {
      ok: false,
      windows: [],
      rawCount: windows.length,
      failure: "only-protected",
    };
  }
  return { ok: true, windows: nonBlocked, rawCount: windows.length };
}

export async function snapshotDesktopWindow(params: {
  binary: string;
  scope: string;
  win: UsableWindow;
  policy: TargetPolicy;
  time: number;
  runCommand: RunADFn;
  signal?: AbortSignal;
}): Promise<{ ok: true; screen: RecordedScreen; tree?: ADNode | ADNode[]; secureBounds: WindowBounds[] } | { ok: false; declined?: boolean }> {
  const { binary, scope, win, policy, time, runCommand, signal } = params;
  const snap = await runCommand(
    binary,
    ["snapshot", "--window-id", win.id!, "--compact", "--timeout-ms", "6000"],
    { scope, timeoutMs: 10_000, signal },
  ).catch((err) => {
    const msg = err instanceof Error ? err.message : "";
    return { ok: false, error: { message: msg } } as ADResult;
  });
  if (!snap?.ok) {
    const msg = snap?.error?.message ?? "";
    const declined = /declined|not confirmed|cancelled/i.test(msg);
    return { ok: false, ...(declined ? { declined: true } : {}) };
  }
  try {
    confirmResultTarget(snap.data, { app: win.app, bundleId: win.bundleId, windowId: win.id, windowTitle: win.title }, policy, {
      requireWindowId: Boolean(win.id),
    });
  } catch {
    return { ok: false };
  }
  const rawTree = snap.data?.tree ?? snap.data?.nodes ?? snap.data?.root;
  const tree = isSnapshotTree(rawTree) ? rawTree : undefined;
  const { lines } = renderSnapshotTree(tree, { maxLines: 180 });
  if (!lines.length) return { ok: false };
  return {
    ok: true,
    tree,
    secureBounds: extractSecureBounds(tree),
    screen: {
      time,
      app: win.app,
      bundleId: win.bundleId,
      window: scrubCardNumbers(win.title ?? ""),
      text: scrubCardNumbers(lines.join("\n")),
    },
  };
}

export interface DesktopObservationDeps {
  locateBinary?: () => string | null;
  refreshBinary?: () => Promise<void>;
  beginScope?: (chatId: string, signal?: AbortSignal, observation?: boolean) => Promise<string>;
  eraseScope?: (params?: { scope?: string; chatKey?: string }) => Promise<void>;
  runCommand?: RunADFn;
  captureWindow?: (opts: WinCaptureWindowOptions) => Promise<WinCaptureWindowResult>;
  setObservationWatch?: (opts: WinObservationWatchOptions) => Promise<boolean>;
  platform?: () => HostPlatform;
  ownPorts?: () => readonly number[];
  now?: () => number;
  pollIntervalMs?: number;
  sameWindowRefreshMs?: number;
  maxDurationMs?: number;
  onStateChange?: (observing: boolean, bufferedScreens: number) => void;
}

/**
 * Cross-platform 2-tap RAM observation session for Windows & Linux.
 * 1st hotkey press calls `start()` to observe focused non-blocked windows periodically;
 * 2nd hotkey press calls `stopAndCollect()` to take a final capture and emit the episode.
 */
export class DesktopObservationSession {
  private readonly locateBinary: () => string | null;
  private readonly refreshBinary: () => Promise<void>;
  private readonly beginScope: (chatId: string, signal?: AbortSignal, observation?: boolean) => Promise<string>;
  private readonly eraseScope: (params?: { scope?: string; chatKey?: string }) => Promise<void>;
  private readonly runCommand: RunADFn;
  private readonly captureWindowFn?: (opts: WinCaptureWindowOptions) => Promise<WinCaptureWindowResult>;
  private readonly setObservationWatchFn?: (opts: WinObservationWatchOptions) => Promise<boolean>;
  private readonly getPlatform: () => HostPlatform;
  private readonly getOwnPorts: () => readonly number[];
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly sameWindowRefreshMs: number;
  private readonly maxDurationMs: number;
  private readonly onStateChange?: (observing: boolean, bufferedScreens: number) => void;

  private observing = false;
  private starting = false;
  private stopInFlight: Promise<FallbackEpisodeResult> | null = null;
  private scope: string | null = null;
  private binary: string | null = null;
  private settings: FastForwardSettings | null = null;
  private controller: AbortController | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private activePoll: Promise<void> | null = null;

  private screens: RecordedScreen[] = [];
  private events: ActivityEvent[] = [];
  private declinedWindowKeys = new Set<string>();
  private lastActiveKey: string | null = null;
  private lastScreenByWindow = new Map<string, { time: number; text: string }>();
  private lastTreeByApp = new Map<string, ADNode | ADNode[]>();
  private lastFailure?: FallbackEpisodeFailure;
  private lastDetail?: string;

  constructor(deps: DesktopObservationDeps = {}) {
    this.locateBinary = deps.locateBinary ?? locateAgentDesktop;
    this.refreshBinary = deps.refreshBinary ?? refreshDesktopLocation;
    this.beginScope = deps.beginScope ?? beginDesktopScope;
    this.eraseScope = deps.eraseScope ?? eraseDesktopState;
    this.runCommand = deps.runCommand ?? runADCommand;
    this.getPlatform = deps.platform ?? detectHostPlatform;
    this.captureWindowFn = deps.captureWindow ?? (this.getPlatform() === "win32" ? captureWinWindow : undefined);
    this.setObservationWatchFn = deps.setObservationWatch ?? (this.getPlatform() === "win32" ? setWinObservationWatch : undefined);
    this.getOwnPorts = deps.ownPorts ?? ownPorts;
    this.now = deps.now ?? Date.now;
    this.pollIntervalMs = deps.pollIntervalMs ?? 1500;
    this.sameWindowRefreshMs = deps.sameWindowRefreshMs ?? 3000;
    this.maxDurationMs = deps.maxDurationMs ?? 5 * 60_000;
    this.onStateChange = deps.onStateChange;
  }

  get isObserving(): boolean {
    return this.observing;
  }

  get bufferedScreens(): number {
    return this.screens.length;
  }

  private clearTimers(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
  }

  private resetBuffers(): void {
    this.screens = [];
    this.events = [];
    this.declinedWindowKeys.clear();
    this.lastActiveKey = null;
    this.lastScreenByWindow.clear();
    this.lastTreeByApp.clear();
    this.lastFailure = undefined;
    this.lastDetail = undefined;
  }

  private appendScreen(screen: RecordedScreen, cap: number): void {
    this.screens.push(screen);
    if (this.screens.length > cap) {
      this.screens.splice(0, this.screens.length - cap);
    }
    const minTime = this.screens[0]?.time ?? 0;
    if (this.events.length > 0) {
      this.events = this.events.filter((ev) => ev.time >= minTime - 60_000);
    }
    if (this.observing) {
      this.onStateChange?.(true, this.screens.length);
    }
  }

  /** Ingests a host-observed click, keystroke, or copy event into the live RAM episode buffer. */
  recordHostActivity(raw: Record<string, unknown> | undefined): void {
    if (!this.observing || !this.settings || !raw || this.controller?.signal.aborted) return;
    const kind = raw.kind === "clicked" || raw.kind === "typed" || raw.kind === "copied" ? raw.kind : null;
    const app = typeof raw.app === "string" ? cleanText(raw.app, 60) : "";
    const bundleId = typeof raw.bundleId === "string" ? cleanText(raw.bundleId, 120) : "";
    const detailRaw = typeof raw.detail === "string" ? raw.detail : "";
    const window = typeof raw.window === "string" ? scrubSensitiveText(cleanText(raw.window, 100)) : "";
    if (!kind || !app || !detailRaw) return;
    const extra = this.settings.extraBlockedBundleIds;
    if (
      isBlockedAppName(app, extra) ||
      isBlockedBundleId(app, extra) ||
      (bundleId && (isBlockedBundleId(bundleId, extra) || isBlockedAppName(bundleId, extra))) ||
      isUnswitchWindowTitle(window, this.getOwnPorts())
    ) {
      return;
    }

    const time = typeof raw.time === "number" && Number.isFinite(raw.time) ? raw.time : this.now();
    let detail = scrubSensitiveText(cleanText(detailRaw, 120));
    if (kind === "copied") {
      if (!this.settings.shareTypedContext) return;
    } else if (kind === "typed") {
      if (!this.settings.shareTypedContext) {
        detail = "typed text";
      }
    }

    const appKey = app.trim().toLowerCase();
    const tree = this.lastTreeByApp.get(appKey);
    const secureBounds = tree ? extractSecureBounds(tree) : [];
    const clickX = typeof raw.clickX === "number" && Number.isFinite(raw.clickX) ? Math.min(1, Math.max(0, raw.clickX)) : undefined;
    const clickY = typeof raw.clickY === "number" && Number.isFinite(raw.clickY) ? Math.min(1, Math.max(0, raw.clickY)) : undefined;
    if (kind === "clicked") {
      const absX = typeof raw.x === "number" && Number.isFinite(raw.x) ? raw.x : undefined;
      const absY = typeof raw.y === "number" && Number.isFinite(raw.y) ? raw.y : undefined;
      if (
        absX !== undefined &&
        absY !== undefined &&
        secureBounds.some((sb) => absX >= sb.x && absX <= sb.x + sb.width && absY >= sb.y && absY <= sb.y + sb.height)
      ) {
        return;
      }
      const nodeLabel = tree && absX !== undefined && absY !== undefined ? findNodeLabelAtPoint(tree, absX, absY) : null;
      if (nodeLabel) {
        detail = raw.detail === "right click" ? `right-clicked ${nodeLabel}` : nodeLabel;
      } else if (clickX !== undefined && clickY !== undefined) {
        detail = `${raw.detail === "right click" ? "right target" : "position"} (${Math.round(clickX * 100)}%, ${Math.round(clickY * 100)}%) in ${window || app}`;
      }
    }

    if (!detail) return;
    const lastEv = this.events[this.events.length - 1];
    if (!(lastEv && lastEv.kind === kind && lastEv.app === app && lastEv.detail === detail && time - lastEv.time < 900)) {
      this.events.push({ time, kind, app, ...(bundleId ? { bundleId } : {}), window, detail });
      if (this.events.length > 80) {
        this.events.splice(0, this.events.length - 80);
      }
    }

    // Never store unredacted click JPEG frames when the window contains secure/password fields.
    if (kind === "clicked" && secureBounds.length === 0 && typeof raw.jpegBase64 === "string" && raw.jpegBase64.length > 16) {
      const latestText = [...this.screens].reverse().find((s) => s.app.toLowerCase() === appKey)?.text || `${app}${window ? ` — ${window}` : ""}`;
      const cap = Math.max(1, this.settings.recorderScreens || 12);
      this.appendScreen(
        {
          time,
          app,
          ...(bundleId ? { bundleId } : {}),
          window,
          text: latestText,
          keyframeJpegBase64: raw.jpegBase64,
          keyframeTrigger: "click",
          ...(clickX !== undefined && clickY !== undefined ? { clickX, clickY } : {}),
        },
        cap,
      );
    }
  }

  private scheduleNextPoll(): void {
    if (!this.observing || this.pollTimer) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (!this.observing) return;
      void this.runSerializedPoll(false).finally(() => {
        if (this.observing) this.scheduleNextPoll();
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private runSerializedPoll(forceFinal: boolean): Promise<void> {
    const prev = this.activePoll ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.pollOnce(forceFinal))
      .catch(() => undefined);
    this.activePoll = next;
    return next.finally(() => {
      if (this.activePoll === next) this.activePoll = null;
    });
  }

  async start(settings: FastForwardSettings): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.observing || this.starting || this.stopInFlight) {
      return { ok: true };
    }
    this.starting = true;
    try {
      if (!this.locateBinary()) {
        await this.refreshBinary().catch(() => undefined);
      }
      const binary = this.locateBinary();
      if (!binary) {
        return {
          ok: false,
          error: "Desktop helper (agent-desktop) was not found. Reinstall Unswitch or run npm install -g agent-desktop.",
        };
      }

      const ac = new AbortController();
      let scope: string;
      try {
        scope = await this.beginScope("observer", ac.signal, true);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Could not start desktop observation.",
        };
      }

      this.resetBuffers();
      this.binary = binary;
      this.scope = scope;
      this.settings = settings;
      this.controller = ac;
      this.observing = true;

      if (this.setObservationWatchFn) {
        await this.setObservationWatchFn({
          active: true,
          shareTypedContext: settings.shareTypedContext,
          extraBlocked: settings.extraBlockedBundleIds,
          ownPorts: [...this.getOwnPorts()],
        }).catch(() => false);
      }

      this.onStateChange?.(true, 0);

      this.maxTimer = setTimeout(() => {
        void this.cancel();
      }, this.maxDurationMs);
      this.maxTimer.unref?.();

      // Kick off initial capture without blocking the hotkey acknowledgement, then chain periodic polls.
      void this.runSerializedPoll(false).finally(() => {
        if (this.observing) this.scheduleNextPoll();
      });

      return { ok: true };
    } finally {
      this.starting = false;
    }
  }

  async pollOnce(forceFinal: boolean): Promise<void> {
    if (!this.observing && !forceFinal) return;
    const binary = this.binary;
    const scope = this.scope;
    const settings = this.settings;
    const ac = this.controller;
    if (!binary || !scope || !settings || !ac || ac.signal.aborted) return;

    const policy: TargetPolicy = {
      extraBlocked: settings.extraBlockedBundleIds,
      ownPorts: this.getOwnPorts(),
    };
    const listed = await listUsableDesktopWindows({
      binary,
      scope,
      policy,
      hostPlatform: this.getPlatform(),
      runCommand: this.runCommand,
      signal: ac.signal,
    });
    if (ac.signal.aborted) return;

    if (!listed.ok) {
      this.lastFailure = listed.failure;
      this.lastDetail = listed.detail;
      return;
    }

    const windowKey = (w: UsableWindow) => `${w.id ?? ""}::${w.app}`;
    const available = listed.windows.filter((w) => !this.declinedWindowKeys.has(windowKey(w)));
    if (available.length === 0) {
      this.lastFailure = "only-protected";
      return;
    }

    const focusedWin = available.find((w) => w.focused === true);
    let candidates: UsableWindow[];
    if (!forceFinal) {
      if (!focusedWin) return; // User is in Unswitch or a blocked window; keep observing without probing background apps.
      candidates = [focusedWin];
    } else if (focusedWin) {
      candidates = [focusedWin, ...selectFallbackWindows(available, 4).filter((w) => w.id !== focusedWin.id)];
    } else if (this.screens.length === 0) {
      candidates = selectFallbackWindows(available, 4);
    } else {
      return;
    }

    let capturedAny = false;
    for (const win of candidates) {
      if (ac.signal.aborted) return;
      const wKey = windowKey(win);
      const tNow = this.now();
      const prevWinSnap = this.lastScreenByWindow.get(wKey);
      if (!forceFinal && prevWinSnap && tNow - prevWinSnap.time < this.sameWindowRefreshMs) {
        capturedAny = true;
        break;
      }

      const snap = await snapshotDesktopWindow({
        binary,
        scope,
        win,
        policy,
        time: tNow,
        runCommand: this.runCommand,
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      if (!snap.ok) {
        if (snap.declined) this.declinedWindowKeys.add(wKey);
        continue;
      }

      capturedAny = true;
      const nextActiveKey = `${win.app}::${win.title}`;
      const switched = this.lastActiveKey !== null && this.lastActiveKey !== nextActiveKey;
      if (switched) {
        this.events.push({
          time: tNow,
          kind: "switchedApp",
          app: win.app,
          bundleId: win.bundleId,
          window: scrubCardNumbers(win.title ?? ""),
          detail: win.app,
        });
      }
      this.lastActiveKey = nextActiveKey;
      if (snap.tree) {
        this.lastTreeByApp.set(win.app.trim().toLowerCase(), snap.tree);
      }

      const prevText = prevWinSnap?.text;
      this.lastScreenByWindow.set(wKey, { time: tNow, text: snap.screen.text });
      const textChanged = prevText !== snap.screen.text;
      const shouldCaptureFinal = forceFinal && !textChanged && !this.screens.some((s) => s.keyframeTrigger === "final");
      if (textChanged || shouldCaptureFinal) {
        const trigger: KeyframeTrigger =
          this.screens.length === 0 ? "initial" : forceFinal ? "final" : switched ? "window-switch" : "change";
        let shot: WinCaptureWindowResult | undefined;
        if (this.captureWindowFn) {
          shot = await this.captureWindowFn({
            app: win.app,
            maxSide: 1280,
            redactRects: snap.secureBounds,
            extraBlocked: settings.extraBlockedBundleIds,
            ownPorts: [...this.getOwnPorts()],
          }).catch(() => undefined);
        }
        if (ac.signal.aborted) return;
        const screenToStore: RecordedScreen =
          shot?.ok && shot.jpegBase64
            ? {
                ...snap.screen,
                keyframeJpegBase64: shot.jpegBase64,
                keyframeTrigger: trigger,
              }
            : snap.screen;
        if (textChanged || Boolean(screenToStore.keyframeJpegBase64)) {
          const cap = Math.max(1, settings.recorderScreens || 12);
          this.appendScreen(screenToStore, cap);
        }
      }
      break;
    }

    if (!capturedAny && this.screens.length === 0) {
      this.lastFailure = "snapshot-empty";
    }
  }

  async stopAndCollect(): Promise<FallbackEpisodeResult> {
    if (this.stopInFlight) return this.stopInFlight;
    if (!this.observing) {
      return { episode: { screens: [], events: [] } };
    }

    const task = (async (): Promise<FallbackEpisodeResult> => {
      this.clearTimers();
      this.observing = false;
      const scope = this.scope;
      try {
        await this.runSerializedPoll(true);
        const episode: Episode = {
          screens: [...this.screens],
          events: [...this.events],
        };
        const result: FallbackEpisodeResult =
          episode.screens.length > 0
            ? { episode }
            : {
                episode: { screens: [], events: [] },
                failure: this.lastFailure ?? "snapshot-empty",
                detail: this.lastDetail,
              };
        return result;
      } finally {
        this.controller?.abort();
        this.controller = null;
        this.scope = null;
        this.binary = null;
        this.settings = null;
        this.resetBuffers();
        if (this.setObservationWatchFn) {
          await this.setObservationWatchFn({ active: false }).catch(() => false);
        }
        if (scope) {
          await this.eraseScope({ scope }).catch(() => undefined);
        }
        this.onStateChange?.(false, 0);
        this.stopInFlight = null;
      }
    })();

    this.stopInFlight = task;
    return task;
  }

  async cancel(): Promise<void> {
    if (!this.observing && !this.scope && !this.stopInFlight) return;
    this.clearTimers();
    this.observing = false;
    const scope = this.scope;
    const ac = this.controller;
    this.controller = null;
    this.scope = null;
    this.binary = null;
    this.settings = null;
    this.resetBuffers();
    ac?.abort();
    if (this.setObservationWatchFn) {
      await this.setObservationWatchFn({ active: false }).catch(() => false);
    }
    if (scope) {
      await this.eraseScope({ scope }).catch(() => undefined);
    }
    this.onStateChange?.(false, 0);
  }
}
