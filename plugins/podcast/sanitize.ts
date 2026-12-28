// Cleans a script before it is spoken. The local Kokoro voices read exactly what is written, so cues such as
// [laughs] or (pause) are removed together with Markdown markup. ElevenLabs acts out a few cues, which stay.

import { message } from "../../shared/messages.ts";

const MAX_SANITIZE_CHARS = 100_000;

export function cleanSpokenText(text: string, locale = "en"): string {
  const link = ` ${message(locale, "speech.link")} `;
  const bounded = text.length > MAX_SANITIZE_CHARS ? text.slice(0, MAX_SANITIZE_CHARS) : text;
  return bounded
    .replace(/\[[^[\]]{0,40}\]/g, " ")
    .replace(/\([^)]{0,40}\)/g, (m) => (/^\((laughs?|sighs?|pause|beat|chuckles?|whispers?|risos?|risadas?|pausa|suspira|sussurra)\)$/i.test(m) ? " " : m))
    .replace(/[*_`]+/g, "")
    .replace(/^[^\S\r\n]*[#>]+[^\S\r\n]*/gm, "")
    .replace(/https?:\/\/[^\s)]+/g, (m) => {
      let end = m.length;
      while (end && ".,!?;:".includes(m[end - 1])) end--;
      return link + m.slice(end);
    })
    .replace(/\s+/g, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .trim();
}

/**
 * The cues ElevenLabs may act out. Its dialogue model performs anything in square brackets, also sound effects and
 * accents, so a bracket that came from a source must not reach it.
 */
export const PODCAST_CUES = ["laughs", "sighs", "exhales", "whispers", "curious", "excited", "sarcastic"] as const;
const CUE_RE = new RegExp(`\\[(${PODCAST_CUES.join("|")})\\]`, "gi");

/** Cleans a script for ElevenLabs like any other, but keeps the cues above. No other bracket is left. */
export function cleanPerformedText(text: string, locale = "en"): string {
  return text
    .split(CUE_RE)
    .map((part, i) => (i % 2 ? `[${part.toLowerCase()}]` : cleanSpokenText(part, locale).replace(/[[\]]+/g, " ")))
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .trim();
}
