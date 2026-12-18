import { excelFormula } from "./excel-formula.mjs";

const FORMATS = { date: "yyyy-mm-dd", percent: "0.00%", number: "#,##0.00", usd: '"$"#,##0.00' };
const MAX_CELLS = 100_000;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;

function columnIndex(column, width) {
  if (typeof column !== "string" || !/^[A-Za-z]{1,3}$/.test(column)) throw new Error("Use an Excel column letter such as B.");
  let n = 0;
  for (const c of column.toUpperCase()) n = n * 26 + c.charCodeAt(0) - 64;
  if (n > width) throw new Error(`Column ${column} needs a matching header.`);
  return n - 1;
}

// Expand only explicit targets. Never promote strings in the input rows to formulas.
function expandFormulas({ columns, rows = [], formulas = [] }, makeCell) {
  if (!Array.isArray(formulas)) throw new Error("Provide a list of Excel formulas.");
  const result = rows.map(row => row.slice());
  let cells = rows.reduce((total, row) => total + row.length, columns.length);
  let bytes = Buffer.byteLength(JSON.stringify([columns, rows]));
  for (const item of formulas) {
    const match = typeof item?.range === "string" && /^([A-Z]{1,3})(?:([1-9]\d{0,6})(?::\1([1-9]\d{0,6}))?)?$/i.exec(item.range);
    if (!match || typeof item.formula !== "string") throw new Error("Give each formula a range such as C, C2 or C2:C5 and a formula string.");
    const [, column, first, last] = match;
    const index = columnIndex(column, columns.length);
    const start = Number(first ?? 2);
    const end = Number(last ?? first ?? rows.length + 1);
    if (start < 2 || start > end || end > rows.length + 1) throw new Error("Formula targets must fit the supplied data rows. Row 1 contains headers.");
    for (let n = start; n <= end; n++) {
      const row = result[n - 2];
      const address = column + n;
      if (index < row.length && row[index] !== "") throw new Error(`Leave ${address} blank and supply only one formula for it.`);
      cells += Math.max(0, index + 1 - row.length);
      if (cells > MAX_CELLS) throw new Error("The expanded sheet exceeds 100,000 cells.");
      const expression = item.formula.replaceAll("{row}", String(n)).trim();
      bytes += Math.max(0, index - row.length) * 3 + Buffer.byteLength(JSON.stringify(expression)) + 2;
      if (bytes > MAX_INPUT_BYTES) throw new Error("The expanded spreadsheet exceeds the 2 MiB limit. Split it into smaller sheets.");
      while (row.length < index) row.push("");
      row[index] = makeCell(expression, address, index);
    }
  }
  return result;
}

// Native downloads use the original workbook bytes. Store only inert, readable text
// for previews, disclosure review and CSV export, including each filled formula.
export function spreadsheetPreview(source) {
  const { kind, title, columns, rows } = source;
  return { kind, title, columns, rows: source.formulas?.length
    ? expandFormulas(source, expression => expression.startsWith("=") ? expression : "=" + expression)
    : rows };
}

function excelCell(value, format, rowNumber) {
  if (typeof value !== "string" || value === "") return value;
  if (format === "date") {
    const date = new Date(value + "T00:00:00Z");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1900-01-01" || !Number.isFinite(date.getTime()) || !date.toISOString().startsWith(value)) {
      throw new Error(`Use a valid YYYY-MM-DD date in row ${rowNumber}.`);
    }
    return { type: Date, value: date, format: FORMATS.date };
  }
  // Preserve identifiers, long numbers and formula-like strings as literal text.
  const percent = format === "percent" && value.endsWith("%");
  const numeric = percent ? value.slice(0, -1) : value;
  if (!/^-?(0|[1-9]\d*)(\.\d+)?$/.test(numeric) || numeric.replace(/\D/g, "").length > 15) return value;
  if (!format) return Number(numeric);
  return { type: Number, value: Number(numeric) / (percent ? 100 : 1), format: FORMATS[format] };
}

export function spreadsheetData(source) {
  const { columns, rows = [], formats = [] } = source;
  if (!Array.isArray(columns) || !Array.isArray(rows) || !columns.length || columns.length > 16384 || rows.length > MAX_CELLS) {
    throw new Error("Provide a worksheet with valid column headers and dimensions.");
  }
  let cells = 0;
  if ([columns, ...rows].some(row => !Array.isArray(row) || row.length > columns.length || (cells += row.length) > MAX_CELLS || row.some(v => typeof v !== "string" || v.length > 32767))) {
    throw new Error("Each row must fit its headers and each Excel cell must fit 32,767 characters.");
  }
  if (!Array.isArray(formats)) throw new Error("Provide a list of Excel column formats.");
  const styles = [];
  for (const item of formats) {
    const index = columnIndex(item?.column, columns.length);
    if (styles[index] || typeof item.format !== "string" || !Object.hasOwn(FORMATS, item.format)) {
      throw new Error("Choose one supported format per column.");
    }
    styles[index] = item.format;
  }
  const data = source.formulas === undefined ? rows : expandFormulas(source, (expression, address, index) => {
    try {
      return { type: "Formula", value: excelFormula(expression), format: FORMATS[styles[index]] };
    } catch (error) {
      throw new Error(`Formula in ${address}: ${error.message}`);
    }
  });
  return [
    columns.map(value => ({ value, type: String, fontWeight: "bold" })),
    ...data.map((row, r) => row.map((cell, c) => excelCell(cell, styles[c], r + 2))),
  ];
}
