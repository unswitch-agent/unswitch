// The words of a message, between the mail window and what is sent. The window keeps a document. A message carries its words as
// plain text and, when they have formatting, once more as HTML made of the few tags the vault lets through.
import { escapeHtml } from "../../../shared/format.ts";

export interface Words { type?: string; attrs?: Record<string, unknown>; marks?: { type: string; attrs?: Record<string, unknown> }[]; text?: string; content?: Words[] }

const MARKS = [["bold", "strong"], ["italic", "em"], ["underline", "u"], ["strike", "s"]] as const;
export const canLeadTo = (href: string) => /^(?:https?:\/\/|mailto:)[^\s"<>]+$/i.test(href);
const children = ({ content = [] }: Words) => content;
/** The pieces of a line. A link whose words are partly bold is several nodes and still one link. */
function pieces(node: Words): { nodes: Words[]; href?: string }[] {
  const found: { nodes: Words[]; href?: string }[] = [];
  for (const child of children(node)) {
    const to = child.marks?.find(({ type }) => type === "link")?.attrs?.href, href = typeof to === "string" && canLeadTo(to) ? to : undefined;
    const last = found.at(-1);
    if (last && last.href === href) last.nodes.push(child); else found.push({ nodes: [child], href });
  }
  return found;
}
/** The spaces the editor needs to keep an indent are ordinary ones for everyone else. */
const plain = (text: string) => text.replace(/\u00a0/g, " ");
const bare = (value: string) => value.trim().replace(/^(?:https?:\/\/|mailto:)/i, "").replace(/\/$/, "").toLowerCase();
const wordsOf = (nodes: readonly Words[]) => nodes.map(({ type, text = "" }) => type === "hardBreak" ? "\n" : plain(text)).join("");
/** The words already say where it goes. */
const saysSo = ({ nodes, href }: { nodes: Words[]; href?: string }) => href === undefined || bare(href) === bare(wordsOf(nodes));

/** Several spaces in a row would shrink to one. */
const spaced = (value: string) => value.replace(/ {2,}/g, run => "&nbsp;".repeat(run.length - 1) + " ");
function wordHtml({ type, text = "", marks }: Words): string {
  if (type === "hardBreak") return "<br>";
  return MARKS.filter(([mark]) => marks?.some(item => item.type === mark)).reduceRight((inner, [, tag]) => `<${tag}>${inner}</${tag}>`, spaced(escapeHtml(plain(text))));
}
const inlineHtml = (node: Words) => pieces(node).map(({ nodes, href }) => { const words = nodes.map(wordHtml).join(""); return href ? `<a href="${escapeHtml(href)}">${words}</a>` : words; }).join("");
function blockHtml(node: Words): string {
  const inside = () => children(node).map(blockHtml).join("");
  switch (node.type) {
    case "bulletList": return `<ul>${inside()}</ul>`;
    case "orderedList": return `<ol>${inside()}</ol>`;
    case "listItem": { const [first, ...rest] = children(node); return `<li>${first ? inlineHtml(first) : ""}${rest.map(blockHtml).join("")}</li>`; }
    case "blockquote": return `<blockquote type="cite">${inside()}</blockquote>`;
    case "heading": { const tag = `h${Number(node.attrs?.level) || 2}`; return `<${tag}>${inlineHtml(node)}</${tag}>`; }
    // A line in the window is a line in the message, with no space added around it.
    default: return `<div>${inlineHtml(node) || "<br>"}</div>`;
  }
}

const inlineText = (node: Words) => pieces(node).map(piece => wordsOf(piece.nodes) + (saysSo(piece) ? "" : ` (${piece.href?.replace(/^mailto:/i, "")})`)).join("");
function lines(node: Words): string[] {
  const inside = () => children(node).flatMap(lines);
  const marked = (mark: string, rest: string[]) => rest.map((line, index) => index ? line && " ".repeat(mark.length) + line : mark + line);
  switch (node.type) {
    case "bulletList": return children(node).flatMap(item => marked("- ", children(item).flatMap(lines)));
    case "orderedList": return children(node).flatMap((item, index) => marked(`${(Number(node.attrs?.start) || 1) + index}. `, children(item).flatMap(lines)));
    case "blockquote": return inside().map(line => line ? `> ${line}` : ">");
    default: return inlineText(node).split("\n");
  }
}

const isFormatted = (block: Words) => block.type !== "paragraph" || pieces(block).some(piece => !saysSo(piece) || piece.nodes.some(({ marks }) => marks?.some(({ type }) => type !== "link")));

/** What is sent. Words without any formatting go as plain text alone, which every mail program shows in its own type. */
export function written(doc: Words): { text: string; html?: string } {
  const blocks = [...children(doc)];
  // Empty lines at the end are left over from typing.
  while (blocks.at(-1)?.type === "paragraph" && !blocks.at(-1)?.content) blocks.pop();
  const text = blocks.flatMap(lines).join("\n");
  return blocks.some(isFormatted) ? { text, html: `<div style="font-family:sans-serif">${blocks.map(blockHtml).join("")}</div>` } : { text };
}

/** Lines of plain text, as the window opens them. */
export const linesHtml = (text: string) => text.split("\n").map(line => `<p>${escapeHtml(line).replace(/^ +| {2,}/g, run => "&nbsp;".repeat(run.length))}</p>`).join("");

const HIDDEN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|(?:font-size|max-height|line-height)\s*:\s*0(?:px)?\s*(?:;|!|$))/i;
const BLOCKS = "address, article, aside, blockquote, dd, div, dl, dt, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, ul";
/**
 * The formatting of someone else's message that is worth keeping under an answer: its lines, lists, links and emphasis.
 * Columns and pictures are left out, since a layout made for one screen doesn't survive being quoted.
 */
export function quotedHtml(html: string): string {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  for (const node of body.querySelectorAll("*")) if (node.matches("style, script, title, img, hr, [hidden]") || HIDDEN.test(node.getAttribute("style") ?? "")) node.remove();
  const swap = (node: Element, parts: (Node | string)[]) => { const line = node.ownerDocument.createElement("div"); line.append(...parts); node.replaceWith(line); };
  // From the inside out, so that a table inside a table is lines by the time its cell is looked at.
  for (const node of [...body.querySelectorAll("*")].reverse()) {
    if (node.matches("br") || !node.textContent?.trim() && node.querySelector("br")) continue;
    if (!node.textContent?.trim()) node.remove();
    else if (node.matches("tr")) {
      const cells = [...node.children], isRow = cells.length > 1 && !cells.some(cell => cell.querySelector(BLOCKS + ", br"));
      if (isRow) swap(node, cells.flatMap((cell, index) => [...(index ? [" | "] : []), ...cell.childNodes]));
      else node.replaceWith(...cells.map(cell => { const line = cell.ownerDocument.createElement("div"); line.append(...cell.childNodes); return line; }));
    } else if (node.matches("table, thead, tbody, tfoot, caption, dl, dt, dd, center")) swap(node, [...node.childNodes]);
    // Paragraphs had space between them. Here a line is a line, so the space becomes one.
    else if (node.matches("p, h1, h2, h3, h4, h5, h6") && node.nextElementSibling?.textContent?.trim() && !node.closest("li")) node.after(node.ownerDocument.createElement("p"));
  }
  const out = new XMLSerializer();
  return [...body.childNodes].map(node => out.serializeToString(node)).join("").replaceAll(' xmlns="http://www.w3.org/1999/xhtml"', "").trim();
}
