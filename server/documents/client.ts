// Shared short-lived, offline OS-confined broker `document-worker` client
// used by PDF extraction (`pdf.ts`) and Office document rendering (`render.ts`).

import { type BrokerChildHandle, getBrokerClient } from "../broker/client.ts";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";

const STDIN_CHUNK_BYTES = 512 * 1024;

/** The worker ran out of time. The file itself may be fine, so a caller can try another way to read it. */
export class DocumentTimeout extends Error {}

export interface DocumentWorkerRequestOptions<T> {
  payload: Record<string, unknown>;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  messages: {
    cancelled: string;
    timedOut: string;
    overflow: string;
    invalidData: string;
    startFailed: string;
    stoppedEarly: string;
  };
  parseResponse: (raw: Record<string, unknown>) => { ok: true; value: T } | { ok: false; error: string };
  captureStderr?: boolean;
}

/**
 * Spawns one short-lived `document-worker` child via the outside broker, streams one framed
 * NDJSON request on stdin, enforces timeout/abort/frame bounds, and tears down the worker.
 */
export async function runDocumentWorker<T>(opts: DocumentWorkerRequestOptions<T>): Promise<T> {
  opts.signal?.throwIfAborted();
  let child: BrokerChildHandle | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  try {
    child = await getBrokerClient().spawnSandboxed({ kind: "document-worker" }, opts.signal);
    if (opts.signal?.aborted) throw new Error(opts.messages.cancelled);

    const encoded = encodeJsonLine(opts.payload);

    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      onAbort = () => done(() => reject(new Error(opts.messages.cancelled)));
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      timeout = setTimeout(() => done(() => reject(new DocumentTimeout(opts.messages.timedOut))), opts.timeoutMs);

      let stderr = "";
      if (opts.captureStderr) {
        child!.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-2000);
        });
      }
      child!.stdin.on("error", () => undefined);
      attachJsonLineReader(
        child!.stdout,
        (line) => {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            const parsed = opts.parseResponse(msg && typeof msg === "object" ? msg : {});
            if (parsed.ok) done(() => resolve(parsed.value));
            else done(() => reject(new Error(parsed.error)));
          } catch {
            done(() => reject(new Error(opts.messages.invalidData)));
          }
        },
        {
          maxFrameBytes: opts.maxOutputBytes,
          onOverflow: () => done(() => reject(new Error(opts.messages.overflow))),
        },
      );

      const events = child as NodeJS.EventEmitter;
      events.once("error", (err: Error) => done(() => reject(opts.captureStderr ? err : new Error(opts.messages.startFailed))));
      events.once("close", () =>
        done(() =>
          reject(
            new Error(
              opts.captureStderr
                ? stderr.trim().split("\n").pop() || opts.messages.stoppedEarly
                : opts.messages.stoppedEarly,
            ),
          ),
        ),
      );

      for (let offset = 0; offset < encoded.length; offset += STDIN_CHUNK_BYTES) {
        child!.stdin.write(encoded.slice(offset, offset + STDIN_CHUNK_BYTES));
      }
      child!.stdin.end();
    });
  } finally {
    clearTimeout(timeout);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
    try {
      child?.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
}
