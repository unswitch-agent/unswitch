// Turns an assistant reply (Markdown, arriving a little at a time) into sentences that are worth
// saying aloud. Pure and dependency-free so it can be unit-tested.
//
// What is spoken: prose, headings, and the first few items of a list.
// What is not: tables, code, addresses of links, and long lists. When something was left out, one
// closing sentence says the details are on screen.

import { labelsForLocale } from "./messages.ts";

export function detailsNotice(locale?: string | null): string {
  return labelsForLocale(locale)["speech.details"];
}

const MAX_LIST_ITEMS = 3;
const MAX_SENTENCE = 280;
const MIN_SENTENCE = 14;

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "dra",
  "prof",
  "profa",
  "sr",
  "sra",
  "srta",
  "jr",
  "st",
  "av",
  "vs",
  "etc",
  "e.g",
  "i.e",
  "eg",
  "ie",
  "p.ex",
  "no",
  "obs",
  "pág",
  "inc",
  "ltd",
  "co",
  "approx",
  "a.m",
  "p.m",
  "fig",
]);
/**
 * Marks that end a sentence with no space after them, as Chinese and Japanese write them. A quotation mark
 * after one goes to the next sentence: by then it looks the same whether it opens or closes.
 */
const WIDE_END = "[。！？]+[」』）]*";
const TERMINAL = new RegExp(String.raw`(?:[.!?…]["'”’)\]]*|${WIDE_END})$`);

/** Removes inline Markdown so a line reads the way it would be said. */
export function spokenLine(text: string, locale = "en"): string {
  const labels = labelsForLocale(locale);
  const link = labels["speech.link"];
  const arrow = ` ${labels["speech.to"]} `;
  const amp = ` ${labels["speech.and"]} `;
  const replaceBareUrl = (match: string) => `${link}${/[.,;:!?]+$/.exec(match)?.[0] ?? ""}`;
  return (
    text
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/<https?:\/\/[^>]+>/g, link)
      .replace(/\bhttps?:\/\/[^\s)]+/g, replaceBareUrl)
      .replace(/\bwww\.[^\s)]+/g, replaceBareUrl)
      .replace(/<[^>]+>/g, " ")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/~~/g, "")
      .replace(/\*+/g, "")
      .replace(/(^|[\s(])_+([^_]+?)_+(?=[\s).,;:!?]|$)/g, "$1$2")
      .replace(/^#+\s*/, "")
      .replace(/\|/g, ", ")
      .replace(/→/g, arrow)
      .replace(/&amp;|&/g, amp)
      .replace(/[“”]/g, '"')
      .replace(/\s+/g, " ")
      .replace(/\s+([.,;:!?])/g, "$1")
      .trim()
  );
}

