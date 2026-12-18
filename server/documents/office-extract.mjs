// Read text and cached values, falling back to inert formula text when no result is cached. Never extract to disk,
// follow relationships, load embedded media, run macros, or evaluate formulas.
import JSZip from "jszip";
import { Parser } from "htmlparser2";

const maxXml = 12 * 1024 * 1024;
const tooLarge = () => new Error("This Office file exceeds the reader limits.");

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
  if (names.length > 2048 || !zip.file("[Content_Types].xml")) throw tooLarge();
  const pattern = format === "docx" ? /^word\/document\.xml$/ :
    format === "pptx" ? /^ppt\/slides\/slide\d+\.xml$/ : /^xl\/worksheets\/sheet\d+\.xml$/;
  const entries = names.filter(name => pattern.test(name)).sort((a,b) => a.localeCompare(b, "en", { numeric: true }));
  if (!entries.length || entries.length > 256) throw tooLarge();
  const budget = { left: maxXml };
  const strings = [];
  let output = "";
  const append = text => { if (output.length <= limit) output += text.slice(0, limit + 1 - output.length); };
  const parse = async (name, dictionary) => {
    const xml = await readXml(zip.file(name), budget);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Unsupported document markup.");
    let capture = false, cellType, value = "", formula = "", depth = 0;
    const parser = new Parser({
      onopentag(tag, attrs) {
        if (++depth > 128) throw tooLarge();
        if (tag === "c") { cellType = attrs.t; value = ""; formula = ""; }
        if (tag === "si") value = "";
        if (format === "xlsx") capture = tag === "t" || tag === "v" || tag === "f" ? tag : false;
        else if (tag === "w:t" || tag === "a:t") capture = true;
        else if (tag === "w:tab") append("\t");
        else if (tag === "w:br" || tag === "a:br") append("\n");
      },
      ontext(text) {
        if (!capture) return;
        if (capture === "f") formula += text;
        else if (format === "xlsx") value += text;
        else append(text);
      },
      onclosetag(tag) {
        depth--;
        capture = false;
        if (tag === "w:p" || tag === "a:p" || tag === "row") append("\n");
        if (tag === "si" && dictionary) {
          if (strings.length >= 100000) throw tooLarge();
          strings.push(value);
        }
        if (tag === "c" && !dictionary) {
          append(cellType === "s" ? (strings[Number(value)] ?? "") : value || (formula ? "=" + formula : ""));
          append("\t");
        }
      },
    }, { xmlMode: true, decodeEntities: true });
    parser.end(xml);
  };
  if (format === "xlsx" && zip.file("xl/sharedStrings.xml")) await parse("xl/sharedStrings.xml", true);
  for (const name of entries) {
    if (format !== "docx") append("--- " + name.split("/").pop().replace(".xml", "") + " ---\n");
    await parse(name, false);
    if (output.length > limit) break;
  }
  return output;
}
