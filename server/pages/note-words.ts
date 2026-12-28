// One line of a Markdown note as words and how they look, for a page that shows the line by itself.
import type { TextRun } from "@unswitch/cards/tiles";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { type Processor, unified } from "unified";

/** `at`: where these words begin in the line, when they are written there letter for letter. */
export interface Written extends TextRun { at?: number }
type Look = Omit<Written, "text" | "at">;
interface Node { type: string; value?: string; alt?: string | null; url?: string; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } }

/** In a task, `1.`, `#` and `>` are words like any others. */
const BLOCKS = ["blockQuote", "codeFenced", "codeIndented", "definition", "gfmFootnoteDefinition", "headingAtx", "htmlFlow", "list", "setextUnderline", "thematicBreak"];
function onlyWords(this: Processor) {
  const data: { micromarkExtensions?: object[] } = this.data();
  (data.micromarkExtensions ??= []).push({ disable: { null: BLOCKS } });
}
const reader = unified().use(remarkParse).use(remarkGfm).use(onlyWords);
/** Lines without any of these are plain. */
const MARKED = /[\\*_~`<&[]|==/;
/** No line is read further than this, so one that was made to be slow is not. */
const MOST = 4_000;

const NODES: Record<string, Look> = { strong: { bold: true }, emphasis: { italic: true }, delete: { strike: true } };
const TAGS: Record<string, Look> = {
  b: { bold: true }, strong: { bold: true }, i: { italic: true }, em: { italic: true }, u: { underline: true }, ins: { underline: true },
  s: { strike: true }, del: { strike: true }, code: { code: true }, mark: { mark: true }, span: {}, font: {},
};
const COLOR = /(?<![\w-])color\s*[:=]\s*["']?\s*(#[\da-f]{3,8}|[a-z]{3,24}|(?:rgb|hsl)a?\([\d\s.,%/]{1,40}\))\s*(?=[;"'\s>]|$)/i;
/** `==words==`, as Obsidian marks them. */
const HIGHLIGHT = /(?<![\p{L}\p{N}=])==(?=[^\s=])(.*?[^\s=])==(?![\p{L}\p{N}=])/gu;

/** The words of a line in the order they are read. A link is only its words, and one to an email is left out. */
export function writtenWords(line: string): Written[] {
  if (!MARKED.test(line)) return line ? [{ text: line, at: 0 }] : [];
  const found: Written[] = [];
  const add = (text: string, look: Look, at?: number) => { if (text) found.push({ text, ...look, ...(at === undefined ? {} : { at }) }); };
  const text = (words: string, look: Look, at?: number) => {
    let from = 0;
    const plain = (to: number) => add(words.slice(from, to), look, at === undefined ? at : at + from);
    for (const { 0: { length }, 1: inside = "", index } of words.matchAll(HIGHLIGHT)) {
      plain(index);
      add(inside, { ...look, mark: true }, at === undefined ? at : at + index + 2);
      from = index + length;
    }
    plain(words.length);
  };
  const walk = (nodes: readonly Node[], look: Look) => {
    const open: { tag: string; look: Look }[] = [];
    for (const { type, value = "", alt, url, children, position } of nodes) {
      const now: Look = Object.assign({}, look, ...open.map(tag => tag.look));
      const start = position?.start.offset, end = position?.end.offset;
      if (type === "html") {
        const [, closes, name = ""] = /^<(\/?)([a-z]+)\b/i.exec(value) ?? [], tag = name.toLowerCase(), style = Object.hasOwn(TAGS, tag) ? TAGS[tag] : undefined;
        const color = COLOR.exec(value)?.[1];
        // Anything else between angle brackets was written to be read, such as a name.
        if (!style) add(value, now, start);
        else if (!closes) open.push({ tag, look: { ...style, ...(color ? { color } : {}) } });
        else { const last = open.findLastIndex(item => item.tag === tag); if (last >= 0) open.splice(last, 1); }
      } else if (type === "text") text(value, now, line.slice(start, end) === value ? start : undefined);
      else if (type === "inlineCode") add(value, { ...now, code: true });
      else if (type === "image") add(alt ?? "", now);
      else if (type === "link" && /^message:/i.test(url ?? "")) { const last = found.at(-1); if (last) last.text = last.text.trimEnd(); }
      else walk(children ?? [], { ...now, ...NODES[type] });
    }
  };
  const root: Node = reader.parse(line.slice(0, MOST));
  walk(root.children ?? [], {});
  return found;
}

export const wordsOf = (runs: readonly TextRun[]): string => runs.map(run => run.text).join("");

/** The words from one place to another, counted in letters that are read. */
export function wordsBetween(runs: readonly Written[], from: number, to: number): Written[] {
  let start = 0;
  return runs.flatMap(run => {
    const first = Math.max(0, from - start), text = run.text.slice(first, Math.max(first, to - start));
    start += run.text.length;
    return text ? [{ ...run, text, ...(run.at === undefined ? {} : { at: run.at + first }) }] : [];
  });
}

const lookOf = ({ text: _text, at: _at, ...look }: Written): Look => look;
const sameLook = (a: Written, b: Written) => JSON.stringify(Object.entries(lookOf(a)).sort()) === JSON.stringify(Object.entries(lookOf(b)).sort());

/** What a page draws, or nothing when all of it is plain. */
export function looksOf(runs: readonly Written[]): TextRun[] | undefined {
  const drawn: Written[] = [];
  for (const run of runs) {
    const last = drawn.at(-1);
    if (last && sameLook(last, run)) last.text += run.text;
    else drawn.push({ text: run.text, ...lookOf(run) });
  }
  return drawn.some(run => Object.keys(lookOf(run)).length) ? drawn : undefined;
}

/**
 * Writes other words into a line and leaves everything around them as it was, also what they look like. Only what differs is
 * written, so it works as long as that is in one piece. `shown` are the words of the line that the person saw.
 */
export function rewrite(line: string, shown: readonly Written[], words: string): string | undefined {
  const old = wordsOf(shown);
  let from = 0, same = 0;
  while (from < Math.min(old.length, words.length) && old[from] === words[from]) from++;
  while (same < Math.min(old.length, words.length) - from && old.at(-1 - same) === words.at(-1 - same)) same++;
  const to = old.length - same;
  let start = 0;
  for (const { text, at } of shown) {
    if (from >= start && to <= start + text.length && at !== undefined) return line.slice(0, at + from - start) + words.slice(from, words.length - same) + line.slice(at + to - start);
    start += text.length;
  }
}