/** Splits prose into sentences, keeping abbreviations, initials and decimals together. */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  const re = new RegExp(String.raw`[.!?…]+["'”’)\]]*(?=\s+|$)|${WIDE_END}`, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const end = m.index + m[0].length;
    const before = text.slice(start, m.index);
    const lastWord = (before.split(/\s+/).pop() ?? "").toLowerCase().replace(/^[("'“]+/, "");
    if (m[0].startsWith(".")) {
      if (ABBREVIATIONS.has(lastWord) || /^[a-z]$/.test(lastWord)) continue;
      // "3. Next step" at the start of a line is a number, not the end of a sentence.
      if (/^\d+$/.test(lastWord) && before.trim() === lastWord) continue;
    }
    const sentence = text.slice(start, end).trim();
    if (sentence) out.push(sentence);
    start = end;
  }
  const rest = text.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

/** Cuts text that has no comma to break at: after the last space or wide comma that fits, else at the limit. */
function cutToFit(text: string): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > MAX_SENTENCE) {
    let at = Math.max(rest.lastIndexOf(" ", MAX_SENTENCE), ...["，", "、", "；", "："].map((mark) => rest.lastIndexOf(mark, MAX_SENTENCE - 1) + 1));
    if (at <= 0) at = /[\uD800-\uDBFF]/.test(rest[MAX_SENTENCE - 1] ?? "") ? MAX_SENTENCE - 1 : MAX_SENTENCE;
    // A closing mark alone is nothing to say, so it stays with the words before it.
    if (rest.length - at < MIN_SENTENCE && !/[\p{L}\p{N}]/u.test(rest.slice(at))) break;
    pieces.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  return [...pieces, rest];
}

/** Breaks an over-long sentence at commas so no single request to the voice is too large. */
function splitLong(sentence: string): string[] {
  if (sentence.length <= MAX_SENTENCE) return [sentence];
  const parts: string[] = [];
  let current = "";
  for (const piece of sentence.split(/(?<=[,;:])\s+/)) {
    if (current && (current + " " + piece).length > MAX_SENTENCE) {
      parts.push(current);
      current = piece;
    } else {
      current = current ? `${current} ${piece}` : piece;
    }
  }
  if (current) parts.push(current);
  return parts.flatMap(cutToFit);
}

/** True when the text stops at something like "Dr." or "e.g.", where the sentence carries on. */
function endsMidSentence(text: string): boolean {
  const word = (text.replace(/[.!?…]+["'”’)\]]*$/, "").split(/\s+/).pop() ?? "").toLowerCase().replace(/^[("'“]+/, "");
  return /\.["'”’)\]]*$/.test(text) && (ABBREVIATIONS.has(word) || /^[a-z]$/.test(word) || /^\d+$/.test(word));
}

const closed = (s: string) => (TERMINAL.test(s) || /[:;,]$/.test(s) ? s.replace(/[:;,]$/, ".") : `${s}.`);

export interface Spoken {
  sentences: string[];
  /** Something (a table, code, a long list) was left out. */
  skipped: boolean;
}

/** True while a streaming prefix stops inside unclosed inline code, emphasis underscores, tags, or a Markdown link. */
function isInsideUnclosedSyntax(text: string): boolean {
  let codeTicks = 0;
  let bracketDepth = 0;
  let linkParenDepth = 0;
  let inUnderscore = false;
  let inTag = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && codeTicks === 0 && !inTag && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === "`" && !inTag) {
      let run = 1;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (codeTicks === 0) codeTicks = run;
      else if (codeTicks === run) codeTicks = 0;
      i += run - 1;
      continue;
    }
    if (codeTicks > 0) continue;
    if (inTag) {
      if (ch === ">") inTag = false;
      continue;
    }
    if (ch === "<" && /[A-Za-z/!]/.test(text[i + 1] ?? "")) {
      inTag = true;
      continue;
    }
    if (linkParenDepth > 0) {
      if (ch === "(") linkParenDepth++;
      else if (ch === ")") linkParenDepth--;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth--;
      if (bracketDepth === 0 && text[i + 1] === "(") {
        linkParenDepth = 1;
        i++;
      }
    } else if (ch === "_") {
      let run = 1;
      while (i + run < text.length && text[i + run] === "_") run++;
      const prev = text[i - 1] ?? "";
      const next = text[i + run] ?? "";
      // Match `spokenLine`: an emphasis span opens after start/whitespace/`(` with non-space,
      // and ends (or breaks on an interior snake_case `_`) at the next underscore run.
      inUnderscore = !inUnderscore && (i === 0 || /[\s(]/.test(prev)) && next !== "" && !/\s/.test(next);
      i += run - 1;
    }
  }
  return codeTicks > 0 || bracketDepth > 0 || linkParenDepth > 0 || inUnderscore || inTag;
}

/**
 * The sentences to say for this Markdown. When `final` is false the text may still be growing, so
 * only the part that can no longer change is used: whole lines, plus the last line up to its last
 * finished sentence. Calling this again with more text returns the same sentences, plus new ones.
 */
export function toSpokenSentences(markdown: string, final: boolean, locale = "en"): Spoken {
  let source = markdown.replace(/\r\n?/g, "\n");
  let cutAtLineBreak = false;
  if (!final) {
    const lineStart = source.lastIndexOf("\n") + 1;
    const tail = source.slice(lineStart);
    let cut = 0;
    // A wide mark ends its sentence once something that cannot belong to it follows.
    const re = new RegExp(String.raw`[.!?…]+["'”’)\]]*\s|${WIDE_END}(?=[^。！？」』）])`, "g");
    for (let m = re.exec(tail); m; m = re.exec(tail)) {
      const candidate = m.index + m[0].length;
      if (!isInsideUnclosedSyntax(tail.slice(0, candidate))) cut = candidate;
    }
    cutAtLineBreak = cut === 0 && lineStart > 0;
    source = cutAtLineBreak ? source.slice(0, lineStart - 1) : source.slice(0, lineStart + cut);
  }

  const units: { text: string; open: boolean }[] = [];
  let skipped = false;
  let inCode = false;
  let listCount = 0;
  let paragraph: string[] = [];

  const flushParagraph = (open: boolean) => {
    if (!paragraph.length) return;
    const text = spokenLine(paragraph.join(" "), locale);
    paragraph = [];
    const sentences = splitSentences(text);
    sentences.forEach((s, i) => units.push({ text: s, open: open && i === sentences.length - 1 }));
  };

  const lines = source.split("\n");
  lines.forEach((raw, index) => {
    const line = raw.trim();
    const isLast = index === lines.length - 1;
    if (/^(```|~~~)/.test(line)) {
      flushParagraph(false);
      inCode = !inCode;
      skipped = true;
      return;
    }
    if (inCode) return;
    if (!line) {
      flushParagraph(false);
      return;
    }
    if (line.startsWith("|") || /^[-:| ]{3,}$/.test(line) || /^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      flushParagraph(false);
      if (line.startsWith("|")) skipped = true;
      listCount = 0;
      return;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph(false);
      listCount = 0;
      if (isLast && !final && !cutAtLineBreak) return;
      const text = spokenLine(heading[1] ?? "", locale);
      if (text) units.push({ text, open: false });
      return;
    }
    const item = /^(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (item) {
      flushParagraph(false);
      listCount++;
      if (listCount > MAX_LIST_ITEMS) {
        skipped = true;
        return;
      }
      const sentences = splitSentences(spokenLine(item[1] ?? "", locale));
      // The last line may still be growing unless a newline already closed it.
      sentences.forEach((s, i) => units.push({ text: s, open: isLast && !final && !cutAtLineBreak && i === sentences.length - 1 }));
      return;
    }
    listCount = 0;
    paragraph.push(line.replace(/^>\s?/, ""));
  });
  // A paragraph at the very end is still open unless the text is complete.
  flushParagraph(!final);

  // Units are closed (and so safe to say) when something follows them, or when they end a sentence.
  const sentences: string[] = [];
  units.forEach((unit, i) => {
    const last = i === units.length - 1;
    // The last unit may still be growing: wait unless it clearly ends a sentence.
    if (last && !final && unit.open && (!TERMINAL.test(unit.text) || endsMidSentence(unit.text))) return;
    if (!/[\p{L}\p{N}]/u.test(unit.text)) return;
    sentences.push(...splitLong(closed(unit.text)));
  });

  const merged: string[] = [];
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    if (s === undefined) continue;
    const nextSentence = sentences[i + 1];
    const isLast = i === sentences.length - 1;
    if (s.length < MIN_SENTENCE && nextSentence !== undefined && (s + " " + nextSentence).length <= MAX_SENTENCE) {
      sentences[i + 1] = `${s} ${nextSentence}`;
      continue;
    }
    // A short last sentence waits, in case more text is coming to join it.
    if (s.length < MIN_SENTENCE && isLast && !final) continue;
    merged.push(s);
  }
  return { sentences: merged, skipped };
}

/** Follows one reply as it streams in, handing out each sentence exactly once. */
export class SpeechSegmenter {
  private emitted = 0;
  private skipped = false;
  private noticeSaid = false;
  private readonly locale: string;

  constructor(locale = "en") {
    this.locale = locale;
  }

  /** Call when something that cannot be read aloud was shown, such as a file card. */
  noteSkipped(): void {
    this.skipped = true;
  }

  /** True once any non-spoken block (code, table, long list, or on-screen artifact) was skipped. */
  get hasSkipped(): boolean {
    return this.skipped;
  }

  /** Give the whole reply so far. Returns only the sentences not handed out before. */
  push(markdown: string, final: boolean): string[] {
    const spoken = toSpokenSentences(markdown, final, this.locale);
    if (spoken.skipped) this.skipped = true;
    const fresh = spoken.sentences.slice(this.emitted);
    this.emitted = Math.max(this.emitted, spoken.sentences.length);
    if (final && this.skipped && !this.noticeSaid) {
      this.noticeSaid = true;
      fresh.push(detailsNotice(this.locale));
    }
    return fresh;
  }
}
