// The app's own short phrases: questions before an action, what became of a step on a page, a message that wasn't sent.
// ElevenLabs may say them without a privacy check, because nothing in them comes from a person, an account or a model. The window
// can't vouch for that itself. A phrase with a name, a place or a time in it is no match, and is said on this computer.
import type { Locale } from "../../shared/brand.ts";
import { voice as bgVoice, pageVoice as bgPageVoice } from "../../shared/locales/voice/bg.ts";
import { voice as deVoice, pageVoice as dePageVoice } from "../../shared/locales/voice/de.ts";
import { voice as enVoice, pageVoice as enPageVoice } from "../../shared/locales/voice/en.ts";
import { voice as esVoice, pageVoice as esPageVoice } from "../../shared/locales/voice/es.ts";
import { voice as frVoice, pageVoice as frPageVoice } from "../../shared/locales/voice/fr.ts";
import { voice as itVoice, pageVoice as itPageVoice } from "../../shared/locales/voice/it.ts";
import { voice as ptVoice, pageVoice as ptPageVoice } from "../../shared/locales/voice/pt-BR.ts";
import { labelsForLocale } from "../../shared/messages.ts";
import { toSpokenSentences } from "../../shared/voice-speech.ts";

const PHRASES = {
  en: { ...enVoice, ...enPageVoice },
  "pt-BR": { ...ptVoice, ...ptPageVoice },
  bg: { ...bgVoice, ...bgPageVoice },
  fr: { ...frVoice, ...frPageVoice },
  de: { ...deVoice, ...dePageVoice },
  it: { ...itVoice, ...itPageVoice },
  es: { ...esVoice, ...esPageVoice },
} satisfies Record<Locale, Record<keyof typeof enVoice | keyof typeof enPageVoice, string>>;

/** Words that only fill in another phrase. */
const PARTS = new Set(["common.yes", "common.no", "voice.approval.providerShown", "voice.approval.atShownTarget"]);

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const anyOf = (texts: readonly string[]) => `(?:${texts.map(literal).join("|")})`;

function patternFor(locale: Locale): RegExp {
  const phrases = PHRASES[locale];
  const effects = anyOf(Object.entries(labelsForLocale(locale)).filter(([key]) => key.startsWith("connector.sensitive.")).map(([, text]) => text));
  // How this language joins two or more of them, as `Intl.ListFormat` does for the question. Spanish says "e" before an "i".
  const list = new Intl.ListFormat(locale);
  const joins = anyOf([...new Set([["1", "2"], ["1", "2", "3", "4"], ["1", "Invitar"]].flatMap(items => list.formatToParts(items).filter(part => part.type === "literal").map(part => part.value)))]);
  const fill = (template: string, values: Record<string, string>) =>
    template.split(/\{(\w+)\}/).map((part, index) => index % 2 ? values[part] ?? "(?!)" : literal(part)).join("");
  const action = fill(phrases["voice.approval.atShownTarget"], { effect: `${effects}(?:${joins}${effects})*` });
  const values = {
    count: "\\d{1,6}", action,
    approve: literal(phrases["common.yes"]), deny: literal(phrases["common.no"]),
    provider: anyOf(["Google", "OpenRouter", phrases["voice.approval.providerShown"]]),
  };
  // Some are said sentence by sentence. Where the sentences are the phrase itself, only they are listed, so no text matches in two ways.
  const texts = Object.entries(phrases).filter(([key]) => !PARTS.has(key)).flatMap(([, text]) => {
    const { sentences } = text.includes("{") ? { sentences: [] } : toSpokenSentences(text, true, locale);
    return sentences.join(" ") === text ? sentences : [text, ...sentences];
  });
  const known = `(?:${[...new Set(texts)].map(text => fill(text, values)).join("|")}|${action}\\?)`;
  // A question starts with a capital, and the same words inside a longer one don't.
  return new RegExp(`^${known}(?: ${known})*$`, "iu");
}

const patterns = new Map<Locale, RegExp>();

/** True when the text is nothing but phrases the app says by itself in this language. */
export function isOwnPhrase(text: string, locale: Locale): boolean {
  let pattern = patterns.get(locale);
  if (!pattern) patterns.set(locale, pattern = patternFor(locale));
  return pattern.test(text);
}
