// Reads the markup of Office files: tags, Excel formulas, Word fields and Word's list of sources.
// Shared with the OS-confined file worker. Zero external dependencies; plain ESM.

export function decodeXmlEntities(raw) {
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

const FIELD_LINKS = "has a field that loads another file or program";
const FIELD_MAY_LINK = "has a field that may load another file";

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
export const WORKSPACE_DECLARATION_RE = /^\uFEFF?<\?xml\s+version=["']1\.0["'](?:\s+encoding=["'](?:utf-?8|us-ascii|ascii)["'])?(?:\s+standalone=["'](?:yes|no)["'])?\s*\?>/i;
// Elements whose text is a formula or a field instruction.
const CODE_ELEMENTS = { xlsx: /^(?:f|definedName|\w*formula\d*|fmla\w*)$/i, docx: /^(?:del)?instrText$/i };
const ATTRIBUTE_RE = /\s([\w.:-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;
const FORMULA_ATTRIBUTE_NAME_RE = /formula|^(?:.*:)?(?:fmla|(?:refersTo|val)$)/i;
// Office uses plain ASCII names. Any other could be a prefix that the searches after this do not know.
const WORKSPACE_TAG_RE = /<(\/?)([a-z_][\w.-]*(?::[a-z_][\w.-]*)?)((?:\s+[a-z_][\w.-]*(?::[a-z_][\w.-]*)?\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/iy;
const WORKSPACE_TAGS_RE = new RegExp(WORKSPACE_TAG_RE.source, "gi");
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
export function workspaceMarkup(text, ext) {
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
export const LOADING_FIELD_RE = new RegExp(`\\b(?:${LOADING_FIELDS.join("|")})\\b`, "i");
// INCLUDE and IMPORT are the older names of INCLUDETEXT and INCLUDEPICTURE. As words of their own in other
// fields these four are common, so they count only where a field's name can stand.
const LOADING_FIELD_NAMES = new Set([...LOADING_FIELDS, "INCLUDE", "IMPORT", "DATABASE", "RD"]);
// Word's other fields. Their arguments may hold any text, such as the address in a citation.
const PLAIN_FIELD_NAMES = new Set(("= ADDIN ADDRESSBLOCK ADVANCE ASK AUTHOR AUTONUM AUTONUMLGL AUTONUMOUT AUTOTEXT AUTOTEXTLIST BARCODE " +
  "BIBLIOGRAPHY CITATION COMMENTS COMPARE CREATEDATE DATE DISPLAYBARCODE DOCPROPERTY DOCVARIABLE EDITTIME EQ FILENAME FILESIZE " +
  "FILLIN FORMCHECKBOX FORMDROPDOWN FORMTEXT GOTOBUTTON GREETINGLINE HYPERLINK IF INDEX INFO KEYWORDS LASTSAVEDBY LISTNUM " +
  "MACROBUTTON MERGEBARCODE MERGEFIELD MERGEREC MERGESEQ NEXT NEXTIF NOTEREF NUMCHARS NUMPAGES NUMWORDS PAGE PAGEREF PRINTDATE " +
  "PRIVATE QUOTE REF REVNUM SAVEDATE SECTION SECTIONPAGES SEQ SET SHAPE SKIPIF STYLEREF SUBJECT SYMBOL TA TC TEMPLATE TIME TITLE " +
  "TOA TOC USERADDRESS USERINITIALS USERNAME XE").split(" "));
/** Longer than any field's name, so that hostile text is not read again and again. */
const MAX_FIELD_NAME = 40;
// Word may drop or add these when a tracked change is settled, or use only one of them.
const VARYING_ELEMENTS = { del: "-", movefrom: "-", delinstrtext: "-", ins: "+", moveto: "+", choice: "1", fallback: "2" };

/** The first word of a field instruction, in capitals, and the text from there on. */
function fieldName(text) {
  const rest = text.replace(/^[^\p{L}\p{M}\p{N}_=]+/u, "");
  return { name: /^(?:=|[\p{L}\p{M}\p{N}_]+)/u.exec(rest)?.[0].toUpperCase() ?? "", rest };
}

/**
 * Whether texts, in order, can spell a field that loads another file or program. Word splits an instruction over
 * runs. A tracked change, an empty field or an alternative may stand between the parts and disappear later, so
 * any text in between is skipped.
 */
function spellsLoadingField(instructions) {
  const wordAt = (text, index) => /\w/.test(text[index] ?? "");
  if (instructions.some(text => LOADING_FIELD_RE.test(text) || LOADING_FIELD_NAMES.has(fieldName(text).name))) return true;
  const texts = instructions.map(text => text.toUpperCase());
  return [...LOADING_FIELD_NAMES].some(field => {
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

/** One field of a Word document, read run by run. Its name is null until the first word is complete. */
class WordField {
  name = null;
  #text = "";
  #last = "";
  /** The result follows the instruction. It is ordinary text. */
  inResult = false;
  namesPlace = false;
  problem = null;

  /** @param {string} varying What the field's first mark stands in, such as a tracked insertion. */
  constructor(varying) { this.varying = varying; }

  read(text) {
    // An address may be split over runs, so the last character counts again.
    if (/[/:.]|\\\\/.test(this.#last + text)) this.namesPlace = true;
    this.#last = text.slice(-1);
    if (this.name !== null) return;
    const { name, rest } = fieldName(this.#text + text);
    this.#text = rest;
    // A tab or line break between runs also ends a name, so it counts wherever a run ends.
    if (LOADING_FIELD_NAMES.has(name)) this.problem = FIELD_LINKS;
    if (name === "=" || name.length < rest.length || name.length > MAX_FIELD_NAME) this.name = name;
  }

  /** An inner field adds its result to this instruction, so it could complete the name or an address. */
  hold() {
    this.name ??= this.#text.toUpperCase();
    this.namesPlace = true;
    if (!PLAIN_FIELD_NAMES.has(this.name)) this.problem ??= FIELD_MAY_LINK;
  }

  /** Word knows its fields by translated names too, so an unknown one may not point to a file or an address. */
  judge() {
    if (!this.inResult && this.namesPlace && !PLAIN_FIELD_NAMES.has(this.name ?? this.#text.toUpperCase())) this.problem ??= FIELD_MAY_LINK;
    return this.problem;
  }
}

/** The values of every attribute with this lower-case name, whatever its prefix. */
function attributesNamed(attributes, name) {
  return [...attributes.matchAll(ATTRIBUTE_RE)].filter(m => m[1].split(":").pop().toLowerCase() === name).map(m => decodeXmlEntities(m[2] ?? m[3]));
}

/**
 * Why the fields in a Word part may not be saved, or null. An ordinary field is judged by its name, the first word
 * of its instruction. Where a tracked change, an alternative or odd structure could change what that word is, any
 * text that can spell a loading field is refused as well.
 */
export function fieldProblem(markup) {
  const open = [], stories = [], texts = [];
  let fields = [], after = 0, unusual = false, problem = null;
  const begin = (varying) => {
    const outer = fields.at(-1);
    if (outer && !outer.inResult) outer.hold();
    fields.push(new WordField(varying));
  };
  const endInstruction = (field) => {
    problem ??= field.judge();
    field.inResult = true;
  };
  const endStory = () => {
    if (fields.length) unusual = true;
    fields.forEach(endInstruction);
  };
  for (const tag of markup.matchAll(WORKSPACE_TAGS_RE)) {
    const [whole, closing, name, attributes, empty] = tag;
    const local = name.split(":").pop().toLowerCase(), parent = open.at(-1), field = fields.at(-1);
    const content = markup.slice(after, tag.index);
    after = tag.index + whole.length;
    const instructs = field && !field.inResult;
    // A space may stand in a run of its own, and ends a name there too.
    if (parent?.instruction ? content : instructs && parent?.local !== "flddata" && content.trim()) {
      const text = decodeXmlEntities(content);
      texts.push(text);
      if (instructs) field.read(text);
      if (!instructs || !parent.instruction || parent.varying) unusual = true;
    }
    if (closing) {
      open.pop();
      if (parent.simple && fields.pop() !== parent.simple) unusual = true;
      if (local === "txbxcontent") {
        endStory();
        fields = stories.pop();
      }
      continue;
    }
    // A text box is a story of its own, and stays or goes as a whole.
    const story = local === "txbxcontent";
    const element = { local, simple: null, instruction: parent?.instruction || /^(?:del)?instrtext$/.test(local),
      varying: story ? "" : (parent?.varying ?? "") + (Object.hasOwn(VARYING_ELEMENTS, local) ? VARYING_ELEMENTS[local] : "") };
    if (local === "fldchar") {
      const [type, ...more] = attributesNamed(attributes, "fldchartype");
      if (element.varying || more.length || !["begin", "separate", "end"].includes(type) || (type !== "begin" && !field)) unusual = true;
      if (type === "begin") begin(element.varying);
      // This mark may go while the field stays. What follows would then belong to the instruction.
      else if (field && element.varying !== field.varying) problem ??= field.judge();
      else if (field && type === "separate") endInstruction(field);
      else if (field && type === "end") endInstruction(fields.pop());
    } else if (local === "fldsimple") {
      const [text = "", ...more] = attributesNamed(attributes, "instr");
      if (more.length) problem ??= FIELD_MAY_LINK;
      begin(element.varying);
      element.simple = fields.at(-1);
      element.simple.read(text);
      endInstruction(element.simple);
      if (empty) fields.pop();
    }
    if (empty) continue;
    if (story) {
      stories.push(fields);
      fields = [];
    }
    open.push(element);
  }
  endStory();
  return problem ?? (unusual && spellsLoadingField(texts) ? FIELD_LINKS : null);
}

export function formulaProblem(xml, formulas) {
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
export const BIBLIOGRAPHY_ITEM_RE = /^customxml\/item\d+\.xml$/;
export const BIBLIOGRAPHY_TARGET_RE = /^(?:\.\.)?\/customXml\/item\d+\.xml$/i;
const BIBLIOGRAPHY_NS = "http://schemas.openxmlformats.org/officeDocument/2006/bibliography";

/** Whether a custom XML item is a bibliography whose style is a plain file name, never a place to load one from. */
export function plainBibliography(markup) {
  const root = /^\s*<(?:([\w.-]+):)?Sources(?=[\s/>])([^<>]*)>/.exec(markup);
  if (!root) return false;
  const attributes = [...root[2].matchAll(ATTRIBUTE_RE)].map(m => [m[1], decodeXmlEntities(m[2] ?? m[3])]);
  return attributes.some(([name, value]) => name === (root[1] ? "xmlns:" + root[1] : "xmlns") && value === BIBLIOGRAPHY_NS) &&
    attributes.every(([name, value]) => !/(?:^|:)SelectedStyle$/i.test(name) || /^\\?[\w .()-]*$/.test(value));
}
