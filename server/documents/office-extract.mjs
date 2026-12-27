// Read text and cached values, falling back to inert formula text when no result is cached. Never extract to disk,
// follow relationships, load embedded media, run macros, or evaluate formulas.
import JSZip from "jszip";
import { Parser } from "htmlparser2";

const maxXml = 12 * 1024 * 1024;
/** A value further to the right than this many blank cells says where it is, instead of filling the text with blanks. */
const maxBlank = 50;
const tooLarge = () => new Error("This Office file exceeds the reader limits.");

const localName = tag => tag.slice(tag.indexOf(":") + 1);
/** The column in a reference such as "C2", counted from 0, or -1 without one. */
function columnOf(ref) {
  const letters = /^([A-Z]{1,3})\d+$/i.exec(ref ?? "")?.[1].toUpperCase() ?? "";
  return [...letters].reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

function readXml(entry, budget) {
  return new Promise((resolve, reject) => {
    const parts = [];
    const stream = entry.internalStream("uint8array");
    stream.on("data", chunk => {
      budget.left -= chunk.length;
      if (budget.left < 0) {
        stream.pause();
        reject(tooLarge());
      } else parts.push(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    stream.resume();
  });
}

export async function officeText(bytes, format, limit) {
  const zip = await JSZip.loadAsync(bytes, { createFolders: false });
  const names = Object.keys(zip.files);
  // Names of parts and prefixes of tags are up to the program that wrote the file.
  const part = wanted => names.find(name => name.toLowerCase() === wanted.toLowerCase());
  if (names.length > 2048 || !part("[Content_Types].xml")) throw tooLarge();
  const pattern = format === "docx" ? /^word\/document\.xml$/i :
    format === "pptx" ? /^ppt\/slides\/slide\d+\.xml$/i : /^xl\/worksheets\/sheet\d+\.xml$/i;
  const entries = names.filter(name => pattern.test(name)).sort((a,b) => a.localeCompare(b, "en", { numeric: true }));
  if (!entries.length || entries.length > 256) throw tooLarge();
  const budget = { left: maxXml };
  const strings = [];
  let output = "";
  const append = text => { if (output.length <= limit) output += text.slice(0, limit + 1 - output.length); };
  const parse = async (name, dictionary) => {
    const xml = await readXml(zip.file(name), budget);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Unsupported document markup.");
    let capture = false, cell = {}, value = "", formula = "", depth = 0;
    // Blank cells are left out of the file or have no value, so a value only finds its column by its reference.
    let column = -1, written = 0;
    const parser = new Parser({
      onopentag(name, attrs) {
        if (++depth > 128) throw tooLarge();
        const tag = localName(name);
        if (tag === "row") { column = -1; written = 0; }
        if (tag === "c") { cell = attrs; column = Math.max(columnOf(attrs.r), column + 1); value = ""; formula = ""; }
        if (tag === "si") value = "";
        if (format === "xlsx") capture = tag === "t" || tag === "v" || tag === "f" ? tag : false;
        else if (tag === "t") capture = true;
        else if (tag === "tab" && format === "docx") append("\t");
        else if (tag === "br") append("\n");
      },
      ontext(text) {
        if (!capture) return;
        if (capture === "f") formula += text;
        else if (format === "xlsx") value += text;
        else append(text);
      },
      onclosetag(name) {
        const tag = localName(name);
        depth--;
        capture = false;
        if (tag === (format === "xlsx" ? "row" : "p")) append("\n");
        if (tag === "si" && dictionary) {
          if (strings.length >= 100000) throw tooLarge();
          strings.push(value);
        }
        if (tag === "c" && !dictionary) {
          const found = cell.t === "s" ? (value.trim() ? strings[Number(value)] ?? "" : "") : value || (formula ? "=" + formula : "");
          if (!found) return;
          // Tabs and line breaks separate cells and rows here, so inside a cell they become a space.
          const text = found.replace(/[\t\r\n]+/g, " ");
          const blank = column - written;
          append((blank > maxBlank && columnOf(cell.r) === column ? `[${cell.r}] ` : "\t".repeat(blank)) + text + "\t");
          written = column + 1;
        }
      },
    }, { xmlMode: true, decodeEntities: true });
    parser.end(xml);
  };
  const shared = format === "xlsx" && part("xl/sharedStrings.xml");
  if (shared) await parse(shared, true);
  for (const name of entries) {
    if (format !== "docx") append("--- " + name.split("/").pop().replace(/\.xml$/i, "") + " ---\n");
    await parse(name, false);
    if (output.length > limit) break;
  }
  return output;
}
