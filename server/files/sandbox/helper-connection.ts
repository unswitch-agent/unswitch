// Shared broker-safe stdio JSON-line lifecycle for the confined file worker and local probe.
// Zero runtime `store/db` or `broker/client` imports (`F157`/`F273`).

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { attachJsonLineReader, encodeJsonLine } from "../../workers/framing.mjs";

export interface HelperChildProcess {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): unknown;
  on?(event: string, listener: (...args: any[]) => void): unknown;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Manages the JSON-line RPC lifecycle of a sandboxed file-worker subprocess
 * (startup readiness deadline, line-overflow kill, pending request timeouts, and clean shutdown).
 */
export class FileHelperConnection {
  private child: HelperChildProcess | null = null;
  private pending = new Map<number, Pending>();
  private seq = 0;
  private stderr = "";
  private markReady: () => void = () => {};
  private failReady: (err: Error) => void = () => {};
  readonly ready: Promise<void>;
  dead = false;

  constructor(readyTimeoutMs = 10_000) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.markReady = resolve;
      this.failReady = reject;
    });
    // A helper that stops before anything waits on it must not surface as an unhandled rejection.
    this.ready.catch(() => undefined);
    // A helper that starts but never reports ready is stopped, so a request cannot wait forever.
    const readyTimer = setTimeout(() => {
      this.fail("The file helper did not start in time.");
      this.stop();
    }, readyTimeoutMs);
    readyTimer.unref();
    this.ready.then(() => clearTimeout(readyTimer), () => clearTimeout(readyTimer));
  }

  fail(why: string): void {
    this.dead = true;
    this.failReady(new Error(why));
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(why));
    }
    this.pending.clear();
  }

  attach(child: HelperChildProcess | ChildProcessWithoutNullStreams): void {
    this.child = child as HelperChildProcess;
    if (this.dead) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      return;
    }
    child.stderr?.on("data", (d) => {
      this.stderr = (this.stderr + String(d)).slice(-2000);
    });
    if (child.stdout) {
      attachJsonLineReader(
        child.stdout,
        (line) => {
          let message: { ready?: boolean; id?: number; ok?: boolean; result?: unknown; error?: string };
          try {
            message = JSON.parse(line);
          } catch {
            return;
          }
          // `null`, a number or a string is valid JSON but not a reply.
          if (!message || typeof message !== "object") return;
          if (message.ready) return this.markReady();
          const entry = message.id === undefined ? undefined : this.pending.get(message.id);
          if (!entry) return;
          this.pending.delete(message.id!);
          clearTimeout(entry.timer);
          if (message.ok) entry.resolve(message.result);
          else entry.reject(new Error(message.error ?? "The file helper reported a problem."));
        },
        {
          onOverflow: () => {
            this.fail("The file helper sent an oversized response and was restarted.");
            this.stop();
          },
        },
      );
    }
    const events = child as unknown as NodeJS.EventEmitter;
    events.on?.("error", (err: Error) => this.fail(`The file helper could not start: ${err.message}`));
    events.on?.("exit", () => {
      const tail = this.stderr.trim().split("\n").pop();
      this.fail(`The file helper stopped.${tail ? ` ${tail}` : ""}`);
    });
    child.stdin?.on("error", () => undefined);
  }

  async request<T>(op: string, args: object, timeoutMs = 20_000, beforeSend?: () => void): Promise<T> {
    await this.ready;
    if (this.dead || !this.child?.stdin) throw new Error("The file helper is not running.");
    beforeSend?.();
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("That took too long and was stopped."));
        this.stop();
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.child!.stdin!.write(encodeJsonLine({ id, op, args }));
    });
  }

  stop(): void {
    this.dead = true;
    try {
      this.child?.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    this.fail("The file helper stopped.");
  }
}
