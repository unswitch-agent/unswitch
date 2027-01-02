// Authenticated NDJSON RPC bridge between the outside Vault Broker (running in Unswitch WSL 2)
// and the native Windows tray launcher (`Launcher.cs`).
//
// Security properties:
// - Rides exclusively over the inherited anonymous stdin/stdout pipes between `Launcher.cs` and
//   the outside Vault Broker (zero TCP ports, zero firewall prompts, zero mounted drives or WSL interop).
//   The launcher attaches only the folders the person shares (`windows-folders.ts`).
// - The sandboxed runtime runs with `stdin: "ignore"` and never sees `launcherSecret`, and the
//   broker prefixes runtime output with `[runtime] `, so an untrusted runtime cannot spoof or
//   intercept bridge frames.
// - Every request, response, and asynchronous event is authenticated with HMAC-SHA256 keyed by the
//   per-launch 256-bit `launcherSecret`, with monotonic sequence numbers on events.

import { createHmac, randomUUID } from "node:crypto";
import { sameSecret } from "./protocol.ts";

export const WIN_HOST_PREFIX = "__UNSWITCH_WIN_HOST__ ";
const MAX_BRIDGE_LINE_BYTES = 32 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 32;

export interface WinHostRequestFrame {
  id: string;
  op: string;
  body: string;
  mac: string;
}

export interface WinHostReplyFrame {
  type: "reply";
  id: string;
  ok: boolean;
  body: string;
  mac: string;
}

export interface WinHostEventFrame {
  type: "event";
  event: string;
  seq: number;
  body: string;
  mac: string;
}

export interface WinFolderListing {
  path: string;
  home: string;
  folders: string[];
  places: { name: string; path: string }[];
  unreadable: boolean;
  /** Windows, programs, app data or the whole home folder, wherever Windows keeps them. */
  protected: boolean;
}

export interface WinFolder {
  path: string;
  volume: string;
  id: string;
}

export interface WinObservationActivity {
  kind: "clicked" | "typed" | "copied";
  time: number;
  app: string;
  window?: string;
  detail: string;
  x?: number;
  y?: number;
  clickX?: number;
  clickY?: number;
  jpegBase64?: string;
}

export interface WinOverlayStateOptions {
  active: boolean;
  /** `liveDesktop` replies true only once every screen shows the pill, and no other style can replace it. */
  style?: "observation" | "computerUse" | "liveDesktop";
  label?: string;
  keyText?: string;
  hintText?: string;
}

export interface WinObservationWatchOptions {
  active: boolean;
  shareTypedContext?: boolean;
  extraBlocked?: string[];
  ownPorts?: number[];
}

export interface WinCaptureWindowOptions {
  app?: string;
  maxSide?: number;
  clickX?: number;
  clickY?: number;
  redactRects?: Array<{ x: number; y: number; width: number; height: number }>;
  extraBlocked?: string[];
  ownPorts?: number[];
}

export interface WinCaptureWindowResult {
  ok: boolean;
  jpegBase64?: string;
  app?: string;
  window?: string;
  width?: number;
  height?: number;
  reason?: string;
}

/** One Live Desktop window, as listed by agent-desktop: `windowId` is the HWND in decimal. */
export interface WinLiveWindowOptions {
  windowId: string;
  /** The window must belong to one of these apps. The launcher checks its process. */
  apps: string[];
  extraBlocked: string[];
  ownPorts: number[];
}

export interface WinLiveCapture {
  ok: true;
  jpegBase64: string;
  app: string;
  windowId: string;
  pid: number;
  window: string;
  bounds: { x: number; y: number; width: number; height: number };
  imageWidth: number;
  imageHeight: number;
  timingsMs: { preScanMs?: number; captureMs?: number; postScanMs?: number; encodeMs?: number };
}

