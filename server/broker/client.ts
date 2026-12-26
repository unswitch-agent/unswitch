import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { isConnectorRequest } from "./connector-requests.ts";
import { directBinding, requiresDirectAuthorization, type DirectAuthorization } from "./direct-effect.ts";
// Runtime-side client for the outside Vault Broker & Sandbox Supervisor.
//
// The broker starts the runtime with one end of a private socket pair as an inherited descriptor
// (`BROKER_CHANNEL_FD`). This module wraps that descriptor and provides typed RPC, event streaming
// and sibling-spawned child streams over it. There is no socket file to find and no token to
// present: holding the channel is what identifies the runtime.
//
// When running standalone (unit tests without the supervisor), `isBrokerActive()` is false.

import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { type Duplex, PassThrough } from "node:stream";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";
import {
  BROKER_CHANNEL_FD,
  BROKER_ROLE_ENV,
  type AuxiliaryPurpose,
  type BlockedRequest,
  type BrokerFrame,
  MAX_BROKER_FRAME_BYTES,
  type SandboxSpawnRequest,
  type TaskRefusal,
  taskRefusal,
  TaskPermissionRequired,
} from "./protocol.ts";

/** Scoped checks compose when a provider adapter runs inside an authorized tool. */
type Check = () => void | Promise<void>;
interface DispatchPolicy {
  id: string;
  direct?: DirectAuthorization;
  purpose?: AuxiliaryPurpose;
  unattended: boolean;
  assertActive: () => void;
  check: Check;
  signal?: AbortSignal;
  channels: Set<Map<string, Check>>;
}
// Route interactive prompts back to the conversation that initiated this work.
const chatDispatch = new AsyncLocalStorage<{ chatId: string }>();
export function withChatDispatch<T>(chatId: string, work: () => T): T {
  return chatDispatch.run({ chatId }, work);
}

const scheduledDispatch = new AsyncLocalStorage<{ task: string; unattended: boolean }>();
export function withScheduledDispatch<T>(task: string, unattended: boolean, work: () => T): T {
  return scheduledDispatch.run({ task, unattended }, work);
}
/** Keeps the scheduled task of the current run for work that arrives later on a request of its own. */
export function bindScheduledDispatch(): <T>(work: () => T) => T {
  const task = scheduledDispatch.getStore();
  return work => task ? scheduledDispatch.run(task, work) : work();
}
// A provider adapter can replace the broker's error with its own wording. Record
// a missing task permission here, so a run never reports it as a failed request.
const taskRefusals = new AsyncLocalStorage<{ refused?: TaskRefusal }>();
export async function trackTaskRefusal<T>(work: () => Promise<T>): Promise<{ result: PromiseSettledResult<T>; refused?: TaskRefusal }> {
  const seen: { refused?: TaskRefusal } = {};
  const [result] = await Promise.allSettled([taskRefusals.run(seen, work)]);
  return { result, refused: seen.refused };
}
const providerDispatchPolicy = new AsyncLocalStorage<DispatchPolicy>();

export async function withProviderDispatch<T>(check: Check, signal: AbortSignal | undefined, work: () => T | Promise<T>,
  direct?: DirectAuthorization, unattended = false, purpose?: AuxiliaryPurpose): Promise<T> {
  const parent = providerDispatchPolicy.getStore();
  const combined = parent?.signal && signal ? AbortSignal.any([parent.signal, signal]) : signal ?? parent?.signal;
  let active = true;
  function assertActive() {
    parent?.assertActive();
    combined?.throwIfAborted();
    if (!active) throw new Error("This provider authorization has expired.");
  }
  const policy: DispatchPolicy = { id: randomUUID(), purpose: purpose ?? parent?.purpose, unattended: unattended || parent?.unattended === true, signal: combined, channels: new Set(), assertActive, direct,
    check: async () => {
      assertActive();
      if (parent) await parent.check();
      await check();
      assertActive();
    } };
  try { return await providerDispatchPolicy.run(policy, work); }
  finally {
    active = false;
    for (const channel of policy.channels) channel.delete(policy.id);
  }
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  onEvent?: (event: unknown) => void;
}

/**
 * Lightweight ChildProcess-compatible stream proxy backed by a sibling OS-sandboxed process
 * running under the outside Vault Broker Supervisor (avoiding nested macOS Seatbelt restrictions).
 */
