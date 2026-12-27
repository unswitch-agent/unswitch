import assert from "node:assert/strict";
import { it } from "node:test";
import { excelFormula } from "../server/documents/excel-formula.mjs";
import { spreadsheetData, spreadsheetPreview } from "../server/documents/spreadsheet.mjs";
import { officeText } from "../server/documents/office-extract.mjs";
import JSZip from "jszip";

it("normalizes explicit Excel formulas and preserves references, operator order and quoted text", () => {
  assert.equal(excelFormula(" = iferror( b2 / sum($b$2 : $b$384), 0 ) "), "IFERROR(B2/SUM($B$2:$B$384),0)");
  assert.equal(excelFormula("round(-($a1 + b$2)^2 * 12.5% / .5, +2)"), "ROUND(-($A1+B$2)^2*12.5%/.5,+2)");
  assert.equal(excelFormula('IF(A1<>0,"He said ""Hi""","")'), 'IF(A1<>0,"He said ""Hi""","")');
  assert.equal(excelFormula('sumif(a1:a8, ">= " & d2, b1:b8)'), 'SUMIF(A1:A8,">= "&D2,B1:B8)');
  for (const valid of [
    "XFD1048576", "SUM($A1:$XFD$1048576)", "IFERROR(B2/$B$5,0)", "AVERAGE(A2:A12,ABS(B1))",
    'SUMIFS(C2:C9,A2:A9,"Résumé",B2:B9,"<>0")', 'COUNTIF(A2:A9,"<0")', 'COUNTIFS(A1:A9,"*",B1:B9,">0")',
    "IF(AND(A1>=1E-3,B1<=0),TRUE,FALSE)", "DATE(YEAR(TODAY()),MONTH(A1),DAY(A1))",
  ]) assert.equal(excelFormula(valid), valid);
});

it("only accepts local A1 references and approved functions, even in nested or mixed-case expressions", () => {
  for (const invalid of [
    "=[other.xlsx]Sheet1!B2", "='Sheet 1'!A1", "Other!A1", "A1+NamedRange", "Table1[Column]",
    "application|topic!item", "CMD|'fixture'!A1", "CALL(A1)", "REGISTER.ID(A1)", "RTD(A1,B1,C1)",
    'IF(A1,WebService("https://example.test"),0)', 'HYPERLINK("https://example.test","Label")',
    'INDIRECT("A1")', "_xlfn.IMAGE(A1)", "CUSTOM(A1)", "SUM(A1)+EXEC(A2)", "SUM(A1)(B2)",
    'IF(A1,"_x0022_",0)', "A1\n+B1", "A1+\u200bB2", "ＳＵＭ(A1)", "R1C1", "A0", "XFE1", "A1048577",
  ]) assert.throws(() => excelFormula(invalid), Error, invalid);
  assert.throws(() => excelFormula("privateFixture(A1)"), (error) => !/privateFixture/i.test(error.message));
});

it("rejects incomplete expressions, invalid argument counts and excessive formula size or nesting", () => {
  for (const invalid of [
    null, 42, "", " ", "=", "==A1", "1+", "A1 B1", "A1:", ":A1", "A1:B2:C3", "A1,1", "(A1", "()", "A1)",
    "SUM(,A1)", "SUM(A1,)", "SUM(A1;B2)", "ABS()", "ROUND(A1)", "SUMIFS(A1,B1)", "COUNTIFS(A1,B1,C1)",
    'IFERROR(A1,"unterminated)', "1.2.3", "1E999", "1+".repeat(4096) + "1", "(".repeat(65) + "1" + ")".repeat(65),
    "-".repeat(8191) + "1", '"' + "a".repeat(256) + '"', "SUM(" + "1,".repeat(255) + "1)",
  ]) assert.throws(() => excelFormula(invalid), Error);
});

