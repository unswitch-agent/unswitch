// Records a script with ElevenLabs Text to Dialogue, for the podcast and standup plugins: one request holds
// several turns, so the voices react to each other.

import { ELEVENLABS_DIALOGUE_MODEL } from "./elevenlabs.ts";
import { recordingBudget, speak } from "./elevenlabs-recording.ts";

export interface DialogueInput {
  text: string;
  voice_id: string;
}

/** Splits an oversized block preferring sentence boundaries, then word boundaries, avoiding mid-tag splits. */
export function splitOversizedText(text: string, maxChars: number): string[] {
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new RangeError("maxChars must be a positive integer.");
  }
  const pieces: string[] = [];
  let remaining = text.trim();

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let splitAt = -1;

    // 1. Prefer sentence boundary (". ", "! ", "? ") outside any bracketed audio tag.
    for (let i = window.length - 2; i >= 0; i--) {
      const ch = window[i];
      if ((ch === "." || ch === "!" || ch === "?") && window[i + 1] === " ") {
        const candidate = window.slice(0, i + 1);
        if (!hasUnclosedBracket(candidate)) {
          splitAt = i + 1;
          break;
        }
      }
    }

    // 2. Fall back to word boundary outside any bracketed audio tag.
    if (splitAt < 0) {
      let searchEnd = window.length;
      while (searchEnd > 0) {
        const idx = window.lastIndexOf(" ", searchEnd - 1);
        if (idx <= 0) break;
        if (!hasUnclosedBracket(window.slice(0, idx))) {
          splitAt = idx;
          break;
        }
        searchEnd = idx;
      }
    }

    // 3. Fall back to any space, or hard truncate if a single token exceeds maxChars.
    if (splitAt <= 0) {
      const anySpace = window.lastIndexOf(" ");
      splitAt = anySpace > 0 ? anySpace : maxChars;
    }

    const head = remaining.slice(0, splitAt).trim();
    if (head) pieces.push(head);
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) {
    pieces.push(remaining);
  }
  return pieces;
}

function hasUnclosedBracket(segment: string): boolean {
  const open = segment.lastIndexOf("[");
  const close = segment.lastIndexOf("]");
  return open > close;
}

/** Groups turns into requests of at most maxChars, in order. A turn is never cut, so requests join where a turn ends. */
export function batchDialogueInputs(inputs: readonly DialogueInput[], maxChars: number): DialogueInput[][] {
  const batches: DialogueInput[][] = [];
  let current: DialogueInput[] = [];
  let currentChars = 0;

  for (const input of inputs) {
    if (current.length > 0 && currentChars + input.text.length > maxChars) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(input);
    currentChars += input.text.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Records every batch and joins the parts in their order. The first failure stops the others. */
export async function recordDialogue(
  batches: readonly DialogueInput[][],
  { what, atOnce = 1, ...request }: Parameters<typeof speak>[2] & { what: string; atOnce?: number },
): Promise<Buffer> {
  const stop = new AbortController();
  const each = { ...request, signal: request.signal ? AbortSignal.any([request.signal, stop.signal]) : stop.signal };
  const withinBudget = recordingBudget(what);
  const parts: Buffer[] = Array.from({ length: batches.length });
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const index = next++;
      parts[index] = withinBudget(await speak("/text-to-dialogue", { inputs: batches[index], model_id: ELEVENLABS_DIALOGUE_MODEL }, each));
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(atOnce, batches.length) }, worker));
  } catch (err) {
    stop.abort();
    throw request.signal?.aborted ? new Error(request.stopped) : err;
  }
  return Buffer.concat(parts);
}