export class BrokerChildHandle extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number | undefined;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  /** Set at exit when the vault process stopped the child's last model request. The child cannot set it. */
  blocked?: BlockedRequest;
  private exited = false;

  constructor(
    private readonly client: BrokerClient,
    private readonly childId: string,
    pid?: number,
  ) {
    super();
    this.pid = pid;
    this.stdin.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      this.client.sendFrame({ type: "child_stdin", childId: this.childId, b64: buf.toString("base64") });
    });
    this.stdin.on("end", () => {
      this.client.sendFrame({ type: "child_stdin", childId: this.childId, eof: true });
    });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.killed = true;
    this.client.sendFrame({ type: "child_kill", childId: this.childId, signal });
    return true;
  }

  /** @internal */
  _pushData(stream: "stdout" | "stderr", b64: string): void {
    const buf = Buffer.from(b64, "base64");
    if (stream === "stdout") this.stdout.write(buf);
    else this.stderr.write(buf);
  }

  /** @internal */
  _handleExit(code: number | null, signal: string | null, error?: string, blocked?: BlockedRequest): void {
    if (this.exited) return;
    this.exited = true;
    this.blocked = blocked;
    this.exitCode = code;
    this.signalCode = (signal as NodeJS.Signals | null) ?? null;
    this.stdout.end();
    this.stderr.end();
    if (error) this.emit("error", new Error(error));
    this.emit("exit", code, signal);
    const pending = [this.stdout, this.stderr].filter(
      (stream) => stream.readableFlowing === true && !stream.readableEnded && !stream.destroyed,
    );
    if (pending.length === 0) {
      this.emit("close", code, signal);
      return;
    }
    let remaining = pending.length;
    let closed = false;
    const emitClose = () => {
      if (closed) return;
      remaining -= 1;
      if (remaining <= 0) {
        closed = true;
        this.emit("close", code, signal);
      }
    };
    for (const stream of pending) {
      let streamDone = false;
      const onFinish = () => {
        if (streamDone) return;
        streamDone = true;
        stream.off("end", onFinish);
        stream.off("close", onFinish);
        emitClose();
      };
      stream.once("end", onFinish);
      stream.once("close", onFinish);
    }
  }
}

export class BrokerClient {
  private seq = 0;
  private pending = new Map<number, PendingCall>();
  private children = new Map<string, BrokerChildHandle>();
  private shutdownListeners = new Set<() => void>();
  private answerListeners = new Set<(method: string, request: Record<string, unknown>, result: unknown) => void>();
  private hostEventListeners = new Set<
    (event: "fastforward_hotkey" | "hardware_escape" | "observation_activity" | "permissions_changed", payload?: Record<string, unknown>) => void
  >();
  private lanProxyListeners = new Set<
    (config: { httpsPort: number; proxySecret: string; hostname: string } | null) => void
  >();
  private closed = false;

  /** `channel` is this process's end of the private socket pair the broker created. */
  constructor(private readonly channel: Duplex) {
    attachJsonLineReader(
      channel,
      (line) => {
        let frame: BrokerFrame;
        try {
          frame = JSON.parse(line) as BrokerFrame;
        } catch {
          return;
        }
        this.handleFrame(frame);
      },
      { maxFrameBytes: MAX_BROKER_FRAME_BYTES },
    );
    channel.on("error", (err) => this.failAll(err instanceof Error ? err.message : String(err)));
    channel.on("close", () => {
      this.closed = true;
      this.failAll("Lost connection to the vault broker.");
    });
  }

  get connected(): boolean {
    return !this.closed && !this.channel.destroyed;
  }

  private readonly authorities = new Map<string, Check>();

  private failAll(message: string): void {
    for (const [, p] of this.pending) p.reject(new Error(message));
    this.pending.clear();
    for (const [, ch] of this.children) ch._handleExit(null, "SIGTERM", message);
    this.children.clear();
  }

