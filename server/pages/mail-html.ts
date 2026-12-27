// Turns a message's own HTML into something the Inbox page can show with its real formatting. Only known tags and attributes
// stay, and nothing in the result loads anything. The page shows it in a frame that can't run scripts, so this is the second
// of two walls and not the only one.
import { Parser } from "htmlparser2";
import { escapeHtml } from "../../shared/format.ts";
import { MAX_PICTURES } from "../../shared/page-changes.ts";

export interface MailHtml {
  html: string;
  /** Addresses of pictures the person can ask for, in the order the HTML numbers them (`data-picture`). */
  pictures: string[];
  /** Content IDs of pictures that came along inside the message (`data-inside`). */
  inside: string[];
}

const MAX_HTML = 1_500_000, MAX_ADDRESS = 8192, MAX_DEPTH = 200;
const TAGS = new Set(("a abbr address article aside b big blockquote br caption center cite code col colgroup dd del div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 " +
  "header hr i img ins li main mark nav ol p pre q s section small span strike strong sub sup table tbody td tfoot th thead time tr tt u ul").split(" "));
/** Dropped together with everything in them. Any other tag is left out and its text stays. */
const GONE = new Set("script noscript iframe object embed applet template svg math title select textarea video audio canvas map frameset".split(" "));
const EMPTY = new Set(["br", "col", "hr", "img"]);
const PLAIN = new Set("align alt bgcolor border cellpadding cellspacing class color colspan dir face height hidden hspace id lang rowspan size start title type valign vspace width".split(" "));
/** Formatting that is worth a frame of its own. Without any, the message reads better as text in the app's own type. */
const RICH = new Set("img table ul ol h1 h2 h3 h4 h5 h6 b strong i em u font hr pre code center mark".split(" "));
const RICH_STYLE = /(?:^|;)\s*(?:background|border|font-weight\s*:\s*(?:bold|[6-9]00)|text-align\s*:\s*center)/i;

/** A browser reads "\75rl(" as "url(", so escaped letters are written out. Other escapes stay and end with a space that belongs to them, so no letter after one can become a part of it. */
const plainLetters = (css: string) => css.replace(/\\(?:([\da-f]{1,6})(?:\r\n|\s)?|[\s\S])/gi, (escape, hex?: string) => {
  const code = hex ? parseInt(hex, 16) : escape.charCodeAt(1), char = code < 128 ? String.fromCharCode(code) : "";
  return /[a-z-]/i.test(char) ? char : hex ? `\\${hex} ` : escape;
});
/** Nothing in a style may name an address, leave its place on the page or end the style. What is taken out leaves a space, so the words around it can't join into something new. */
const cleanStyle = (css: string) => plainLetters(css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " "))
  // ">" stays, because "table > td" needs it.
  .replace(/<!--|--!?>|<|@import[^;]*;?|expression\s*\(|-moz-binding|behavior\s*:/gi, " ")
  .replace(/(?:-webkit-)?(?:url|image-set|src)\s*\([^)]*\)?/gi, "none")
  // The frame is as tall as the message, so a height that depends on the frame would never stop growing.
  .replace(/(?<![\d.])[\d.]+(?:[sld]?v(?:[hbi]|min|max)|cq(?:[whib]|min|max))\b/gi, "auto")
  // Last, because a space that was left above changes nothing for a browser here.
  .replace(/position\s*:\s*(?:fixed|(?:-webkit-)?sticky)/gi, "position:static");

const size = (value: string | undefined) => /^\s*\d/.test(value ?? "") ? parseFloat(value ?? "") : undefined;
/** A picture nobody could see is only there to tell the sender that the message was opened. */
function isTracker({ width, height, style = "" }: Record<string, string>) {
  const inStyle = (name: string) => size(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([\\d.]+)px`, "i").exec(style)?.[1]);
  const w = size(width) ?? inStyle("width"), h = size(height) ?? inStyle("height");
  return (w !== undefined && w <= 2 && (h === undefined || h <= 2)) || (h !== undefined && h <= 2 && w === undefined) || /display\s*:\s*none/i.test(style);
}

function address(raw: string, protocols: readonly string[]): string | undefined {
  if (raw.length > MAX_ADDRESS) return;
  try {
    const url = new URL(raw.trim());
    return protocols.includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch { return; }
}

/** The message as safe HTML, or nothing when it has no formatting to show. */
export function mailHtml(html: string): MailHtml | undefined {
  if (!html.trim() || html.length > MAX_HTML) return;
  const out: string[] = [], pictures: string[] = [], inside: string[] = [];
  const open: { name: string; kept: boolean }[] = [];
  let gone = 0, rich = false, style = false;

  const attributes = (name: string, raw: Record<string, string>) => {
    const kept: string[] = [];
    const add = (key: string, value: string) => kept.push(` ${key}="${escapeHtml(value)}"`);
    for (const [key, value] of Object.entries(raw)) {
      if (PLAIN.has(key) && !(name === "a" && key === "title") && value.length <= 2_000) add(key, value);
      else if (key === "style") { const css = cleanStyle(value); if (RICH_STYLE.test(css)) rich = true; add("style", css); }
    }
    return { kept, add };
  };
  const picture = (raw: Record<string, string>) => {
    const { src = "" } = raw;
    if (isTracker(raw)) return;
    const { kept, add } = attributes("img", raw);
    if (/^cid:/i.test(src)) { add("data-inside", String(inside.length)); inside.push(decodeURIComponentSafe(src.slice(4).trim())); }
    else if (/^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z\d+/=\s]+$/i.test(src)) add("src", src);
    else {
      const from = address(src.startsWith("//") ? "https:" + src : src, ["https:", "http:"]);
      if (!from) return;
      const known = pictures.indexOf(from);
      if (known < 0 && pictures.length >= MAX_PICTURES) return;
      add("data-picture", String(known < 0 ? pictures.push(from) - 1 : known));
    }
    out.push(`<img${kept.join("")}>`);
  };

  const parser = new Parser({
    onopentag(name, raw) {
      if (GONE.has(name)) gone++;
      if (name === "style") style = true;
      const tag = name === "body" ? "div" : name;
      const kept = !gone && !style && (TAGS.has(name) || name === "body") && open.length < MAX_DEPTH;
      open.push({ name: tag, kept: kept && !EMPTY.has(name) });
      if (!kept) return;
      if (RICH.has(name)) rich = true;
      if (name === "img") return picture(raw);
      const { kept: list, add } = attributes(name, raw);
      if (name === "body" && raw.bgcolor) add("data-paper", raw.bgcolor);
      const to = name === "a" ? address(raw.href ?? "", ["https:", "http:", "mailto:"]) : undefined;
      // Pointing at a link shows where it really goes, whatever its words say.
      if (to) { add("href", to); add("title", to); add("target", "_blank"); add("rel", "noopener noreferrer"); }
      out.push(`<${tag}${list.join("")}>`);
    },
    ontext(value) {
      if (gone) return;
      if (style) { rich = true; out.push(`<style>${cleanStyle(value)}</style>`); }
      else if (!open.some(({ name }) => name === "head")) out.push(escapeHtml(value));
    },
    onclosetag(name) {
      const last = open.pop();
      if (GONE.has(name)) gone = Math.max(0, gone - 1);
      if (name === "style") style = false;
      if (last?.kept) out.push(`</${last.name}>`);
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true, recognizeSelfClosing: false });
  parser.write(html);
  parser.end();
  const result = out.join("").trim();
  return rich && result ? { html: result, pictures, inside } : undefined;
}

function decodeURIComponentSafe(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}
