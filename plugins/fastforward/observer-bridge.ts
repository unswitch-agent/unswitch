import { translator } from "../../shared/messages.ts";
import { observerChildEnv } from "../../server/desktop/mac-helper-binary.ts";
import { promisify } from "node:util";
import type { EventEmitter } from "node:events";
import { type BrokerChildHandle, getBrokerClient } from "../../server/broker/client.ts";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import { beginDesktopScope, eraseDesktopState, refreshDesktopLocation } from "./core/agent-desktop-cli.ts";
// Lifecycle manager and NDJSON stdio bridge for the macOS native observer & ghost-text helper,
// with cross-platform Accessibility-only fallback via agent-desktop when running outside macOS
// or before Screen Recording permission is granted.

import { execFile } from "node:child_process";
import path from "node:path";
import { envName, ownPorts } from "../../shared/brand.ts";
import { attachJsonLineReader, encodeJsonLine } from "../../server/workers/framing.mjs";
import { createAsyncQueue } from "../../server/core/async-lock.ts";
import { LOCAL_USER, user } from "../../server/store/db.ts";
import { locateAgentDesktop, runADCommand } from "./core/agent-desktop.ts";
import {
  type FallbackEpisodeResult,
  listUsableDesktopWindows,
  selectFallbackWindows,
  snapshotDesktopWindow,
} from "./core/desktop-observer.ts";
import { parseCaptureTimings, type CaptureTimingBreakdown } from "../../server/desktop/telemetry.ts";
import { isKeyframeTrigger, type ActivityEvent, type Episode, type RecordedScreen } from "./core/episode.ts";
import { DEFAULT_FASTFORWARD_SETTINGS, type FastForwardSettings, type NativePermissions } from "./settings.ts";

export { selectFallbackWindows, type FallbackEpisodeResult };

const execFileAsync = promisify(execFile);

export type { NativePermissions };

/** A redacted capture from the native helper, with what it knows about the captured window. */
export interface RedactedCapture {
  jpegBase64: string;
  app?: string;
  bundleId?: string;
  windowTitle?: string;
  windowId?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  imageWidth?: number;
  imageHeight?: number;
  timingsMs?: CaptureTimingBreakdown;
}

export type WindowScreenshotOutcome =
  | { ok: true; capture: RedactedCapture }
  | { ok: false; errorCode: string; message: string };

/** System tools are always called by absolute path, never resolved through PATH. */
const PS_BIN = "/bin/ps";

/**
 * Pure-Node fallback to determine the macOS app name that System Settings -> Privacy & Security
 * attributes TCC permissions to (Unswitch.app when packaged, or the enclosing Terminal/IDE in dev).
 */
type AppAttribution = { name: string; path: string };
let parentAttribution: Promise<AppAttribution> | undefined;
export async function detectResponsibleMacApp(): Promise<AppAttribution> {
  if (process.platform !== "darwin") return { name: "", path: "" };
  const envApp = process.env[envName("APP_PATH")];
  if (envApp) {
    const clean = envApp.replace(/\/+$/, "");
    const base = path.basename(clean, ".app") || "Unswitch";
    return { name: base, path: clean };
  }
  return parentAttribution ??= inspectParentApps();
}

async function inspectParentApps(): Promise<AppAttribution> {
  try {
    let pid = process.pid;
    let bestAppPath = "";
    const seen = new Set<number>();
    for (let i = 0; i < 20 && pid > 1 && !seen.has(pid); i++) {
      seen.add(pid);
      const { stdout } = await execFileAsync(PS_BIN, ["-o", "ppid=,comm=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1500,
        env: observerChildEnv(),
      });
      const match = stdout.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) break;
      const ppid = Number(match[1]);
      const comm = match[2].trim();
      const idx = comm.indexOf(".app/");
      if (idx !== -1) {
        bestAppPath = comm.slice(0, idx + 4);
      } else if (comm.endsWith(".app")) {
        bestAppPath = comm;
      }
      if (!Number.isFinite(ppid) || ppid <= 1 || ppid === pid) break;
      pid = ppid;
    }
    if (bestAppPath) {
      return { name: path.basename(bestAppPath, ".app"), path: bestAppPath };
    }
  } catch {
    // Fall through to executable fallback.
  }
  return { name: "Unswitch", path: process.execPath };
}

