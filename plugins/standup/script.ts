// Standup comedy script parser, sanitizer, and dialogue chunker for ElevenLabs Text-to-Dialogue.
// Preserves inline ElevenLabs performance tags (e.g. [laughs], [sighs], [sarcastic]) while
// normalizing whitespace, stripping markdown/speaker prefixes, and respecting per-input and per-batch limits.

import type { StandupDialogueInput } from "./types.ts";

export const DEFAULT_STANDUP_VOICE_ID = "NNl6r8mD7vthiJatiJt1";
export const DEFAULT_STANDUP_MAX_DIALOGUE_INPUT_CHARS = 260;
export const ELEVENLABS_MAX_CHARS_PER_INPUT = 4_900; // 100-char margin below ElevenLabs' 5,000-char limit
export const ELEVENLABS_MAX_BATCH_CHARS = 4_500;
export const MAX_STANDUP_SCRIPT_CHARS = 18_000;
export const STANDUP_FAST_SPEAKER_TAG = "[Speaker talks fast, rushed, without pauses during the whole speech]";

export function sanitizeDialogueText(text: string): string {
  if (!text) return "";
  return text
    .replace(/\u200B|\u200C|\u200D|\uFEFF/g, "")
    .replace(/[\r\t]+/g, " ")
    .replace(/[*_`]+/g, "")
    .replace(/^[^\S\r\n]*[#>]+[^\S\r\n]*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FAST_TAG_RE = new RegExp(escapeRegExp(STANDUP_FAST_SPEAKER_TAG), "gi");

export function removeStandupFastSpeakerTag(text: string | undefined): string {
  const sanitized = sanitizeDialogueText(text ?? "");
  if (!sanitized) return "";
  return sanitizeDialogueText(sanitized.replace(FAST_TAG_RE, " "));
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

/** Parses a newline-separated standup script into clean spoken lines (without speaker prefixes or internal fast tags). */
export function parseStandupLines(rawScript: string): string[] {
  const rawLines = rawScript.split(/\r?\n/);
  const lines: string[] = [];
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^read aloud\b/i.test(trimmed)) continue;
    const withoutSpeaker = trimmed.replace(/^comedian\s*:\s*/i, "");
    const withoutQuotes =
      withoutSpeaker.length >= 2 &&
      ((withoutSpeaker.startsWith('"') && withoutSpeaker.endsWith('"')) ||
        (withoutSpeaker.startsWith("“") && withoutSpeaker.endsWith("”")))
        ? withoutSpeaker.slice(1, -1)
        : withoutSpeaker;
    const clean = removeStandupFastSpeakerTag(withoutQuotes);
    if (clean) lines.push(clean);
  }
  return lines;
}

/** Merges short adjacent lines and splits oversized inputs so every dialogue input stays within limits. */
export function chunkStandupDialogueInputs(
  inputs: readonly StandupDialogueInput[],
  maxCharsPerInput = DEFAULT_STANDUP_MAX_DIALOGUE_INPUT_CHARS,
): StandupDialogueInput[] {
  if (inputs.length === 0 || maxCharsPerInput <= 0) {
    return [...inputs];
  }

  const effectiveMax = Math.min(maxCharsPerInput, ELEVENLABS_MAX_CHARS_PER_INPUT);
  const chunked: StandupDialogueInput[] = [];
  let currentVoiceId: string | null = null;
  let currentText = "";

  const flushCurrent = () => {
    const flushed = sanitizeDialogueText(currentText);
    if (flushed) {
      const vid = currentVoiceId?.trim() || DEFAULT_STANDUP_VOICE_ID;
      if (flushed.length > ELEVENLABS_MAX_CHARS_PER_INPUT) {
        for (const piece of splitOversizedText(flushed, ELEVENLABS_MAX_CHARS_PER_INPUT)) {
          chunked.push({ text: piece, voice_id: vid });
        }
      } else {
        chunked.push({ text: flushed, voice_id: vid });
      }
    }
    currentText = "";
  };

  for (const input of inputs) {
    const text = sanitizeDialogueText(input.text);
    if (!text) continue;
    const voiceId = input.voice_id?.trim() || DEFAULT_STANDUP_VOICE_ID;

    if (text.length > effectiveMax) {
      flushCurrent();
      currentVoiceId = null;
      for (const piece of splitOversizedText(text, effectiveMax)) {
        chunked.push({ text: piece, voice_id: voiceId });
      }
      continue;
    }

    if (currentVoiceId === null) {
      currentVoiceId = voiceId;
      currentText = text;
      continue;
    }

    if (currentVoiceId !== voiceId) {
      flushCurrent();
      currentVoiceId = voiceId;
      currentText = text;
      continue;
    }

    const sep = currentText.length === 0 ? 0 : 1;
    if (currentText.length + sep + text.length > effectiveMax) {
      flushCurrent();
      currentVoiceId = voiceId;
      currentText = text;
      continue;
    }

    currentText = sep ? `${currentText} ${text}` : text;
  }

  flushCurrent();
  return chunked;
}

/** Deduplicates and prepends the brisk-cadence delivery cue once to the first non-empty dialogue input. */
export function prependStandupFastSpeakerTag(inputs: readonly StandupDialogueInput[]): StandupDialogueInput[] {
  const cleaned: StandupDialogueInput[] = [];
  for (const item of inputs) {
    const text = removeStandupFastSpeakerTag(item.text);
    if (!text) continue;
    cleaned.push({ text, voice_id: item.voice_id?.trim() || DEFAULT_STANDUP_VOICE_ID });
  }
  if (cleaned.length === 0) return [];

  const first = cleaned[0]!;
  const prefix = `${STANDUP_FAST_SPEAKER_TAG} `;
  if (prefix.length + first.text.length <= ELEVENLABS_MAX_CHARS_PER_INPUT) {
    cleaned[0] = { ...first, text: `${prefix}${first.text}` };
  } else {
    const maxHead = ELEVENLABS_MAX_CHARS_PER_INPUT - prefix.length;
    const split = splitOversizedText(first.text, Math.max(1, maxHead));
    cleaned.splice(
      0,
      1,
      { voice_id: first.voice_id, text: `${prefix}${split[0]}` },
      ...split.slice(1).map((piece) => ({ voice_id: first.voice_id, text: piece })),
    );
  }
  return cleaned;
}

/** Groups dialogue inputs into API request batches whose combined character count stays under the provider limit. */
export function batchDialogueInputs(
  inputs: readonly StandupDialogueInput[],
  maxBatchChars = ELEVENLABS_MAX_BATCH_CHARS,
): StandupDialogueInput[][] {
  if (inputs.length === 0) return [];
  const limit = Math.max(1, Math.min(maxBatchChars, ELEVENLABS_MAX_CHARS_PER_INPUT));
  const batches: StandupDialogueInput[][] = [];
  let current: StandupDialogueInput[] = [];
  let currentChars = 0;

  for (const input of inputs) {
    if (current.length > 0 && currentChars + input.text.length > limit) {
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

export interface PreparedStandup {
  lines: string[];
  inputs: StandupDialogueInput[];
  fullScript: string;
}

/** Validates, sanitizes, and prepares a standup comedy script for review and ElevenLabs synthesis. */
export function prepareStandupScript(rawScript: string, voiceId = DEFAULT_STANDUP_VOICE_ID): PreparedStandup {
  if (typeof rawScript !== "string" || !rawScript.trim()) {
    throw new Error("Provide the full standup comedy script text.");
  }
  const lines = parseStandupLines(rawScript);
  if (lines.length === 0) {
    throw new Error("No valid standup comedy lines were found in the script.");
  }
  const fullScript = lines.join("\n\n");
  if (fullScript.length > MAX_STANDUP_SCRIPT_CHARS) {
    throw new Error(`Keep the standup script under ${MAX_STANDUP_SCRIPT_CHARS.toLocaleString()} characters.`);
  }
  const rawInputs: StandupDialogueInput[] = lines.map((text) => ({ text, voice_id: voiceId }));
  const chunked = chunkStandupDialogueInputs(rawInputs, DEFAULT_STANDUP_MAX_DIALOGUE_INPUT_CHARS);
  const inputs = prependStandupFastSpeakerTag(chunked);
  if (inputs.length === 0) {
    throw new Error("No valid standup comedy lines remained after sanitization.");
  }
  return { lines, inputs, fullScript };
}