export interface WinLiveInspection {
  ok: true;
  app: string;
  pid: number;
  windowTitle: string;
  focused: boolean;
  dialogOpen: boolean;
  defaultButtonLabel: string;
  focusedRole?: string;
  focusedLabel?: string;
  focusedIsSecure?: boolean;
  /** Opaque launcher identity, only issued for a focused writable field. Never sent to a model. */
  focusedId?: string;
  /** The window shows web pages. */
  webWindow?: boolean;
  /** "plain" takes a new value. An empty or formatted page box needs real keystrokes. The text itself is never reported. */
  focusedText?: "none" | "plain" | "rich";
  role?: string;
  label?: string;
  isSecure?: boolean;
  isButtonLike?: boolean;
  isCanvasLike?: boolean;
}

export type WinLiveFailure = { ok: false; errorCode: string; partial?: boolean };

export type WinHostBridgeEvent =
  | { event: "hardware_escape_state" | "hardware_escape"; ready?: boolean }
  | { event: "live_indicator_lost" }
  | { event: "fastforward_hotkey"; hotkey?: string }
  | { event: "observation_activity"; data: WinObservationActivity };

export function hmacWinHost(secret: string, message: string): string {
  return createHmac("sha256", Buffer.from(secret, "utf8")).update(message, "utf8").digest("hex");
}

export function signWinHostRequest(secret: string, id: string, op: string, body: string): string {
  return hmacWinHost(secret, `winhost:req:${id}:${op}:${body}`);
}

export function verifyWinHostRequest(secret: string, frame: Partial<WinHostRequestFrame>): boolean {
  return (
    typeof frame.id === "string" &&
    frame.id.length > 0 &&
    typeof frame.op === "string" &&
    frame.op.length > 0 &&
    typeof frame.body === "string" &&
    typeof frame.mac === "string" &&
    sameSecret(frame.mac, signWinHostRequest(secret, frame.id, frame.op, frame.body))
  );
}

export function signWinHostReply(secret: string, id: string, ok: boolean, body: string): string {
  return hmacWinHost(secret, `winhost:res:${id}:${ok ? "1" : "0"}:${body}`);
}

export function verifyWinHostReply(secret: string, frame: Partial<WinHostReplyFrame>): boolean {
  return (
    frame.type === "reply" &&
    typeof frame.id === "string" &&
    typeof frame.ok === "boolean" &&
    typeof frame.body === "string" &&
    typeof frame.mac === "string" &&
    sameSecret(frame.mac, signWinHostReply(secret, frame.id, frame.ok, frame.body))
  );
}

export function signWinHostEvent(secret: string, seq: number, event: string, body: string): string {
  return hmacWinHost(secret, `winhost:evt:${seq}:${event}:${body}`);
}

export function verifyWinHostEvent(secret: string, frame: Partial<WinHostEventFrame>): boolean {
  return (
    frame.type === "event" &&
    typeof frame.seq === "number" &&
    Number.isSafeInteger(frame.seq) &&
    frame.seq > 0 &&
    typeof frame.event === "string" &&
    frame.event.length > 0 &&
    typeof frame.body === "string" &&
    typeof frame.mac === "string" &&
    sameSecret(frame.mac, signWinHostEvent(secret, frame.seq, frame.event, frame.body))
  );
}

export interface WinHostExecOptions {
  args: string[];
  scope?: string;
  session?: string;
  stdinB64?: string;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
}

export interface WinHostExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface PendingCall {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

export class WinHostBridge {
  private readonly secret: string;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private onEvent?: (evt: WinHostBridgeEvent) => void;
  private readonly pending = new Map<string, PendingCall>();
  private lastEventSeq = 0;
  private parts: Buffer[] = [];
  private lineBytes = 0;
  private closed = false;
  private readonly onData: (chunk: Buffer | string) => void;
  private readonly onEnd: () => void;
  private readonly onError: () => void;

