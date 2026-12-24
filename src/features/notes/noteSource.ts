/**
 * Keeps a note's Markdown the way it was written.
 *
 * Notes can live in an Obsidian vault, so other apps' Markdown passes through the rich editor and
 * autosave stores whatever comes back out. Three things keep that text safe:
 *
 * 1. A block nobody edited is saved from its original text, never written again from the document.
 * 2. Inside an edited block, the `noteSource` mark remembers which characters came from the file as
 *    they are (`[[launch]]`, `snake_case`) and which ones the person had escaped (`\[`).
 * 3. A block the editor has no node for (HTML, comments, link definitions), or can't write back with
 *    the same meaning, is shown and edited as its own source text.
 */
import { decodeHtmlEntities, type Editor, type JSONContent, Mark, Node } from "@tiptap/core";
import Code from "@tiptap/extension-code";
import { Markdown } from "@tiptap/markdown";
import type { Mark as PMMark, Node as PMNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, type Transaction } from "@tiptap/pm/state";
import { Lexer, Marked, marked, type MarkedOptions, type Token, type Tokens, type TokensList } from "marked";

/** `literal`: a character that means itself. `escaped`: written after a backslash. `source`: syntax only other apps know. */
type SourceKind = "literal" | "escaped" | "source";

const WIKILINK = String.raw`!?\[\[[^[\]\n]+\]\]`;
/** Wikilinks and embeds, plus footnote references. */
const FOREIGN_INLINE = new RegExp(String.raw`${WIKILINK}|\[\^[^\]\s]+\]`);
const FOREIGN_INLINE_START = new RegExp(`^(?:${FOREIGN_INLINE.source})`);

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

