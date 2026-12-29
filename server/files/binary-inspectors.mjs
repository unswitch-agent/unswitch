// Passive Office (OOXML), PDF, and image binary content inspectors shared with the OS-confined file worker.
// Zero external dependencies; plain ESM.

import path from "node:path";
import { crc32, inflateRawSync, inflateSync } from "node:zlib";
import { hasActiveNoteSyntax, safeCanvasObject } from "./note-inspectors.mjs";

const PASSIVE_OOXML_EXTENSIONS = new Set([
  "xml", "rels", "vml",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff",
  "ttf", "otf", "woff", "woff2",
]);

function stripXmlCommentsAndCdata(text) {
  if (!text.includes("<!--") && !text.includes("<![CDATA[")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) return null; // Fail closed on unclosed XML comment.
      i = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end < 0) return null; // Fail closed on unclosed CDATA section.
      out += text.slice(i + 9, end);
      i = end + 3;
      continue;
    }
    out += text[i++];
  }
  return out;
}

function decodeXmlEntities(raw) {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => {
      const cp = parseInt(h, 16);
      if (!cp || cp > 0x10ffff) return "";
      try { return String.fromCodePoint(cp); } catch { return ""; }
    })
    .replace(/&#([0-9]+);/g, (_m, d) => {
      const cp = parseInt(d, 10);
      if (!cp || cp > 0x10ffff) return "";
      try { return String.fromCodePoint(cp); } catch { return ""; }
    })
    .replace(/&(amp|lt|gt|quot|apos);/gi, (_m, n) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[n.toLowerCase()] ?? "");
}

