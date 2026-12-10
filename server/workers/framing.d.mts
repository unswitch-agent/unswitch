import type { Readable } from "node:stream";

export const DEFAULT_MAX_FRAME_BYTES: number;

export function encodeJsonLine(payload: unknown, replacer?: (key: string, value: unknown) => unknown): string;

export function attachJsonLineReader(
  stream: Readable,
  onLine: (line: string) => void,
  opts?: { maxFrameBytes?: number; onOverflow?: (bytes: number) => void; onEnd?: () => void },
): void;
