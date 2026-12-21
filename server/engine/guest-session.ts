import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { getBrokerClient, type BrokerChildHandle } from "../broker/client.ts";
import { attachJsonLineReader } from "../workers/framing.mjs";
import type { RunSession } from "./session.ts";

type Worker = "P" | "C";
const runs = new WeakMap<RunSession, Partial<Record<Worker, GuestRun>>>();
const maxBytes = 8 * 1024 * 1024;

class GuestStream extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stdin: { write(data: string): void };
  constructor(private run: GuestRun, kind: Worker) {
    super();
    this.stdin = { write: data => run.write(kind, data) };
  }
  kill() { this.run.close(); }
  end() { this.stdout.end(); this.emit("close"); }
}

class GuestRun {
  private child?: BrokerChildHandle;
  private boot?: Promise<void>;
  private closed = false;
  private streams = new Map<Worker, GuestStream>();

  get isClosed(): boolean { return this.closed; }

  constructor(session: RunSession) { session.onStop(() => this.close()); }

  private async start() {
    const child = await getBrokerClient().spawnSandboxed({ kind: "run-guest" });
    this.child = child;
    if (this.closed) { child.kill(); throw new Error("The Linux guest was cancelled."); }
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      let bootStderr = "";
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (ready || bootStderr.length >= 512) return;
        bootStderr += (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk).slice(0, 512 - bootStderr.length);
      });
      const fail = () => {
        clearTimeout(timer);
        const detail = bootStderr.replace(/[\r\n\t]+/g, " ").trim();
        if (!ready && detail) console.error(`[guest] boot failed: ${detail}`);
        this.close();
        reject(new Error("The Linux guest failed to boot or lost its proxy channel."));
      };
      // Includes image verification and a software-emulated boot on hosts without KVM.
      const timer = setTimeout(fail, 180_000);
      child.once("close", fail);
      child.once("error", fail);
      attachJsonLineReader(child.stdout, line => {
        if (!ready && line === "UNSWITCH-GUEST/1") {
          clearTimeout(timer); ready = true; resolve(); return;
        }
        const target = this.streams.get(line[0] as Worker);
        if (!ready || !target || line[1] !== "{") { fail(); return; }
        target.stdout.write(line.slice(1) + "\n");
      }, { maxFrameBytes: maxBytes + 1, onOverflow: fail });
    });
  }

  async open(kind: Worker) {
    await (this.boot ??= this.start());
    if (this.closed || this.streams.has(kind)) throw new Error("The guest worker is unavailable.");
    const stream = new GuestStream(this, kind);
    this.streams.set(kind, stream);
    this.child!.stdin.write(kind + "+\n");
    return stream;
  }

  write(kind: Worker, data: string) {
    if (this.closed || Buffer.byteLength(data) > maxBytes || !data.length || data.indexOf("\n") !== data.length - 1) {
      this.close();
      throw new Error("Invalid guest frame.");
    }
    this.child!.stdin.write(kind + data);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.child?.kill();
    for (const stream of this.streams.values()) stream.end();
    this.streams.clear();
  }
}

export function guestWorker(session: RunSession, kind: Worker) {
  if (session.stopped) throw new Error("The run has stopped.");
  const roles = runs.get(session) ?? {};
  runs.set(session, roles);
  let run = roles[kind];
  if (!run || (kind === "C" && run.isClosed)) {
    run = new GuestRun(session);
    roles[kind] = run;
  }
  return run.open(kind);
}
export function closeGuest(session: RunSession) { for (const run of Object.values(runs.get(session) ?? {})) run.close(); }