  constructor(opts: {
    secret: string;
    input: NodeJS.ReadableStream;
    output: NodeJS.WritableStream;
    onEvent?: (evt: WinHostBridgeEvent) => void;
  }) {
    if (!opts.secret) throw new Error("WinHostBridge requires a non-empty HMAC secret.");
    this.secret = opts.secret;
    this.input = opts.input;
    this.output = opts.output;
    this.onEvent = opts.onEvent;

    this.onData = (chunk) => this.handleChunk(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    this.onEnd = () => this.close("Windows host launcher disconnected.");
    this.onError = () => this.close("Windows host launcher pipe error.");

    this.input.on("data", this.onData);
    this.input.on("end", this.onEnd);
    this.input.on("close", this.onEnd);
    this.input.on("error", this.onError);
    // Never removed: this stream also carries log lines, and a later write to a broken pipe must not end the broker.
    this.output.on("error", this.onError);
    if (typeof (this.input as { resume?: () => void }).resume === "function") {
      (this.input as { resume: () => void }).resume();
    }
  }

  get connected(): boolean {
    return !this.closed;
  }

  setEventListener(listener: ((evt: WinHostBridgeEvent) => void) | undefined): void {
    this.onEvent = listener;
  }

  close(reason = "Windows host bridge closed."): void {
    if (this.closed) return;
    this.closed = true;
    this.input.off("data", this.onData);
    this.input.off("end", this.onEnd);
    this.input.off("close", this.onEnd);
    this.input.off("error", this.onError);
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(new Error(reason));
    }
    this.onEvent?.({ event: "hardware_escape_state", ready: false });
  }

  /** Joins a line once, when its end arrives. A line over the limit is skipped up to its end. */
  private handleChunk(chunk: Buffer): void {
    let offset = 0;
    while (!this.closed && offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset);
      const part = chunk.subarray(offset, nl === -1 ? chunk.length : nl);
      this.lineBytes += part.length;
      if (this.lineBytes > MAX_BRIDGE_LINE_BYTES) this.parts = [];
      else this.parts.push(part);
      if (nl === -1) return;
      const line = this.lineBytes > MAX_BRIDGE_LINE_BYTES ? "" : Buffer.concat(this.parts, this.lineBytes).toString("utf8").trim();
      this.parts = [];
      this.lineBytes = 0;
      if (line) this.handleLine(line);
      offset = nl + 1;
    }
  }

  private handleLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return; // Ignore non-JSON noise on stdin.
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const obj = raw as Record<string, unknown>;

