import { Tokenizer } from "htmlparser2";
import { credentialFinding, safeUrlDisplay } from "./disclosure/precheck.ts";
import { assertPublicHostLiteral } from "./security/ssrf.ts";

const hiddenTags = new Set(["head", "script", "style", "noscript", "svg", "iframe", "template", "title"]);
const blockTags = new Set(["p", "div", "section", "article", "header", "footer", "aside", "main", "li", "tr", "table", "blockquote", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6"]);
const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const autoClosePeers = new Set(["p", "li", "dt", "dd", "td", "th", "tr", "option"]);
// From the HTML standard. In SVG, the first group ends it and the contents of the second are HTML again.
const endsSvg = new Set(["b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt", "em", "embed", "font", "h1", "h2", "h3", "h4", "h5", "h6", "head", "hr", "i", "img", "li", "listing", "menu", "meta", "nobr", "ol", "p", "pre", "ruby", "s", "small", "span", "strong", "strike", "sub", "sup", "table", "tt", "u", "ul", "var"]);
const htmlInSvg = new Set(["foreignobject", "desc", "title"]);
const MAX_DEPTH = 256;
const CSS_HIDDEN_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/i;

interface OpenFrame {
  name: string;
  hides: boolean;
  /** Only its own closing tag ends it, not one of an element around it. */
  holds: boolean;
  /** An SVG element with HTML in it, such as a description. */
  hostsHtml: boolean;
}

const MAX_EMAIL_HREF = 8192;
const MAX_LABEL = 160;
const BUTTON_CLASS = /(?:^|[-_\s])(?:button|btn|cta)(?:[-_\s]|$)/i;
const BUTTON_STYLE = /(?:^|;)\s*(?:background(?:-color)?|border-radius|padding)\s*:/i;
const TEXT_URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

function isSafePublicEmailUrl(raw: string): boolean {
  if (raw.length > MAX_EMAIL_HREF || !/^https?:\/\/[^/]/i.test(raw) || /[\p{C}<>"\\]/u.test(raw) || /\s/.test(raw)) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return false;
    // Literal check only. Reading a message never contacts its links.
    assertPublicHostLiteral(parsed);
    return true;
  } catch {
    return false;
  }
}

function splitTrailingUrlPunctuation(raw: string): [string, string] {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?") {
      end--;
      continue;
    }
    const openCh = ch === ")" ? "(" : ch === "]" ? "[" : ch === "}" ? "{" : "";
    if (!openCh) break;
    let opens = 0;
    let closes = 0;
    for (let i = 0; i < end; i++) {
      if (raw[i] === openCh) opens++;
      else if (raw[i] === ch) closes++;
    }
    if (closes > opens) {
      end--;
      continue;
    }
    break;
  }
  return [raw.slice(0, end), raw.slice(end)];
}

/** Replaces credential-bearing HTTP(S) URLs in plain text with safe displays and optional `@mail:` references. */
export function redactCredentialUrlsInText(text: string, reference?: EmailLinks["reference"]): string {
  if (!text || !/https?:\/\//i.test(text)) return text;
  return text.replace(TEXT_URL_RE, (match) => {
    const [url, trailing] = splitTrailingUrlPunctuation(match);
    if (credentialFinding(url) !== "credential") return match;
    const ref = isSafePublicEmailUrl(url) ? reference?.(url) : undefined;
    const safe = safeUrlDisplay(url);
    return (ref ? `[${ref}] ${safe} (signed link hidden; open with ${ref})` : `${safe} (signed link hidden)`) + trailing;
  });
}

// Collect visible anchor destinations separately. A richer plain-text alternative or
// another copy of the same HTML must not erase the destinations of labelled buttons.
export class EmailLinks {
  private readonly entries: { href: string; label: string; priority: number }[] = [];
  private omitted = false;

  constructor(readonly reference?: (href: string) => string | undefined) {}

  noteOmission() { this.omitted = true; }

  /** Every link kept, most useful first, with its whole address. */
  list() { return this.entries.map(({ label, href }) => ({ label, href })); }

  add(raw: string, text: string, button = false) {
    const href = raw.trim();
    const label = text.slice(0, MAX_LABEL).replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
    if (!label || !isSafePublicEmailUrl(href) || /[\p{C}<>"\\]/u.test(raw)) return;
    // Put buttons first, then descriptive labels ahead of short menu links.
    // Only sort a bounded list, even for a large tracking-heavy newsletter.
    const priority = button ? 2 : label.includes(" ") ? 1 : 0;
    const match = this.entries.findIndex(link => link.href === href);
    if (match >= 0) {
      if (this.entries[match]!.priority >= priority) return;
      this.entries.splice(match, 1);
    }
    this.entries.push({ href, label, priority });
    this.entries.sort((a, b) => b.priority - a.priority);
    if (this.entries.length > 24) {
      this.entries.pop();
      this.omitted = true;
    }
  }

  withBody(body: string) {
    let lines = "";
    for (const { href, label, priority } of this.entries) {
      const sensitive = credentialFinding(href) === "credential";
      let safeLabel = label;
      if (credentialFinding(safeLabel) === "credential") {
        const redactedLabel = redactCredentialUrlsInText(safeLabel);
        safeLabel = credentialFinding(redactedLabel) === "credential" ? "Link" : redactedLabel;
      }
      const safeHref = sensitive ? safeUrlDisplay(href) : href;
      const estimatedLine = sensitive
        ? `${safeLabel} — ${safeHref} (signed link hidden; open with @mail:000000000000)\n`
        : `${safeLabel} — ${href}\n`;
      // Keep long signed links intact. Limit ordinary navigation in newsletters.
      const budget = priority || this.entries.length < 24 ? 10_000 : 1600;
      if (lines && lines.length + estimatedLine.length > budget) this.omitted = true;
      else {
        const ref = this.reference?.(href);
        if (sensitive) {
          lines += ref
            ? `[${ref}] ${safeLabel} — ${safeHref} (signed link hidden; open with ${ref})\n`
            : `${safeLabel} — ${safeHref} (signed link hidden)\n`;
        } else {
          lines += ref ? `[${ref}] ${estimatedLine}` : estimatedLine;
        }
      }
    }
    const cleanBody = redactCredentialUrlsInText(body, this.reference);
    if (!lines && !this.omitted) return cleanBody;
    return `Links in this message\n${lines}${this.omitted ? "[More links omitted]\n" : ""}\n${cleanBody}`;
  }
}

/**
 * Single-pass O(N) HTML text extractor with bounded depth and spec-safe hidden-tag isolation.
 * - Ignores trailing `/` on non-void HTML tags (so `<script/>` and `<template/>` remain hidden). Only SVG elements close themselves.
 * - Ignores unmatched closing tags and never lets outer close tags unwind past hidden boundaries.
 * - Leaves out text deeper than `MAX_DEPTH`, and tracks elements there like any other, so deeply nested
 *   hidden tags cannot leak invisible content.
 * - Suppresses text inside elements carrying `hidden`, `aria-hidden="true"`, or CSS `display:none`/`visibility:hidden`.
 */
export function htmlText(html: string, links?: EmailLinks): { title: string; text: string } {
  const content: string[] = [];
  const title: string[] = [];
  const openStack: OpenFrame[] = [];
  // Where each name, and each element that holds, is open. Closing never searches the stack.
  const openAt = new Map<string, number[]>();
  const heldAt: number[] = [];
  // Open elements whose contents are surely SVG. Anything unusual empties this, so what follows is read as HTML.
  const svgFrames = new Set<OpenFrame>();
  const rowCells: number[] = [];
  let hidden = 0;
  let inTitle = false;
  let currentTag = "";
  let currentAttr = "";
  let currentAttrVal = "";
  let currentHidesByAttr = false;
  let attrLimit = 0;
  let href: string | undefined;
  let button = false;
  let imageAlt = "";
  let anchor: { depth: number; href: string; label: string; button: boolean } | undefined;

  const finishAnchor = () => {
    if (anchor) links?.add(anchor.href, anchor.label, anchor.button);
    anchor = undefined;
  };

  const finishAttr = () => {
    if (!currentAttr) return;
    if (currentAttr === "hidden" || (currentAttr === "aria-hidden" && currentAttrVal.trim().toLowerCase() === "true")) {
      currentHidesByAttr = true;
    } else if (currentAttr === "style" && CSS_HIDDEN_RE.test(currentAttrVal)) {
      currentHidesByAttr = true;
    } else if (currentAttr === "href" && href === undefined) {
      href = currentAttrVal;
    } else if (currentAttr === "alt") {
      imageAlt = currentAttrVal;
    } else if ((currentAttr === "role" && currentAttrVal.toLowerCase() === "button") ||
        (currentAttr === "class" && BUTTON_CLASS.test(currentAttrVal)) ||
        (currentAttr === "style" && BUTTON_STYLE.test(currentAttrVal))) {
      button = true;
    }
    currentAttr = "";
    currentAttrVal = "";
    attrLimit = 0;
  };

  const inSvg = () => svgFrames.size > 0 && svgFrames.has(openStack[openStack.length - 1]!);

  const closeTop = () => {
    const depth = openStack.length;
    const frame = openStack.pop();
    if (!frame) return;
    openAt.get(frame.name)?.pop();
    if (frame.holds) heldAt.pop();
    svgFrames.delete(frame);
    if (frame.hides) hidden--;
    if (depth > MAX_DEPTH) return;
    if (anchor?.depth === depth) finishAnchor();
    if (frame.name === "tr" && rowCells.length) rowCells.pop();
    if (frame.name === "title") inTitle = false;
    if (!hidden && blockTags.has(frame.name)) content.push("\n");
  };

  const pushOpen = (name: string, selfClosing: boolean) => {
    finishAttr();
    const hidesByAttr = currentHidesByAttr;
    currentHidesByAttr = false;
    if (!name) return;
    if (!inSvg() || endsSvg.has(name)) svgFrames.clear();
    // A list of choices leaves out the SVG tags in it.
    const svg = (name === "svg" && !openAt.get("select")?.length) || inSvg();
    // In HTML5, only void elements and foreign elements (e.g., `<svg/>`) can self-close.
    // Non-void hidden elements like `<script/>`, `<style/>`, `<template/>`, `<iframe>`, `<noscript/>`
    // MUST stay open so their content is never leaked as visible text.
    const effectiveSelfClosing = voidTags.has(name) || (selfClosing && (svg || name === "svg"));
    if (effectiveSelfClosing) {
      const shown = openStack.length <= MAX_DEPTH && !hidden;
      if (shown && blockTags.has(name)) content.push("\n");
      if (anchor && shown && !hidesByAttr) {
        if (name === "img") anchor.label += imageAlt.slice(0, MAX_LABEL - anchor.label.length);
        if (name === "br" && anchor.label.length < MAX_LABEL) anchor.label += " ";
      }
      return;
    }
    if (autoClosePeers.has(name) && openStack[openStack.length - 1]?.name === name) closeTop();
    const hides = hiddenTags.has(name) || hidesByAttr;
    const hostsHtml = svg && htmlInSvg.has(name);
    const holds = openStack[openStack.length - 1]?.hostsHtml || (hiddenTags.has(name) && (!svg || name === "svg"));
    const frame = { name, hides, holds, hostsHtml };
    const positions = openAt.get(name);
    if (positions) positions.push(openStack.length);
    else openAt.set(name, [openStack.length]);
    if (frame.holds) heldAt.push(openStack.length);
    openStack.push(frame);
    if (svg && !hostsHtml) svgFrames.add(frame);
    if (hides) hidden++;
    const depth = openStack.length;
    if (depth > MAX_DEPTH) return;
    if (links && !hidden && name === "a") {
      finishAnchor();
      if (href) anchor = { depth, href, label: "", button };
    }
    if (name === "title") inTitle = true;
    if (name === "tr") rowCells.push(0);
    if (!hidden && (name === "td" || name === "th") && rowCells.length) {
      const row = rowCells.length - 1;
      if ((rowCells[row] ?? 0) > 0) content.push(" | ");
      rowCells[row] = (rowCells[row] ?? 0) + 1;
    }
    if (!hidden && name === "li") content.push("- ");
  };

  const emitText = (value: string) => {
    if (openStack.length > MAX_DEPTH || !value) return;
    if (inTitle) title.push(value);
    if (!hidden) content.push(value);
    if (!hidden && anchor) anchor.label += value.slice(0, MAX_LABEL - anchor.label.length);
  };

  const noop = () => {};
  const tokenizer = new Tokenizer(
    { decodeEntities: true },
    {
      isInForeignContext: inSvg,
      onopentagname(start, end) {
        currentTag = html.slice(start, end).toLowerCase();
        currentAttr = "";
        currentAttrVal = "";
        currentHidesByAttr = false;
        href = undefined;
        button = false;
        imageAlt = "";
      },
      onattribname(start, end) {
        finishAttr();
        currentAttr = html.slice(start, end).toLowerCase();
        currentAttrVal = "";
        if (currentAttr === "style") attrLimit = 8192;
        if (currentAttr === "aria-hidden") attrLimit = 32;
        if (links && currentTag === "a" && currentAttr === "href") attrLimit = MAX_EMAIL_HREF + 1;
        if (links && currentTag === "a" && (currentAttr === "role" || currentAttr === "class")) attrLimit = 256;
        if (links && currentTag === "img" && currentAttr === "alt") attrLimit = MAX_LABEL;
      },
      onattribdata(start, end) {
        if (currentAttrVal.length < attrLimit) {
          currentAttrVal += html.slice(start, Math.min(end, start + attrLimit - currentAttrVal.length));
        }
      },
      onattribentity(codepoint) {
        if (currentAttrVal.length < attrLimit) {
          try {
            currentAttrVal += String.fromCodePoint(codepoint);
          } catch {
            // Ignore out-of-range codepoint.
          }
        }
      },
      onattribend() {
        finishAttr();
      },
      onopentagend() {
        const tag = currentTag;
        currentTag = "";
        pushOpen(tag, false);
      },
      onselfclosingtag() {
        const tag = currentTag;
        currentTag = "";
        pushOpen(tag, true);
      },
      onclosetag(start, end) {
        const name = html.slice(start, end).toLowerCase();
        if (!name) return;
        // Ignore unmatched closing tags and never unwind past an element that holds (e.g. `<div><template></div>`).
        const at = voidTags.has(name) ? -1 : openAt.get(name)?.at(-1) ?? -1;
        const matches = at >= 0 && at >= (heldAt.at(-1) ?? 0);
        if (!matches || at < openStack.length - 1) svgFrames.clear();
        while (matches && openStack.length > at) closeTop();
      },
      ontext(start, end) {
        emitText(html.slice(start, end));
      },
      ontextentity(codepoint) {
        try {
          emitText(String.fromCodePoint(codepoint));
        } catch {
          // Ignore invalid codepoints.
        }
      },
      oncomment: noop,
      oncdata: noop,
      onprocessinginstruction: noop,
      ondeclaration: noop,
      onend: finishAnchor,
    },
  );
  tokenizer.write(html);
  tokenizer.end();

  const text = content
    .join("")
    .replace(/\p{Cf}/gu, "")
    .replace(/[ \t\r\f\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const cleanTitle = title
    .join("")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\s\u00a0]+/g, " ")
    .trim();
  return { title: cleanTitle, text };
}

export function emailBody(plain: string, html: string, reference?: EmailLinks["reference"]) {
  const links = new EmailLinks(reference);
  const richText = html ? htmlText(html, links).text : "";
  return links.withBody(pickRicherEmailBody(plain, richText));
}

/** A message for the person's own eyes. Nothing in it is hidden, so it must never go to a model. */
export function emailForPerson(plain: string, html: string) {
  const links = new EmailLinks();
  const richText = html ? htmlText(html, links).text : "";
  return { text: pickRicherEmailBody(plain, richText), links: links.list() };
}

/** Picks whichever extracted body carries the fuller email content (prefers rich HTML tables over short plain-text stubs). */
export function pickRicherEmailBody(plainText: string, htmlTextValue: string): string {
  const plain = plainText.trim();
  const html = htmlTextValue.trim();
  if (!html) return plain;
  if (!plain) return html;
  if (
    (html.length > plain.length * 1.15 && html.length > 100) ||
    html.length > plain.length + 120 ||
    (/view\s+(?:this\s+)?(?:email|message)\s+in\s+(?:your\s+)?browser/i.test(plain) && html.length > plain.length)
  ) {
    return html;
  }
  return plain;
}
