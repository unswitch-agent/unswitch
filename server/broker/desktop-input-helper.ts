// Broker-only persistent client for the macOS fast input helper (`unswitch-input`).
// Security invariants:
// - Started and owned exclusively inside the Vault Broker under its own Seatbelt profile (`desktop-input`,
//   zero network, zero file writes, own signing identifier `com.unswitch.input-helper` and sealed digest).
// - Its stdin/stdout pipe is never exposed to the runtime, and `sanitizeSpawnProfile` rejects any runtime
//   attempt to start a `desktop-input` child.
// - On cancel, abort, Escape, or crash during a drag/held input, held mouse buttons and modifier keys
//   are explicitly released (including spawning a short-lived `--release-inputs` instance if killed mid-drag).
// - Any verification failure or crash fails closed so callers fall back to `agent-desktop`.

import path from "node:path";
import { inputHelperBinary, observerChildEnv } from "../desktop/mac-helper-binary.ts";
import type { WindowBounds } from "../desktop/agent-desktop-parse.ts";
import { spawnWrapped, wrapDesktopInputCommand } from "../security/process-sandbox.ts";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";
import type { CommitElementInspection } from "./desktop-commit-gate.ts";

export interface VerifyWindowResult {
  ok: boolean;
  errorCode?: string;
  windowId?: string;
  pid?: number;
  app?: string;
  bundleId?: string;
  title?: string;
  focused: boolean;
  secureInput: boolean;
  dialogCount: number;
  bounds?: WindowBounds;
}

export interface BrowserTabItem {
  index: number;
  title: string;
  selected: boolean;
  bounds?: WindowBounds;
}

export interface ListBrowserTabsResult {
  ok: boolean;
  errorCode?: string;
  windowId?: string;
  windowTitle: string;
  tabs: BrowserTabItem[];
}

export interface SelectBrowserTabResult {
  ok: boolean;
  selected: boolean;
  title?: string;
  windowTitle?: string;
  method?: string;
  errorCode?: string;
}

export interface DesktopInputHelperClient {
  readonly available: boolean;
  listApps(signal?: AbortSignal): Promise<Record<string, unknown> | null>;
  listWindows(opts: { app?: string; windowId?: string }, signal?: AbortSignal): Promise<Record<string, unknown> | null>;
  verifyWindow(windowId: string, signal?: AbortSignal): Promise<VerifyWindowResult | null>;
  listBrowserTabs?(
    req: { pid: number; bundleId?: string; windowId: string },
    signal?: AbortSignal,
  ): Promise<ListBrowserTabsResult | null>;
  selectBrowserTab?(
    req: { pid: number; bundleId?: string; windowId: string; title: string; tabIndex?: number; allowPhysical: boolean },
    signal?: AbortSignal,
  ): Promise<SelectBrowserTabResult | null>;
  inspectTarget(
    req: { pid: number; bundleId?: string; windowId?: string; x?: number; y?: number },
    signal?: AbortSignal,
  ): Promise<CommitElementInspection | null>;
  mouseClick(
    req: { x: number; y: number; button?: "left" | "right" | "middle"; count?: number; modifiers?: string[] },
    signal?: AbortSignal,
  ): Promise<boolean>;
  hover(req: { x: number; y: number }, signal?: AbortSignal): Promise<boolean>;
  drag(
    req: { fromX: number; fromY: number; toX: number; toY: number; durationMs?: number; dropDelayMs?: number },
    signal?: AbortSignal,
  ): Promise<boolean>;
  mouseWheel(req: { x: number; y: number; dx: number; dy: number }, signal?: AbortSignal): Promise<boolean>;
  press(req: { key: string }, signal?: AbortSignal): Promise<boolean>;
  focusWindow(req: { pid: number; windowId?: string }, signal?: AbortSignal): Promise<boolean>;
  cancelAndRelease(opts?: { hardKill?: boolean }): Promise<void>;
  stop(): Promise<void>;
}

type SpawnedChild = ReturnType<typeof spawnWrapped>;