    if (obj.type === "reply") {
      const frame = obj as Partial<WinHostReplyFrame>;
      if (!verifyWinHostReply(this.secret, frame)) return;
      const pending = this.pending.get(frame.id!);
      if (!pending) return;
      this.pending.delete(frame.id!);
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      let parsed: Record<string, unknown> = {};
      try {
        const decoded = JSON.parse(frame.body!);
        if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
          parsed = decoded as Record<string, unknown>;
        }
      } catch {
        pending.reject(new Error("Invalid JSON payload from Windows launcher."));
        return;
      }
      if (!frame.ok) {
        const msg = typeof parsed.error === "string" && parsed.error ? parsed.error : "Windows host operation failed.";
        pending.reject(new Error(msg));
        return;
      }
      pending.resolve(parsed);
      return;
    }

    if (obj.type === "event") {
      const frame = obj as Partial<WinHostEventFrame>;
      if (!verifyWinHostEvent(this.secret, frame)) return;
      if (frame.seq! <= this.lastEventSeq) return;
      this.lastEventSeq = frame.seq!;
      let parsed: Record<string, unknown> = {};
      try {
        const decoded = JSON.parse(frame.body!);
        if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
          parsed = decoded as Record<string, unknown>;
        }
      } catch {
        return; // Ignore malformed event payload.
      }
      if (frame.event === "hardware_escape_state") {
        this.onEvent?.({ event: "hardware_escape_state", ready: parsed.ready === true });
      } else if (frame.event === "hardware_escape") {
        this.onEvent?.({ event: "hardware_escape" });
      } else if (frame.event === "live_indicator_lost") {
        this.onEvent?.({ event: "live_indicator_lost" });
      } else if (frame.event === "fastforward_hotkey") {
        this.onEvent?.({
          event: "fastforward_hotkey",
          ...(typeof parsed.hotkey === "string" ? { hotkey: parsed.hotkey } : {}),
        });
      } else if (frame.event === "observation_activity") {
        const kind = parsed.kind === "clicked" || parsed.kind === "typed" || parsed.kind === "copied" ? parsed.kind : null;
        const app = typeof parsed.app === "string" ? parsed.app : "";
        const detail = typeof parsed.detail === "string" ? parsed.detail : "";
        const time = typeof parsed.time === "number" && Number.isFinite(parsed.time) ? parsed.time : Date.now();
        if (kind && app && detail) {
          this.onEvent?.({
            event: "observation_activity",
            data: {
              kind,
              time,
              app,
              detail,
              ...(typeof parsed.window === "string" ? { window: parsed.window } : {}),
              ...(typeof parsed.x === "number" && Number.isFinite(parsed.x) ? { x: parsed.x } : {}),
              ...(typeof parsed.y === "number" && Number.isFinite(parsed.y) ? { y: parsed.y } : {}),
              ...(typeof parsed.clickX === "number" && Number.isFinite(parsed.clickX) ? { clickX: parsed.clickX } : {}),
              ...(typeof parsed.clickY === "number" && Number.isFinite(parsed.clickY) ? { clickY: parsed.clickY } : {}),
              ...(typeof parsed.jpegBase64 === "string" && parsed.jpegBase64 ? { jpegBase64: parsed.jpegBase64 } : {}),
            },
          });
        }
      }
    }
  }

  private call(
    op: string,
    payload: Record<string, unknown>,
    opts: { timeoutMs?: number; reqId?: string; signal?: AbortSignal; onAbort?: () => void } = {},
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error("Windows desktop launcher is not connected."));
    }
    if (opts.signal?.aborted) {
      return Promise.reject(new Error("Operation was aborted."));
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(new Error("Too many pending Windows host requests."));
    }
    const id = opts.reqId ?? randomUUID();
    const body = JSON.stringify(payload);
    const mac = signWinHostRequest(this.secret, id, op, body);
    const timeoutMs = Math.max(500, Math.min(op === "storage_recovery" ? 910_000 : 180_000, opts.timeoutMs ?? 15_000));

    return new Promise((resolve, reject) => {
      const finishReject = (err: Error) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        cleanupAbort?.();
        reject(err);
      };
      const timer = setTimeout(() => {
        opts.onAbort?.();
        finishReject(new Error(`Windows host ${op} timed out.`));
      }, timeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (opts.signal) {
        const sig = opts.signal;
        const abortHandler = () => {
          opts.onAbort?.();
          finishReject(new Error("Desktop operation aborted."));
        };
        sig.addEventListener("abort", abortHandler, { once: true });
        cleanupAbort = () => sig.removeEventListener("abort", abortHandler);
      }

      this.pending.set(id, { resolve, reject, timer, cleanupAbort });
      try {
        const line = `${WIN_HOST_PREFIX}${JSON.stringify({ id, op, body, mac } satisfies WinHostRequestFrame)}\n`;
        this.output.write(line);
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error("Failed writing to Windows host pipe."));
      }
    });
  }

  /** Startup readiness check on the launcher pipe. */
  async ping(timeoutMs = 15_000): Promise<boolean> {
    const res = await this.call("ping", {}, { timeoutMs });
    return res.ready === true;
  }

  /** Startup-only operations on the broker's authenticated pipe. Never expose these via runtime RPC. */
  async storageSlot(slot: string, create: boolean): Promise<{
    key: Buffer;
    status: { backend: "windows-dpapi"; detail: string };
  }> {
    if (!/^[0-9a-f]{32}$/.test(slot) || typeof create !== "boolean") throw new Error("Invalid Windows storage slot.");
    const { key } = await this.call("storage_slot", { slot, create }, { timeoutMs: 30_000 });
    if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid Windows device key.");
    return {
      key: Buffer.from(key, "hex"),
      status: { backend: "windows-dpapi", detail: "Protected by Windows DPAPI for this user." },
    };
  }

  async storageRecovery(offer: string | null): Promise<string> {
    if (offer !== null && !/^[0-9a-f]{64}$/.test(offer)) throw new Error("Invalid recovery request.");
    // The launcher requires the size of the data it says will be encrypted, and a new profile has none.
    const { code } = await this.call("storage_recovery", { offer, bytes: 0 }, { timeoutMs: 910_000 });
    if (typeof code !== "string" || !/^[0-9a-f]{64}$/.test(code) || (offer !== null && !sameSecret(code, offer))) {
      throw new Error("Recovery code confirmation failed.");
    }
    return code;
  }

  async confirm(message: string, title: string, timeoutMs = 95_000): Promise<boolean> {
    const res = await this.call("confirm", { message, title, timeoutMs }, { timeoutMs: timeoutMs + 5_000 });
    return res.confirmed === true;
  }

  /** Folder names on the Windows side. Without a path, the person's home folder. */
  async listFolders(path: string): Promise<WinFolderListing> {
    const res = await this.call("list_folders", { path }, { timeoutMs: 15_000 });
    const text = (value: unknown) => typeof value === "string" ? value : "";
    return {
      path: text(res.path),
      home: text(res.home),
      folders: Array.isArray(res.folders) ? res.folders.map(text).filter(Boolean) : [],
      places: Array.isArray(res.places) ? res.places.map(place => ({ name: text(place?.name), path: text(place?.path) })) : [],
      unreadable: res.unreadable === true,
      protected: res.protected === true,
    };
  }

  /** The real location and identity of a folder that may be shared. With `attach`, the runtime's Linux system can open it too. */
  async openFolder(path: string, attach: boolean): Promise<WinFolder> {
    const { path: real, volume, id } = await this.call("open_folder", { path, attach }, { timeoutMs: 25_000 });
    if (typeof real !== "string" || typeof volume !== "string" || !volume || typeof id !== "string" || !id) {
      throw new Error("Windows did not identify this folder. Restart Unswitch and try again.");
    }
    return { path: real, volume, id };
  }

  /** Something picked in the file menu a moment ago. The launcher refuses every other location. */
  async seeHandedFile(path: string): Promise<{ path: string; folder: boolean; file: boolean; bytes: number; id: string; closed: boolean }> {
    const res = await this.call("see_handed_file", { path }, { timeoutMs: 10_000 });
    if (typeof res.path !== "string" || typeof res.id !== "string" || !res.id || typeof res.bytes !== "number") throw new Error("This file could not be found.");
    return { path: res.path, folder: res.folder === true, file: res.folder !== true, bytes: res.bytes, id: res.id, closed: res.protected === true };
  }

  async readHandedFile(path: string, id: string, offset: number, length: number): Promise<Buffer> {
    const { b64 } = await this.call("read_handed_file", { path, id, offset, length }, { timeoutMs: 60_000 });
    if (typeof b64 !== "string") throw new Error("This file could not be read.");
    return Buffer.from(b64, "base64");
  }

  /** A part of the picture that someone just took of their screen, and the size of all of it. The launcher forgets it with the last part. */
  async readHandedPicture(id: string, offset: number, length: number): Promise<{ part: Buffer; bytes: number }> {
    const { b64, bytes } = await this.call("read_handed_picture", { id, offset, length }, { timeoutMs: 30_000 });
    if (typeof b64 !== "string" || typeof bytes !== "number") throw new Error("This picture could not be read.");
    return { part: Buffer.from(b64, "base64"), bytes };
  }

  /** The names in the file menu, last used first. Windows reads them from its own settings. */
  async setFileMenu(menu: { send: string; all: string; skills: readonly { id: string; name: string }[] }): Promise<void> {
    await this.call("file_menu", menu, { timeoutMs: 15_000 });
  }

  async detachFolders(paths: string[]): Promise<void> {
    await this.call("detach_folders", { paths }, { timeoutMs: 25_000 });
  }

  async locateAgentDesktop(overridePath?: string): Promise<string | null> {
    const res = await this.call("agent_desktop_locate", overridePath ? { overridePath } : {}, { timeoutMs: 5_000 });
    return typeof res.path === "string" && res.path.trim() ? res.path.trim() : null;
  }

  async execAgentDesktop(opts: WinHostExecOptions): Promise<WinHostExecResult> {
    const reqId = randomUUID();
    const res = await this.call(
      "agent_desktop_exec",
      {
        args: opts.args,
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(opts.session ? { session: opts.session } : {}),
        ...(opts.stdinB64 ? { stdinB64: opts.stdinB64 } : {}),
        timeoutMs: opts.timeoutMs,
        maxBytes: opts.maxBytes,
      },
      {
        reqId,
        timeoutMs: opts.timeoutMs + 5_000,
        signal: opts.signal,
        onAbort: () => {
          void this.killAgentDesktop({ reqId }).catch(() => undefined);
        },
      },
    );
    const stdoutB64 = typeof res.stdoutB64 === "string" ? res.stdoutB64 : "";
    const stderrB64 = typeof res.stderrB64 === "string" ? res.stderrB64 : "";
    return {
      code: typeof res.code === "number" ? res.code : 1,
      stdout: stdoutB64 ? Buffer.from(stdoutB64, "base64").toString("utf8") : "",
      stderr: stderrB64 ? Buffer.from(stderrB64, "base64").toString("utf8") : "",
      timedOut: res.timedOut === true,
    };
  }

  async killAgentDesktop(filter: { reqId?: string; scope?: string } = {}): Promise<void> {
    await this.call("agent_desktop_kill", filter, { timeoutMs: 3_000 });
  }

  async hasTailscale(): Promise<boolean> {
    return (await this.call("tailscale_locate", {}, { timeoutMs: 5_000 })).installed === true;
  }

  /** The launcher refuses every command that pairing doesn't need. */
  async runTailscale(args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
    const { code, stdoutB64, stderrB64 } = await this.call("tailscale_exec", { args, timeoutMs }, { timeoutMs: timeoutMs + 5_000 });
    const text = (value: unknown) => typeof value === "string" ? Buffer.from(value, "base64").toString("utf8") : "";
    return { code: typeof code === "number" ? code : 1, stdout: text(stdoutB64), stderr: text(stderrB64) };
  }

  /**
   * Has Tailscale on Windows pass connections on to the same port in WSL, for as long as the launcher runs. False when
   * another program on Windows has that port. The launcher first checks that this certificate answers there.
   */
  async forwardTailscale(port: number, hostname: string, certSha256: string): Promise<boolean> {
    const { state, detail } = await this.call("tailscale_forward", { port, hostname, certSha256 }, { timeoutMs: 60_000 });
    if (state === "ready") return true;
    if (state === "port_taken") return false;
    if (state === "unreachable") throw new Error("Windows can't reach Unswitch in WSL. Restart Unswitch and try again.");
    throw new Error(typeof detail === "string" && detail ? detail : "Tailscale on Windows did not pass connections on.");
  }

  async lookupApp(input: string): Promise<{ app: string; bundleId: string } | null> {
    const res = await this.call("lookup_app", { input }, { timeoutMs: 5_000 });
    if (typeof res.app === "string" && res.app && typeof res.bundleId === "string" && res.bundleId) {
      return { app: res.app, bundleId: res.bundleId };
    }
    return null;
  }

  async launchApp(bundleId: string): Promise<void> {
    await this.call("launch_app", { bundleId }, { timeoutMs: 8_000 });
  }

  async setEscapeWatch(active: boolean): Promise<boolean> {
    const res = await this.call("escape_watch", { active }, { timeoutMs: 5_000 });
    return res.ready === true;
  }

  async setHotkeyWatch(active: boolean, focusOnHotkey = true): Promise<boolean> {
    const res = await this.call("hotkey_watch", { active, focusOnHotkey }, { timeoutMs: 5_000 });
    return res.ready === true;
  }

  async focusUnswitch(): Promise<boolean> {
    const res = await this.call("focus_unswitch", {}, { timeoutMs: 3_000 });
    return res.focused === true;
  }

  async setOverlayState(opts: WinOverlayStateOptions): Promise<boolean> {
    const res = await this.call(
      "overlay_state",
      {
        active: opts.active === true,
        ...(opts.style ? { style: opts.style } : {}),
        ...(typeof opts.label === "string" ? { label: opts.label } : {}),
        ...(typeof opts.keyText === "string" ? { keyText: opts.keyText } : {}),
        ...(typeof opts.hintText === "string" ? { hintText: opts.hintText } : {}),
      },
      { timeoutMs: 12_000 },
    );
    return res.rendered === true;
  }

  async setObservationWatch(opts: WinObservationWatchOptions): Promise<boolean> {
    const res = await this.call(
      "observation_watch",
      {
        active: opts.active === true,
        shareTypedContext: opts.shareTypedContext === true,
        ...(Array.isArray(opts.extraBlocked) ? { extraBlocked: opts.extraBlocked } : {}),
        ...(Array.isArray(opts.ownPorts) ? { ownPorts: opts.ownPorts } : {}),
      },
      { timeoutMs: 5_000 },
    );
    return res.ready === true;
  }

  async captureWindow(opts: WinCaptureWindowOptions = {}): Promise<WinCaptureWindowResult> {
    const res = await this.call(
      "capture_window",
      {
        ...(typeof opts.app === "string" ? { app: opts.app } : {}),
        ...(typeof opts.maxSide === "number" ? { maxSide: opts.maxSide } : {}),
        ...(typeof opts.clickX === "number" ? { clickX: opts.clickX } : {}),
        ...(typeof opts.clickY === "number" ? { clickY: opts.clickY } : {}),
        ...(Array.isArray(opts.redactRects) ? { redactRects: opts.redactRects } : {}),
        ...(Array.isArray(opts.extraBlocked) ? { extraBlocked: opts.extraBlocked } : {}),
        ...(Array.isArray(opts.ownPorts) ? { ownPorts: opts.ownPorts } : {}),
      },
      { timeoutMs: 8_000 },
    );
    return {
      ok: res.ok === true,
      ...(typeof res.jpegBase64 === "string" ? { jpegBase64: res.jpegBase64 } : {}),
      ...(typeof res.app === "string" ? { app: res.app } : {}),
      ...(typeof res.window === "string" ? { window: res.window } : {}),
      ...(typeof res.width === "number" ? { width: res.width } : {}),
      ...(typeof res.height === "number" ? { height: res.height } : {}),
      ...(typeof res.reason === "string" ? { reason: res.reason } : {}),
    };
  }

  /** A password-masked picture of one window, checked before and after. Refused unless the Live pill is visible. */
  async captureLiveWindow(opts: WinLiveWindowOptions & { maxSide?: number }, signal?: AbortSignal): Promise<WinLiveCapture | WinLiveFailure> {
    const res = await this.call("capture_live_window", { ...opts }, { timeoutMs: 12_000, signal });
    const number = (key: string) => (typeof res[key] === "number" && Number.isFinite(res[key]) ? res[key] : undefined);
    const text = (key: string) => (typeof res[key] === "string" ? res[key] : undefined);
    const [jpegBase64, app, windowId, window] = [text("jpegBase64"), text("app"), text("windowId"), text("window")];
    const [pid, x, y, width, height, imageWidth, imageHeight] =
      [number("pid"), number("x"), number("y"), number("width"), number("height"), number("imageWidth"), number("imageHeight")];
    if (
      res.ok !== true || !jpegBase64 || !app || !windowId || window === undefined || !pid || x === undefined || y === undefined ||
      !width || !height || !imageWidth || !imageHeight
    ) {
      return { ok: false, errorCode: text("errorCode") || "CAPTURE_FAILED" };
    }
    return {
      ok: true, jpegBase64, app, windowId, pid, window, imageWidth, imageHeight,
      bounds: { x, y, width, height },
      timingsMs: {
        preScanMs: number("preScanMs"), captureMs: number("captureMs"), postScanMs: number("postScanMs"), encodeMs: number("encodeMs"),
      },
    };
  }

  /** Names the control at a screen point, the focused control and any dialog's default button. Sends no input. */
  async inspectLiveWindow(opts: WinLiveWindowOptions & { x?: number; y?: number }, signal?: AbortSignal): Promise<WinLiveInspection | WinLiveFailure> {
    const res = await this.call("inspect_live_window", { ...opts }, { timeoutMs: 7_000, signal });
    const text = (key: string) => (typeof res[key] === "string" ? res[key] : undefined);
    const flag = (key: string) => (typeof res[key] === "boolean" ? res[key] : undefined);
    const windowTitle = text("windowTitle");
    const app = text("app");
    if (res.ok !== true || !app || typeof res.pid !== "number" || windowTitle === undefined) {
      return { ok: false, errorCode: text("errorCode") || "INSPECTION_FAILED" };
    }
    return {
      ok: true,
      app,
      pid: res.pid,
      windowTitle,
      focused: res.focused === true,
      dialogOpen: res.dialogOpen === true,
      defaultButtonLabel: text("defaultButtonLabel") ?? "",
      focusedRole: text("focusedRole"),
      focusedLabel: text("focusedLabel"),
      focusedIsSecure: flag("focusedIsSecure"),
      focusedId: text("focusedId"),
      webWindow: flag("webWindow"),
      ...(res.focusedText === "none" || res.focusedText === "plain" || res.focusedText === "rich" ? { focusedText: res.focusedText } : {}),
      role: text("role"),
      label: text("label"),
      isSecure: flag("isSecure"),
      isButtonLike: flag("isButtonLike"),
      isCanvasLike: flag("isCanvasLike"),
    };
  }

  /** Each chunk requires the exact focused field verified before the first one. */
  async typeLiveText(
    opts: WinLiveWindowOptions & { text: string; toEnd: boolean; focusedId: string },
    signal?: AbortSignal,
  ): Promise<{ ok: true; app: string } | WinLiveFailure> {
    const res = await this.call("type_live_text", { ...opts }, { timeoutMs: 8_000, signal });
    if (res.ok === true && typeof res.app === "string") return { ok: true, app: res.app };
    return {
      ok: false,
      errorCode: typeof res.errorCode === "string" && res.errorCode ? res.errorCode : "TYPE_FAILED",
      ...(res.partial === true ? { partial: true } : {}),
    };
  }

  /** Whether Windows starts the launcher when this user signs in. */
  async autostartEnabled(): Promise<boolean> {
    const res = await this.call("autostart_status", {}, { timeoutMs: 5_000 });
    return res.enabled === true;
  }

  async setAutostart(enabled: boolean): Promise<void> {
    await this.call("autostart_set", { enabled }, { timeoutMs: 5_000 });
  }

  /** Starts the signed update in a window of its own. It replaces this process when it is done. */
  async installUpdate(version: string): Promise<void> {
    await this.call("install_update", { version }, { timeoutMs: 10_000 });
  }

  async setWindowOpacity(opacity: number): Promise<boolean> {
    const clamped = Number.isFinite(opacity) ? Math.max(0.2, Math.min(1, opacity)) : 1;
    const res = await this.call("window_opacity", { opacity: clamped }, { timeoutMs: 3_000 });
    return res.applied === true;
  }
}
