export const MAX_WORKER_FRAME_BYTES: number;
export function encodeWorkerFrame(message: unknown): string;
export function decodeWorkerFrame(line: string): unknown;