/** Characters TipTap would escape or encode, and line breaks. An entity it decodes and encodes again is skipped. */
const NEEDS_MEMORY = /&(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|lt|gt|quot|amp);|(!(?=\[)|[\\`*_[\]~<>&])|(\n)[ \t]*/g;
/** TipTap writes these with a backslash itself, so an escaped one needs no mark. Brackets do, so they never become a wikilink. */
const ESCAPED_ANYWAY = /^[\\`*_~]$/;

const sourceToken = (raw: string, kind: SourceKind | "break" | "url" = "source", text = raw): Tokens.Generic =>
  ({ type: "noteSource", raw, text, kind });

/** Older versions of the editor saved a blank line as this. TipTap still reads it as one, and it isn't written again. */
const OLD_BLANK = "&nbsp;";

function rememberText(text: string): Token[] {
  if (text === OLD_BLANK) return [{ type: "text", raw: text, text }];
  const parts: Token[] = [];
  let from = 0;
  const plain = (to: number) => {
    if (to > from) parts.push({ type: "text", raw: text.slice(from, to), text: text.slice(from, to) });
  };
  for (const match of text.matchAll(NEEDS_MEMORY)) {
    if (!match[1] && !match[2]) continue;
    plain(match.index);
    // Spaces that start a wrapped line mean nothing. A list indents its lines again when it is written.
    parts.push(match[2] ? sourceToken(match[2], "break") : sourceToken(match[0], "literal"));
    from = match.index + match[0].length;
  }
  plain(text.length);
  return parts;
}

function rememberLink(token: Token): Token {
  const { raw, text = "", href = "", title } = token as Tokens.Link;
  if (raw === text || raw === `<${text}>`) return { ...sourceToken(raw, "url", text), href };
  const target = title ? `](${href} "${title}")` : `](${href})`;
  return raw.startsWith("[") && raw.endsWith(target) ? token : sourceToken(raw);
}

/** Replaces inline tokens the editor would drop or rewrite with ones that carry their own source. */
function rememberInline(tokens: Token[]): Token[] {
  const kept: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    switch (token.type) {
      case "text": {
        const { text } = token as Tokens.Text;
        kept.push(...rememberText(tokens[i - 1]?.type === "br" ? text.trimStart() : text));
        break;
      }
      case "escape":
        kept.push(ESCAPED_ANYWAY.test((token as Tokens.Escape).text) ? token : sourceToken(token.raw, "escaped", (token as Tokens.Escape).text));
        break;
      case "br":
        kept.push(sourceToken(token.raw, "break"));
        break;
      case "html": {
        // TipTap itself writes <em> and <strong> where Markdown's own marks would be ambiguous.
        const tag = /^<(em|strong)>$/.exec(token.raw)?.[1];
        const end = tag ? tokens.findIndex((other, at) => at > i && other.raw === `</${tag}>`) : -1;
        if (tag && end > 0) {
          kept.push({ type: tag, raw: tokens.slice(i, end + 1).map((part) => part.raw).join(""), tokens: rememberInline(tokens.slice(i + 1, end)) });
          i = end;
        } else {
          kept.push(sourceToken(token.raw, /^<br\s*\/?>$/i.test(token.raw) ? "break" : "source"));
        }
        break;
      }
      case "link":
        kept.push(rememberLink(token));
        break;
      case "del":
        kept.push(token.raw.startsWith("~~") ? token : sourceToken(token.raw));
        break;
      case "strong":
      case "em":
      case "codespan":
      case "underline":
      case "noteSource":
        kept.push(token);
        break;
      default:
        kept.push(sourceToken(token.raw));
    }
  }
  return kept;
}

/** Marked puts a task's checkbox beside its text or inside it. The editor has no numbered tasks, so there it stays text. */
function settleCheckbox(item: Tokens.ListItem, ordered: boolean): void {
  const [first, second] = item.tokens;
  const within = first && "tokens" in first && first.tokens?.[0]?.type === "checkbox" ? first.tokens : undefined;
  if (!ordered) {
    if (within) item.tokens.unshift(within.shift()!);
    return;
  }
  const box = within?.[0] ?? (first?.type === "checkbox" ? first : undefined);
  if (!box) return;
  const text = sourceToken(box.raw);
  if (within) within[0] = text;
  else if (second && "tokens" in second && second.tokens) {
    item.tokens.shift();
    second.tokens.unshift(text);
  } else item.tokens[0] = { type: "paragraph", raw: box.raw, text: box.raw, tokens: [text] };
}

function rememberBlock(token: Token): Token {
  if (token.type === "html" || token.type === "def") return { type: "noteSourceBlock", raw: token.raw, text: token.raw.replace(/\n+$/, "") };
  // TipTap skips a fenced block that starts with spaces, unless it is told the block is an indented one.
  if (token.type === "code" && token.raw.startsWith(" ")) return { ...token, codeBlockStyle: "indented" };
  if (token.type !== "list") return token;
  const { items, ordered } = token as Tokens.List;
  for (const item of items) {
    settleCheckbox(item, ordered);
    // TipTap reads formatting in a numbered item only from a paragraph.
    if (ordered) item.tokens = item.tokens.map((part) => (part.type === "text" ? { ...part, type: "paragraph" } : part));
  }
  return token;
}

/** Marked's lexer, reporting the parts the editor can't represent as source at every nesting level. */
class NoteLexer<P = string, R = string> extends Lexer<P, R> {
  override blockTokens(src: string, tokens?: Token[], lastParagraphClipped?: boolean): Token[];
  override blockTokens(src: string, tokens?: TokensList, lastParagraphClipped?: boolean): TokensList;
  override blockTokens(src: string, tokens: Token[] = [], lastParagraphClipped = false): Token[] {
    super.blockTokens(src, tokens, lastParagraphClipped);
    tokens.forEach((token, at) => { tokens[at] = rememberBlock(token); });
    return tokens;
  }

  override inlineTokens(src: string, tokens: Token[] = []): Token[] {
    super.inlineTokens(src, tokens);
    tokens.splice(0, tokens.length, ...rememberInline(tokens));
    return tokens;
  }
}

/** A Marked of the editor's own, so its rules never reach the shared instance or pile up there. */
function noteMarked(): typeof marked {
  const own = new Marked();
  own.Lexer = NoteLexer;
  own.use({ hooks: { emStrongMask: (src: string) => src.replace(new RegExp(FOREIGN_INLINE, "g"), (found) => `[${"a".repeat(found.length - 2)}]`) } });
  const lexer = (src: string, options?: MarkedOptions) => new NoteLexer(options ?? own.defaults).lex(src);
  return new Proxy(marked, {
    get(_shared, key) {
      if (key === "lexer") return lexer;
      if (key === "use" || key === "setOptions") return own[key].bind(own);
      return Reflect.get(own, key);
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

const sourceText = (text: string, marks: JSONContent["marks"] = []): JSONContent =>
  ({ type: "text", text, marks: [...marks, { type: "noteSource", attrs: { kind: "source" } }] });

const sameMark = (a: { type: string; attrs?: unknown }, b: { type: string; attrs?: unknown }) =>
  a.type === b.type && JSON.stringify(a.attrs) === JSON.stringify(b.attrs);

/** A link written as its bare address, if the text and the address still agree. */
function bareLink(text: string, link: { attrs?: Record<string, unknown> } | undefined): string | null {
  const written = link?.attrs?.written;
  if (!written || ![text, `http://${text}`, `mailto:${text}`].includes(String(link?.attrs?.href))) return null;
  return written === "angle" ? `<${text}>` : text;
}

/** Inline code goes in as one finished piece, so links and other marks close around it and never inside. */
function codeSpan(text: string): string {
  const runs = new Set((text.match(/`+/g) ?? []).map((run) => run.length));
  let length = 1;
  while (runs.has(length)) length++;
  const fence = "`".repeat(length);
  const pad = /^`|`$|^ .*\S.* $/.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** A code block that contains a fence needs a longer one around it. */
function withLongerFence(node: JSONContent): JSONContent {
  const text = (node.content ?? []).map((part) => part.text ?? "").join("");
  const inner = Math.max(0, ...[...text.matchAll(/^ {0,3}(`{3,})/gm)].map((match) => match[1]!.length));
  if (!inner) return node;
  const fence = "`".repeat(inner + 1);
  return { type: "noteSourceBlock", content: [{ type: "text", text: `${fence}${node.attrs?.language ?? ""}\n${text}\n${fence}` }] };
}

/** Turns what the editor remembers back into source. With `remembered` false, only TipTap's own escaping is used. */
function toSource(node: JSONContent, remembered: boolean): JSONContent {
  if (node.type === "codeBlock") return withLongerFence(node);
  if (!node.content) return node;
  return {
    ...node,
    content: node.content.map((child, at, all) => {
      if (child.type === "hardBreak") {
        const after = all[at + 1]?.marks ?? [];
        const shared = (all[at - 1]?.marks ?? []).filter((mark) => mark.type !== "noteSource" && after.some((other) => sameMark(mark, other)));
        return sourceText(child.attrs?.written ?? "  \n", shared);
      }
      if (child.type !== "text") return toSource(child, remembered);
      const text = child.text ?? "";
      const marks = (child.marks ?? []).filter((mark) => mark.type !== "noteSource");
      if (marks.some((mark) => mark.type === "code")) return sourceText(codeSpan(text), marks.filter((mark) => mark.type !== "code"));
      const kind = child.marks?.find((mark) => mark.type === "noteSource")?.attrs?.kind as SourceKind | undefined;
      if (kind === "escaped") return sourceText(text.replace(/[!-/:-@[-`{-~]/g, "\\$&"), marks);
      if (kind === "literal" && !remembered) return { ...child, marks };
      const url = remembered ? bareLink(text, marks.find((mark) => mark.type === "link")) : null;
      return url ? sourceText(url, marks.filter((mark) => mark.type !== "link")) : child;
    }),
  };
}

/** Text with the marks on it. Which mark is written inside which makes no difference. */
function inlineMeaning(tokens: Token[], exact: boolean): string {
  const runs: [marks: string, text: string][] = [];
  const visit = (token: Token, marks: string[]): void => {
    const generic = token as Tokens.Generic;
    const add = (text: string, extra: string[] = []) => {
      const key = [...new Set([...marks, ...extra])].sort().join();
      const last = runs.at(-1);
      if (last?.[0] === key) last[1] += text;
      else if (text) runs.push([key, text]);
    };
    const link = () => `a ${JSON.stringify([generic.href, generic.title ?? ""])}`;
    const within = (mark: string) => (generic.tokens ?? []).forEach((child) => visit(child, [...marks, mark]));
    switch (token.type) {
      case "checkbox": return;
      case "text": return add(generic.text === OLD_BLANK ? "" : decodeHtmlEntities(generic.text));
      case "escape": return add(exact ? token.raw : generic.text);
      case "codespan": return add(JSON.stringify(generic.text), ["code"]);
      case "link": return within(link());
      case "noteSource":
        if (generic.kind === "url") return add(exact ? token.raw : generic.text, [link()]);
        return add(exact || generic.kind !== "escaped" ? token.raw : generic.text);
      default: return generic.tokens ? within(token.type) : add(token.raw, [token.type]);
    }
  };
  tokens.forEach((token) => visit(token, []));
  return runs.map(([marks, text]) => (marks ? `<${marks}>` : "<>") + text.replace(/\n[ \t]+/g, "\n").replace(/[ \t]+/g, " ")).join("").replace(/^<>\s*$/, "");
}

/**
 * What a piece of Markdown says, leaving out how it is laid out. Two texts with the same meaning differ only in
 * style, such as `*` and `-` bullets. With `exact`, a character and its escaped form count as different.
 */
function meaning(tokens: Token[], exact: boolean): string {
  const paragraph = (inline: Token[] = []) => {
    const text = inlineMeaning(inline, exact).trim();
    return text && `\n¶${text}`;
  };
  return tokens.map((token): string => {
    const generic = token as Tokens.Generic;
    switch (token.type) {
      case "space":
      case "checkbox":
        return "";
      case "text":
      case "paragraph":
        return paragraph(generic.tokens ?? [token]);
      case "heading":
        return `\n#${generic.depth}${paragraph(generic.tokens)}`;
      case "hr":
        return "\nhr";
      case "code":
        return `\ncode ${JSON.stringify([generic.lang ?? "", generic.text])}`;
      case "list":
        return `${generic.ordered ? `\n${generic.start}.` : ""}${meaning(generic.items, exact)}`;
      case "taskList":
        return meaning(generic.items, exact);
      case "list_item":
        return `\n-${generic.tokens?.[0]?.type === "checkbox" ? `[${generic.checked ? "x" : " "}]` : ""}{${meaning(generic.tokens ?? [], exact)}\n}`;
      case "taskItem":
        return `\n-[${generic.state ?? (generic.checked ? "x" : " ")}]{${paragraph(generic.tokens)}${meaning(generic.nestedTokens ?? [], exact)}\n}`;
      case "table":
        return `\ntable ${JSON.stringify([generic.align, [generic.header, ...generic.rows].map((row: Tokens.TableCell[]) => row.map((cell) => inlineMeaning(cell.tokens, exact).trim()))])}`;
      case "blockquote":
        return `\n>{${meaning(generic.tokens ?? [], exact)}\n}`;
      case "noteSourceBlock":
        return `\nsource ${JSON.stringify(generic.text)}`;
      default:
        return `\n${token.type} ${JSON.stringify(token.raw)}`;
    }
  }).join("");
}

const lex = (editor: Editor, markdown: string) => editor.markdown!.instance.lexer(markdown);

/** Writes one block from the document. */
function renderBlock(editor: Editor, node: PMNode): string {
  const json: JSONContent = node.toJSON();
  const render = (remembered: boolean) => {
    const markdown = editor.markdown!.renderNodeToMarkdown(toSource(json, remembered));
    return node.type.name === "table" ? markdown.trim() : markdown;
  };
  const written = render(true);
  const escaped = render(false);
  // Characters kept as they were can gain a meaning from what was typed beside them. `[a]` then `(b)` is a link.
  return written === escaped || meaning(lex(editor, written), false) === meaning(lex(editor, escaped), false) ? written : escaped;
}

// ---------------------------------------------------------------------------------------------
// The open note
// ---------------------------------------------------------------------------------------------

interface SourceBlock {
  node: PMNode;
  raw: string;
  /** Everything between this block and the next one, or the end of the file. */
  gap: string;
}

interface OpenSource {
  lead: string;
  crlf: boolean;
  blocks: SourceBlock[];
  /** Which original block a node still equals, or -1. Nodes never change, so an answer stays true. */
  origin: WeakMap<PMNode, number>;
  written: WeakMap<PMNode, string>;
}

const openSources = new WeakMap<Editor, OpenSource>();

/** Properties at the very top of a note. A divider the editor wrote always has a blank line after it. */
const FRONT_MATTER = /^---[ \t]*\n(?:(?=#|[^\s:#][^\n:]*:(?:[ \t\n]))(?:[^\n]*\n)*?)?---[ \t]*(?=\n|$)/;
const TASK_ITEM = /^\s*[-+*]\s+\[[^\][\s\p{L}\p{N}]\](?:\s|$)|^\s*[-+*]\s+\[[ xX]\](?:\s|$)/u;

/** Cuts a note into the text of its top-level blocks. The pieces always join back into the same note. */
function cutBlocks(editor: Editor, text: string): { raw: string; known: boolean }[] {
  const pieces: { raw: string; known: boolean }[] = [];
  let at = 0;
  for (const token of lex(editor, text)) {
    // Marked leaves out what it ignores, such as a second definition of the same link.
    const found = text.indexOf(token.raw, at);
    if (found < 0) break;
    if (found > at) pieces.push({ raw: text.slice(at, found), known: false });
    // The editor has separate lists for bullets and tasks, so a mixed list is one block for each run of either.
    const items = token.type === "list" && !(token as Tokens.List).ordered ? (token as Tokens.List).items.map((item) => item.raw) : [];
    const runs = items.join("") === token.raw ? items : [token.raw];
    runs.forEach((raw, index) => {
      if (index > 0 && TASK_ITEM.test(raw) === TASK_ITEM.test(runs[index - 1]!)) pieces.at(-1)!.raw += raw;
      else pieces.push({ raw, known: true });
    });
    at = found + token.raw.length;
  }
  if (at < text.length) pieces.push({ raw: text.slice(at), known: false });
  return pieces;
}

/** Splits blank space into `count` gaps, one after each blank paragraph it stands for. */
function splitGap(gap: string, count: number): string[] {
  const gaps: string[] = [];
  let from = 0;
  while (gaps.length < count - 1) {
    const to = gap.indexOf("\n\n", from) + 2;
    gaps.push(gap.slice(from, to));
    from = to;
  }
  return [...gaps, gap.slice(from)];
}

/** Reads one block, or returns null if the editor could not write it back with the same meaning. */
function readBlock(editor: Editor, raw: string): PMNode | null {
  try {
    const [json, ...more] = editor.markdown!.parse(raw).content ?? [];
    if (!json || more.length) return null;
    const node = editor.schema.nodeFromJSON(json);
    node.check();
    return meaning(lex(editor, raw), true) === meaning(lex(editor, renderBlock(editor, node)), true) ? node : null;
  } catch {
    return null; // Not a valid document for the editor, so the text itself is shown.
  }
}

/** Reads a note into a document and remembers its text. */
function openNote(editor: Editor, markdown: string): JSONContent {
  const { schema } = editor;
  const blocks: SourceBlock[] = [];
  const breaks = markdown.split("\n").length - 1;
  const crlf = (markdown.match(/\r\n/g)?.length ?? 0) > breaks / 2;
  let text = markdown.replace(/\r\n/g, "\n");
  let lead = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  text = text.slice(lead.length);
  let space = "";
  const addSpace = (last: boolean) => {
    const pairs = space.match(/\n\n/g)?.length ?? 0;
    const blank = Math.max(0, blocks.length && !last ? pairs - 1 : pairs);
    const gaps = splitGap(space, blocks.length ? blank + 1 : Math.max(1, blank));
    if (blocks.length) blocks.at(-1)!.gap = gaps.shift()!;
    else if (!blank) lead += gaps.shift()!;
    for (const gap of gaps) blocks.push({ node: schema.node("paragraph"), raw: "", gap });
    space = "";
  };

  const front = FRONT_MATTER.exec(text)?.[0].trimEnd() ?? "";
  if (front) {
    const inner = front.split("\n").slice(1, -1).join("\n");
    blocks.push({ node: schema.node("noteFrontMatter", { fence: "---" }, inner ? schema.text(inner) : undefined), raw: front, gap: "" });
  }
  for (const piece of cutBlocks(editor, text.slice(front.length))) {
    const before = /^(?:[ \t]*\n)*/.exec(piece.raw)![0];
    const raw = piece.raw.slice(before.length).trimEnd();
    space += before;
    if (!raw) {
      space += piece.raw.slice(before.length);
      continue;
    }
    addSpace(false);
    const node = (piece.known && readBlock(editor, raw)) || schema.node("noteSourceBlock", null, schema.text(raw));
    blocks.push({ node, raw: raw === OLD_BLANK ? "" : raw, gap: "" });
    space = piece.raw.slice(before.length + raw.length);
  }
  addSpace(true);
  // A document needs a block after the properties, even in a note with nothing else.
  if (blocks.every(({ node }) => node.type.name === "noteFrontMatter")) {
    const gap = blocks[0]?.gap ?? "";
    if (blocks[0]) blocks[0].gap = "";
    blocks.push({ node: schema.node("paragraph"), raw: "", gap });
  }

  openSources.set(editor, { lead, crlf, blocks, origin: new WeakMap(), written: new WeakMap() });
  return { type: "doc", content: blocks.map(({ node }) => node.toJSON()) };
}

/** Finds each node's original block. An edited node standing alone where an original one stood takes its place. */
function matchBlocks(nodes: PMNode[], { blocks, origin }: OpenSource): { same: number[]; place: number[] } {
  let next = 0;
  const same = nodes.map((node) => {
    let found = origin.get(node);
    if (found === undefined) {
      found = -1;
      for (let step = 0; step < blocks.length && found < 0; step++) {
        const at = (next + step) % blocks.length;
        if (blocks[at]!.node.eq(node)) found = at;
      }
      origin.set(node, found);
    }
    if (found >= 0) next = found + 1;
    return found;
  });
  const place = [...same];
  for (let start = 0; start < nodes.length; start++) {
    if (same[start]! >= 0) continue;
    let end = start;
    while (end < nodes.length && same[end]! < 0) end++;
    const from = start ? same[start - 1]! + 1 : 0;
    const to = end < nodes.length ? same[end]! : blocks.length;
    if (to - from === end - start) for (let at = start; at < end; at++) place[at] = from + at - start;
    start = end;
  }
  return { same, place };
}

/** Writes the note. Blocks and spacing that were not edited come from the original text. */
function writeNote(editor: Editor): string {
  const source = openSources.get(editor);
  const nodes: PMNode[] = [];
  editor.state.doc.forEach((node) => nodes.push(node));
  if (!source) return nodes.map((node) => renderBlock(editor, node)).join("\n\n");

  const { blocks } = source;
  const { same, place } = matchBlocks(nodes, source);
  // The editor adds an empty line to type in after a last block such as a table. It isn't part of the note.
  let last = nodes.length - 1;
  if (last > 0 && nodes[last]!.type.name === "paragraph" && !nodes[last]!.childCount && nodes[last - 1]!.type.name !== "paragraph" && place[last] !== place[last - 1]! + 1) {
    nodes.pop();
    last--;
  }

  const gapAfter = (at: number) => {
    const [left, right] = [place[at]!, place[at + 1]!];
    const block = left >= 0 ? left : right - 1;
    const fits = block >= 0 && block + 1 < blocks.length && (left < 0 || right < 0 || right === left + 1)
      && blocks[block]!.node.type === nodes[at]!.type && blocks[block + 1]!.node.type === nodes[at + 1]!.type;
    return fits ? blocks[block]!.gap : "\n\n";
  };
  const written = nodes.map((node, at) => {
    let raw = same[at]! >= 0 ? blocks[same[at]!]!.raw : source.written.get(node);
    if (raw === undefined) source.written.set(node, raw = renderBlock(editor, node));
    return raw;
  });
  /** An edit can make two blocks run together that stood apart without a blank line, such as a comment turned into text. */
  const runsOn = (at: number, gap: string) => {
    const [left, right] = [written[at]!, written[at + 1]!];
    if (gap.includes("\n\n") || !left || !right || (same[at]! >= 0 && same[at + 1]! >= 0) || nodes[at]!.type.name.endsWith("List")) return false;
    return nodes[at]!.type.name === "noteFrontMatter" ? !gap : lex(editor, `${left}${gap}${right}`)[0]?.raw.trimEnd() !== left.trimEnd();
  };
  let text = source.lead;
  written.forEach((raw, at) => {
    const gap = at < last ? gapAfter(at) : blocks.at(-1)!.gap;
    text += raw + (at < last && runsOn(at, gap) ? "\n\n" : gap);
  });
  if (!text.trim()) return "";
  return source.crlf ? text.replace(/\n/g, "\r\n") : text;
}

// ---------------------------------------------------------------------------------------------
// Extensions
// ---------------------------------------------------------------------------------------------

/** Backspace in an emptied block of source text removes it. */
function deleteEmptySource({ editor }: { editor: Editor }): boolean {
  const { empty, $from } = editor.state.selection;
  if (!empty || $from.parent.childCount) return false;
  if ($from.parent.type.name === "noteSourceBlock") return editor.commands.setNode("paragraph");
  return $from.parent.type.name === "noteFrontMatter" && editor.commands.deleteNode("noteFrontMatter");
}

/** Properties can only be the first block, and only once. */
const NoteDocument = Node.create({
  name: "doc",
  topNode: true,
  content: "noteFrontMatter? block+",
  renderMarkdown: (node, h) => h.renderChildren(node.content ?? [], "\n\n"),
});

const NoteFrontMatter = Node.create({
  name: "noteFrontMatter",
  content: "text*",
  marks: "",
  code: true,
  defining: true,
  isolating: true,
  // Required, so ProseMirror never adds this node by itself to fill an empty note.
  addAttributes: () => ({ fence: { isRequired: true, rendered: false, parseHTML: () => "---" } }),
  parseHTML: () => [{ tag: "pre[data-note-front-matter]", preserveWhitespace: "full" as const, priority: 60 }],
  renderHTML: () => ["pre", { "data-note-front-matter": "", spellcheck: "false" }, 0],
  renderMarkdown: (node) => ["---", ...(node.content?.length ? [node.content.map((part: JSONContent) => part.text ?? "").join("")] : []), "---"].join("\n"),
});

/** Markdown the editor has no node for, shown and edited as text. */
const NoteSourceBlock = Node.create({
  name: "noteSourceBlock",
  group: "block",
  content: "text*",
  marks: "",
  code: true,
  defining: true,
  isolating: true,
  parseHTML: () => [{ tag: "pre[data-note-source-block]", preserveWhitespace: "full" as const, priority: 60 }],
  renderHTML: () => ["pre", { "data-note-source-block": "", spellcheck: "false" }, 0],
  addKeyboardShortcuts: () => ({ Backspace: deleteEmptySource }),
  parseMarkdown: (token, h) => h.createNode("noteSourceBlock", undefined, token.text ? [h.createTextNode(token.text)] : []),
  renderMarkdown: (node) => (node.content ?? []).map((part: JSONContent) => part.text ?? "").join(""),
});

/**
 * Marks `[[links]]` in text that was just typed, pasted or dictated. Brackets from the file already carry a mark,
 * so a pair the person escaped stays text unless they type a new bracket there.
 */
function markWikilinks(before: PMNode, state: EditorState, mark: PMMark): Transaction | null {
  const from = before.content.findDiffStart(state.doc.content);
  const to = before.content.findDiffEnd(state.doc.content)?.b;
  if (from === null || to === undefined) return null;
  const { tr } = state;
  state.doc.nodesBetween(Math.min(from, to), Math.max(from, to), (block, pos) => {
    if (!block.isTextblock || block.type.spec.code) return;
    const marksAt = (at: number) => block.nodeAt(at)?.marks ?? [];
    for (const { index, 0: link } of block.textBetween(0, block.content.size, "", "\n").matchAll(new RegExp(WIKILINK, "g"))) {
      const end = index + link.length;
      const open = index + (link.startsWith("!") ? 1 : 0);
      if ([open, open + 1, end - 2, end - 1].some((at) => !marksAt(at).some(({ type }) => type.spec.code))) tr.addMark(pos + 1 + index, pos + 1 + end, mark);
    }
  });
  return tr.docChanged ? tr : null;
}

const NoteSourceMark = Mark.create({
  name: "noteSource",
  // TipTap writes text in a `code` mark without escaping it.
  code: true,
  inclusive: false,
  addAttributes: () => ({
    kind: {
      default: "source" satisfies SourceKind,
      parseHTML: (element: HTMLElement) => element.getAttribute("data-note-source"),
      renderHTML: ({ kind }: { kind?: SourceKind }) => ({ "data-note-source": kind }),
    },
  }),
  parseHTML: () => [{ tag: "span[data-note-source]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", HTMLAttributes, 0],
  markdownTokenizer: {
    name: "noteSource",
    level: "inline",
    start: (src) => src.search(FOREIGN_INLINE),
    tokenize: (src) => {
      const raw = FOREIGN_INLINE_START.exec(src)?.[0];
      return raw ? sourceToken(raw) : undefined;
    },
  },
  parseMarkdown: (token, h) => {
    if (token.kind === "break") return h.createNode("hardBreak", { written: token.raw });
    const text = [h.createTextNode(token.text ?? "")];
    if (token.kind === "url") return h.applyMark("link", text, { href: token.href, written: token.raw === token.text ? "bare" : "angle" });
    return h.applyMark("noteSource", text, { kind: token.kind });
  },
  renderMarkdown: (node, h) => h.renderChildren(node),
  addProseMirrorPlugins() {
    const mark = this.type.create();
    return [new Plugin({
      appendTransaction: (transactions, before, state) => (transactions.some((tr) => tr.docChanged) ? markWikilinks(before.doc, state, mark) : null),
    })];
  },
});

/** Inline code that can also be a link or bold, as Markdown allows. TipTap's own drops every other mark from it. */
const NoteCode = Code.extend({ excludes: "noteSource" });

/** TipTap's Markdown support, opening and writing notes through their original text. */
const NoteMarkdown = Markdown.extend(() => ({
  addGlobalAttributes() {
    return [{ types: ["hardBreak", "link"], attributes: { written: { default: null, rendered: false } } }];
  },

  addCommands() {
    const inherited = this.parent?.() ?? {};
    return {
      ...inherited,
      setContent: (content, options) => (props) => {
        const note = options?.contentType === "markdown" && typeof content === "string";
        const set = inherited.setContent;
        if (!set) return false;
        return note ? set(openNote(props.editor, content), { ...options, contentType: "json" })(props) : set(content, options)(props);
      },
    };
  },

  onBeforeCreate(event) {
    const { editor } = this;
    const { content, contentType } = editor.options;
    const note = contentType === "markdown" && typeof content === "string";
    // The inherited step would read the note a second time.
    if (note) editor.options.contentType = "json";
    this.parent?.(event);
    if (note) {
      editor.options.contentType = contentType;
      editor.options.content = openNote(editor, content);
    }
    editor.getMarkdown = () => writeNote(editor);
  },
}));

export function noteSourceExtensions() {
  return [
    NoteDocument,
    NoteFrontMatter,
    NoteSourceBlock,
    NoteSourceMark,
    NoteCode,
    NoteMarkdown.configure({ marked: noteMarked(), markedOptions: { gfm: true } }),
  ];
}