it("preserves literal cells and keeps numeric percentages and filled references in their intended columns", () => {
  const source = {
    columns: Array.from({ length: 27 }, (_, i) => "Column " + i),
    rows: [["001", "0.125", "=1+2"], ["002", "15%"], ["003", "-0.05"]],
    formats: [{ column: "B", format: "percent" }, { column: "AA", format: "number" }],
    formulas: [{ range: "aa2:aa3", formula: "=B{row}*100" }, { range: "AA4", formula: "SUM(AA2:AA3)" }],
  };
  const data = spreadsheetData(source);
  assert.deepEqual(data.slice(1).map(row => row[1].value), [0.125, 0.15, -0.05]);
  assert.equal(data[1][1].type, Number);
  assert.equal(data[1][1].format, "0.00%");
  assert.equal(data[1][0], "001");
  assert.equal(data[1][2], "=1+2");
  assert.deepEqual(data[2][26], { type: "Formula", value: "B3*100", format: "#,##0.00" });
  const preview = spreadsheetPreview(source);
  assert.equal(preview.rows[1][25], "");
  assert.equal(preview.rows[2][26], "=SUM(AA2:AA3)");
  assert.equal(source.rows[2].length, 2);
});

it("refuses conflicting or invalid targets, invalid formats and oversized formula fills", () => {
  const base = { columns: ["Item", "Total"], rows: [["A", ""], ["B"]] };
  const rule = range => ({ range, formula: "=1+2" });
  for (const range of ["A", "B1", "B2:C3", "B3:B2", "B2:B4", "C", "B0", "B2:B", "B$2", "Sheet!B2"]) {
    assert.throws(() => spreadsheetData({ ...base, formulas: [rule(range)] }), Error, range);
  }
  assert.throws(() => spreadsheetData({ ...base, formulas: [rule("B3"), rule("B")] }), /B3/);
  assert.throws(() => spreadsheetData({ ...base, formulas: [rule("B")], rows: [] }), /supplied data rows/);
  assert.throws(() => spreadsheetData({ ...base, rows: [[{ type: "Formula", value: "A2" }]] }), /Each row/);
  assert.throws(() => spreadsheetData({ ...base, formats: [{ column: "B", format: "__proto__" }] }), /format/);
  assert.throws(() => spreadsheetData({ ...base, rows: [["2026-02-30"]], formats: [{ column: "A", format: "date" }] }), /YYYY-MM-DD/);
  assert.throws(() => spreadsheetData({ ...base, rows: Array(50000).fill([]), formulas: [rule("B")] }), /100,000/);
  assert.throws(() => spreadsheetData({ ...base, rows: Array(10000).fill([]), formulas: [{ range: "B", formula: '="' + "x".repeat(250) + '"' }] }), /2 MiB/);
});

it("reads cached values first and treats uncached formulas as inert text", async () => {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("xl/worksheets/sheet1.xml", "<worksheet><row><c><f>1-1</f><v>0</v></c><c><f>IF(A1&lt;1,2,3)</f></c><c><v>5</v></c></row></worksheet>");
  const text = await officeText(await zip.generateAsync({ type: "nodebuffer" }), "xlsx", 1000);
  assert.match(text, /0\t=IF\(A1<1,2,3\)\t5/);
});

const workbook = async (rows, { strings, sheet = "xl/worksheets/sheet1.xml", shared = "xl/sharedStrings.xml", tag = "" } = {}) => {
  const zip = new JSZip().file("[Content_Types].xml", "<Types/>");
  const prefixed = xml => tag ? xml.replace(/<(\/?)(?=\w)/g, `<$1${tag}:`) : xml;
  if (strings) zip.file(shared, prefixed(`<sst>${strings.map(text => `<si><t>${text}</t></si>`).join("")}</sst>`));
  zip.file(sheet, prefixed(`<worksheet><sheetData>${rows}</sheetData></worksheet>`));
  return zip.generateAsync({ type: "nodebuffer" });
};
const rowsOf = async (bytes, limit = 10_000) => (await officeText(bytes, "xlsx", limit)).split("\n").slice(1).filter(Boolean).map(line => line.replace(/\t$/, "").split("\t"));

