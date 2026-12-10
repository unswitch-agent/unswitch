import { createRequire } from "node:module";
import { Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import pdfmake from "pdfmake";
import writeXlsx from "write-excel-file/node";
import { documentBlocks } from "./prose.mjs";
import { compilePresentation, isNumericCell } from "../../shared/presentation.mjs";

const require = createRequire(import.meta.url);
const PowerPoint = require("pptxgenjs");
const fonts = require("pdfmake/fonts/Roboto.js");
const fontPaths = new Set(Object.values(fonts.Roboto));
pdfmake.addFonts(fonts);
pdfmake.setUrlAccessPolicy(() => false);
pdfmake.setLocalAccessPolicy((p) => fontPaths.has(p));

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_TABLE_CELLS = 100_000;

const headings = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

const wordRuns = (spans) =>
  spans.flatMap((s) =>
    s.text.split("\n").map(
      (text, i) =>
        new TextRun({ text, break: i ? 1 : undefined, bold: s.bold, italics: s.italics, font: s.code ? "Courier New" : undefined }),
    ),
  );

function word(block, cellCounter) {
  if (block.kind === "table") {
    const width = block.rows.reduce((max, row) => Math.max(max, row.length), 0);
    cellCounter.total += width * block.rows.length;
    if (cellCounter.total > MAX_TABLE_CELLS) {
      throw new Error("Split this table into smaller tables before exporting the document.");
    }
    return new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: block.rows.map(
        (row, i) =>
          new TableRow({
            tableHeader: i === 0,
            children: row.map((cell) => new TableCell({ children: [new Paragraph({ children: wordRuns(cell) })] })),
          }),
      ),
    });
  }
  return new Paragraph({
    children: wordRuns(block.spans),
    spacing: { after: 125 },
    heading: block.kind === "heading" ? headings[(block.level ?? 1) - 1] : undefined,
  });
}

function pdf(block, cellCounter) {
  if (block.kind === "table") {
    const width = block.rows.reduce((max, row) => Math.max(max, row.length), 0);
    cellCounter.total += width * block.rows.length;
    if (cellCounter.total > MAX_TABLE_CELLS) {
      throw new Error("Split this table into smaller tables before exporting the PDF.");
    }
    return {
      table: {
        headerRows: 1,
        widths: Array(width).fill("*"),
        body: block.rows.map((row, i) => Array.from({ length: width }, (_, j) => ({ text: row[j] ?? [], bold: i === 0 }))),
      },
      layout: "lightHorizontalLines",
      margin: [0, 2, 0, 8],
    };
  }
  const level = block.level ?? 1;
  return {
    text: block.spans,
    bold: block.kind === "heading",
    fontSize: block.kind === "heading" ? Math.max(12, 24 - (level - 1) * 4) : 11,
    margin: [0, block.kind === "heading" ? 7 : 0, 0, 6],
  };
}

function excelCell(value) {
  // Keep identifiers, long numbers, dates and anything formula-like as literal text.
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(value) && value.replace(/\D/g, "").length <= 15) return Number(value);
  return value;
}

function checkOutputSize(buf) {
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (buffer.byteLength > MAX_OUTPUT_BYTES) {
    throw new Error("Generated document exceeds the 16 MiB size limit.");
  }
  return buffer;
}