  private handleFrame(frame: BrokerFrame): void {
    switch (frame.type) {
      case "authority_check": {
        const check = this.authorities.get(frame.authority);
        const reply = (allowed: boolean) => this.sendFrame({ type: "authority_result", nonce: frame.nonce, allowed });
        if (check) void Promise.resolve().then(check).then(() => reply(this.authorities.get(frame.authority) === check), () => reply(false));
        else reply(false);
        return;
      }
      case "event": {
        const entry = this.pending.get(frame.id);
        entry?.onEvent?.(frame.event);
        return;
      }
      case "res": {
        const entry = this.pending.get(frame.id);
        if (!entry) {
          if (
            frame.ok &&
            frame.result &&
            typeof frame.result === "object" &&
            typeof (frame.result as { childId?: unknown }).childId === "string"
          ) {
            this.sendFrame({
              type: "child_kill",
              childId: (frame.result as { childId: string }).childId,
              signal: "SIGTERM",
            });
          }
          return;
        }
        this.pending.delete(frame.id);
        if (frame.ok) entry.resolve(frame.result);
        else entry.reject(frame.refused ? new TaskPermissionRequired(frame.refused) : new Error(frame.error));
        return;
      }
      case "child_data": {
        this.children.get(frame.childId)?._pushData(frame.stream, frame.b64);
        return;
      }
      case "child_exit": {
        const handle = this.children.get(frame.childId);
        if (handle) {
          this.children.delete(frame.childId);
          setImmediate(() => handle._handleExit(frame.code, frame.signal, frame.error, frame.blocked));
        }
        return;
      }
      case "shutdown": {
        for (const fn of Array.from(this.shutdownListeners)) fn();
        return;
      }
      case "host_event": {
        for (const fn of Array.from(this.hostEventListeners)) fn(frame.event, frame.payload);
        return;
      }
      case "lan_proxy_config": {
        for (const fn of Array.from(this.lanProxyListeners)) fn(frame.config);
        return;
      }
      default:
        return;
    }
  }

  onShutdown(listener: () => void): () => void {
    this.shutdownListeners.add(listener);
    return () => { this.shutdownListeners.delete(listener); };
  }

  /** Told about every request a connected account answered, whoever made it. */
  onAnswer(listener: (method: string, request: Record<string, unknown>, result: unknown) => void): () => void {
    this.answerListeners.add(listener);
    return () => { this.answerListeners.delete(listener); };
  }

  onHostEvent(
    listener: (event: "fastforward_hotkey" | "hardware_escape" | "observation_activity" | "permissions_changed", payload?: Record<string, unknown>) => void,
  ): () => void {
    this.hostEventListeners.add(listener);
    return () => { this.hostEventListeners.delete(listener); };
  }

  onLanProxyConfig(
    listener: (config: { httpsPort: number; proxySecret: string; hostname: string } | null) => void,
  ): () => void {
    this.lanProxyListeners.add(listener);
    return () => { this.lanProxyListeners.delete(listener); };
  }

  sendFrame(frame: BrokerFrame): void {
    if (!this.connected) return;
    this.channel.write(encodeJsonLine(frame));
  }

  async call<T>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { signal?: AbortSignal; onEvent?: (event: unknown) => void; onResult?: (value: T) => void } = {},
  ): Promise<T> {
    const policy = providerDispatchPolicy.getStore();
    if (policy?.direct && method.startsWith("direct.") && !requiresDirectAuthorization(method, params)) {
      throw new Error("Account setup and management cannot use a mail or calendar action grant.");
    }
    if (isConnectorRequest(method, params)) {
      const payload = structuredClone(params);
      if (policy?.signal) opts = { ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, policy.signal]) : policy.signal };
      if (policy) await policy.check();
      let bind: ReturnType<typeof directBinding> | undefined;
      if (requiresDirectAuthorization(method, payload)) {
        if (!policy?.direct) throw new Error("This account request needs direct connector authorization.");
        bind = directBinding(method, payload, policy.direct(method, payload));
      }
      const id = await this.sendRequest<string>("connector.prepare", { method, payload }, { signal: opts.signal });
      const authority = bind?.(id);
      try {
        const scope = authority && policy ? { ...policy, id: authority } : policy;
        const result = await this.sendRequest<T>("connector.dispatch", { id }, opts, scope);
        if (authority) policy?.direct?.observe?.(method, payload, result);
        for (const fn of this.answerListeners) {
          // The account has done it by now. A listener that fails must not make it look undone, or it would be done twice.
          try { fn(method, payload, result); } catch { console.warn("A page could not follow a change in an account."); }
        }
        return result;
      } catch (err) {
        await this.sendRequest("connector.discard", { id }, { signal: AbortSignal.timeout(5_000) }).catch(() => {});
        throw err;
      } finally {
        if (authority) this.authorities.delete(authority);
      }
    }
    const profile = params.profile as SandboxSpawnRequest | undefined;
    const subscription = method === "spawn.start" && profile?.kind === "claude-code" &&
      (profile.invocation?.action === "complete" || profile.invocation?.action === "turn");
    const providerRead = method === "composio.listTools" ||
      method === "web.send" ||
      (method === "mcpHttp.op" && params.action !== "disconnect");
    const model = method === "llm.completeSimple" || method === "llm.streamSimple" || subscription || providerRead;
    return this.sendRequest(method, params, opts, model ? policy : undefined);
  }

  private async sendRequest<T>(method: string, params: Record<string, unknown>,
    opts: { signal?: AbortSignal; onEvent?: (event: unknown) => void; onResult?: (value: T) => void } = {}, policy?: DispatchPolicy): Promise<T> {
    if (!this.connected) throw new Error("Vault broker is not connected.");
    if (policy) {
      await policy.check();
      policy.assertActive();
      policy.channels.add(this.authorities);
      this.authorities.set(policy.id, policy.check);
    }
    if (opts.signal?.aborted) throw new Error("Request was cancelled.");

    const id = ++this.seq;
    const refusals = taskRefusals.getStore();
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        this.sendFrame({ type: "abort", id });
        reject(new Error("Request was cancelled."));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (value) => {
          opts.signal?.removeEventListener("abort", onAbort);
          try { opts.onResult?.(value as T); resolve(value as T); } catch (err) { reject(err); }
        },
        reject: (err) => {
          opts.signal?.removeEventListener("abort", onAbort);
          if (refusals && err instanceof Error) {
            // One step that needs a person outranks any choice that could be saved.
            const refusal = taskRefusal(err);
            if (refusal?.by === "person") refusals.refused = refusal;
            else refusals.refused ??= refusal;
          }
          reject(err);
        },
        onEvent: opts.onEvent,
      });

      this.sendFrame({ type: "req", id, method, params, ...(policy ? { authority: policy.id, purpose: policy.purpose } : {}), ...chatDispatch.getStore(), ...scheduledDispatch.getStore(), ...(providerDispatchPolicy.getStore()?.unattended ? { unattended: true } : {}) });
    });
  }

  /** Sends an interactive user answer (e.g. OAuth manual code) back to an in-flight broker stream call. */
  sendAnswer(reqId: number, answer: string): void {
    this.sendFrame({ type: "answer", id: reqId, answer });
  }

  /** Spawns an OS-sandboxed sibling child process via the outside broker supervisor. */
  async spawnSandboxed(profile: SandboxSpawnRequest, signal?: AbortSignal): Promise<BrokerChildHandle> {
    let handle: BrokerChildHandle | undefined;
    await this.call<{ childId: string; pid?: number }>("spawn.start", { profile }, { signal, onResult: res => {
      handle = new BrokerChildHandle(this, res.childId, res.pid);
      this.children.set(res.childId, handle);
    } });
    if (!handle) throw new Error("The broker did not return a child handle.");
    return handle;
  }

  close(): void {
    this.closed = true;
    this.channel.destroy();
  }
}

