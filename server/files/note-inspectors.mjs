// Passive Markdown, HTML, and Obsidian Canvas content inspectors shared with the OS-confined file worker.
// Zero external dependencies; plain ESM.

const ACTIVE_FENCE_LANG = /\b(?:dataviewjs|js-engine|templater|run-js|meta-bind-js-view|meta-bind-button|button)\b|\bjsx:[a-z0-9_-]*/i;

const COMMONMARK_NAMED_ENTITIES = new Map([
  ["hyphen", "-"],
  ["dash", "-"],
  ["minus", "-"],
  ["ndash", "-"],
  ["mdash", "-"],
  ["colon", ":"],
  ["lowbar", "_"],
  ["period", "."],
  ["sol", "/"],
  ["bsol", "\\"],
  ["plus", "+"],
  ["equals", "="],
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["num", "#"],
  ["excl", "!"],
  ["ast", "*"],
  ["tilde", "~"],
  ["grave", "`"],
  ["tab", "\t"],
  ["newline", "\n"],
  ["lpar", "("],
  ["rpar", ")"],
  ["semi", ";"],
  ["comma", ","],
]);

const SAFE_ATTR_NAMED_ENTITIES = new Set([
  "amp", "lt", "gt", "quot", "apos", "nbsp", "mdash", "ndash", "copy", "reg", "trade", "hellip", "bull", "lsquo", "rsquo", "ldquo", "rdquo",
]);

function decodeFenceInfo(info) {
  // CommonMark §4.5 decodes ASCII punctuation backslash escapes, numeric references, and named HTML entities in info strings.
  const unescaped = info.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
  const numericDecoded = unescaped.replace(/&#(?:x0*([0-9a-f]{1,6})|0*([0-9]{1,7}));?/gi, (_m, hex, dec) => {
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "";
    try {
      return String.fromCodePoint(cp);
    } catch {
      return "";
    }
  });
  return numericDecoded.replace(/&([a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, name) => {
    const mapped = COMMONMARK_NAMED_ENTITIES.get(name.toLowerCase());
    return mapped ?? match;
  });
}

function decodeHtmlAttrValue(raw) {
  let unknownEntity = false;
  const numericDecoded = raw.replace(/&#(?:x0*([0-9a-f]{1,6})|0*([0-9]{1,7}));?/gi, (_m, hex, dec) => {
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "";
    try {
      return String.fromCodePoint(cp);
    } catch {
      return "";
    }
  });
  const decoded = numericDecoded.replace(/&([a-zA-Z][a-zA-Z0-9]{1,31});/g, (match, name) => {
    const lower = name.toLowerCase();
    const mapped = COMMONMARK_NAMED_ENTITIES.get(lower);
    if (mapped !== undefined) return mapped;
    if (!SAFE_ATTR_NAMED_ENTITIES.has(lower)) unknownEntity = true;
    return match;
  });
  return { decoded, unknownEntity };
}

function decodeJsYamlEscapes(text) {
  // Join YAML double-quoted escaped line continuations (LF, CRLF, or bare CR) before decoding \x / \u / \U escapes.
  const joined = text.replace(/\\(?:\r\n|\r|\n)[ \t]*/g, "");
  return joined.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|u\{([0-9a-fA-F]{1,6})\})/g, (_m, x2, u4, U8, ub) => {
    const cp = parseInt(x2 ?? u4 ?? U8 ?? ub, 16);
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "";
    try {
      return String.fromCodePoint(cp);
    } catch {
      return "";
    }
  });
}

export const REMOTE_OR_DATA_URL_RE = /^(?:https?:|data:|javascript:|vbscript:|\/\/)/i;
export const ANY_URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const ACTIVE_HTML_TAG_NAMES = new Set([
  "script", "iframe", "object", "embed", "svg", "video", "audio", "source", "track", "picture",
  "style", "link", "base", "form", "input", "button", "textarea", "select", "meta",
  "math", "applet", "portal", "frame", "frameset", "noscript", "template", "marquee",
  "body", "head", "html", "title",
]);
// Strict allowlist of passive formatting HTML attributes permitted in Markdown notes.
// Anything outside this set (event handlers, style, src*, ping, formaction, xlink:*, etc.) is refused.
const SAFE_NOTE_HTML_ATTRS = new Set([
  "open", "align", "colspan", "rowspan", "dir", "lang", "class", "id", "title", "alt",
  "width", "height", "start", "reversed", "type",
]);

