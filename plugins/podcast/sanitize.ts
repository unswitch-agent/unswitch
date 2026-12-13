// Unified spoken-script sanitizer for both local Kokoro and ElevenLabs voices.
// Neither voice acts out bracketed cues such as [laughs] or (pause), so cues and Markdown
// markup are removed cleanly before synthesis.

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
