// Tells the app's own words from someone else's. A button says “Unread”, and next to it a row says what a stranger wrote in a
// subject. Only a text the app itself comes with may be named to the assistant, so it is looked up in the app's texts.
import type { Message } from "../../../shared/i18n.ts";

export interface OwnWord {
  /** As the app writes it. A name or a number that was filled in is left out. */
  text: string;
  keys: readonly string[];
}

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();
const VALUE = /\{\w+\}/g;
/** A template such as “{name}: {title}” says nothing by itself, and would fit anything. */
const LETTERS = 4;

export function ownWords(catalogs: readonly Readonly<Record<string, Message>>[]): (name: string) => OwnWord | undefined {
  const whole = new Map<string, { text: string; keys: string[] }>();
  const filled: { fits: RegExp; text: string; keys: string[] }[] = [];
  const texts = catalogs.flatMap(catalog => Object.entries(catalog)).flatMap(([key, message]) => (typeof message === "string" ? [message] : Object.values(message)).map(value => [key, value] as const));
  for (const [key, value] of texts) {
    const text = tidy(value);
    if (!text) continue;
    const parts = text.split(VALUE);
    if (parts.length === 1) {
      const known = whole.get(text);
      if (known) known.keys.push(key);
      else whole.set(text, { text, keys: [key] });
    } else if (parts.join("").replace(/[^\p{L}]/gu, "").length >= LETTERS) {
      filled.push({ fits: new RegExp(`^${parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.+?)")}$`, "u"), text: tidy(parts.join("…")), keys: [key] });
    }
  }
  const known = new Map<string, OwnWord | undefined>();
  const find = (name: string): OwnWord | undefined => {
    const word = whole.get(name) ?? filled.find(({ fits }) => fits.test(name));
    return word && { text: word.text, keys: word.keys };
  };
  return given => {
    const name = tidy(given);
    if (!name || name.length > 200) return undefined;
    if (!known.has(name)) {
      if (known.size > 2_000) known.clear();
      // A count beside a name, such as “Unread 3”, changes all the time.
      known.set(name, find(name) ?? find(tidy(name.replace(/(?:^|\s)\d+(?=\s|$)/g, " "))));
    }
    return known.get(name);
  };
}
