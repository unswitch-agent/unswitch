// Standup comedy script parser, sanitizer, and dialogue chunker for ElevenLabs Text-to-Dialogue.
// Preserves inline ElevenLabs performance tags (e.g. [laughs], [sighs], [sarcastic]) while
// normalizing whitespace, stripping markdown/speaker prefixes, and respecting per-input and per-batch limits.

import { type DialogueInput, splitOversizedText } from "../../server/voice/elevenlabs-dialogue.ts";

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
  inputs: readonly DialogueInput[],
  maxCharsPerInput = DEFAULT_STANDUP_MAX_DIALOGUE_INPUT_CHARS,
): DialogueInput[] {
  if (inputs.length === 0 || maxCharsPerInput <= 0) {
    return [...inputs];
  }

  const effectiveMax = Math.min(maxCharsPerInput, ELEVENLABS_MAX_CHARS_PER_INPUT);
  const chunked: DialogueInput[] = [];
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
export function prependStandupFastSpeakerTag(inputs: readonly DialogueInput[]): DialogueInput[] {
  const cleaned: DialogueInput[] = [];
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

export interface PreparedStandup {
  lines: string[];
  inputs: DialogueInput[];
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
  const rawInputs: DialogueInput[] = lines.map((text) => ({ text, voice_id: voiceId }));
  const chunked = chunkStandupDialogueInputs(rawInputs, DEFAULT_STANDUP_MAX_DIALOGUE_INPUT_CHARS);
  const inputs = prependStandupFastSpeakerTag(chunked);
  if (inputs.length === 0) {
    throw new Error("No valid standup comedy lines remained after sanitization.");
  }
  return { lines, inputs, fullScript };
}