/**
 * Opens the inherited broker channel when this process was started as the sandboxed runtime.
 * A runtime without its channel must not carry on as a standalone server holding the vault, so
 * that case stops the process instead of falling back.
 */
function openInheritedChannel(): BrokerClient | null {
  if (process.env[BROKER_ROLE_ENV] !== "runtime") return null;
  let isSocket = false;
  try {
    isSocket = fs.fstatSync(BROKER_CHANNEL_FD).isSocket();
  } catch {
    isSocket = false;
  }
  if (!isSocket) {
    console.error("[broker] the runtime was started without its broker channel. Start the app through its launcher or `npm start`.");
    process.exit(78);
  }
  const channel = new net.Socket({ fd: BROKER_CHANNEL_FD, readable: true, writable: true });
  // Without the broker the runtime has no vault, no model calls and no way to start its helpers.
  // It must not linger as a half-working server, so losing the channel ends it.
  channel.on("close", () => {
    console.error("[broker] lost the connection to the vault broker; stopping the runtime.");
    process.exit(1);
  });
  return new BrokerClient(channel);
}

import { isBrokerActive, setBrokerActive } from "./active.ts";
export { isBrokerActive };

let singleton: BrokerClient | null = openInheritedChannel();
setBrokerActive(singleton !== null);

/** Test-only: attaches an in-process BrokerClient so unit tests execute through the broker boundary. */
export function _setBrokerClientForTest(client: BrokerClient | null): BrokerClient | null {
  if (process.env.NODE_ENV !== "test") throw new Error("_setBrokerClientForTest is available only when NODE_ENV is test.");
  const prev = singleton;
  singleton = client;
  setBrokerActive(singleton !== null);
  return prev;
}

/** Returns the active Vault Broker IPC client (or throws if not running under the broker supervisor). */
export function getBrokerClient(): BrokerClient {
  if (!singleton) throw new Error("Vault broker client is not active in this process.");
  return singleton;
}

/** Verifies that the inherited broker socket pair is open before the runtime begins serving requests. */
export async function initBrokerClient(): Promise<boolean> {
  if (!singleton) return false;
  if (!singleton.connected) throw new Error("Vault broker is not connected.");
  return true;
}
