// Shared worker-process runtime helpers (plain ESM JavaScript so workers need only Node).
//
// Provides:
// 1. A defense-in-depth `globalThis.fetch` guard (alongside the kernel offline OS sandbox) so
//    accidental worker-side `fetch()` calls fail immediately.
// 2. Transformers.js offline configuration pointing strictly at the verified local cache.
// 3. Strict byte-0x0A NDJSON stdio IPC with lossless aligned Float32Array encoding + parent-disconnect exit.

import { attachJsonLineReader } from "./framing.mjs";
import { decodeWorkerFrame, encodeWorkerFrame, MAX_WORKER_FRAME_BYTES } from "./worker-frame.mjs";

export { decodeWorkerFrame, encodeWorkerFrame, MAX_WORKER_FRAME_BYTES };

const rawStdoutWrite = process.stdout.write.bind(process.stdout);

export function sendToHost(message) {
  if (process.stdout.writableEnded || process.stdout.destroyed) return;
  rawStdoutWrite(encodeWorkerFrame(message));
}

/** Replaces globalThis.fetch so offline workers fail immediately on any network attempt. */
export function installOfflineFence(label) {
  // Set before importing ONNX Runtime so offline workers never initialize its telemetry.
  process.env.ORT_DISABLE_TELEMETRY = "1";
  globalThis.fetch = async () => {
    throw new Error(`The ${label} does not use the network.`);
  };
}

/** Forces @huggingface/transformers to read only verified local files, never download on its own. */
export function lockTransformersEnv(env, cacheDir) {
  env.cacheDir = cacheDir;
  env.localModelPath = cacheDir;
  env.allowLocalModels = true;
  env.allowRemoteModels = false;
}

/**
 * Serves framed stdin/stdout RPC requests in order (when `sequential` is true) and exits abruptly
 * if stdin closes (parent disconnected), avoiding noisy ONNX runtime shutdown warnings.
 */
export function serveWorker(ops, { sequential = true } = {}) {
  // Reserve real stdout strictly for framed IPC inside worker processes; redirect stray console.log to stderr.
  console.log = (...args) => console.error(...args);

  let queue = Promise.resolve();
  const activeControllers = new Map();
  const queuedIds = new Set();
  const cancelledIds = new Set();

  const run = async (message) => {
    const { id, op, args } = message;
    queuedIds.delete(id);
    const controller = new AbortController();
    if (cancelledIds.delete(id)) controller.abort();
    activeControllers.set(id, controller);
    try {
      if (controller.signal.aborted) throw new Error("Cancelled");
      if (!Object.hasOwn(ops, op)) throw new Error(`Unknown operation: ${op}`);
      sendToHost({ id, ok: true, result: (await ops[op](args ?? {}, { signal: controller.signal })) ?? null });
    } catch (err) {
      sendToHost({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      activeControllers.delete(id);
    }
  };

  const die = () => {
    try {
      process.kill(process.pid, "SIGKILL");
    } catch {
      process.exit(0);
    }
  };

  attachJsonLineReader(
    process.stdin,
    (line) => {
      let message = null;
      try {
        message = decodeWorkerFrame(line);
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      if (typeof message.cancel === "number") {
        const active = activeControllers.get(message.cancel);
        if (active) active.abort();
        else if (queuedIds.has(message.cancel)) cancelledIds.add(message.cancel);
        return;
      }
      if (typeof message.id === "number") queuedIds.add(message.id);
      if (sequential) queue = queue.then(() => run(message));
      else void run(message);
    },
    {
      maxFrameBytes: MAX_WORKER_FRAME_BYTES,
      onOverflow: die,
      onEnd: die,
    },
  );
  process.stdin.on("close", die);
}