it("keeps every value of a spreadsheet under its own heading", async () => {
  const strings = ["Name", "Paid", "Owed", "Ann", "Bo"];
  const heading = '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>';
  // Excel leaves blank cells out, or writes them without a value when they have a format.
  assert.deepEqual(await rowsOf(await workbook(heading + '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="C2"><v>500</v></c></row><row r="3"><c r="B3" s="1"/><c r="C3"><v>20</v></c><c r="D3" s="1"/></row>', { strings })),
    [["Name", "Paid", "Owed"], ["Ann", "", "500"], ["", "", "20"]]);
  // Some export tools write a blank cell as text without a value, or no positions at all.
  assert.deepEqual(await rowsOf(await workbook(heading + '<row r="2"><c r="A2" t="s"/><c r="B2" t="s"><v></v></c><c r="C2" t="s"><v>4</v></c></row><row><c t="s"><v>3</v></c><c/><c><v>7</v></c></row>', { strings })),
    [["Name", "Paid", "Owed"], ["", "", "Bo"], ["Ann", "", "7"]]);
  assert.deepEqual(await rowsOf(await workbook('<row><c r="ZZ1: Paid"><v>1</v></c><c r=""><v>2</v></c></row>')), [["1", "2"]], "something else in the place of a position is no position");
  assert.deepEqual(await rowsOf(await workbook('<row r="1"><c r="Z1"><v>26</v></c><c r="AB1"><v>28</v></c></row>')), [[...Array(25).fill(""), "26", "", "28"]]);
});

it("keeps rows and columns in place when a cell has tabs or line breaks in its text", async () => {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("xl/sharedStrings.xml", "<sst><si><t>Unit\nprice</t></si><si><r><t>Net\t</t></r><r><t>\r\ntotal</t></r></si></sst>");
  zip.file("xl/worksheets/sheet1.xml", `<worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>First&#10;&#10;second&#9;third</t></is></c></row>
    <row r="2"><c r="A2" t="str"><f>A1&amp;CHAR(10)</f><v>one&#13;&#10;two</v></c><c r="B2"><f>IF(A1,\n\t2, 3)</f></c><c r="C2" t="inlineStr"><is><t>&#10;</t></is></c><c r="D2"><v>7</v></c></row>
  </sheetData></worksheet>`);
  const text = await officeText(await zip.generateAsync({ type: "nodebuffer" }), "xlsx", 1000);
  assert.equal(text, "--- sheet1 ---\nUnit price\tNet total\tFirst second third\t\none two\t=IF(A1, 2, 3)\t \t7\t\n");
});

it("reads spreadsheets whose XML has prefixes or whose parts are named in another case", async () => {
  const rows = '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>5</v></c></row>', strings = ["Total"];
  for (const more of [{ tag: "x" }, { sheet: "xl/worksheets/Sheet1.xml" }, { shared: "xl/SharedStrings.xml" }]) assert.deepEqual(await rowsOf(await workbook(rows, { strings, ...more })), [["Total", "", "5"]], JSON.stringify(more));
});

it("names the cell of a value far to the right instead of filling the text with blanks", async () => {
  const rows = Array.from({ length: 2_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>1</v></c><c r="XFD${i + 1}"><v>2</v></c></row>`).join("");
  const found = await rowsOf(await workbook(rows), 100_000);
  assert.deepEqual([found.length, found[0], found.at(-1)], [2_000, ["1", "[XFD1] 2"], ["1", "[XFD2000] 2"]]);
});

it("doesn't take the tab stops of a slide for tabs in its text", async () => {
  const zip = new JSZip().file("[Content_Types].xml", "<Types/>").file("ppt/slides/slide1.xml", '<p:sld><a:p><a:pPr><a:tabLst><a:tab pos="1"/></a:tabLst></a:pPr><a:r><a:t>One</a:t></a:r><a:br/><a:r><a:t>Two</a:t></a:r></a:p></p:sld>');
  assert.equal(await officeText(await zip.generateAsync({ type: "nodebuffer" }), "pptx", 1000), "--- slide1 ---\nOne\nTwo\n");
});
