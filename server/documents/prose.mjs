import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const MAX_DEPTH = 32;

function plainText(node, depth = 0) {
  if (!node || depth > MAX_DEPTH) return "";
  if (typeof node.value === "string") return node.value;
  if (!Array.isArray(node.children)) return "";
  return node.children.map((c) => plainText(c, depth + 1)).join("");
}

/** Caps pathological Markdown nesting runs before remarkParse to prevent V8 stack overflows. */
function boundMarkdownNesting(raw) {
  let inFence = false;
  return String(raw ?? "")
    .split(/\r\n|\r|\n/)
    .map((line) => {
      if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      // Cap nested blockquote prefixes (`> > > ...`) at MAX_DEPTH.
      let quoted = line;
      const bqMatch = /^(?:[ \t]*>[ \t]*){33,}/.exec(quoted);
      if (bqMatch) {
        quoted = "> ".repeat(MAX_DEPTH) + quoted.slice(bqMatch[0].length);
      }
      // Collapse extreme runs of emphasis delimiters (`*` / `_` / `~`) that trigger deep recursion in micromark.
      return quoted.replace(/([*_~])\1{15,}/g, (_m, ch) => ch.repeat(3));
    })
    .join("\n");
}

function inline(node, style = {}, depth = 0) {
  if (!node) return [];
  if (depth >= MAX_DEPTH) {
    const text = plainText(node);
    return text ? [{ text, ...style }] : [];
  }
  if (node.type === "break") return [{ text: "\n", ...style }];
  if (node.type === "image" || node.type === "imageReference") return [{ text: node.alt || "", ...style }];
  if (node.type === "html" || node.type === "definition") return [];
  if ("value" in node) return [{ text: node.value, ...style, code: node.type === "inlineCode" || style.code }];
  if (!("children" in node)) return [];
  const childStyle = { ...style, bold: node.type === "strong" || style.bold, italics: node.type === "emphasis" || style.italics };
  const spans = node.children.flatMap((child) => inline(child, childStyle, depth + 1));
  // Link destinations are rendered as inert text. Exporting never retrieves remote resources.
  if (node.type === "link" && spans.map((s) => s.text).join("") !== node.url) spans.push({ text: " (" + node.url + ")" });
  return spans;
}

function blocks(node, depth = 0) {
  if (!node) return [];
  if (depth >= MAX_DEPTH) {
    const text = plainText(node).trim();
    return text ? [{ kind: "paragraph", spans: [{ text }] }] : [];
  }
  if (node.type === "table") return [{ kind: "table", rows: node.children.map((row) => row.children.map((cell) => inline(cell, {}, depth + 1))) }];
  if (node.type === "blockquote") return node.children.flatMap((child) => blocks(child, depth + 1));
  if (node.type === "list") {
    return node.children.flatMap((item, i) => {
      const children = item.children.flatMap((child) => blocks(child, depth + 1));
      const prefix = node.ordered ? String((node.start ?? 1) + i) + ". " : "• ";
      if (children[0] && children[0].kind !== "table") children[0].spans.unshift({ text: prefix });
      return children;
    });
  }
  if (node.type === "heading") return [{ kind: "heading", level: node.depth, spans: inline(node, {}, depth + 1) }];
  if (node.type === "code") return [{ kind: "code", spans: [{ text: node.value, code: true }] }];
  const spans = inline(node, {}, depth + 1);
  return spans.length ? [{ kind: "paragraph", spans }] : [];
}

export function documentBlocks(markdown, title) {
  const safeMarkdown = boundMarkdownNesting(markdown);
  const result = unified().use(remarkParse).use(remarkGfm).parse(safeMarkdown).children.flatMap((child) => blocks(child, 0));
  const first = result[0];
  if (first?.kind !== "heading" || first.spans.map((s) => s.text).join("").trim() !== title.trim()) {
    result.unshift({ kind: "heading", level: 1, spans: [{ text: title }] });
  }
  return result;
}