// Attachments come from outside the app. Require one unambiguous ZIP layout,
// including the streaming data descriptors used by the spreadsheet renderer.
function attachmentEntry(bytes, offset, local, data, size, rawSize, flags, name, regions) {
  if (flags & ~0x080e || bytes.readUInt16LE(offset + 34) || bytes.readUInt16LE(offset + 32) ||
      bytes.readUInt16LE(offset + 30) || bytes.readUInt16LE(local + 28) ||
      !/^(?:\[content_types\]\.xml|[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*\/?)$/.test(name)) return false;
  const kind = bytes.readUInt16LE(offset + 40) & 0xf000;
  if (kind && kind !== (name.endsWith("/") ? 0x4000 : 0x8000)) return false;
  const crc = bytes.readUInt32LE(offset + 16);
  const matches = pos => bytes.readUInt32LE(pos) === crc && bytes.readUInt32LE(pos + 4) === size && bytes.readUInt32LE(pos + 8) === rawSize;
  let end = data + size;
  if (flags & 8) {
    if (!bytes.subarray(local + 14, local + 26).every(b => b === 0) && !matches(local + 14)) return false;
    if (bytes.readUInt32LE(end) === 0x08074b50) end += 4;
    if (!matches(end)) return false;
    end += 12;
  } else if (!matches(local + 14)) return false;
  regions.push([local, end]);
  return !name.endsWith("/") || crc === 0;
}

const OFFICE_NS = "http://schemas.openxmlformats.org";
const OFFICE_REL = OFFICE_NS + "/officeDocument/2006/relationships/";
const OFFICE_TYPE = "application/vnd.openxmlformats-officedocument.";
const ATTACHMENT_FORMATS = {
  docx: { family: "wordprocessingml", type: "document", root: "document", body: "body" },
  xlsx: { family: "spreadsheetml", type: "sheet", root: "workbook", body: "sheets", ref: "sheet", part: "worksheet", child: "worksheet", content: "sheetData" },
  pptx: { family: "presentationml", type: "presentation", root: "presentation", body: "sldIdLst", ref: "sldId", part: "slide", child: "sld", content: "cSld" },
};
const INTERNAL_RELATIONS = new Set([
  "officeDocument", "extended-properties", "custom-properties", "styles", "settings", "fontTable", "numbering",
  "header", "footer", "footnotes", "endnotes", "webSettings", "comments", "theme", "themeOverride", "image",
  "worksheet", "sharedStrings", "table", "drawing", "chart", "slideMaster", "slideLayout", "slide", "notesSlide",
  "notesMaster", "handoutMaster", "presProps", "viewProps", "tableStyles", "commentAuthors",
]);

// Parse a deliberately narrow UTF-8 XML subset. Inspect every element (including
// alternate content) by local name, regardless of the chosen namespace prefix.
function attachmentMarkup(text, name, ext, pkg) {
  const types = name === "[content_types].xml", rels = name.endsWith(".rels");
  const part = { children: new Set(), refs: [], links: new Map() };
  const open = /<((?:[\w.-]+:)?[\w.-]+)/y;
  const attribute = /\s+((?:[\w.-]+:)?[\w.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  const end = /\s*(\/?)>/y;
  const stack = [];
  const declaration = /^\uFEFF?(?:<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']utf-?8["'])?(?:\s+standalone=["'](?:yes|no)["'])?\s*\?>)?/i.exec(text);
  let i = declaration[0].length;
  while (i < text.length) {
    const start = text.indexOf("<", i);
    if ((!stack.length || types || rels) && text.slice(i, start < 0 ? text.length : start).trim()) return false;
    if (start < 0) break;
    if (text.startsWith("</", start)) {
      const close = text.indexOf(">", start);
      if (close < 0 || text.slice(start + 2, close).trimEnd() !== stack.pop()) return false;
      i = close + 1;
      continue;
    }
    open.lastIndex = start;
    const tag = open.exec(text)?.[1];
    if (!tag || stack.length > 128) return false;
    const local = tag.split(":").pop();
    if (/^(?:instrText|delInstrText|fldSimple|fldChar|object|binData|script|subDoc|mailMerge|DDE\w*|external\w*|connection\w*|queryTable\w*|ole\w*|macro\w*|control\w*)$/i.test(local)) return false;
    if (ext === "xlsx" && /^(?:f|definedName|\w*formula\d*|fmla\w*|calcChain|dataTable|cfvo)$/i.test(local)) return false;
    const attrs = new Map();
    let pos = open.lastIndex;
    for (;;) {
      attribute.lastIndex = pos;
      const a = attribute.exec(text);
      if (!a) break;
      if (attrs.has(a[1]) || /(?:^|:)(?:action|macro|href|src|onAction|instr)$/i.test(a[1]) ||
          (ext === "xlsx" && /(?:^|:)(?:formula\w*|fmla\w*|refersTo)$/i.test(a[1]))) return false;
      attrs.set(a[1], a[2] ?? a[3]);
      pos = attribute.lastIndex;
    }
    end.lastIndex = pos;
    const terminator = end.exec(text);
    if (!terminator) return false;
    if (!stack.length) {
      if (part.root) return false;
      part.root = local;
      part.namespace = attrs.get(tag.includes(":") ? "xmlns:" + tag.split(":")[0] : "xmlns");
    } else if (types) {
      if (stack.length !== 1 || !["Default", "Override"].includes(local)) return false;
      const override = local === "Override";
      const key = attrs.get(override ? "PartName" : "Extension")?.toLowerCase();
      const mime = attrs.get("ContentType");
      if (!key || !mime || override !== key.startsWith("/") || pkg.types.has(key)) return false;
      pkg.types.set(key, mime);
    } else if (rels) {
      if (stack.length !== 1 || local !== "Relationship" || (attrs.get("TargetMode") ?? "Internal") !== "Internal") return false;
      const id = attrs.get("Id"), type = attrs.get("Type"), target = attrs.get("Target");
      if (!id || part.links.has(id) || !target || !/^\/?[\w.-]+(?:\/[\w.-]+)*$/.test(target)) return false;
      const rel = type?.startsWith(OFFICE_REL) ? type.slice(OFFICE_REL.length) : "";
      if (!INTERNAL_RELATIONS.has(rel) && type !== OFFICE_NS + "/package/2006/relationships/metadata/core-properties" &&
          type !== OFFICE_NS + "/package/2006/relationships/metadata/thumbnail") return false;
      const base = path.posix.dirname(path.posix.dirname(name));
      const dest = path.posix.normalize(target.startsWith("/") ? target.slice(1) : path.posix.join(base, target)).toLowerCase();
      part.links.set(id, { rel, dest });
    } else {
      if (stack.length === 1) part.children.add(local);
      const format = ATTACHMENT_FORMATS[ext];
      if (local === format.ref && stack.length === 2 && stack[1].split(":").pop() === format.body) {
        part.refs.push(attrs.get("r:id"));
      }
    }
    if (!terminator[1]) stack.push(tag);
    i = end.lastIndex;
  }
  if (stack.length || !part.root) return false;
  if (types && (part.root !== "Types" || part.namespace !== OFFICE_NS + "/package/2006/content-types")) return false;
  if (rels && (part.root !== "Relationships" || part.namespace !== OFFICE_NS + "/package/2006/relationships")) return false;
  pkg.parts.set(name, part);
  return true;
}

function attachmentStructure(pkg, document, ext, start) {
  let cursor = 0;
  for (const [local, end] of pkg.regions.sort((a, b) => a[0] - b[0])) {
    if (cursor !== local) return false;
    cursor = end;
  }
  if (cursor !== start) return false;
  const { parts, types } = pkg;
  const format = ATTACHMENT_FORMATS[ext];
  const namespace = OFFICE_NS + "/" + format.family + "/2006/main";
  const mime = OFFICE_TYPE + format.family + ".";
  const main = parts.get(document);
  if (main?.root !== format.root || main.namespace !== namespace || !main.children.has(format.body) ||
      types.get("/" + document) !== mime + format.type + ".main+xml") return false;
  const roots = [...(parts.get("_rels/.rels")?.links.values() ?? [])].filter(link => link.rel === "officeDocument");
  if (roots.length !== 1 || roots[0].dest !== document) return false;
  // Every payload must belong to the document graph. A valid document cannot
  // serve as a wrapper around unrelated ZIP members.
  const reachable = new Set(["[content_types].xml"]);
  const pending = ["_rels/.rels"];
  for (const name of pending) {
    reachable.add(name);
    for (const { dest } of parts.get(name).links.values()) {
      if (!parts.has(dest) || dest.endsWith(".rels") || dest === "[content_types].xml") return false;
      if (reachable.has(dest)) continue;
      reachable.add(dest);
      const rels = path.posix.join(path.posix.dirname(dest), "_rels", path.posix.basename(dest) + ".rels");
      if (parts.has(rels)) pending.push(rels);
    }
  }
  if (reachable.size !== parts.size) return false;
  for (const [name, part] of parts) {
    if (name === "[content_types].xml") continue;
    const type = types.get("/" + name) ?? types.get(name.split(".").pop());
    if (name.endsWith(".rels")) {
      if (type !== "application/vnd.openxmlformats-package.relationships+xml") return false;
    } else if (part.image) {
      if (type !== part.image && !(type === "image/jpg" && part.image === "image/jpeg")) return false;
    } else if (!/^application\/vnd\.openxmlformats-(?:officedocument\.[\w.-]+|package\.core-properties)\+xml$/.test(type) ||
        (name !== document && type.endsWith(".main+xml"))) return false;
  }
  if (!format.ref) return true;
  const links = parts.get(document.replace("/", "/_rels/") + ".rels")?.links;
  return main.refs.length > 0 && main.refs.every(id => {
    const link = links?.get(id);
    if (link?.rel !== format.part || types.get("/" + link.dest) !== mime + format.part + "+xml") return false;
    const child = parts.get(link.dest);
    return child?.root === format.child && child.namespace === namespace && child.children.has(format.content);
  });
}

export function passiveOfficeAttachment(bytes, ext) {
  if (!Buffer.isBuffer(bytes) || !Object.hasOwn(ATTACHMENT_FORMATS, ext)) return false;
  return passiveOfficePackage(bytes, ext, { regions: [], parts: new Map(), types: new Map() });
}

// Excel functions that contact an address the workbook names, load code or start a program. The others
// are for Google Sheets and LibreOffice, which open the same file.
const REACHING_FUNCTIONS = "WEBSERVICE|IMAGE|RTD|DDE|CALL|REGISTER(?:\\.ID)?|SQL\\.REQUEST|EXEC|EVALUATE|IMPORT(?:DATA|FEED|HTML|RANGE|XML)";
// Read as written, text in quotes included: a table column may hold a quote, so skipping strings could skip a call.
const REACHING_CALL_RE = new RegExp(`(?:^|[^A-Z0-9_])(${REACHING_FUNCTIONS})\\s*\\(|_xleta\\.(${REACHING_FUNCTIONS})(?![A-Z0-9_])`, "i");
// `[Book.xlsx]Sheet!A1`
const OTHER_WORKBOOK_RE = /\[[^[\]"']*\][\w.\u0080-\uffff]*!/;
// `'folder\[Book.xlsx]Sheet'!A1` and `'https://…/Book.xlsx'!Name`. A sheet name holds none of `[ ] \ /`.
const QUOTED_PLACE_RE = /'([^'"]*)'!/g;
// `program|'arguments'!item`, the form that starts another program.
const PROGRAM_LINK_RE = /[\w')]\s*\|(?:\s*'[^']*'|[^'"|&]*)!/;
// Office writes a UTF-8 declaration and no other processing instruction. One inside a formula, or a CDATA
// block, could split a name or hide the text after it.
const WORKSPACE_DECLARATION_RE = /^\uFEFF?<\?xml\s+version=["']1\.0["'](?:\s+encoding=["'](?:utf-?8|us-ascii|ascii)["'])?(?:\s+standalone=["'](?:yes|no)["'])?\s*\?>/i;
// Elements whose text is a formula or a field instruction.
const CODE_ELEMENTS = { xlsx: /^(?:f|definedName|\w*formula\d*|fmla\w*)$/i, docx: /^(?:del)?instrText$/i };
const ATTRIBUTE_RE = /\s([\w.:-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;
const FORMULA_ATTRIBUTE_NAME_RE = /formula|^(?:.*:)?(?:fmla|(?:refersTo|val)$)/i;
// Office uses plain ASCII names. Any other could be a prefix that the searches after this do not know.
const WORKSPACE_TAG_RE = /<(\/?)([a-z_][\w.-]*(?::[a-z_][\w.-]*)?)((?:\s+[a-z_][\w.-]*(?::[a-z_][\w.-]*)?\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/iy;
/** Excel's own limit is 8,192 characters. */
const MAX_FORMULA_CHARS = 16_384;

/**
 * The texts in every Excel formula or Word field instruction, or null when the markup cannot be checked. Every
 * tag must be complete and closed in order: on text that never closes a tag, the searches after this would scan
 * the rest of the file again for each one, and a small file could stall the app.
 *
 * Such an element holds text, or elements such as `<x14:formula1><xm:f>` and the fractions of an equation. Text
 * beside an element is refused, because it could split a function's name or hide a call.
 */
function workspaceMarkup(text, ext) {
  const open = [], code = [];
  let after = 0;
  for (let at = text.indexOf("<"); at >= 0; at = text.indexOf("<", after)) {
    WORKSPACE_TAG_RE.lastIndex = at;
    const tag = WORKSPACE_TAG_RE.exec(text);
    if (!tag) return null;
    const [, closing, name, attributes, empty] = tag;
    const parent = open.at(-1);
    if (parent?.texts) {
      const content = text.slice(after, at);
      if (closing && !parent.inner) parent.texts.push(content);
      else if (content.trim()) return null;
      parent.inner = true;
    }
    after = WORKSPACE_TAG_RE.lastIndex;
    if (closing) {
      if (attributes || empty || open.pop()?.name !== name) return null;
    } else if (!empty) {
      let texts = parent?.texts;
      if (!texts && CODE_ELEMENTS[ext]?.test(name.split(":").pop())) code.push(texts = []);
      if (open.push({ name, texts, inner: false }) > 256) return null;
    }
  }
  return open.length ? null : code;
}

const LOADING_FIELDS = ["DDEAUTO", "DDE", "INCLUDEPICTURE", "INCLUDETEXT", "LINK"];
const LOADING_FIELD_RE = new RegExp(`\\b(?:${LOADING_FIELDS.join("|")})\\b`, "i");

/**
 * Whether the texts of field instructions, in order, can spell a field that loads another file or program. Word
 * splits an instruction over runs. A tracked change, an empty field or an alternative may stand between the
 * parts and disappear later, so any text in between is skipped.
 */
function spellsLoadingField(instructions) {
  const texts = instructions.map(text => decodeXmlEntities(text).toUpperCase());
  const wordAt = (text, index) => /\w/.test(text[index] ?? "");
  return texts.some(text => LOADING_FIELD_RE.test(text)) || LOADING_FIELDS.some(field => {
    const spelled = new Set();
    for (const text of texts) {
      if (!text) continue;
      // Longest first, so that one text is not counted twice.
      for (let length = field.length - 1; length > 0; length--) {
        if (!spelled.has(length)) continue;
        const rest = field.slice(length);
        if (text.startsWith(rest) && !wordAt(text, rest.length)) return true;
        if (rest.startsWith(text)) spelled.add(length + text.length);
      }
      for (let length = 1; length < field.length; length++) {
        if (text.endsWith(field.slice(0, length)) && !wordAt(text, text.length - length - 1)) spelled.add(length);
      }
    }
    return false;
  });
}

function formulaProblem(xml, formulas) {
  const problem = (raw) => {
    if (raw.length > MAX_FORMULA_CHARS) return "has a formula that is too long to check";
    const formula = decodeXmlEntities(raw);
    const call = REACHING_CALL_RE.exec(formula);
    if (call) return `has a formula that uses ${(call[1] ?? call[2]).toUpperCase()}, which can reach the web or run code`;
    if (OTHER_WORKBOOK_RE.test(formula) || [...formula.matchAll(QUOTED_PLACE_RE)].some(m => /[[\]\\]|\/\//.test(m[1]))) {
      return "has a formula that reads another workbook";
    }
    return PROGRAM_LINK_RE.test(formula) ? "has a formula that can start another program" : null;
  };
  for (const texts of formulas) {
    // Elements may hold a formula each or parts of one.
    for (const text of texts.length > 1 ? [...texts, texts.join("")] : texts) {
      const found = problem(text);
      if (found) return found;
    }
  }
  for (const m of xml.matchAll(ATTRIBUTE_RE)) {
    const found = FORMULA_ATTRIBUTE_NAME_RE.test(m[1]) ? problem(m[2] ?? m[3]) : null;
    if (found) return found;
  }
  return null;
}

// Word keeps a document's list of sources, usually empty, as custom XML. It is plain data, so it may stay.
const BIBLIOGRAPHY_ITEM_RE = /^customxml\/item\d+\.xml$/;
const BIBLIOGRAPHY_TARGET_RE = /^(?:\.\.)?\/customXml\/item\d+\.xml$/i;
const BIBLIOGRAPHY_NS = "http://schemas.openxmlformats.org/officeDocument/2006/bibliography";

/** Whether a custom XML item is a bibliography whose style is a plain file name, never a place to load one from. */
function plainBibliography(markup) {
  const root = /^\s*<(?:([\w.-]+):)?Sources(?=[\s/>])([^<>]*)>/.exec(markup);
  if (!root) return false;
  const attributes = [...root[2].matchAll(ATTRIBUTE_RE)].map(m => [m[1], decodeXmlEntities(m[2] ?? m[3])]);
  return attributes.some(([name, value]) => name === (root[1] ? "xmlns:" + root[1] : "xmlns") && value === BIBLIOGRAPHY_NS) &&
    attributes.every(([name, value]) => !/(?:^|:)SelectedStyle$/i.test(name) || /^\\?[\w .()-]*$/.test(value));
}

function blockedPartReason(name) {
  if (/vbaproject|activex/.test(name)) return ACTIVE_PARTS;
  if (/\/embeddings\/|altchunk|afchunk/.test(name)) return "has other files embedded in it";
  if (/\/externallinks\/|\/querytables\/|(^|\/)connections\.xml$/.test(name)) return OUTSIDE_LINKS;
  return /\/customxml\/|\/webextensions\//.test(name) ? "holds custom XML data or an add-in" : undefined;
}

const ACTIVE_PARTS = "has macros, controls or embedded objects";
const FIELD_LINKS = "has a field that loads another file or program";
const OUTSIDE_LINKS = "links to another file or an outside data source";
const OFFICE_NAMES = { docx: "Word", xlsx: "Excel", pptx: "PowerPoint" };
// A busy workbook unpacks to several times its size. These limits still stop a small file that unpacks without end.
const WORKSPACE_OFFICE_LIMITS = { part: 12 * 1024 * 1024, total: 24 * 1024 * 1024 };

/**
 * Why a Word, Excel or PowerPoint file made in the code sandbox may not be saved to a shared folder, or null
 * when it may. Ordinary formulas and web links stay. The file must be complete, so an interrupted save cannot
 * replace a good one. The text names only what was found, never anything written in the file.
 */
export function officeFileProblem(bytes, ext) {
  if (!Object.hasOwn(OFFICE_NAMES, ext)) return "This kind of file cannot be checked, so it was not saved.";
  let found;
  const passive = Buffer.isBuffer(bytes) && passiveOfficePackage(bytes, ext, undefined, {
    limits: WORKSPACE_OFFICE_LIMITS, formulas: ext === "xlsx", report: (reason) => { found ??= reason; },
  });
  if (passive) return null;
  return `This ${OFFICE_NAMES[ext]} file was not saved because it ${found ?? `is not a complete .${ext} file`}. Tell the user before removing anything from their file.`;
}

// Inspect the ZIP directory and its matching local headers without extracting user files.
function passiveOfficePackage(bytes, ext, attachment, workspace) {
  const refuse = (reason) => { workspace?.report(reason); return false; };
  const document = { docx: "word/document.xml", pptx: "ppt/presentation.xml", xlsx: "xl/workbook.xml" }[ext];
  if (!document || bytes.length < 22) return false;
  try {
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || (attachment && end + 22 !== bytes.length) || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length ||
        bytes.readUInt32LE(end + 4) !== 0) return false;
    const count = bytes.readUInt16LE(end + 10), start = bytes.readUInt32LE(end + 16);
    if (!count || count > 4096 || bytes.readUInt16LE(end + 8) !== count || start + bytes.readUInt32LE(end + 12) !== end) return false;
    const seen = new Set();
    let offset = start, contentTypes = "", inflated = 0;
    for (let index = 0; index < count; index++) {
      if (bytes.readUInt32LE(offset) !== 0x02014b50 || offset + 46 > end) return false;
      const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10);
      const size = bytes.readUInt32LE(offset + 20), rawSize = bytes.readUInt32LE(offset + 24);
      const length = bytes.readUInt16LE(offset + 28), local = bytes.readUInt32LE(offset + 42);
      if (flags & 1 || ![0, 8].includes(method) || length > 1024 || !length || local + 30 > start ||
          bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags ||
          bytes.readUInt16LE(local + 8) !== method || bytes.readUInt16LE(local + 26) !== length) return false;
      const nameBytes = bytes.subarray(offset + 46, offset + 46 + length);
      if (!nameBytes.equals(bytes.subarray(local + 30, local + 30 + length))) return false;
      const name = nameBytes.toString("utf8").toLowerCase();
      // PptxGenJS emits an empty embeddings directory even for plain text slides.
      const emptyEmbeddings = (attachment || workspace) && ext === "pptx" && name === "ppt/embeddings/";
      if (seen.has(name) || (!emptyEmbeddings && /[\\\x00-\x1f%:]|(^|\/)\.\.?(\/|$)|^\/|vbaproject|activex|\/embeddings\/|\/externallinks\/|\/querytables\/|\/customxml\/|\/webextensions\/|(^|\/)connections\.xml$|altchunk|afchunk/i.test(name))) {
        return refuse(blockedPartReason(name));
      }
      seen.add(name);
      const data = local + 30 + length + bytes.readUInt16LE(local + 28);
      if (attachment && !attachmentEntry(bytes, offset, local, data, size, rawSize, flags, name, attachment.regions)) return false;
      const isDirEntry = name.endsWith("/");
      if (isDirEntry) {
        if (size !== 0 || rawSize !== 0) return false;
        offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
        continue;
      }
      const entryExt = name === "_rels/.rels" || name.endsWith("/.rels") ? "rels" : path.extname(name).slice(1);
      if (!PASSIVE_OOXML_EXTENSIONS.has(entryExt)) {
        return refuse(/printersettings/.test(name) ? "holds saved printer settings" : "holds a part that cannot be checked");
      }
      if (data + size > start) return false;
      if (attachment || name === "[content_types].xml" || entryExt === "rels" || entryExt === "xml" || entryExt === "vml") {
        const isMetadata = name === "[content_types].xml" || entryExt === "rels";
        const partCap = isMetadata ? 512 * 1024 : workspace?.limits.part ?? 2 * 1024 * 1024;
        inflated += rawSize;
        if (rawSize > partCap || inflated > (workspace?.limits.total ?? 8 * 1024 * 1024)) return refuse("is too large to check once unpacked");
        const compressed = bytes.subarray(data, data + size);
        let xml = compressed;
        if (method === 8) {
          const result = inflateRawSync(compressed, { maxOutputLength: partCap, info: true });
          if (attachment && result.engine.bytesWritten !== size) return false;
          xml = result.buffer;
        }
        if (xml.length !== rawSize) return false;
        if (attachment) {
          if (crc32(xml) !== bytes.readUInt32LE(offset + 16)) return false;
          if (entryExt !== "xml" && entryExt !== "rels") {
            const image = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif" }[entryExt];
            if (!image || !safeNoteContent(entryExt, xml) ||
                (image === "image/png" && xml.subarray(-12).toString("hex") !== "0000000049454e44ae426082") ||
                (image === "image/jpeg" && xml.subarray(-2).toString("hex") !== "ffd9") ||
                (image === "image/gif" && xml.at(-1) !== 0x3b)) return false;
            attachment.parts.set(name, { image });
            offset += 46 + length;
            continue;
          }
        }
        if (xml.includes(0) || (xml.length >= 2 && ((xml[0] === 0xfe && xml[1] === 0xff) || (xml[0] === 0xff && xml[1] === 0xfe)))) return false;
        const text = xml.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(xml)) return false;
        const stripped = stripXmlCommentsAndCdata(text);
        if (stripped === null) return false;
        const code = workspace && !text.includes("<![CDATA[") ? workspaceMarkup(stripped.replace(WORKSPACE_DECLARATION_RE, ""), ext) : null;
        if (workspace && !code) return refuse("holds a part that cannot be checked");
        if (attachment && (text.includes("<![CDATA[") || !attachmentMarkup(stripped, name, ext, attachment))) return false;
        const activeXmlKeywords = /<!DOCTYPE|<!ENTITY|macroenabled|vbaproject|activex|oleobject|attachedtemplate|macrosheet|webextension/i;
        if (activeXmlKeywords.test(text) || activeXmlKeywords.test(stripped)) return refuse(ACTIVE_PARTS);
        if (isMetadata && /&#/.test(text)) return false;
        if (!isMetadata) {
          if (/<(?:[a-z0-9_.-]+:)?(?:altChunk|webPr|externalBook|externalLink|oleObject|oleLink|control|activeX)(?=[\s/>])/i.test(stripped)) return refuse("has controls, embedded objects or outside links");
          if (workspace && name.startsWith("customxml/item") && !name.startsWith("customxml/itemprops") &&
              !(BIBLIOGRAPHY_ITEM_RE.test(name) && plainBibliography(stripped.replace(WORKSPACE_DECLARATION_RE, "")))) {
            return refuse("holds custom XML data or an add-in");
          }
          const formula = workspace?.formulas ? formulaProblem(stripped, code) : null;
          if (formula) return refuse(formula);
          if (workspace && ext === "docx" && spellsLoadingField(code.flat())) return refuse(FIELD_LINKS);
          // Inspect concatenated Word field instructions (`instrText` and `fldSimple`) for DDE / remote include injection.
          // Check BOTH tight concatenation (split runs `DD`+`EAUTO`) and spaced concatenation after entity decoding.
          let instrTight = "";
          let instrSpaced = "";
          for (const m of stripped.matchAll(/<(?:[a-z0-9_.-]+:)?instrText(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/(?:[a-z0-9_.-]+:)?instrText>/gi)) {
            const decodedPart = decodeXmlEntities(m[1]);
            instrTight += decodedPart;
            instrSpaced += " " + decodedPart;
          }
          if ((instrTight && LOADING_FIELD_RE.test(instrTight)) || (instrSpaced && LOADING_FIELD_RE.test(instrSpaced))) return refuse(FIELD_LINKS);
          for (const m of stripped.matchAll(/<(?:[a-z0-9_.-]+:)?fldSimple(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
            if (LOADING_FIELD_RE.test(decodeXmlEntities(m[0]))) return refuse(FIELD_LINKS);
          }
        }
        if (entryExt === "rels") {
          // Reject active internal relationships (e.g., aFChunk/altChunk/oleObject/webextension/package/customXml)
          // and external relationships except ordinary web/mailto hyperlinks by sequentially parsing XML attributes.
          const totalTargetModes = (stripped.match(/\bTargetMode\b/gi) ?? []).length;
          let checkedTargetModes = 0;
          for (const relTag of stripped.matchAll(/<(?:[a-z0-9_.-]+:)?Relationship(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
            const tag = relTag[0];
            const headMatch = /^<(?:[a-z0-9_.-]+:)?Relationship\b/i.exec(tag);
            if (!headMatch) return false;
            const inner = tag.slice(headMatch[0].length, tag.endsWith("/>") ? -2 : -1);
            const attrs = new Map();
            let idx = 0;
            while (idx < inner.length) {
              while (idx < inner.length && /\s/.test(inner[idx])) idx++;
              if (idx >= inner.length) break;
              const attrMatch = /^([a-zA-Z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(inner.slice(idx));
              if (!attrMatch) return false;
              const attrName = attrMatch[1].toLowerCase();
              if (attrs.has(attrName)) return false;
              attrs.set(attrName, attrMatch[2] ?? attrMatch[3] ?? "");
              idx += attrMatch[0].length;
            }
            const tagTargetModes = (tag.match(/\bTargetMode\b/gi) ?? []).length;
            checkedTargetModes += tagTargetModes;
            const relType = (attrs.get("type") ?? "").trim();
            // The bibliography itself is checked above, whatever its place in the file.
            if (workspace && /\/customXml$/i.test(relType) && !attrs.has("targetmode") && BIBLIOGRAPHY_TARGET_RE.test(attrs.get("target") ?? "")) continue;
            if (/\/(?:aFChunk|altChunk|attachedTemplate|oleObject|olePackage|vbaProject|wordVbaData|activeX|activeXControlBinary|externalLink|connections|queryTable|control|subDocument|frame|mailMergeSource|mailMergeHeaderSource|webextension|webextensiontaskpanes|package|customXml|xlMacrosheet|xlIntlMacrosheet|dialogsheet|slideUpdateUrl)$/i.test(relType)) {
              return refuse(/\/customXml$/i.test(relType) ? "holds custom XML data or an add-in" : "has macros, embedded objects or outside links");
            }
            const targetMode = attrs.get("targetmode")?.trim();
            if (!targetMode || targetMode.toLowerCase() !== "external") continue;
            const relTarget = (attrs.get("target") ?? "").trim();
            const isHyperlink = /\/hyperlink$/i.test(relType);
            const safeScheme = /^(?:https?:|mailto:)/i.test(relTarget);
            if (!isHyperlink || !safeScheme) return refuse(OUTSIDE_LINKS);
          }
          if (checkedTargetModes !== totalTargetModes) return false;
        }
        if (name === "[content_types].xml") contentTypes = stripped;
      }
      offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    }
    return offset === end && seen.has(document) && (!attachment || attachmentStructure(attachment, document, ext, start)) && contentTypes.includes("/" + document) &&
      /application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|presentationml\.presentation|spreadsheetml\.sheet)\.main\+xml/i.test(contentTypes);
  } catch { return false; }
}

export function safeNoteContent(ext, content, isSafeLocalRef) {
  return passiveContent(ext, content, isSafeLocalRef);
}

export function passivePdfCopy(bytes, opensAtPage) {
  return passiveContent("pdf", bytes, undefined, { opensAtPage });
}

function passiveContent(ext, content, isSafeLocalRef, pdfCopy) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  if (["md", "txt", "csv", "canvas"].includes(ext)) {
    const text = bytes.toString("utf8");
    if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) return false;
    if (ext === "canvas") {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return false;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      return safeCanvasObject(parsed, isSafeLocalRef);
    }
    return !hasActiveNoteSyntax(text, ext === "md" ? isSafeLocalRef : undefined);
  }
  const head = bytes.subarray(0, 16);
  const ascii = head.toString("latin1");
  if (ext === "png") return head.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (ext === "jpg" || ext === "jpeg") return head.subarray(0, 3).toString("hex") === "ffd8ff";
  if (ext === "gif") return /^GIF8[79]a/.test(ascii);
  if (ext === "webp") return ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP";
  if (ext === "heic" || ext === "avif") return ascii.slice(4, 8) === "ftyp" && /^(heic|heix|hevc|hevx|mif1|msf1|avif|avis)$/.test(ascii.slice(8, 12));
  if (ext === "pdf") {
    if (!ascii.startsWith("%PDF-")) return false;
    const decodePdfNames = (raw) =>
      raw.replace(/#([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
    // Token-aware PDF syntax sanitizer: treats `<<`/`>>` as 2-char dictionary delimiters, skips `%` comments
    // outside strings, and optionally masks `(...)` literal and validated `<hex>` string interiors.
    const sanitizePdfSyntax = (raw, maskStrings = false) => {
      // Unchanged stretches are joined once at the end. Adding single characters takes many times the size of the file.
      const parts = [];
      let kept = 0;
      let idx = 0;
      const replaceFrom = (start, text) => {
        parts.push(raw.slice(kept, start), text);
        kept = idx;
      };
      while (idx < raw.length) {
        const start = idx;
        const ch = raw[idx];
        if ((ch === "<" || ch === ">") && raw[idx + 1] === ch) {
          idx += 2;
          continue;
        }
        if (ch === "(") {
          let depth = 1;
          idx++;
          while (idx < raw.length && depth > 0) {
            const c = raw[idx];
            if (c === "\\") {
              idx += 2;
              continue;
            }
            if (c === "(") depth++;
            else if (c === ")") depth--;
            idx++;
          }
          if (maskStrings) replaceFrom(start, "  ");
          continue;
        }
        if (ch === "<") {
          const endHex = raw.indexOf(">", idx + 1);
          if (endHex >= 0 && /^[0-9a-fA-F\s]*$/.test(raw.slice(idx + 1, endHex))) {
            idx = endHex + 1;
            if (maskStrings) replaceFrom(start, " ");
            continue;
          }
        }
        if (ch === "%") {
          while (idx < raw.length && raw[idx] !== "\n" && raw[idx] !== "\r") idx++;
          replaceFrom(start, " ");
          continue;
        }
        idx++;
      }
      parts.push(raw.slice(kept));
      return parts.join("");
    };
    const activePdfRe = /\/(?:JavaScript|Launch|OpenAction|SubmitForm|ImportData|GoToR|GoToE|RichMedia|XFA)(?=[\x00\s/<([\]{})%]|$)/i;
    // Two letters turn up by chance in large images. They count when a value they can have, or a comment, follows:
    // text or a reference for JS, a dictionary or a reference for the others.
    const shortScriptRe = /\/JS(?:[\x00\s]*(?:[(%]|<(?!<)|$)|[\x00\s]+[\d+.-])/i;
    const shortActionsRe = /\/AA(?:[\x00\s]*(?:<<|%|$)|[\x00\s]+[\d+.-])/i;
    const shortFileRe = /\/EF(?:[\x00\s]*(?:<<|%|$)|[\x00\s]+[\d+.-])/i;
    const active = raw => {
      const names = decodePdfNames(raw);
      if (shortScriptRe.test(names) || shortActionsRe.test(names)) return true;
      if (pdfCopy && (/\/(?:EmbeddedFiles?|FileAttachment)(?=[\x00\s/<([\]{})%]|$)/i.test(names) || shortFileRe.test(names))) return true;
      // Only exempt a direct initial page view confirmed by PDF.js. Action dictionaries stay blocked.
      return activePdfRe.test(pdfCopy?.opensAtPage ? names.replace(/\/OpenAction(?=\s*\[)/g, " ") : names);
    };
    const hasActivePdfKey = raw => active(raw) || active(sanitizePdfSyntax(raw, false));
    const pdfRaw = bytes.toString("latin1");
    if (hasActivePdfKey(pdfRaw)) return false;
    const pdfCleanDecoded = decodePdfNames(sanitizePdfSyntax(pdfRaw, true));
    const hasObjStm = /\/ObjStm(?=[\x00\s/<([\]{})%]|$)/i.test(pdfCleanDecoded) || /\/ObjStm(?=[\x00\s/<([\]{})%]|$)/i.test(decodePdfNames(pdfRaw));
    const STREAM_WORD = Buffer.from("stream");
    const ENDSTREAM_WORD = Buffer.from("endstream");
    const MAX_DICT_LOOKBACK = 64 * 1024;
    const isPdfDelim = (b) => b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20 || b === 0x3e || b === 0x5d;
    const enclosingDictForStream = (streamPos, minStart = 0) => {
      const lookbackStart = Math.max(minStart, streamPos - MAX_DICT_LOOKBACK);
      const chunk = bytes.subarray(lookbackStart, streamPos).toString("latin1");
      const masked = sanitizePdfSyntax(chunk, true);
      // Match ONLY real indirect object headers (`<num> <gen> obj`) or `endobj`/`endstream` (never `/obj` keys!).
      const boundary = /(?:^|[\x00\s\]>)])(?:\d+\s+\d+\s+obj|endobj|endstream)(?=[\x00\s/<([\]{})%]|$)/g;
      let startIdx = -1;
      for (const m of masked.matchAll(boundary)) {
        startIdx = (m.index ?? 0) + m[0].length;
      }
      if (startIdx < 0) {
        if (lookbackStart > minStart) return { found: false, clean: "" };
        const dictStart = masked.lastIndexOf("<<");
        if (dictStart < 0) return { found: false, clean: decodePdfNames(masked) };
        startIdx = dictStart;
      }
      return { found: true, clean: decodePdfNames(masked.slice(startIdx)) };
    };
    const streamFilterPolicy = (cleanDict) => {
      const hasDecodeParms = /\/(?:DecodeParms|DP)(?=[\x00\s/<([\]{})%]|$)/i.test(cleanDict);
      const filterMatch = /\/(?:Filter|F)\s*(?:\[([^\]]*)\]|(\/[A-Za-z0-9#._-]+))/i.exec(cleanDict);
      if (!filterMatch) return { hasFilter: false, singleFlateOnly: false, hasDecodeParms };
      if (filterMatch[1] !== undefined) {
        const names = filterMatch[1].match(/\/[A-Za-z0-9#._-]+/g) ?? [];
        const singleFlateOnly = names.length === 1 && /^\/(?:FlateDecode|Fl)$/i.test(names[0]) && !hasDecodeParms;
        return { hasFilter: true, singleFlateOnly, hasDecodeParms };
      }
      const singleFlateOnly = /^\/(?:FlateDecode|Fl)$/i.test(filterMatch[2] ?? "") && !hasDecodeParms;
      return { hasFilter: true, singleFlateOnly, hasDecodeParms };
    };
    let scannedStreams = 0;
    let verifiedObjStm = 0;
    let totalInflated = 0;
    let i = 0;
    let lastStreamEnd = 0;
    while (i < bytes.length) {
      // Skip balanced PDF `(...)` literal strings so `(%` or `(stream\n)` inside strings cannot desync stream parsing.
      // If `(` is unclosed (e.g. raw binary bytes after a fake `endstream`), rewind so the rest of the PDF is still scanned.
      if (bytes[i] === 0x28) {
        const openParen = i;
        let depth = 1;
        i++;
        while (i < bytes.length && depth > 0) {
          if (bytes[i] === 0x5c) { i += 2; continue; }
          if (bytes[i] === 0x28) depth++;
          else if (bytes[i] === 0x29) depth--;
          i++;
        }
        if (depth > 0) i = openParen + 1;
        continue;
      }
      // Skip PDF `% ... EOL` comments so `%stream\n` cannot desync stream parsing.
      if (bytes[i] === 0x25) {
        while (i < bytes.length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
        continue;
      }
      if (
        bytes[i] === 0x73 &&
        (i === 0 || isPdfDelim(bytes[i - 1])) &&
        bytes.subarray(i, i + 6).equals(STREAM_WORD)
      ) {
        let dataStart = i + 6;
        while (dataStart < bytes.length && (bytes[dataStart] === 0x20 || bytes[dataStart] === 0x09)) dataStart++;
        if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
        else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;
        else { i += 6; continue; }
        const dict = enclosingDictForStream(i, lastStreamEnd);
        if (!dict.found && hasObjStm) return false;
        // Honor direct integer `/Length N` so embedded `endstream` bytes inside an earlier stream cannot desync scanning.
        let searchFrom = dataStart;
        const lenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R\b)/i.exec(dict.clean);
        if (lenMatch) {
          const declaredLen = Number(lenMatch[1]);
          if (!Number.isSafeInteger(declaredLen) || declaredLen < 0 || dataStart + declaredLen > bytes.length) {
            if (hasObjStm) return false;
          } else {
            searchFrom = dataStart + declaredLen;
          }
        }
        let endMarker = bytes.indexOf(ENDSTREAM_WORD, searchFrom);
        if (endMarker < 0 && searchFrom > dataStart) {
          if (hasObjStm) return false;
          endMarker = bytes.indexOf(ENDSTREAM_WORD, dataStart);
        }
        if (endMarker < 0) return !hasObjStm;
        const isObjStm = /\/ObjStm(?=[\x00\s/<([\]{})%]|$)/i.test(dict.clean);
        const looksObjStmFields = /\/First(?=[\x00\s/<([\]{})%]|$)/i.test(dict.clean) && /\/N(?=[\x00\s/<([\]{})%]|$)/i.test(dict.clean);
        const isImage = !isObjStm && !looksObjStmFields && /\/Subtype\s*\/Image(?=[\x00\s/<([\]{})%]|$)/i.test(dict.clean) &&
          (!hasObjStm || /\/Type\s*\/XObject(?=[\x00\s/<([\]{})%]|$)/i.test(dict.clean));
        const isXRef = !isObjStm && !looksObjStmFields &&
          /\/Type\s*\/XRef(?=[\x00\s/<([\]{})%]|$)/i.test(dict.clean) &&
          /\/W\s*\[/.test(dict.clean) &&
          /\/Size\s+\d+/.test(dict.clean);
        const filterPolicy = streamFilterPolicy(dict.clean);
        i = endMarker + 9;
        lastStreamEnd = i;
        if (isImage || isXRef) continue;
        scannedStreams++;
        if (scannedStreams > 2048 || totalInflated >= 12 * 1024 * 1024) {
          if (hasObjStm) return false;
          break;
        }
        const sliceEnd = lenMatch && searchFrom <= endMarker ? searchFrom : endMarker;
        const slice = bytes.subarray(dataStart, sliceEnd);
        const maxSlice = isObjStm || looksObjStmFields ? 512 * 1024 : 2 * 1024 * 1024;
        if (slice.length > maxSlice) {
          if (isObjStm || hasObjStm) return false;
          continue;
        }
        if (slice.length < 2) {
          if (isObjStm) return false;
          continue;
        }
        if (!filterPolicy.hasFilter && !isObjStm) {
          if (hasActivePdfKey(slice.toString("latin1"))) return false;
          continue;
        }
        // Fail closed on multi-filter chains, non-FlateDecode filters, or `/DecodeParms` predictors on `/ObjStm` (or filtered streams when `/ObjStm` is present).
        if (!filterPolicy.singleFlateOnly) {
          if (isObjStm || hasObjStm) return false;
          continue;
        }
        const maxOutputLength = isObjStm || looksObjStmFields ? 512 * 1024 : 4 * 1024 * 1024;
        let inflated = null;
        try {
          inflated = inflateSync(slice, { maxOutputLength });
        } catch {
          try {
            inflated = inflateRawSync(slice, { maxOutputLength });
          } catch {
            inflated = null;
          }
        }
        if (!inflated) {
          if (isObjStm || hasObjStm) return false;
          continue;
        }
        totalInflated += inflated.length;
        if (hasActivePdfKey(inflated.toString("latin1"))) return false;
        if (isObjStm) verifiedObjStm++;
        continue;
      }
      i++;
    }
    if (hasObjStm && verifiedObjStm === 0) return false;
    return true;
  }
  return passiveOfficePackage(bytes, ext);
}
