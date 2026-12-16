import assert from "node:assert/strict";
import { it } from "node:test";
import sharp from "sharp";
import { attachmentText } from "../server/documents/attachment.ts";
import { runDocumentWorker } from "../server/documents/client.ts";
import { prepareOcrImage } from "../server/documents/pdf.ts";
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

it("distinguishes empty OCR from a failed decode and prepares only bounded, metadata-free JPEGs", async t => {
  if (process.platform === "win32") return;
  const broker = startTestBroker();
  t.after(() => broker.close());
  const blank = await sharp({ create: { width: 3000, height: 600, channels: 3, background: "white" } })
    .withExif({ IFD0: { ImageDescription: "Private fixture metadata" } }).png().toBuffer();
  assert.ok((await sharp(blank).metadata()).exif);
  const result = await runDocumentWorker({
    payload: { op: "read-file", format: "image", base64: blank.toString("base64") },
    timeoutMs: 25_000, maxOutputBytes: 1024,
    messages: { cancelled: "cancelled", timedOut: "timeout", overflow: "overflow", invalidData: "invalid", startFailed: "start", stoppedEarly: "stop" },
    parseResponse: msg => ({ ok: true, value: msg }),
  });
  assert.deepEqual(result, { ok: true, text: "", truncated: false, uncertain: true });

  const jpeg = Buffer.from(await prepareOcrImage(blank), "base64");
  assert.ok(jpeg.length <= 4 * 1024 * 1024);
  const metadata = await sharp(jpeg).metadata();
  assert.equal(metadata.format, "jpeg");
  assert.equal(metadata.width, 2000);
  assert.equal(metadata.height, 400);
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.icc, undefined);
  await assert.rejects(prepareOcrImage(Buffer.from("ffd8ff00", "hex")));
  await assert.rejects(prepareOcrImage(blank, 1));
  await assert.rejects(prepareOcrImage(blank, undefined, AbortSignal.abort()), { name: "AbortError" });
});
