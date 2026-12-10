export { decodeWorkerFrame, encodeWorkerFrame, MAX_WORKER_FRAME_BYTES } from "./worker-frame.mjs";
export function sendToHost(message: unknown): void;
export function installOfflineFence(label: string): void;
export function lockTransformersEnv(env: Record<string, unknown>, cacheDir: string): void;
export function serveWorker(
  ops: Record<string, (args: Record<string, unknown>, ctx: { signal: AbortSignal }) => unknown | Promise<unknown>>,
  options?: { sequential?: boolean },
): void;
