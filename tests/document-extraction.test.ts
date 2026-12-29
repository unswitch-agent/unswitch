import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { it } from "node:test";
import sharp from "sharp";
import { attachmentText, readTemporaryFiles } from "../server/documents/attachment.ts";
import { runDocumentWorker } from "../server/documents/client.ts";
import { prepareOcrImage } from "../server/documents/pdf.ts";
import { renderOffice } from "../server/documents/render.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { documentTimeouts } from "./helpers/document-timeouts.ts";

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
  assert.deepEqual(result, { ok: true, text: "", uncertain: true });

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

it("reads images with the faster SIMD build, which detailed photos need to finish in time", async () => {
  const { imageText } = await import("../server/documents/recognize.mjs");
  const image = await sharp({ text: { text: "Invoice number 12345", dpi: 240 } }).flatten({ background: "white" }).png().toBuffer();
  assert.match((await imageText(image)).text, /12345/);
  const loaded = Object.keys(createRequire(import.meta.url).cache).filter(file => file.includes("tesseract-core"));
  assert.ok(loaded.some(file => file.endsWith("tesseract-core-simd-lstm.js")), loaded.join());
  assert.ok(!loaded.some(file => file.endsWith("tesseract-core-lstm.js")), loaded.join());
});

it("says an image took too long instead of calling the file unreadable", async t => {
  if (process.platform === "win32") return;
  const broker = startTestBroker();
  t.after(() => broker.close());
  const image = await sharp({ create: { width: 600, height: 180, channels: 3, background: "white" } }).png().toBuffer();
  const timers = documentTimeouts(t, 2);
  await assert.rejects(attachmentText({ name: "scan.png" }, image, {}), /took too long to read offline/);
  const listed = await readTemporaryFiles([{ name: "scan.png" }], async () => Buffer.from(image), {});
  assert.equal(listed.isError, true);
  assert.match(listed.text, /scan\.png: This file took too long to read offline/);
  assert.equal(timers.left, 0);
});
