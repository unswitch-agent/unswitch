import assert from "node:assert/strict";
import { it } from "node:test";
import sharp from "sharp";
import { attachmentText } from "../server/documents/attachment.ts";
import { renderOffice } from "../server/documents/render.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

it("extracts Office text, image OCR and PDF content inside the confined document worker", async t => {
  if (process.platform === "win32") return;
  const broker = startTestBroker();
  t.after(() => broker.close());
  for (const format of ["docx", "pdf", "xlsx", "pptx"] as const) {
    const input = format === "xlsx" ? { kind: "spreadsheet" as const, title: "Sheet", columns: ["Receipt"], rows: [["Invoice"]] }
      : format === "pptx" ? { kind: "presentation" as const, title: "Invoice", slides: [{ title: "Invoice", bullets: ["Total"] }] }
      : { kind: "document" as const, title: "Invoice", markdown: "Invoice" };
    const bytes = await renderOffice(input, format);
    assert.match(await attachmentText({ name: "example." + format }, bytes, {}), /Invoice/i, format);
  }
  const image = await sharp({ text: { text: "Invoice number 12345", dpi: 240 } }).flatten({ background: "white" }).png().toBuffer();
  assert.match(await attachmentText({ name: "scan.png" }, image, {}), /12345/);
});