const SAFE_NOTE_CSS_PROPS = new Set([
  "color", "background-color", "font-weight", "font-style", "font-size", "font-family",
  "text-align", "text-decoration", "line-height", "letter-spacing", "vertical-align",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-color", "border-style", "border-width", "border-radius",
  "width", "height", "max-width", "min-width", "display", "opacity", "white-space",
]);

function isSafeInlineCssStyle(rawValue) {
  const { decoded, unknownEntity } = decodeHtmlAttrValue(rawValue);
  if (unknownEntity) return false;
  if (/[\\@()<>]|\/\*|\*\/|\/\/|https?:|data:|javascript:|vbscript:|expression|behavior|binding|import|url/i.test(decoded)) {
    return false;
  }
  const declarations = decoded.split(";").map((d) => d.trim()).filter(Boolean);
  if (!declarations.length) return true;
  for (const decl of declarations) {
    const colon = decl.indexOf(":");
    if (colon <= 0) return false;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!SAFE_NOTE_CSS_PROPS.has(prop) || !val || !/^[a-zA-Z0-9#.,%_'"\s-]+$/.test(val)) {
      return false;
    }
  }
  return true;
}

function isDangerousHtmlAttr(name, rawValue) {
  const attr = name.toLowerCase();
  if (attr === "href") {
    const { decoded, unknownEntity } = decodeHtmlAttrValue(rawValue);
    if (unknownEntity) return true;
    const compact = decoded.replace(/[\x00-\x1f]+/g, "").trim();
    if (!compact) return false;
    return !/^(?:https?:\/\/|mailto:|#)/i.test(compact);
  }
  if (attr === "style") {
    return !isSafeInlineCssStyle(rawValue);
  }
  if (!SAFE_NOTE_HTML_ATTRS.has(attr)) return true;
  if (rawValue) {
    const { decoded, unknownEntity } = decodeHtmlAttrValue(rawValue);
    if (unknownEntity) return true;
    if (/^(?:javascript:|vbscript:|data:)/i.test(decoded.replace(/[\x00-\x1f]+/g, "").trim())) return true;
  }
  return false;
}

const BENIGN_AUTOLINK_RE = /^<(?:(?:https?:\/\/|mailto:)[^\s\x00-\x1f\x7f<>'"\\]+|[A-Za-z0-9.!#$%&'*+?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)>$/;
const ACTIVE_AUTOLINK_ATTR_RE = /(?:^|\/)(?:(?:on[a-z]+|style|srcdoc|formaction|xlink:href|src|action|data|poster|background)=|(?:autofocus|popover|contenteditable)(?:\/|$|=))/i;

// Obsidian writes relative links such as [source](<Local%20Docs/report.pdf>).
// A slash in the destination separates folders, but the HTML tokenizer would
// treat every following path segment as an attribute. Only exempt inert paths.
function isLocalMarkdownDestination(text, start, end, isSafeLocalRef) {
  if (!isSafeLocalRef || end < 0 || !text.endsWith("](", start) || text[end + 1] !== ")") return false;
  const labelStart = text.lastIndexOf("[", start - 2);
  if (labelStart < 0 || text[labelStart - 1] === "\\" || scanBalancedBracket(text, labelStart) !== start - 2) return false;
  let destination;
  try {
    destination = decodeURIComponent(text.slice(start + 1, end));
  } catch {
    return false;
  }
  // No tag delimiters, attribute assignments, schemes, escapes or controls,
  // even when encoded. Bare interactive HTML attributes also stay blocked.
  return /^[\p{L}\p{M}\p{N} _./()[\]~-]+$/u.test(destination)
    && !ACTIVE_AUTOLINK_ATTR_RE.test(destination.replaceAll(" ", "/"))
    && isSafeLocalRef(destination);
}

/**
 * Zero-dependency fail-closed HTML tag and attribute allowlist scanner for Notes.
 * Does NOT skip `<!--` comments (eliminating backtick/comment-closer desyncs) and aborts immediately
 * to rescan whenever `<` appears outside a quoted attribute value (eliminating unclosed-tag swallowing).
 */
export function hasActiveHtmlTag(text, isSafeLocalRef) {
  const len = text.length;
  const isWs = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
  for (let i = 0; i < len; i++) {
    if (text[i] !== "<") continue;
    if (i + 1 >= len || !/[a-zA-Z]/.test(text[i + 1])) continue;
    const closeIdx = text.indexOf(">", i + 1);
    if (closeIdx !== -1) {
      const slice = text.slice(i, closeIdx + 1);
      if (BENIGN_AUTOLINK_RE.test(slice) && !ACTIVE_AUTOLINK_ATTR_RE.test(slice.slice(1, -1))) {
        i = closeIdx;
        continue;
      }
    }
    let j = i + 1;
    // Match HTML5 tag name parsing: tag names run until ASCII whitespace, `/`, `>`, or a fresh `<`.
    while (j < len && !isWs(text[j]) && text[j] !== "/" && text[j] !== ">" && text[j] !== "<") j++;
    if (j < len && text[j] === "<") {
      i = j - 1;
      continue;
    }
    const tagName = text.slice(i + 1, j).toLowerCase();
    if (ACTIVE_HTML_TAG_NAMES.has(tagName) && (j >= len || isWs(text[j]) || text[j] === "/" || text[j] === ">")) {
      return true;
    }
    if (isLocalMarkdownDestination(text, i, closeIdx, isSafeLocalRef)) {
      i = closeIdx;
      continue;
    }
    if (j >= len || (!isWs(text[j]) && text[j] !== "/" && text[j] !== ">")) continue;
    // Tokenize attributes inside `<tagName ...>` until the real unquoted `>` or a fresh `<`.
    while (j < len) {
      while (j < len && (isWs(text[j]) || text[j] === "/")) j++;
      if (j >= len) break;
      if (text[j] === ">") {
        i = j;
        break;
      }
      if (text[j] === "<") {
        // CommonMark rejects `<` in attribute names, so restart tag scanning from this `<`.
        i = j - 1;
        break;
      }
      const nameStart = j;
      while (j < len && !isWs(text[j]) && text[j] !== "=" && text[j] !== "/" && text[j] !== ">" && text[j] !== "<") j++;
      const attrName = text.slice(nameStart, j);
      if (!attrName) {
        if (text[j] === "<") {
          i = j - 1;
          break;
        }
        j++;
        continue;
      }
      while (j < len && isWs(text[j])) j++;
      let rawVal = "";
      if (j < len && text[j] === "=") {
        j++;
        while (j < len && isWs(text[j])) j++;
        if (j < len && (text[j] === '"' || text[j] === "'")) {
          const quote = text[j++];
          const valStart = j;
          while (j < len && text[j] !== quote) j++;
          if (j >= len) return true; // Fail closed on unclosed quoted attribute in HTML tag.
          rawVal = text.slice(valStart, j);
          j++; // consume closing quote
        } else {
          // Unquoted attribute value ends at whitespace, `>`, or a fresh `<`.
          const valStart = j;
          while (j < len && !isWs(text[j]) && text[j] !== ">" && text[j] !== "<") j++;
          rawVal = text.slice(valStart, j);
        }
      }
      if (isDangerousHtmlAttr(attrName, rawVal)) return true;
    }
  }
  return false;
}

function findMatchingBackticks(text, startIdx, ticks) {
  let j = startIdx;
  while (j < text.length) {
    if (text[j] !== "`") {
      j++;
      continue;
    }
    let run = 1;
    while (j + run < text.length && text[j + run] === "`") run++;
    if (run === ticks) return j;
    j += run;
  }
  return -1;
}

function scanBalancedBracket(text, openIdx) {
  // Scans from `[` at openIdx to its matching `]`, respecting `\\.` escapes, exact-length CommonMark
  // inline code spans, valid inline HTML tags, and arbitrary bracket nesting.
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const end = findMatchingBackticks(text, i + ticks, ticks);
      if (end >= 0) {
        i = end + ticks - 1;
        continue;
      }
      i += ticks - 1;
      continue;
    }
    if (ch === "<" && text.startsWith("<!--", i)) {
      const endComment = text.indexOf("-->", i + 4);
      if (endComment >= 0) {
        i = endComment + 2;
        continue;
      }
    }
    if (ch === "<" && i + 1 < text.length && /[a-zA-Z/]/.test(text[i + 1])) {
      let j = i + 1;
      let validTag = true;
      while (j < text.length && text[j] !== ">") {
        if (text[j] === '"' || text[j] === "'") {
          const q = text[j++];
          while (j < text.length && text[j] !== q) j++;
          if (j >= text.length) { validTag = false; break; }
        } else if (text[j] === "<" || text[j] === "]" || text[j] === "(") {
          validTag = false;
          break;
        }
        j++;
      }
      if (validTag && j < text.length && text[j] === ">") {
        i = j;
        continue;
      }
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isRemoteOrDataDestination(rawDest) {
  const cleaned = rawDest.replace(/[\x00-\x1f]+/g, "").trim();
  if (REMOTE_OR_DATA_URL_RE.test(cleaned)) return true;
  const decoded = decodeFenceInfo(rawDest).replace(/[\x00-\x1f]+/g, "").trim();
  return REMOTE_OR_DATA_URL_RE.test(decoded);
}

function foldMarkdownLabel(raw) {
  return raw.trim().replace(/\s+/g, " ").toUpperCase().toLowerCase();
}

export function hasRemoteMarkdownImage(text) {
  const normalized = text.replace(/\r\n|\r/g, "\n");
  const remoteLabels = new Set();
  for (const def of normalized.matchAll(/^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*\[((?:\\.|[^[\]\\])+)\]:[ \t]*(?:\n(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*)?<?([^\s>]+)/gm)) {
    if (isRemoteOrDataDestination(def[2])) {
      remoteLabels.add(foldMarkdownLabel(def[1]));
    }
  }
  for (let i = 0; i < normalized.length - 1; i++) {
    if (normalized[i] !== "!" || normalized[i + 1] !== "[") continue;
    const closeAlt = scanBalancedBracket(normalized, i + 1);
    if (closeAlt < 0) continue;
    const nextIdx = closeAlt + 1;
    // Inline image `![alt](url)`: advance past arbitrary whitespace/C0 controls and scan the full destination.
    if (normalized[nextIdx] === "(") {
      let p = nextIdx + 1;
      while (p < normalized.length && /[\s\x00-\x1f]/.test(normalized[p])) p++;
      let destEnd = p;
      if (normalized[p] === "<") {
        p++;
        destEnd = p;
        while (destEnd < normalized.length && normalized[destEnd] !== ">" && normalized[destEnd] !== "\n") {
          if (normalized[destEnd] === "\\") destEnd++;
          destEnd++;
        }
      } else {
        let parenDepth = 0;
        while (destEnd < normalized.length) {
          const c = normalized[destEnd];
          if (c === "\\") { destEnd += 2; continue; }
          if (c === "(") parenDepth++;
          else if (c === ")") {
            if (parenDepth === 0) break;
            parenDepth--;
          } else if (c === " " || c === "\t" || c === "\n") break;
          destEnd++;
        }
      }
      if (isRemoteOrDataDestination(normalized.slice(p, destEnd))) return true;
    }
    if (remoteLabels.size > 0) {
      let label = normalized.slice(i + 2, closeAlt);
      if (normalized[nextIdx] === "[") {
        const closeRef = scanBalancedBracket(normalized, nextIdx);
        if (closeRef > nextIdx + 1) label = normalized.slice(nextIdx + 1, closeRef);
      }
      if (remoteLabels.has(foldMarkdownLabel(label))) return true;
    }
  }
  return false;
}

export function hasActiveNoteSyntax(text, isSafeLocalRef) {
  // Strip UTF-8 BOM (U+FEFF) so leading/inline BOMs cannot hide fenced code blocks or directives.
  const clean = text.replace(/\ufeff/g, "");
  if (/<%/.test(clean)) return true;
  // CommonMark §6.1 converts line endings inside code spans to spaces, so match any whitespace before `$=` or `jsx:`.
  if (/`\s*\$=/.test(clean)) return true;
  if (/`\s*jsx:/i.test(clean)) return true;
  if (/excalidraw-onload-script/i.test(clean) || /excalidraw-onload-script/i.test(decodeJsYamlEscapes(clean))) return true;
  // Block active HTML tags, non-allowlisted attributes, and remote auto-loaded image/tracking embeds in Notes.
  if (hasActiveHtmlTag(clean, isSafeLocalRef)) return true;
  if (hasRemoteMarkdownImage(clean)) return true;
  // CommonMark treats CRLF, bare CR, and LF identically as line endings.
  for (const line of clean.split(/\r\n|\r|\n/)) {
    const match = line.match(/^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*(?:`{3,}|~{3,})(.*)$/);
    if (match && ACTIVE_FENCE_LANG.test(decodeFenceInfo(match[1]))) return true;
  }
  return false;
}


export function safeCanvasObject(value, isSafeLocalRef, depth = 0) {
  if (depth > 32) return false;
  if (typeof value === "string") return !hasActiveNoteSyntax(value);
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every((item) => safeCanvasObject(item, isSafeLocalRef, depth + 1));
  for (const [k, v] of Object.entries(value)) {
    if (!safeCanvasObject(v, isSafeLocalRef, depth + 1)) return false;
    if (k === "type" && typeof v === "string" && v.trim().toLowerCase() === "link") return false;
    if ((k === "file" || k === "background") && typeof v === "string") {
      if (k === "background" && !v.trim()) continue;
      if (!isSafeLocalRef(v)) return false;
    }
    if (k === "url" && typeof v === "string" && v.trim()) {
      return false;
    }
  }
  return true;
}
