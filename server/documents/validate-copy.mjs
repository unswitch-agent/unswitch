// Runs only inside the offline document worker. Validation never changes the bytes being saved.
import { isUtf8 } from "node:buffer";
import { passiveOfficeAttachment, safeNoteContent } from "../files/binary-inspectors.mjs";
import { artifactWriteLimit } from "../files/rules.mjs";

function passiveTable(text) {
  // Spreadsheet apps can select a different separator by locale. Check possible cell starts
  // even inside quotes and across line breaks, including full-width formula characters.
  const normalized = text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  if (/^\s*"?sep=/i.test(normalized) || /^ID;/i.test(normalized)) return false;
  for (const [part] of normalized.matchAll(/[^,;\t\r\n]+/g)) {
    const cell = part.replace(/^[\s"]+/, "").trimEnd();
    if (/^[=+@-]/.test(cell) && !/^[+-](?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?%?"?$/i.test(cell)) return false;
  }
  return true;
}

async function validImage(bytes, format) {
  if (!safeNoteContent(format, bytes)) return false;
  const png = format === "png";
  const end = Buffer.from(png ? "0000000049454e44ae426082" : "ffd9", "hex");
  if (!bytes.subarray(-end.length).equals(end)) return false;
  const { default: sharp } = await import("sharp");
  const image = sharp(bytes, { limitInputPixels: 32_000_000, failOn: "warning" });
  const meta = await image.metadata();
  if (meta.format !== (png ? "png" : "jpeg") || meta.pages > 1) return false;
  // Header inspection alone accepts broken images. Force a bounded decode without retaining pixels.
  await image.resize({ width: 128, height: 128, fit: "inside" }).raw().toBuffer();
  return true;
}

export async function validateCopy(bytes, format) {
  const refused = { ok: false, error: "This file is invalid, contains active content or has an unsupported format." };
  if (!bytes.length || bytes.length > artifactWriteLimit(format)) return refused;
  try {
    if (format === "pdf") {
      const { processPdfForm } = await import("./pdf-form.mjs");
      return await processPdfForm(bytes, { op: "validate-pdf-copy" });
    }
    if (["jpg", "jpeg", "png"].includes(format)) {
      if (!await validImage(bytes, format)) return refused;
    } else if (["txt", "csv", "tsv"].includes(format)) {
      if (!isUtf8(bytes)) return refused;
      const text = bytes.toString("utf8");
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || /^\s*(?:#!|%PDF-)/.test(text) || !safeNoteContent("txt", bytes)) return refused;
      if (format !== "txt" && !passiveTable(text)) {
        return { ok: false, error: "Choose a CSV or TSV with plain values and no spreadsheet formulas." };
      }
    } else if (["docx", "xlsx", "pptx"].includes(format)) {
      if (!passiveOfficeAttachment(bytes, format)) {
        return { ok: false, error: "Unswitch couldn't verify this Office file. Copies with macros, fields, formulas, external links, custom XML or embedded data are blocked." };
      }
    } else return refused;
    return { ok: true, passive: true };
  } catch {
    return refused;
  }
}