interface PendingCall {
  resolve: (data: Record<string, unknown> | null) => void;
  wantsRefusal?: boolean;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

const STARTUP_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_TIMEOUT_MS = 2_500;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;

function setRef(target: object | null | undefined, active: boolean): void {
  if (!target) return;
  if (active && "ref" in target && typeof target.ref === "function") target.ref();
  else if (!active && "unref" in target && typeof target.unref === "function") target.unref();
}

function setChildHandlesRef(child: SpawnedChild | null, active: boolean): void {
  if (!child) return;
  setRef(child, active);
  setRef(child.stdin, active);
  setRef(child.stdout, active);
}

function helperEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(observerChildEnv())) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export class BrokerDesktopInputHelper implements DesktopInputHelperClient {
  private child: SpawnedChild | null = null;
  private binaryPath: string | null = null;
  private starting: Promise<boolean> | null = null;
  private pending = new Map<string, PendingCall>();
  private seq = 0;
  private consecutiveFailures = 0;
  private disabledUntil = 0;
  private activeInputCount = 0;
  private activeDrag = false;
  private stopping = false;
  private stops = 0;

  constructor(
    private readonly dataDir: string,
    private readonly resolveBinary: (dir: string) => Promise<{ path: string | null; error?: string }> = inputHelperBinary.resolve,
  ) {}

  get available(): boolean {
    if (process.platform !== "darwin") return false;
    if (this.disabledUntil > Date.now()) return false;
    return true;
  }

  private isAlive(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null && this.child.signalCode === null);
  }

  private noteFailure(): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
      this.disabledUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
    }
  }

  private noteSuccess(): void {
    this.consecutiveFailures = 0;
    this.disabledUntil = 0;
  }

  private async ensureStarted(): Promise<boolean> {
    if (!this.available) return false;
    if (this.isAlive()) return true;
    if (this.starting) return this.starting;
    this.starting = this.startInternal().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startInternal(): Promise<boolean> {
    if (this.stopping) return false;
    const stops = this.stops;
    const binDir = path.join(this.dataDir, "child-work", "input-helper-code");
    const resolved = await this.resolveBinary(binDir).catch(() => ({ path: null }));
    // Checking or compiling the helper can take a while, and a stop does not wait for it.
    if (stops !== this.stops) return false;
    if (!resolved.path) {
      this.noteFailure();
      return false;
    }
    this.binaryPath = resolved.path;
    let child: SpawnedChild;
    try {
      const wrapped = wrapDesktopInputCommand(resolved.path, [], helperEnv(), { dataDir: this.dataDir });
      child = spawnWrapped(wrapped, { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      this.noteFailure();
      return false;
    }

    return new Promise<boolean>((resolve) => {
      this.child = child;
      const onProcessExit = () => {
        try { child.kill("SIGTERM"); } catch { /* Already exited. */ }
      };
      process.once("exit", onProcessExit);
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) {
          this.noteSuccess();
          if (this.pending.size === 0) setChildHandlesRef(child, false);
        } else {
          this.noteFailure();
        }
        resolve(ok);
      };

      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
        done(false);
      }, STARTUP_TIMEOUT_MS);

      child.stdin?.on("error", () => undefined);
      attachJsonLineReader(child.stdout!, (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.event === "ready") {
          done(true);
          return;
        }
        if (typeof msg.reply === "string") {
          const entry = this.pending.get(msg.reply);
          if (!entry) return;
          this.pending.delete(msg.reply);
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          if ((msg.ok === true || entry.wantsRefusal) && msg.data && typeof msg.data === "object") {
            entry.resolve(msg.data as Record<string, unknown>);
          } else {
            entry.resolve(null);
          }
        }
      });

      child.once("error", () => done(false));
      child.once("close", () => {
        process.off("exit", onProcessExit);
        const wasCurrent = this.child === child;
        if (wasCurrent) this.child = null;
        const hadHeldInputs = this.activeDrag || this.activeInputCount > 0;
        this.activeDrag = false;
        this.activeInputCount = 0;
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          entry.resolve(null);
        }
        this.pending.clear();
        if (hadHeldInputs && !this.stopping) {
          // Helper died or was killed mid-drag/mid-click: spawn a short-lived `--release-inputs` instance
          // so no mouse button or modifier key can stay stuck down on the user's desktop.
          void this.spawnReleaseInputs();
        }
        done(false);
      });
    });
  }

  /** Spawns a short-lived sandboxed `--release-inputs` helper to release stuck buttons/modifiers. */
  async spawnReleaseInputs(): Promise<boolean> {
    if (process.platform !== "darwin") return false;
    const bin =
      this.binaryPath ??
      (await this.resolveBinary(path.join(this.dataDir, "child-work", "input-helper-code")).catch(() => ({ path: null }))).path;
    if (!bin) return false;
    try {
      const wrapped = wrapDesktopInputCommand(bin, ["--release-inputs"], helperEnv(), { dataDir: this.dataDir });
      const child = spawnWrapped(wrapped, { stdio: ["ignore", "ignore", "ignore"] });
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
          resolve(false);
        }, 2_000);
        timer.unref?.();
        child.once("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve(code === 0);
        });
      });
    } catch {
      return false;
    }
  }

  private async call(
    op: string,
    payload: Record<string, unknown> = {},
    opts: {
      timeoutMs?: number;
      signal?: AbortSignal;
      mutatesInput?: boolean;
      isDrag?: boolean;
      /** The caller tells the reasons for a refusal apart. Without this a refusal is null, and callers fall back. */
      wantsRefusal?: boolean;
    } = {},
  ): Promise<Record<string, unknown> | null> {
    if (opts.signal?.aborted) return null;
    if (!(await this.ensureStarted())) return null;
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || !this.isAlive()) return null;

    const id = `r${++this.seq}`;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    if (opts.mutatesInput) this.activeInputCount++;
    if (opts.isDrag) this.activeDrag = true;

    try {
      return await new Promise<Record<string, unknown> | null>((resolve) => {
        let settled = false;
        const finish = (res: Record<string, unknown> | null) => {
          if (settled) return;
          settled = true;
          this.pending.delete(id);
          clearTimeout(timer);
          if (opts.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
          if (this.pending.size === 0) setChildHandlesRef(this.child, false);
          if (res !== null) this.noteSuccess();
          resolve(res);
        };

        const onAbort = () => {
          void this.sendCancelFrame();
          finish(null);
        };
        if (opts.signal) {
          if (opts.signal.aborted) {
            finish(null);
            return;
          }
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }

        const timer = setTimeout(() => {
          void this.sendCancelFrame();
          this.noteFailure();
          finish(null);
        }, timeoutMs);

        this.pending.set(id, {
          resolve: finish,
          wantsRefusal: opts.wantsRefusal,
          timer,
          cleanupAbort: opts.signal ? () => opts.signal!.removeEventListener("abort", onAbort) : undefined,
        });
        setChildHandlesRef(child, true);

        try {
          child.stdin!.write(encodeJsonLine({ id, op, ...payload }));
        } catch {
          this.noteFailure();
          finish(null);
        }
      });
    } finally {
      if (opts.mutatesInput) this.activeInputCount = Math.max(0, this.activeInputCount - 1);
      if (opts.isDrag) this.activeDrag = false;
    }
  }

  private sendCancelFrame(): void {
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || !this.isAlive()) return;
    try {
      child.stdin.write(encodeJsonLine({ id: `cancel_${++this.seq}`, op: "cancel" }));
    } catch {
      // Pipe closed; close handler will release held inputs if needed.
    }
  }

  async listApps(signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    return this.call("list_apps", {}, { timeoutMs: 2_500, signal });
  }

  async listWindows(opts: { app?: string; windowId?: string }, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    return this.call(
      "list_windows",
      {
        ...(opts.app ? { app: opts.app } : {}),
        ...(opts.windowId ? { windowId: opts.windowId } : {}),
      },
      { timeoutMs: 3_000, signal },
    );
  }

  async verifyWindow(windowId: string, signal?: AbortSignal): Promise<VerifyWindowResult | null> {
    const raw = await this.call("verify_window", { windowId }, { timeoutMs: 1_500, signal });
    if (!raw || typeof raw.ok !== "boolean") return null;
    const rawBounds = raw.bounds && typeof raw.bounds === "object" ? (raw.bounds as Record<string, unknown>) : null;
    const bounds: WindowBounds | undefined =
      rawBounds &&
      typeof rawBounds.x === "number" &&
      typeof rawBounds.y === "number" &&
      typeof rawBounds.width === "number" &&
      typeof rawBounds.height === "number"
        ? { x: rawBounds.x, y: rawBounds.y, width: rawBounds.width, height: rawBounds.height }
        : undefined;
    return {
      ok: raw.ok,
      ...(typeof raw.errorCode === "string" ? { errorCode: raw.errorCode } : {}),
      ...(typeof raw.windowId === "string" ? { windowId: raw.windowId } : {}),
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
      ...(typeof raw.app === "string" ? { app: raw.app } : {}),
      ...(typeof raw.bundleId === "string" ? { bundleId: raw.bundleId } : {}),
      ...(typeof raw.title === "string" ? { title: raw.title } : {}),
      focused: raw.focused === true,
      secureInput: raw.secureInput === true,
      dialogCount: typeof raw.dialogCount === "number" && Number.isFinite(raw.dialogCount) ? raw.dialogCount : 0,
      ...(bounds ? { bounds } : {}),
    };
  }

  async inspectTarget(
    req: { pid: number; bundleId?: string; windowId?: string; x?: number; y?: number },
    signal?: AbortSignal,
  ): Promise<CommitElementInspection | null> {
    const raw = await this.call(
      "inspect_target",
      {
        pid: req.pid,
        ...(req.bundleId ? { bundleId: req.bundleId } : {}),
        ...(req.windowId ? { windowId: req.windowId } : {}),
        ...(typeof req.x === "number" && typeof req.y === "number" ? { x: req.x, y: req.y } : {}),
      },
      { timeoutMs: 1_500, signal },
    );
    if (!raw || typeof raw.ok !== "boolean") return null;
    const str = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : undefined);
    const bool = (k: string) => (typeof raw[k] === "boolean" ? (raw[k] as boolean) : undefined);
    return {
      ok: raw.ok,
      errorCode: str("errorCode"),
      role: str("role"),
      subrole: str("subrole"),
      label: str("label"),
      isSecure: bool("isSecure"),
      isButtonLike: bool("isButtonLike"),
      isCanvasLike: bool("isCanvasLike"),
      focusedRole: str("focusedRole"),
      focusedLabel: str("focusedLabel"),
      defaultButtonLabel: str("defaultButtonLabel"),
      windowTitle: str("windowTitle"),
      pid: typeof raw.pid === "number" ? raw.pid : undefined,
    };
  }

  async mouseClick(
    req: { x: number; y: number; button?: "left" | "right" | "middle"; count?: number; modifiers?: string[] },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const res = await this.call(
      "mouse_click",
      {
        x: req.x,
        y: req.y,
        button: req.button ?? "left",
        count: req.count ?? 1,
        modifiers: req.modifiers ?? [],
      },
      { timeoutMs: 2_500, signal, mutatesInput: true },
    );
    return res?.dispatched === true;
  }

  async hover(req: { x: number; y: number }, signal?: AbortSignal): Promise<boolean> {
    const res = await this.call("hover", { x: req.x, y: req.y }, { timeoutMs: 1_500, signal, mutatesInput: true });
    return res?.dispatched === true;
  }

  async drag(
    req: { fromX: number; fromY: number; toX: number; toY: number; durationMs?: number; dropDelayMs?: number },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const timeoutMs = Math.max(3_000, (req.durationMs ?? 220) + (req.dropDelayMs ?? 30) + 2_000);
    const res = await this.call(
      "drag",
      {
        fromX: req.fromX,
        fromY: req.fromY,
        toX: req.toX,
        toY: req.toY,
        durationMs: req.durationMs ?? 220,
        dropDelayMs: req.dropDelayMs ?? 30,
      },
      { timeoutMs, signal, mutatesInput: true, isDrag: true },
    );
    return res?.dispatched === true;
  }

  async mouseWheel(req: { x: number; y: number; dx: number; dy: number }, signal?: AbortSignal): Promise<boolean> {
    const res = await this.call(
      "mouse_wheel",
      { x: req.x, y: req.y, dx: req.dx, dy: req.dy },
      { timeoutMs: 1_500, signal, mutatesInput: true },
    );
    return res?.dispatched === true;
  }

  async press(req: { key: string }, signal?: AbortSignal): Promise<boolean> {
    const res = await this.call("press", { key: req.key }, { timeoutMs: 2_000, signal, mutatesInput: true });
    return res?.dispatched === true;
  }

  async focusWindow(req: { pid: number; windowId?: string }, signal?: AbortSignal): Promise<boolean> {
    const res = await this.call(
      "focus_window",
      { pid: req.pid, ...(req.windowId ? { windowId: req.windowId } : {}) },
      { timeoutMs: 2_000, signal },
    );
    return res?.focused === true;
  }

  async listBrowserTabs(
    req: { pid: number; bundleId?: string; windowId: string },
    signal?: AbortSignal,
  ): Promise<ListBrowserTabsResult | null> {
    const raw = await this.call(
      "list_browser_tabs",
      {
        pid: req.pid,
        ...(req.bundleId ? { bundleId: req.bundleId } : {}),
        windowId: req.windowId,
      },
      { timeoutMs: 1_500, signal },
    );
    if (!raw || typeof raw.ok !== "boolean") return null;
    const rawTabs = Array.isArray(raw.tabs) ? raw.tabs : [];
    const tabs: BrowserTabItem[] = [];
    for (const item of rawTabs) {
      if (!item || typeof item !== "object") continue;
      const t = item as Record<string, unknown>;
      if (typeof t.title !== "string" || !t.title.trim()) continue;
      const rb = t.bounds && typeof t.bounds === "object" ? (t.bounds as Record<string, unknown>) : null;
      const bounds: WindowBounds | undefined =
        rb &&
        typeof rb.x === "number" &&
        typeof rb.y === "number" &&
        typeof rb.width === "number" &&
        typeof rb.height === "number"
          ? { x: rb.x, y: rb.y, width: rb.width, height: rb.height }
          : undefined;
      tabs.push({
        index: typeof t.index === "number" ? t.index : tabs.length,
        title: t.title,
        selected: t.selected === true,
        ...(bounds ? { bounds } : {}),
      });
    }
    return {
      ok: raw.ok,
      ...(typeof raw.errorCode === "string" ? { errorCode: raw.errorCode } : {}),
      ...(typeof raw.windowId === "string" ? { windowId: raw.windowId } : {}),
      windowTitle: typeof raw.windowTitle === "string" ? raw.windowTitle : "",
      tabs,
    };
  }

  async selectBrowserTab(
    req: { pid: number; bundleId?: string; windowId: string; title: string; tabIndex?: number; allowPhysical: boolean },
    signal?: AbortSignal,
  ): Promise<SelectBrowserTabResult | null> {
    const raw = await this.call(
      "select_browser_tab",
      {
        pid: req.pid,
        ...(req.bundleId ? { bundleId: req.bundleId } : {}),
        windowId: req.windowId,
        title: req.title,
        ...(typeof req.tabIndex === "number" ? { tabIndex: req.tabIndex } : {}),
        allowPhysical: req.allowPhysical,
      },
      { timeoutMs: 2_500, signal, mutatesInput: req.allowPhysical, wantsRefusal: true },
    );
    if (!raw || typeof raw.ok !== "boolean") return null;
    return {
      ok: raw.ok,
      selected: raw.selected === true,
      ...(typeof raw.title === "string" ? { title: raw.title } : {}),
      ...(typeof raw.windowTitle === "string" ? { windowTitle: raw.windowTitle } : {}),
      ...(typeof raw.method === "string" ? { method: raw.method } : {}),
      ...(typeof raw.errorCode === "string" ? { errorCode: raw.errorCode } : {}),
    };
  }

  async cancelAndRelease(opts: { hardKill?: boolean } = {}): Promise<void> {
    const hadHeld = this.activeDrag || this.activeInputCount > 0;
    const child = this.child;
    if (child && this.isAlive()) {
      this.sendCancelFrame();
      if (opts.hardKill) {
        try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
        if (hadHeld) await this.spawnReleaseInputs();
        return;
      }
      await this.call("release_inputs", { forceAll: true }, { timeoutMs: 800 }).catch(() => null);
      return;
    }
    if (hadHeld) {
      await this.spawnReleaseInputs();
    }
  }

  async stop(): Promise<void> {
    this.stops++;
    this.stopping = true;
    const hadHeld = this.activeDrag || this.activeInputCount > 0;
    const child = this.child;
    try {
      if (child && this.isAlive()) {
        // Keep the event loop alive while awaiting graceful shutdown (`close` / 700ms SIGKILL).
        setChildHandlesRef(child, true);
        this.sendCancelFrame();
        try {
          child.stdin?.write(encodeJsonLine({ id: `quit_${++this.seq}`, op: "quit" }));
          child.stdin?.end();
        } catch {
          // Pipe already closed.
        }
        await new Promise<void>((resolve) => {
          const term = setTimeout(() => {
            try { child.kill("SIGTERM"); } catch { /* Already exited. */ }
          }, 250);
          const kill = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
            resolve();
          }, 700);
          child.once("close", () => {
            clearTimeout(term);
            clearTimeout(kill);
            resolve();
          });
        });
      }
      if (hadHeld) {
        await this.spawnReleaseInputs();
      }
    } finally {
      this.child = null;
      this.activeDrag = false;
      this.activeInputCount = 0;
      this.stopping = false;
    }
  }
}