export async function renderOffice(source, format, author = "Unswitch") {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("Invalid document render source.");
  }
  const { title } = source;
  if (typeof title !== "string" || !title.trim()) {
    throw new Error("Provide a document title.");
  }
  const json = JSON.stringify(source, (_key, value) => {
    if (typeof value === "string" && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(value)) {
      throw new Error("The document contains characters that cannot be represented in an Office file.");
    }
    return value;
  });
  if (Buffer.byteLength(json) > MAX_INPUT_BYTES) throw new Error("Document content exceeds the 2 MiB limit.");

  if (format === "xlsx" && source.kind === "spreadsheet") {
    const cols = source.columns ?? [];
    const rows = source.rows ?? [];
    if (!Array.isArray(cols) || !Array.isArray(rows) || !cols.length || cols.length > 16384 || rows.length > 100000) {
      throw new Error("Provide a worksheet with valid column headers and dimensions.");
    }
    let cells = 0;
    if ([cols, ...rows].some((row) => !Array.isArray(row) || row.length > cols.length || (cells += row.length) > 100000 || row.some((v) => typeof v !== "string" || v.length > 32767))) {
      throw new Error("Each row must fit its headers and each Excel cell must fit 32,767 characters.");
    }
    const out = await writeXlsx(
      [cols.map((value) => ({ value, type: String, fontWeight: "bold" })), ...rows.map((row) => row.map(excelCell))],
      { columns: cols.map((c) => ({ width: Math.min(50, Math.max(16, c.length + 3)) })) },
    ).toBuffer();
    return checkOutputSize(out);
  }

  if (format === "pptx" && source.kind === "presentation") {
    const compiled = compilePresentation(source);
    const deck = new PowerPoint();
    deck.layout = "LAYOUT_WIDE";
    deck.title = compiled.title;
    deck.author = String(author || "Unswitch");
    deck.theme = { headFontFace: compiled.theme.headingFont, bodyFontFace: compiled.theme.bodyFont };

    for (const scene of compiled.slides) {
      const slide = deck.addSlide();
      slide.background = { color: scene.background };

      for (const el of scene.elements) {
        if (el.type === "shape") {
          const shapeType = deck.ShapeType[el.shape] ?? deck.ShapeType.rect;
          const opts = {
            x: el.x,
            y: el.y,
            w: el.w,
            h: el.h,
          };
          if (el.fill) {
            opts.fill =
              typeof el.fillOpacity === "number" && el.fillOpacity < 1
                ? { color: el.fill, transparency: Math.round((1 - el.fillOpacity) * 100) }
                : { color: el.fill };
          }
          if (el.line) {
            opts.line = { color: el.line, width: el.lineWidth ?? 1 };
          }
          if (typeof el.rectRadius === "number") {
            opts.rectRadius = el.rectRadius;
          }
          if (el.flipV) opts.flipV = true;
          if (el.flipH) opts.flipH = true;
          slide.addShape(shapeType, opts);
          continue;
        }

        if (el.type === "text") {
          const runs = el.runs.map((r) => {
            const runOpts = {
              bold: r.bold ?? el.bold ?? false,
              italic: r.italic ?? el.italic ?? false,
              color: r.color ?? el.color,
              fontFace: el.fontFace,
              fontSize: el.fontSize,
            };
            if (r.bullet) runOpts.bullet = true;
            if (r.breakLine) runOpts.breakLine = true;
            return {
              text: el.uppercase ? r.text.toUpperCase() : r.text,
              options: runOpts,
            };
          });
          const textOpts = {
            x: el.x,
            y: el.y,
            w: el.w,
            h: el.h,
            fontFace: el.fontFace,
            fontSize: el.fontSize,
            color: el.color,
            align: el.align ?? "left",
            valign: el.valign ?? "top",
            margin: el.margin ?? 0,
            fit: "shrink",
          };
          if (typeof el.paraSpaceAfter === "number") textOpts.paraSpaceAfter = el.paraSpaceAfter;
          if (typeof el.lineSpacing === "number") textOpts.lineSpacingMultiple = el.lineSpacing;
          slide.addText(runs, textOpts);
          continue;
        }

        if (el.type === "table") {
          const headerRow = el.headers.map((text) => ({
            text,
            options: {
              bold: true,
              fill: { color: el.headerBg },
              color: el.headerColor,
              fontFace: el.fontFace,
              fontSize: el.fontSize,
              align: "left",
              valign: "middle",
              margin: [0.06, 0.1, 0.06, 0.1],
              border: { type: "solid", pt: 0.5, color: el.borderColor },
            },
          }));
          const bodyRows = el.rows.map((row, rIdx) =>
            row.map((cell) => ({
              text: cell,
              options: {
                fill: { color: rIdx % 2 === 1 ? el.altRowBg : el.rowBg },
                color: el.textColor,
                fontFace: el.fontFace,
                fontSize: el.fontSize,
                align: isNumericCell(cell) ? "right" : "left",
                valign: "middle",
                margin: [0.06, 0.1, 0.06, 0.1],
                border: { type: "solid", pt: 0.5, color: el.borderColor },
              },
            })),
          );
          slide.addTable([headerRow, ...bodyRows], {
            x: el.x,
            y: el.y,
            w: el.w,
            colW: el.colW,
            autoPage: false,
          });
        }
      }

      if (scene.notes) {
        slide.addNotes(scene.notes);
      }
    }

    const out = await deck.write({ outputType: "nodebuffer", compression: true });
    return checkOutputSize(out);
  }

  if (source.kind !== "document" || (format !== "docx" && format !== "pdf")) {
    throw new Error("Unsupported format for this artifact.");
  }
  if (typeof source.markdown !== "string" || !source.markdown.trim()) throw new Error("Provide document content.");
  const content = documentBlocks(source.markdown, title);
  const cellCounter = { total: 0 };
  if (format === "docx") {
    const out = await Packer.toBuffer(new Document({ title, creator: String(author || "Unswitch"), sections: [{ children: content.map((b) => word(b, cellCounter)) }] }));
    return checkOutputSize(out);
  }
  const out = await pdfmake.createPdf({ info: { title }, pageSize: "A4", pageMargins: [48, 45, 48, 48], content: content.map((b) => pdf(b, cellCounter)) }).getBuffer();
  return checkOutputSize(out);
}
