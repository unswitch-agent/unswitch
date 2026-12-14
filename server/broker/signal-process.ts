import { randomUUID } from "node:crypto";
import { brandCopy } from "../../shared/brand.ts";
import { asRecord } from "../../shared/record.ts";
import { spawnWrapped } from "../security/process-sandbox.ts";
import { wrapSignalCommand } from "../security/signal-sandbox.ts";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";
import { SIGNAL_CLI_VERSION } from "./signal-install.ts";
import { signalAccounts } from "./signal-cli.ts";

const failed = () => new Error("The private Signal client could not complete the request.");
type Method = "version" | "listAccounts" | "startLink" | "finishLink";
type Child = ReturnType<typeof spawnWrapped>;

/** A single, private multi-account JSON-RPC session. No HTTP listener or user-provided RPC methods. */
export class SignalProcess {
  private pending = new Map<string, (result: unknown, error: boolean) => void>();
  private stopped = false;
  private events: { size: number; value: Record<string, unknown> }[] = [];
  private bytes = 0;
  private exited: Promise<void>;

  static launch(cli: { binary: string; args: string[]; root: string }, device: string) {
    return new SignalProcess(spawnWrapped(wrapSignalCommand(cli, device), {
      cwd: device, stdio: ["pipe", "pipe", "ignore"],
    }));
  }

  constructor(private child: Child) {
    this.exited = new Promise(resolve => child.once("close", () => { this.stop(); resolve(); }));
    child.once("error", () => this.stop());
    child.stdin?.on("error", () => this.stop());
    child.stdout?.on("error", () => this.stop());
    if (!child.stdin || !child.stdout) { this.stop(); throw failed(); }
    attachJsonLineReader(child.stdout, line => {
      if (this.stopped) return;
      try {
        const reply = asRecord(JSON.parse(line));
        if (reply?.jsonrpc !== "2.0") throw failed();
        if (typeof reply.id === "string") {
          this.pending.get(reply.id)?.(reply.result, reply.error != null);
        } else if (reply.method === "receive") {
          const event = asRecord(reply.params);
          if (!event || typeof event.account !== "string") return;
          const size = Buffer.byteLength(line);
          this.events.push({ size, value: event });
          this.bytes += size;
          while (this.events.length > 1000 || this.bytes > 8 * 1024 * 1024) this.bytes -= this.events.shift()!.size;
        }
      } catch { this.stop(); }
    }, { maxFrameBytes: 8 * 1024 * 1024, onEnd: () => this.stop(), onOverflow: () => this.stop() });
  }

  get alive() { return !this.stopped; }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const finish of this.pending.values()) finish(undefined, true);
    this.events = [];
    this.bytes = 0;
    this.child.stdin?.end();
    if (this.child.exitCode === null && !this.child.signalCode) this.child.kill("SIGTERM");
  }

  async close() {
    this.stop();
    const timer = setTimeout(() => { this.child.kill("SIGKILL"); }, 2500).unref();
    try { await this.exited; } finally { clearTimeout(timer); }
  }

  private rpc(method: Method, signal: AbortSignal, params: Record<string, string> = {}) {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(method === "finishLink" ? 120_000 : 30_000)]);
    if (this.stopped || limit.aborted || this.pending.size >= 8) throw failed();
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => finish(undefined, true);
      const finish = (result: unknown, error: boolean) => {
        this.pending.delete(id);
        limit.removeEventListener("abort", onAbort);
        if (error) reject(failed());
        else resolve(result);
      };
      this.pending.set(id, finish);
      limit.addEventListener("abort", onAbort, { once: true });
      this.child.stdin!.write(encodeJsonLine({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async verify(signal: AbortSignal) {
    if (asRecord(await this.rpc("version", signal))?.version !== SIGNAL_CLI_VERSION) throw failed();
  }

  async account(signal: AbortSignal) {
    const list = signalAccounts(await this.rpc("listAccounts", signal));
    if (list.length !== 1) throw failed();
    return list[0]!;
  }

  async link(signal: AbortSignal, emit: (uri: string) => void) {
    const uri = asRecord(await this.rpc("startLink", signal))?.deviceLinkUri;
    if (typeof uri !== "string" || !uri.startsWith("sgnl://linkdevice?") || Buffer.byteLength(uri) > 213) throw failed();
    const link = new URL(uri);
    if (!link.searchParams.get("uuid") || !link.searchParams.get("pub_key") || link.hash) throw failed();
    emit(uri);
    const linked = await this.rpc("finishLink", signal, { deviceLinkUri: uri, deviceName: brandCopy().name });
    const account = await this.account(signal);
    if (account.id !== signalAccounts([linked])[0]!.id) throw failed();
    return account;
  }

  recent(account: string) {
    if (this.stopped) throw failed();
    return this.events.filter(e => e.value.account === account).map(e => e.value);
  }
}