export type PrivacyPane = "accessibility" | "screen-recording" | "input-monitoring";
export interface PermissionRequestResult {
  ok: boolean;
  granted: boolean;
  prompted: PrivacyPane[];
  openedPane: PrivacyPane | null;
  responsibleAppName: string;
  responsibleAppPath: string;
}
type ObserverQueryAction = PrivacyPane | "setup-prompts";
function mergeAppAttribution(current: AppAttribution, data: Record<string, unknown> | undefined): AppAttribution {
  if (data && typeof data.responsibleAppName === "string" && data.responsibleAppName) {
    return {
      name: data.responsibleAppName,
      path: typeof data.responsibleAppPath === "string" ? data.responsibleAppPath : current.path,
    };
  }
  return current;
}
async function observerPermissionQuery(action?: ObserverQueryAction): Promise<string> {
  const child = await getBrokerClient().spawnSandboxed({ kind: "native-observer", action: action ?? "status" });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), action ? 7_000 : 5_000);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 32 * 1024) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      if (code !== 0 || bytes > 32 * 1024) reject(new Error("Observer permission check did not complete."));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end();
  });
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class NativeObserverBridge {
  private child: BrokerChildHandle | null = null;
  private pending = new Map<string, PendingRpc>();
  private seq = 0;
  private syncEpoch = 0;
  private readonly enqueueLifecycle = createAsyncQueue();
  private buildError?: string;
  private starting = false;
  private stopping = false;
  private lastSync: { enabled: boolean; settings: FastForwardSettings } | null = null;
  private computerUseCue: { active: boolean; label: string; escHint: string; liveDesktop?: boolean } = {
    active: false,
    label: "",
    escHint: "Esc to stop",
  };
  private onHotkey?: () => void;
  private onHotkeyTestDetected?: (info: { hotkey: string; mode: string }) => void;
  private onHotkeyBlocked?: (info: { reason: "secure-input" | "blocked-app"; app: string }) => void;
  private onEscape?: () => void;
  private onDesktopEscape?: () => void;
  private onObservationState?: (observing: boolean) => void;
  private onOverlayLost?: (label: string) => void;
  private onPermissionRequired?: (permission: "screen-recording", responsibleAppName: string) => void;
  private observing = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private crashTimestamps: number[] = [];
  private lastSnapshotError: string | null = null;
  private lastSnapshotSkipReason: string | null = null;

  get isObserving(): boolean {
    return this.isRunning && this.observing;
  }

  get isComputerUseCaptureReady(): boolean {
    return (
      this.isRunning &&
      this.lastSync?.enabled === true &&
      this.lastSync.settings.computerUseEnabled === true &&
      !this.lastSync.settings.paused
    );
  }

  get snapshotError(): string | null {
    return this.lastSnapshotError;
  }

  get snapshotSkipReason(): string | null {
    return this.lastSnapshotSkipReason;
  }

  setHandlers(handlers: {
    onHotkey: () => void;
    onHotkeyTestDetected?: (info: { hotkey: string; mode: string }) => void;
    onHotkeyBlocked?: (info: { reason: "secure-input" | "blocked-app"; app: string }) => void;
    onEscape: () => void;
    onDesktopEscape?: () => void;
    onObservationState?: (observing: boolean) => void;
    onOverlayLost?: (label: string) => void;
    onPermissionRequired?: (permission: "screen-recording", responsibleAppName: string) => void;
  }): void {
    this.onHotkey = handlers.onHotkey;
    this.onHotkeyTestDetected = handlers.onHotkeyTestDetected;
    this.onHotkeyBlocked = handlers.onHotkeyBlocked;
    this.onEscape = handlers.onEscape;
    this.onDesktopEscape = handlers.onDesktopEscape;
    this.onObservationState = handlers.onObservationState;
    this.onOverlayLost = handlers.onOverlayLost;
    this.onPermissionRequired = handlers.onPermissionRequired;
  }

  get isRunning(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  /** What the next-clicks experiment wants from the helper, or null while it is off. It runs even when Fast-Forward is off. */
  private nextClicks: { hints: boolean; onEvent: (event: Record<string, unknown>) => void } | null = null;

  async setNextClicks(want: { hints: boolean; onEvent: (event: Record<string, unknown>) => void } | null): Promise<void> {
    this.nextClicks = want;
    const { enabled, settings } = this.lastSync ?? { enabled: false, settings: DEFAULT_FASTFORWARD_SETTINGS };
    await this.sync(enabled, settings);
  }

  showNextClicks(screen: number, picks: { index: number; confirm: boolean }[]): void {
    if (!this.isRunning || !this.nextClicks?.hints) return;
    this.child!.stdin.write(encodeJsonLine({ cmd: "next_clicks_show", screen, picks }));
  }

  private wanted(enabled: boolean, settings: FastForwardSettings): boolean {
    return (enabled && this.needsHelper(settings)) || (process.platform === "darwin" && this.nextClicks !== null);
  }

  private needsHelper(settings: FastForwardSettings): boolean {
    return (
      process.platform === "darwin" &&
      !settings.paused && (settings.computerUseEnabled || settings.promptPrepEnabled || settings.ghostTextEnabled)
    );
  }

  // Helper start/stop operations are serialized via `enqueueLifecycle = createAsyncQueue()`.

  async sync(enabled: boolean, settings: FastForwardSettings): Promise<void> {
    const epoch = ++this.syncEpoch;
    this.lastSync = { enabled, settings };
    return this.enqueueLifecycle(async () => {
      // Skip superseded intermediate sync calls so a late sync(true) never restarts after sync(false).
      if (epoch !== this.syncEpoch) return;
      if (!this.wanted(enabled, settings)) {
        await this.stopLocked();
        return;
      }
      if (!this.isRunning) {
        const started = await this.start();
        if (!started || epoch !== this.syncEpoch) {
          if (epoch !== this.syncEpoch) await this.stopLocked();
          return;
        }
      }
      const t = translator(user(LOCAL_USER).settings.locale);
      const obsKeyText = settings.hotkey === "alt-shift-f" ? "⌥⇧F" : t("plugin.fastforward.rightOption");
      const obsLabel = t("plugin.fastforward.observingMac");
      const obsHint = t("plugin.fastforward.toReview");
      await this.call("configure", {
        config: {
          computerUseEnabled: enabled && settings.computerUseEnabled,
          promptPrepEnabled: enabled && settings.promptPrepEnabled,
          ghostTextEnabled: enabled && settings.ghostTextEnabled,
          nextClicks: this.nextClicks !== null,
          nextClickHints: this.nextClicks?.hints === true,
          paused: settings.paused,
          hotkey: settings.hotkey,
          recorderScreens: settings.recorderScreens,
          shareTypedContext: settings.shareTypedContext,
          onDeviceCompletions: settings.onDeviceCompletions,
          dictionaryCompletions: settings.dictionaryCompletions,
          localLLMEnabled: settings.localLLMEnabled,
          localLLMModel: settings.localLLMModel,
          extraBlockedBundleIds: settings.extraBlockedBundleIds,
          observationLabel: obsLabel,
          observationKeyText: obsKeyText,
          observationHint: obsHint,
        },
      }).catch(() => undefined);
      if (this.computerUseCue.active && settings.computerUseEnabled) {
        const cue = this.computerUseCue;
        const rendered = await this.renderComputerUseOverlay(cue);
        if (cue.liveDesktop && !rendered && this.computerUseCue === cue) this.onOverlayLost?.(cue.label);
      }
    });
  }

  private async start(): Promise<boolean> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.isRunning) return Promise.resolve(true);
    let child: BrokerChildHandle;
    this.starting = true;
    try {
      child = await getBrokerClient().spawnSandboxed({ kind: "native-observer", action: "run" });
      this.buildError = undefined;
    } catch (error) {
      this.buildError = error instanceof Error ? error.message : "The native observer could not start.";
      this.starting = false;
      return false;
    }

    return new Promise((resolve) => {
      this.child = child;
      let settled = false;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.starting = false;
        clearTimeout(readyTimer);
        resolve(ok);
      };

      const readyTimer = setTimeout(() => { finish(false); child.kill("SIGKILL"); }, 6000);
      readyTimer.unref();

      attachJsonLineReader(child.stdout, (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.event === "ready") return finish(true);
        if (typeof msg.event === "string" && msg.event.startsWith("next_clicks_")) return this.nextClicks?.onEvent(msg);
        if (msg.event === "hotkey_triggered") return this.onHotkey?.();
        if (msg.event === "hotkey_test_detected") {
          return this.onHotkeyTestDetected?.({
            hotkey: typeof msg.hotkey === "string" ? msg.hotkey : "right-option",
            mode: typeof msg.mode === "string" ? msg.mode : "inactive",
          });
        }
        if (msg.event === "hotkey_blocked") {
          return this.onHotkeyBlocked?.({
            reason: msg.reason === "secure-input" ? "secure-input" : "blocked-app",
            app: typeof msg.app === "string" ? msg.app : "",
          });
        }
        if (msg.event === "hardware_escape") return this.onEscape?.();
        if (msg.event === "desktop_escape") return this.onDesktopEscape?.();
        if (msg.event === "live_desktop_overlay_lost" && this.computerUseCue.liveDesktop) return this.onOverlayLost?.(this.computerUseCue.label);
        if (msg.event === "hardware_escape_state" && msg.ready === false) return this.onOverlayLost?.(this.computerUseCue.label);
        if (msg.event === "observation_state") {
          this.observing = msg.observing === true;
          return this.onObservationState?.(this.observing);
        }
        if (msg.event === "permission_required" && msg.permission === "screen-recording") {
          // Probe TCC in a fresh process: if macOS now reports Screen Recording granted while this
          // long-running helper cached false, permissions() restarts the helper so the next tap works.
          void this.permissions()
            .then((perms) => {
              if (!perms.screenRecording) {
                this.onPermissionRequired?.("screen-recording", perms.responsibleAppName || "Unswitch");
              }
            })
            .catch(() => {
              this.onPermissionRequired?.("screen-recording", "Unswitch");
            });
          return;
        }
        if (typeof msg.reply === "string") {
          const entry = this.pending.get(msg.reply);
          if (!entry) return;
          this.pending.delete(msg.reply);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      });

      child.stdin.on("error", () => undefined);
      (child as EventEmitter).on("error", (err: Error) => {
        this.buildError = err.message;
        finish(false);
      });
      (child as EventEmitter).on("exit", () => {
        const wasCurrentChild = this.child === child;
        const wasObserving = wasCurrentChild && this.observing;
        if (wasCurrentChild) {
          this.child = null;
          this.observing = false;
        }
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error("The native observer exited."));
        }
        this.pending.clear();
        if (wasObserving) {
          this.onObservationState?.(false);
        }
        if (!this.stopping) {
          this.onOverlayLost?.(this.computerUseCue.label);
          if (wasCurrentChild && this.lastSync && this.wanted(this.lastSync.enabled, this.lastSync.settings)) {
            const now = Date.now();
            this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < 60_000);
            if (this.crashTimestamps.length < 4 && !this.restartTimer) {
              this.crashTimestamps.push(now);
              const delay = [500, 1500, 3000, 5000][this.crashTimestamps.length - 1] ?? 5000;
              this.restartTimer = setTimeout(() => {
                this.restartTimer = null;
                if (this.stopping || this.isRunning) return;
                const saved = this.lastSync;
                if (!saved || !this.wanted(saved.enabled, saved.settings)) return;
                void this.sync(saved.enabled, saved.settings).catch(() => undefined);
              }, delay);
              this.restartTimer.unref();
            }
          }
        }
        finish(false);
      });
    });
  }

  private async stopLocked(): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.stopping = true;
    try {
    if (this.computerUseCue.active) this.onOverlayLost?.(this.computerUseCue.label);
    this.computerUseCue = { ...this.computerUseCue, active: false, label: "" };
    const child = this.child;
    if (!child) return;

    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      (child as EventEmitter).once("exit", () => resolve());
    });

    // Ask the helper to cleanly await any in-flight startCapture() + SCStream.stopCapture()
    // before we close stdin or signal it, avoiding macOS replayd orphaned stream leaks.
    if (this.isRunning) {
      await this.call("quit", {}, 3_600).catch(() => undefined);
    }

    if (this.child === child) this.child = null;
    try {
      child.stdin.end();
    } catch {
      // Ignore write error on closing pipe.
    }

    // Give graceful teardown time to complete before escalating SIGTERM -> SIGKILL.
    const waitExit = async (ms: number): Promise<boolean> => {
      if (child.exitCode !== null) return true;
      let timer: NodeJS.Timeout | undefined;
      const done = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), ms);
        }),
      ]);
      if (timer) clearTimeout(timer);
      return done;
    };

    if (!(await waitExit(500))) {
      try {
        if (child.exitCode === null) child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      if (!(await waitExit(1_500))) {
        try {
          if (child.exitCode === null) child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await waitExit(500);
      }
    }
    } finally {
      this.stopping = false;
    }
  }

  /** Gracefully stops the native observer and awaits ScreenCaptureKit teardown. */
  async stopAsync(): Promise<void> {
    this.syncEpoch++;
    this.observing = false;
    this.lastSync = null;
    this.crashTimestamps = [];
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    return this.enqueueLifecycle(() => this.stopLocked());
  }

  /** A running helper never sees a permission that was allowed later, so a new one takes its place. */
  private async restart(saved: { enabled: boolean; settings: FastForwardSettings }): Promise<void> {
    const epoch = this.syncEpoch;
    await this.stopAsync();
    // Settings that changed meanwhile win.
    if (this.syncEpoch === epoch + 1) await this.sync(saved.enabled, saved.settings);
  }

  /** Synchronous stop for process exit hooks: closes stdin and sends SIGTERM immediately. */
  stop(): void {
    this.syncEpoch++;
    this.observing = false;
    this.lastSync = null;
    this.crashTimestamps = [];
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin.write(`${JSON.stringify({ cmd: "quit" })}\n`);
      child.stdin.end();
    } catch {
      // Ignore write error on closing pipe.
    }
    try {
      if (child.exitCode === null) child.kill("SIGTERM");
    } catch {
      // Already exited.
    }
    setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }, 1_500).unref();
  }

  private call(cmd: string, extra: Record<string, unknown> = {}, timeoutMs = 8_000): Promise<Record<string, unknown>> {
    if (!this.isRunning || !this.child) return Promise.reject(new Error("Native observer is not running."));
    const id = `rpc_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Native observer timed out on ${cmd}.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(encodeJsonLine({ id, cmd, ...extra }));
    });
  }

  private async parsePermissionsData(data: Record<string, unknown>, running: boolean): Promise<NativePermissions> {
    const name = typeof data.responsibleAppName === "string" ? data.responsibleAppName : "";
    const appPath = typeof data.responsibleAppPath === "string" ? data.responsibleAppPath : "";
    const fallback = name && appPath ? { name, path: appPath } : await detectResponsibleMacApp();
    const eventTapMode =
      data.eventTapMode === "active" || data.eventTapMode === "listen-only"
        ? data.eventTapMode
        : "inactive";
    return {
      supported: true,
      running,
      accessibility: data.accessibility === true,
      screenRecording: data.screenRecording === true,
      inputMonitoring: data.inputMonitoring === true,
      secureInput: data.secureInput === true,
      onDeviceModelAvailable: data.onDeviceModelAvailable === true,
      frontmostApp: typeof data.frontmostApp === "string" ? data.frontmostApp : "",
      frontmostBundleId: typeof data.frontmostBundleId === "string" ? data.frontmostBundleId : "",
      bufferedScreens: Number(data.bufferedScreens) || 0,
      bufferedEvents: Number(data.bufferedEvents) || 0,
      observing: data.observing === true,
      responsibleAppName: name || fallback.name,
      responsibleAppPath: appPath || fallback.path,
      eventTapActive: data.eventTapActive === true,
      eventTapMode,
      ...(typeof data.macOSMajorVersion === "number" && Number.isFinite(data.macOSMajorVersion)
        ? { macOSMajorVersion: data.macOSMajorVersion }
        : {}),
    };
  }

  private checking?: Promise<NativePermissions>;
  permissions(): Promise<NativePermissions> {
    return this.checking ??= this.checkPermissions().finally(() => { this.checking = undefined; });
  }
  private async checkPermissions(): Promise<NativePermissions> {
    if (process.platform !== "darwin") {
      return {
        supported: false,
        running: false,
        accessibility: false,
        screenRecording: false,
        inputMonitoring: false,
        secureInput: false,
        onDeviceModelAvailable: false,
        frontmostApp: "",
        frontmostBundleId: "",
        bufferedScreens: 0,
        bufferedEvents: 0,
        responsibleAppName: "",
        responsibleAppPath: "",
        buildError: this.buildError,
      };
    }
    if (this.isRunning) {
      try {
        const reply = await this.call("permissions", {}, 4_000);
        const live = await this.parsePermissionsData((reply.data ?? {}) as Record<string, unknown>, true);
        // macOS caches CGPreflightScreenCaptureAccess() per process for the lifetime of the process.
        // If any permission currently reports false in the long-running helper, probe once in a fresh
        // child process; if macOS now reports granted, restart the helper immediately so capture activates.
        if (!live.screenRecording || !live.accessibility || !live.inputMonitoring) {
          {
            const epoch = this.syncEpoch;
            const savedSync = this.lastSync;
            try {
              const raw = await observerPermissionQuery();
              const fresh = await this.parsePermissionsData(JSON.parse(raw) as Record<string, unknown>, true);
              const gained =
                (fresh.screenRecording && !live.screenRecording) ||
                (fresh.accessibility && !live.accessibility) ||
                (fresh.inputMonitoring && !live.inputMonitoring);
              if (gained && this.syncEpoch === epoch && savedSync) {
                await this.restart(savedSync);
                return { ...fresh, running: this.isRunning };
              }
            } catch {
              // Keep live snapshot.
            }
          }
        }
        return live;
      } catch (err) {
        const attr = await detectResponsibleMacApp();
        return {
          supported: true,
          running: this.isRunning,
          accessibility: false,
          screenRecording: false,
          inputMonitoring: false,
          secureInput: false,
          onDeviceModelAvailable: false,
          frontmostApp: "",
          frontmostBundleId: "",
          bufferedScreens: 0,
          bufferedEvents: 0,
          responsibleAppName: attr.name,
          responsibleAppPath: attr.path,
          buildError: err instanceof Error ? err.message : undefined,
        };
      }
    }

    // Even when the daemon is stopped/paused, probe live macOS TCC status if the helper is already built.
    {
      try {
        const raw = await observerPermissionQuery();
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return this.parsePermissionsData(parsed, false);
      } catch {
        // Fall through to pure-Node attribution fallback.
      }
    }

    const attr = await detectResponsibleMacApp();
    return {
      supported: true,
      running: false,
      accessibility: false,
      screenRecording: false,
      inputMonitoring: false,
      secureInput: false,
      onDeviceModelAvailable: false,
      frontmostApp: "",
      frontmostBundleId: "",
      bufferedScreens: 0,
      bufferedEvents: 0,
      responsibleAppName: attr.name,
      responsibleAppPath: attr.path,
      buildError: this.buildError,
    };
  }

  /**
   * Triggers macOS's TCC registration & prompt APIs (`AXIsProcessTrustedWithOptions`,
   * `CGRequestListenEventAccess`, and `SCShareableContent` + `CGRequestScreenCaptureAccess`)
   * so macOS adds the responsible app into System Settings -> Privacy & Security, then opens
   * the exact privacy pane unless already granted.
   */
  async requestPermission(kind: PrivacyPane): Promise<PermissionRequestResult> {
    if (process.platform !== "darwin") {
      return { ok: false, granted: false, prompted: [], openedPane: null, responsibleAppName: "", responsibleAppPath: "" };
    }

    let granted = false;
    let attr = await detectResponsibleMacApp();

    if (this.isRunning && kind === "screen-recording") {
      // Unthrottled fresh check first in case Screen Recording was already granted while this daemon cached false.
      try {
        const raw = await observerPermissionQuery();
        const fresh = JSON.parse(raw) as Record<string, unknown>;
        attr = mergeAppAttribution(attr, fresh);
        if (fresh.screenRecording === true) {
          if (this.lastSync) await this.restart(this.lastSync);
          return {
            ok: true,
            granted: true,
            prompted: [],
            openedPane: null,
            responsibleAppName: attr.name,
            responsibleAppPath: attr.path,
          };
        }
      } catch {
        // Continue to request permission below.
      }
    }

    if (this.isRunning) {
      let calledDaemon = false;
      try {
        const reply = await this.call("request_permission", { kind }, kind === "screen-recording" ? 6_000 : 5_000);
        calledDaemon = true;
        granted = reply.granted === true;
        attr = mergeAppAttribution(attr, (reply.data ?? {}) as Record<string, unknown>);
      } catch {
        // Fall back to one-shot spawn when Screen Recording call fails on the live daemon.
      }
      if (!calledDaemon && kind === "screen-recording") {
        try {
          const raw = await observerPermissionQuery(kind);
          const parsed = JSON.parse(raw) as { granted?: boolean; data?: Record<string, unknown> };
          granted = parsed.granted === true;
          attr = mergeAppAttribution(attr, parsed.data);
          if (granted && this.isRunning && this.lastSync) await this.restart(this.lastSync);
        } catch {
          // Still open the System Settings pane below.
        }
      }
    } else {
      try {
        const raw = await observerPermissionQuery(kind);
        const parsed = JSON.parse(raw) as { granted?: boolean; data?: Record<string, unknown> };
        granted = parsed.granted === true;
        attr = mergeAppAttribution(attr, parsed.data);
      } catch {
        // Still open the System Settings pane below.
      }
    }

    if (granted) {
      return {
        ok: true,
        granted: true,
        prompted: [],
        openedPane: null,
        responsibleAppName: attr.name,
        responsibleAppPath: attr.path,
      };
    }
    const opened = await openMacPrivacyPane(kind);
    return {
      ok: opened,
      granted: false,
      prompted: [kind],
      openedPane: opened ? kind : null,
      responsibleAppName: attr.name,
      responsibleAppPath: attr.path,
    };
  }

  /**
   * Coordinates prompts for multiple macOS privacy permissions in one pass (used when enabling
   * Computer Use or Fast-Forward) and opens the first missing System Settings pane.
   */
  async requestPermissions(kinds: PrivacyPane[]): Promise<PermissionRequestResult> {
    const ordered: PrivacyPane[] = [];
    const seen = new Set<PrivacyPane>();
    for (const k of kinds) {
      if ((k === "accessibility" || k === "input-monitoring" || k === "screen-recording") && !seen.has(k)) {
        seen.add(k);
        ordered.push(k);
      }
    }
    if (process.platform !== "darwin" || ordered.length === 0) {
      return { ok: false, granted: false, prompted: [], openedPane: null, responsibleAppName: "", responsibleAppPath: "" };
    }

    const perms = await this.permissions();
    let attr = perms.responsibleAppName
      ? { name: perms.responsibleAppName, path: perms.responsibleAppPath }
      : await detectResponsibleMacApp();
    const isPermGranted = (k: PrivacyPane) =>
      k === "accessibility"
        ? perms.accessibility
        : k === "input-monitoring"
          ? perms.inputMonitoring
          : perms.screenRecording;
    const missing = ordered.filter((k) => !isPermGranted(k));
    if (missing.length === 0) {
      return {
        ok: true,
        granted: true,
        prompted: [],
        openedPane: null,
        responsibleAppName: attr.name,
        responsibleAppPath: attr.path,
      };
    }

    let allGranted = false;
    if (this.isRunning) {
      try {
        const reply = await this.call("request_permission", { kinds: missing }, 7_000);
        allGranted = reply.granted === true;
        attr = mergeAppAttribution(attr, (reply.data ?? {}) as Record<string, unknown>);
      } catch {
        // Still open the first missing System Settings pane below.
      }
    } else {
      try {
        const raw = await observerPermissionQuery(missing.length === 1 ? missing[0] : "setup-prompts");
        const parsed = JSON.parse(raw) as { granted?: boolean; data?: Record<string, unknown> };
        allGranted = parsed.granted === true;
        attr = mergeAppAttribution(attr, parsed.data);
      } catch {
        // Still open the first missing System Settings pane below.
      }
    }

    if (allGranted) {
      return {
        ok: true,
        granted: true,
        prompted: [],
        openedPane: null,
        responsibleAppName: attr.name,
        responsibleAppPath: attr.path,
      };
    }
    const firstMissing = missing[0];
    const opened = await openMacPrivacyPane(firstMissing);
    return {
      ok: opened,
      granted: false,
      prompted: missing,
      openedPane: opened ? firstMissing : null,
      responsibleAppName: attr.name,
      responsibleAppPath: attr.path,
    };
  }

  async snapshotEpisode(): Promise<Episode | null> {
    this.lastSnapshotError = null;
    this.lastSnapshotSkipReason = null;
    if (!this.isRunning) {
      if (this.buildError) {
        this.lastSnapshotError = this.buildError;
      } else if (this.crashTimestamps.length > 0 || this.restartTimer !== null) {
        this.lastSnapshotError = "Native observer restarted after an unexpected exit.";
      }
      return null;
    }
    try {
      const reply = await this.call("snapshot_episode", {}, 15_000);
      const data = (reply.data ?? {}) as {
        screens?: unknown[];
        events?: ActivityEvent[];
        skipReason?: unknown;
      };
      this.lastSnapshotSkipReason = typeof data.skipReason === "string" && data.skipReason.trim() ? data.skipReason.trim() : null;
      const screens: RecordedScreen[] = Array.isArray(data.screens)
        ? data.screens.flatMap((raw) => {
            if (!raw || typeof raw !== "object") return [];
            const s = raw as Record<string, unknown>;
            if (typeof s.app !== "string" || typeof s.window !== "string" || typeof s.text !== "string") return [];
            const clickX = typeof s.clickX === "number" && Number.isFinite(s.clickX) ? Math.min(1, Math.max(0, s.clickX)) : undefined;
            const clickY = typeof s.clickY === "number" && Number.isFinite(s.clickY) ? Math.min(1, Math.max(0, s.clickY)) : undefined;
            return [{
              time: typeof s.time === "number" && Number.isFinite(s.time) ? s.time : Date.now(),
              app: s.app,
              ...(typeof s.bundleId === "string" ? { bundleId: s.bundleId } : {}),
              window: s.window,
              text: s.text,
              ...(typeof s.keyframeJpegBase64 === "string" && s.keyframeJpegBase64.length > 0
                ? { keyframeJpegBase64: s.keyframeJpegBase64 }
                : {}),
              ...(isKeyframeTrigger(s.keyframeTrigger) ? { keyframeTrigger: s.keyframeTrigger } : {}),
              ...(clickX !== undefined && clickY !== undefined ? { clickX, clickY } : {}),
            }];
          })
        : [];
      return {
        screens,
        events: Array.isArray(data.events) ? data.events : [],
      };
    } catch (err) {
      this.lastSnapshotError = err instanceof Error ? err.message : "The native observer stopped unexpectedly.";
      return null;
    }
  }

  /**
   * One redacted capture of the frontmost window, with the helper's record of which window it is.
   * Null means the helper declined (a blocked app is in front, Secure Input is on, no frame yet) or
   * is not running. Callers must treat null as "no capture", never as a cue to capture some other way.
   */
  async captureRedactedScreenshot(maxSide = 1280): Promise<RedactedCapture | null> {
    if (!this.isRunning) return null;
    try {
      const reply = await this.call("redacted_screenshot", { maxSide }, 6_000);
      return this.parseRedactedReply(reply);
    } catch {
      return null;
    }
  }

  private parseRedactedReply(reply: Record<string, unknown>): RedactedCapture | null {
    if (
      reply.ok !== true ||
      reply.redactionStatus !== "complete" ||
      typeof reply.jpegBase64 !== "string" ||
      reply.jpegBase64.length === 0
    ) {
      return null;
    }
    const rawBounds = reply.bounds && typeof reply.bounds === "object" ? (reply.bounds as Record<string, unknown>) : undefined;
    const bounds =
      rawBounds &&
      typeof rawBounds.x === "number" &&
      typeof rawBounds.y === "number" &&
      typeof rawBounds.width === "number" &&
      typeof rawBounds.height === "number" &&
      Number.isFinite(rawBounds.x) &&
      Number.isFinite(rawBounds.y) &&
      rawBounds.width > 0 &&
      rawBounds.height > 0
        ? { x: rawBounds.x, y: rawBounds.y, width: rawBounds.width, height: rawBounds.height }
        : undefined;
    const timingsMs = parseCaptureTimings(reply.timingsMs);
    return {
      jpegBase64: reply.jpegBase64,
      app: typeof reply.app === "string" ? reply.app : undefined,
      bundleId: typeof reply.bundleId === "string" ? reply.bundleId : undefined,
      windowTitle: typeof reply.window === "string" ? reply.window : undefined,
      windowId: typeof reply.windowId === "string" ? reply.windowId : undefined,
      ...(bounds ? { bounds } : {}),
      ...(typeof reply.imageWidth === "number" && Number.isFinite(reply.imageWidth) && reply.imageWidth > 0 ? { imageWidth: reply.imageWidth } : {}),
      ...(typeof reply.imageHeight === "number" && Number.isFinite(reply.imageHeight) && reply.imageHeight > 0 ? { imageHeight: reply.imageHeight } : {}),
      ...(timingsMs ? { timingsMs } : {}),
    };
  }

  /**
   * Captures one on-demand, password-redacted single-window screenshot via macOS ScreenCaptureKit.
   * Works whenever Computer Use is enabled and the observer helper is running, even when passive
   * Fast-Forward observation is off. Returns `null` only if the helper cannot be reached.
   */
  async captureWindowScreenshot(
    opts: { windowId?: string; app?: string; bundleId?: string; maxSide?: number } = {},
  ): Promise<WindowScreenshotOutcome | null> {
    if (
      !this.isRunning &&
      !this.stopping &&
      this.lastSync?.enabled &&
      !this.lastSync.settings.paused &&
      this.lastSync.settings.computerUseEnabled &&
      process.platform === "darwin"
    ) {
      await this.sync(this.lastSync.enabled, this.lastSync.settings).catch(() => undefined);
    }
    if (!this.isRunning) return null;
    let numericId: number | undefined;
    if (opts.windowId) {
      const m = /^(?:w-)?(\d+)$/.exec(opts.windowId.trim());
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 0xffffffff) numericId = parsed;
      }
    }
    try {
      const reply = await this.call(
        "capture_window_screenshot",
        {
          ...(numericId !== undefined ? { windowId: numericId } : {}),
          ...(opts.app ? { app: opts.app } : {}),
          ...(opts.bundleId ? { bundleId: opts.bundleId } : {}),
          maxSide: opts.maxSide ?? 1600,
        },
        10_000,
      );
      const capture = this.parseRedactedReply(reply);
      if (capture) return { ok: true, capture };
      if (reply.ok === true && reply.redactionStatus !== "complete") {
        return {
          ok: false,
          errorCode: "REDACTION_INCOMPLETE",
          message:
            typeof reply.error === "string" && reply.error.trim()
              ? reply.error
              : "Redacted capture could not be verified as complete.",
        };
      }
      return {
        ok: false,
        errorCode: typeof reply.errorCode === "string" ? reply.errorCode : "CAPTURE_FAILED",
        message: typeof reply.error === "string" && reply.error.trim() ? reply.error : "Could not capture a redacted screenshot.",
      };
    } catch {
      return null;
    }
  }

  async expectExternalInput(untilMs?: number, leaseId?: string): Promise<void> {
    if (!this.isRunning) return;
    await this.call("expect_external_input", { ...(untilMs ? { untilMs } : {}), ...(leaseId ? { leaseId } : {}) }, 2_000).catch(() => undefined);
  }

  /**
   * Shows, updates, or hides the native macOS click-through Computer Use status pill ("Esc to stop").
   * Returns true when rendered by the native macOS overlay so the web UI avoids showing a duplicate banner.
   */
  async setComputerUseOverlay(state: { active: boolean; label?: string; escHint?: string; liveDesktop?: boolean }): Promise<boolean> {
    this.computerUseCue = {
      active: state.active,
      label: state.label ?? "",
      escHint: state.escHint ?? this.computerUseCue.escHint ?? "Esc to stop",
      liveDesktop: state.active && state.liveDesktop === true,
    };
    if (
      state.active &&
      !this.isRunning &&
      !this.stopping &&
      this.lastSync?.enabled &&
      !this.lastSync.settings.paused &&
      this.lastSync.settings.computerUseEnabled &&
      process.platform === "darwin"
    ) {
      await this.sync(this.lastSync.enabled, this.lastSync.settings).catch(() => undefined);
    }
    if (!this.isRunning) return false;
    return this.renderComputerUseOverlay(this.computerUseCue);
  }

  private async renderComputerUseOverlay(cue: typeof this.computerUseCue): Promise<boolean> {
    try {
      const reply = await this.call("computer_use_overlay", { ...cue }, 2_000);
      // Older helpers acknowledge receipt without checking that the panels are visible.
      return reply.ok === true && (!cue.liveDesktop || reply.liveDesktopVisible === true);
    } catch {
      return false;
    }
  }

  /**
   * Minimizes verified Unswitch browser windows via macOS Accessibility during Computer Use
   * and restores them cleanly when finished, paused, cancelled, or awaiting user approval.
   */
  async setUnswitchWindowMinimized(minimized: boolean, opts?: { bringToFront?: boolean }): Promise<boolean> {
    if (process.platform !== "darwin") return false;
    if (
      minimized &&
      !this.isRunning &&
      !this.stopping &&
      this.lastSync?.enabled &&
      !this.lastSync.settings.paused &&
      this.lastSync.settings.computerUseEnabled
    ) {
      await this.sync(this.lastSync.enabled, this.lastSync.settings).catch(() => undefined);
    }
    if (!this.isRunning) return false;
    try {
      const reply = await this.call(
        "unswitch_window_visibility",
        { minimized, ...(opts?.bringToFront ? { bringToFront: true } : {}) },
        2_000,
      );
      return reply.ok === true && reply.applied === true;
    } catch {
      return false;
    }
  }

  private async runHelperCleanup(cmd: "stop_observation" | "forget", args: Record<string, unknown> = {}): Promise<void> {
    if (this.starting || this.stopping) {
      await this.enqueueLifecycle(async () => undefined);
    }
    if (!this.isRunning) return;
    let reply: Record<string, unknown>;
    try {
      reply = await this.call(cmd, args, 5_000);
    } catch (err) {
      await this.stopAsync().catch(() => undefined);
      throw err instanceof Error ? err : new Error(`Native observer ${cmd} failed.`);
    }
    if (reply.ok !== true) {
      const msg = typeof reply.error === "string" && reply.error.trim() ? reply.error.trim() : `Native observer ${cmd} failed.`;
      await this.stopAsync().catch(() => undefined);
      throw new Error(msg);
    }
  }

  async stopObservation(): Promise<void> {
    await this.runHelperCleanup("stop_observation");
  }

  async startHotkeyTest(
    seconds = 20,
  ): Promise<{ ok: boolean; eventTapActive: boolean; eventTapMode: "active" | "listen-only" | "inactive" }> {
    if (!this.isRunning) {
      return { ok: false, eventTapActive: false, eventTapMode: "inactive" };
    }
    try {
      const reply = await this.call("test_hotkey", { seconds }, 4_000);
      const mode =
        reply.eventTapMode === "active" || reply.eventTapMode === "listen-only"
          ? reply.eventTapMode
          : "inactive";
      return {
        ok: reply.ok === true,
        eventTapActive: reply.eventTapActive === true,
        eventTapMode: mode,
      };
    } catch {
      return { ok: false, eventTapActive: false, eventTapMode: "inactive" };
    }
  }

  async forget(seconds = 3600): Promise<void> {
    await this.runHelperCleanup("forget", { seconds });
  }
}

export const observerBridge = new NativeObserverBridge();

process.on("exit", () => observerBridge.stop());
let exitingOnSignal = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  const onSignal = () => {
    if (exitingOnSignal) return;
    exitingOnSignal = true;
    // Cap teardown wait so shutdown never hangs if a child RPC stalls.
    const cap = setTimeout(() => {
      process.off(sig, onSignal);
      process.kill(process.pid, sig);
    }, 4_500);
    cap.unref();
    void observerBridge.stopAsync().finally(() => {
      clearTimeout(cap);
      process.off(sig, onSignal);
      process.kill(process.pid, sig);
    });
  };
  process.on(sig, onSignal);
}

/**
 * Cross-platform Accessibility-only fallback when running outside macOS: reads the focused
 * non-blocked, non-Unswitch window's accessibility tree via agent-desktop without probing background apps.
 */
export async function collectFallbackEpisodeDetailed(settings: FastForwardSettings): Promise<FallbackEpisodeResult> {
  if (!locateAgentDesktop()) {
    await refreshDesktopLocation().catch(() => undefined);
  }
  const binary = locateAgentDesktop();
  if (!binary) {
    console.warn("[fastforward] fallback capture skipped: agent-desktop binary not located");
    return { episode: { screens: [], events: [] }, failure: "no-binary" };
  }

  const hostPlatform = detectHostPlatform();
  const scope = await beginDesktopScope("observer", undefined, true);
  try {
    const policy = { extraBlocked: settings.extraBlockedBundleIds, ownPorts: ownPorts() };
    const listed = await listUsableDesktopWindows({
      binary,
      scope,
      policy,
      hostPlatform,
      runCommand: runADCommand,
    });
    if (!listed.ok) {
      if (listed.failure === "list-failed") {
        console.warn("[fastforward] fallback list-windows failed:", listed.detail);
      } else {
        console.warn("[fastforward] fallback capture found 0 non-blocked/non-self windows (raw:", listed.rawCount, ")");
      }
      return {
        episode: { screens: [], events: [] },
        failure: listed.failure,
        detail: listed.detail,
      };
    }

    const screens: RecordedScreen[] = [];
    const now = Date.now();
    const targets = selectFallbackWindows(listed.windows, 4);

    for (const win of targets) {
      const snap = await snapshotDesktopWindow({
        binary,
        scope,
        win,
        policy,
        time: now,
        runCommand: runADCommand,
      });
      if (!snap.ok) continue;
      screens.push(snap.screen);
      if (screens.length >= 1) break;
    }

    if (screens.length === 0) {
      console.warn("[fastforward] fallback snapshot produced no text across", targets.length, "window(s)");
      return { episode: { screens: [], events: [] }, failure: "snapshot-empty" };
    }

    return { episode: { screens, events: [] } };
  } finally {
    await eraseDesktopState({ scope });
  }
}

/** Opens the exact macOS System Settings privacy pane for Accessibility / Screen Recording / Input Monitoring. */
export function openMacPrivacyPane(kind: "accessibility" | "screen-recording" | "input-monitoring"): Promise<boolean> {
  return getBrokerClient().call<boolean>("mac.openWindow", { destination: kind }).catch(() => false);
}

/** Reveals Unswitch.app in Finder so the user can re-add it in System Settings when needed. */
export function revealMacAppInFinder(): Promise<boolean> {
  return getBrokerClient().call<boolean>("mac.openWindow", { destination: "reveal-app" }).catch(() => false);
}

/** Queries whether the installed Unswitch.app bundle uses an ad-hoc code signature. */
export async function fetchMacAppSigningStatus(): Promise<{ adHocSigned: boolean }> {
  try {
    const res = await getBrokerClient().call<{ adHocSigned?: boolean }>("mac.appSigningStatus", {});
    return { adHocSigned: res?.adHocSigned === true };
  } catch {
    return { adHocSigned: false };
  }
}

/** Return the user to the local app after a global hotkey. */
export function focusUnswitchWindow(): void {
  if (detectHostPlatform() === "win32") {
    void getBrokerClient().call("agentDesktop.focusApp", {}).catch(() => undefined);
    return;
  }
  void getBrokerClient().call("mac.openWindow", { destination: "app" }).catch(() => undefined);
}
