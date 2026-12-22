import type { ToolContext } from "./tools.ts";

// One result may use up to about 4% of the model's context window. File readers stop there and say where to
// continue, so the model always sees everything that was read.
const SMALL_MODEL_CHARS = 6_000;
const MIN_CHARS = 8_000;
const MAX_READ_CHARS = 120_000;
/** Used where the context window is unknown. It also stays under Claude Code's own limit for one tool result. */
export const DEFAULT_READ_CHARS = 40_000;
/** Room for the file name, page range, continuation note and untrusted-text wrapper. */
const ENVELOPE_CHARS = 1_000;

export function resultCharsForContext(contextWindow: number, max = MAX_READ_CHARS): number {
  if (contextWindow <= 40_000) return SMALL_MODEL_CHARS;
  return Math.min(max, Math.max(MIN_CHARS, Math.floor(contextWindow * 0.16)));
}

/** How much document text a reader may return in this call. */
export function readRoom(ctx: Pick<ToolContext, "maxReadChars">): number {
  return (ctx.maxReadChars ?? DEFAULT_READ_CHARS) - ENVELOPE_CHARS;
}

/** The position from an earlier read, as the model repeated it. */
export function startPosition(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
