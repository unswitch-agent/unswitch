// Music prompt normalization, lyric section parser, and ElevenLabs Music error-envelope parser.

import type { ElevenLabsMusicErrorInfo } from "./types.ts";

export const ELEVENLABS_MAX_MUSIC_PROMPT_CHARS = 4_100;
export const MIN_MUSIC_DURATION_SECONDS = 3;
export const MAX_MUSIC_DURATION_SECONDS = 600;

export function sanitizeMusicText(text: string): string {
  if (!text) return "";
  return text
    .replace(/\u200B|\u200C|\u200D|\uFEFF/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t+/g, " ")
    .replace(/[ \f\v]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface PreparedMusicPrompt {
  style: string;
  lyrics: string;
  prompt: string;
  instrumental: boolean;
  durationSeconds?: number;
}

/** Validates and assembles the combined style + lyrics prompt for ElevenLabs Music (`<= 4,100` chars). */
export function buildMusicPrompt(input: {
  style: unknown;
  lyrics?: unknown;
  instrumental?: unknown;
  durationSeconds?: unknown;
}): PreparedMusicPrompt {
  const style = typeof input.style === "string" ? sanitizeMusicText(input.style) : "";
  const instrumental = input.instrumental === true;
  if (input.instrumental !== undefined && typeof input.instrumental !== "boolean") {
    throw new Error("instrumental must be a boolean.");
  }
  const rawLyrics = typeof input.lyrics === "string" ? sanitizeMusicText(input.lyrics) : "";
  if (input.lyrics !== undefined && typeof input.lyrics !== "string") {
    throw new Error("lyrics must be a string.");
  }
  const lyrics = instrumental ? "" : rawLyrics;

  if (!style) {
    throw new Error("Provide a 1-3 sentence generic musical style description (genre, mood, instrumentation, tempo).");
  }
  if (!instrumental && !lyrics) {
    throw new Error("Provide original song lyrics (or set instrumental: true for an instrumental track).");
  }

  let durationSeconds: number | undefined;
  if (input.durationSeconds !== undefined) {
    if (
      typeof input.durationSeconds !== "number" ||
      !Number.isInteger(input.durationSeconds) ||
      input.durationSeconds < MIN_MUSIC_DURATION_SECONDS ||
      input.durationSeconds > MAX_MUSIC_DURATION_SECONDS
    ) {
      throw new Error(`Choose a duration between ${MIN_MUSIC_DURATION_SECONDS} and ${MAX_MUSIC_DURATION_SECONDS} seconds.`);
    }
    durationSeconds = input.durationSeconds;
  }

  const prompt = lyrics ? `${style}\n\n${lyrics}` : style;
  if (prompt.length > ELEVENLABS_MAX_MUSIC_PROMPT_CHARS) {
    throw new Error(
      `The combined music style and lyrics (${prompt.length.toLocaleString()} characters) exceed ElevenLabs' ${ELEVENLABS_MAX_MUSIC_PROMPT_CHARS.toLocaleString()}-character limit. Shorten the lyrics slightly and try again.`,
    );
  }

  return { style, lyrics, prompt, instrumental, durationSeconds };
}

const SECTION_HEADER_RE = /^\[([^[\]]{1,40})\]$/;

/** Formats style + lyric sections into readable transcript entries for Unswitch's audio panel and email inspection. */
export function parseMusicTranscript(style: string, lyrics: string, instrumental: boolean): { speaker: string; text: string }[] {
  const out: { speaker: string; text: string }[] = [];
  if (style.trim()) {
    out.push({ speaker: "Style", text: style.trim() });
  }
  if (instrumental || !lyrics.trim()) {
    return out;
  }

  let currentSection = "";
  let currentLines: string[] = [];
  const flush = () => {
    const body = currentLines.join("\n").trim();
    if (body) {
      out.push({ speaker: currentSection || "Lyrics", text: body });
    }
    currentLines = [];
  };

  for (const rawLine of lyrics.split("\n")) {
    const line = rawLine.trim();
    const match = SECTION_HEADER_RE.exec(line);
    if (match) {
      flush();
      currentSection = match[1]!.trim();
      continue;
    }
    if (!line) {
      if (currentLines.length > 0 && currentLines.at(-1) !== "") currentLines.push("");
      continue;
    }
    currentLines.push(line);
  }
  flush();
  return out;
}

function cleanString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ").trim();
  return cleaned ? cleaned.slice(0, maxLen) : undefined;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Parses ElevenLabs Music API error envelopes across all observed response shapes:
 * - `{ detail: { status, code, message, request_id, data: { prompt_suggestion } } }`
 * - `{ error: { status, code, message, request_id, data: { prompt_suggestion } } }`
 * - `{ status, code, message, request_id, data: { prompt_suggestion } }`
 */
export function parseElevenLabsMusicError(rawErrorBody: string): ElevenLabsMusicErrorInfo | null {
  if (!rawErrorBody || !rawErrorBody.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawErrorBody);
  } catch {
    return null;
  }
  const root = asObj(parsed);
  if (!root) return null;

  const detailObj = asObj(root.detail);
  const errorObj = asObj(root.error);
  const detailData = asObj(detailObj?.data);
  const errorData = asObj(errorObj?.data);
  const rootData = asObj(root.data);

  const status = cleanString(detailObj?.status ?? errorObj?.status ?? root.status, 96);
  const code = cleanString(detailObj?.code ?? errorObj?.code ?? root.code, 96);
  const message = cleanString(
    detailObj?.message ??
      (typeof root.detail === "string" ? root.detail : undefined) ??
      errorObj?.message ??
      root.message,
    300,
  );
  const requestId = cleanString(detailObj?.request_id ?? errorObj?.request_id ?? root.request_id, 128);
  const promptSuggestion = cleanString(
    detailData?.prompt_suggestion ?? errorData?.prompt_suggestion ?? rootData?.prompt_suggestion,
    ELEVENLABS_MAX_MUSIC_PROMPT_CHARS,
  );

  if (!status && !code && !message && !requestId && !promptSuggestion) {
    return null;
  }

  const isBadPrompt =
    status?.toLowerCase() === "bad_prompt" || code?.toLowerCase() === "bad_prompt";

  return {
    ...(status ? { status } : {}),
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(requestId ? { requestId } : {}),
    ...(promptSuggestion ? { promptSuggestion } : {}),
    isBadPrompt,
  };
}
