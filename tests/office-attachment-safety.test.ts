import assert from "node:assert/strict";
import { it } from "node:test";
import JSZip from "jszip";
import { renderOffice } from "../server/documents/renderer.mjs";
import { passiveOfficeAttachment, safeNoteContent } from "../server/files/binary-inspectors.mjs";

const renderWorkbook = () => renderOffice({
  kind: "spreadsheet", title: "Invoice", columns: ["Item", "Total"], rows: [["=literal", "42"]],
}, "xlsx");

async function replaceXml(bytes: Buffer, name: string, find: string, replacement: string) {
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file(name)!.async("string");
  assert.ok(xml.includes(find), name);
  zip.file(name, xml.replace(find, replacement));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

it("accepts passive renderer output only under the matching Office format", async () => {
  const samples = {
    docx: await renderOffice({ kind: "document", title: "Receipt", markdown: "A & B" }, "docx"),
    pptx: await renderOffice({ kind: "presentation", title: "Project", slides: [{ title: "One", bullets: ["Example"] }] }, "pptx"),
    xlsx: await renderWorkbook(),
  };
  for (const [format, bytes] of Object.entries(samples)) {
    for (const ext of [...Object.keys(samples), "zip", "xlsm"]) {
      assert.equal(passiveOfficeAttachment(bytes, ext), format === ext, format + " as " + ext);
    }
    const repacked = await (await JSZip.loadAsync(bytes)).generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    assert.equal(passiveOfficeAttachment(repacked, format), true, format);
  }
  const slides = await JSZip.loadAsync(samples.pptx);
  slides.file("ppt/embeddings/item.xml", "<item/>");
  assert.equal(passiveOfficeAttachment(await slides.generateAsync({ type: "nodebuffer" }), "pptx"), false);
});

it("checks ZIP boundaries, CRCs, content types, document structure and relationship targets", async () => {
  const bytes = await renderWorkbook();
  const zip = await JSZip.loadAsync(bytes);
  const stored = await zip.generateAsync({ type: "nodebuffer" });
  const modified = Buffer.from(stored);
  const offset = modified.indexOf("=literal");
  assert.ok(offset >= 0);
  modified[offset] = 0x41;
  for (const bad of [
    modified, Buffer.concat([bytes, Buffer.from("trailer")]), Buffer.concat([Buffer.from("MZ"), bytes]),
    await zip.generateAsync({ type: "nodebuffer", comment: "opaque trailing bytes" }),
    await new JSZip().file("other.xml", "<other/>").generateAsync({ type: "nodebuffer" }),
    await replaceXml(bytes, "[Content_Types].xml", "spreadsheetml.sheet.main", "wordprocessingml.document.main"),
    await replaceXml(bytes, "[Content_Types].xml", "spreadsheetml.worksheet", "spreadsheetml.styles"),
    await replaceXml(bytes, "_rels/.rels", "xl/workbook.xml", "xl/styles.xml"),
    await replaceXml(bytes, "xl/workbook.xml", "rId1", "missing"),
    await replaceXml(bytes, "xl/worksheets/sheet1.xml", "</sheetData>", "</wrong>"),
    await replaceXml(bytes, "xl/_rels/workbook.xml.rels", "worksheets/sheet1.xml", "https://files.example/sheet1.xml"),
  ]) assert.equal(passiveOfficeAttachment(bad, "xlsx"), false);
});

it("refuses formulas, links and macros while preserving the separate Notes policy", async () => {
  const bytes = await renderWorkbook();
  const sheet = "xl/worksheets/sheet1.xml";
  for (const tag of [
    "<f>1+1</f>", '<f t="shared" si="0"/>', '<x:f xmlns:x="urn:test">1+1</x:f>',
    "<formula1>1+1</formula1>", "<calculatedColumnFormula>1+1</calculatedColumnFormula>",
    "<ddeLink/>", "<externalReference/>", '<control macro="Example"/>', "<oleObject/>",
  ]) {
    const changed = await replaceXml(bytes, sheet, "<v>42", tag + "<v>42");
    assert.equal(passiveOfficeAttachment(changed, "xlsx"), false, tag);
    if (tag === "<f>1+1</f>") assert.equal(safeNoteContent("xlsx", changed), true);
  }
  const named = await replaceXml(bytes, "xl/workbook.xml", "<definedNames/>", '<definedNames><definedName name="value">1+1</definedName></definedNames>');
  assert.equal(passiveOfficeAttachment(named, "xlsx"), false);
  const doc = await renderOffice({ kind: "document", title: "Example", markdown: "Text" }, "docx");
  const field = await replaceXml(doc, "word/document.xml", "<w:body>", "<w:body><w:instrText>DD</w:instrText><w:instrText>E</w:instrText>");
  assert.equal(passiveOfficeAttachment(field, "docx"), false);
  const external = await replaceXml(doc, "word/_rels/document.xml.rels", "</Relationships>",
    '<Relationship Id="extra" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" TargetMode="External" Target="https://files.example/"/></Relationships>');
  assert.equal(passiveOfficeAttachment(external, "docx"), false);
  assert.equal(safeNoteContent("docx", external), true);
});
