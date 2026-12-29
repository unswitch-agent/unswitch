// Offline OS-confined document rendering & PDF text-extraction worker (DOCX, XLSX, PPTX, PDF).
// Runs as a plain-ESM child process under `(deny default)` + `(deny network*)` + `(deny process-fork)`
// with zero writable filesystem locations.

import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";
import { extractPdfTextFromBytes, MAX_PDF_EXTRACT_BYTES, renderPdfPage, renderPdfPreviewFromBytes } from "./pdf-extract.mjs";
import { renderOffice } from "./renderer.mjs";
import { textWindow } from "./text-window.mjs";

// Keep stdout exclusively for framed JSON replies; route any library console output to stderr.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.debug = (...args) => console.error(...args);

process.on("SIGUSR1", () => {});

const MAX_RENDER_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_WORKER_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_PDF_BASE64_CHARS = Math.ceil(MAX_PDF_EXTRACT_BYTES / 3) * 4 + 4;

let handled = false;
function reply(frame) {
  rawStdoutWrite(encodeJsonLine(frame), () => process.exit(0));
}

attachJsonLineReader(
  process.stdin,
  (line) => {
    if (handled) return;
    handled = true;
    void (async () => {
      try {
        const msg = JSON.parse(line);
        if (!msg || typeof msg !== "object") throw new Error("Invalid document worker request.");
        if (msg.op === "validate-attachment") {
          if (typeof msg.base64 !== "string" || msg.base64.length > MAX_PDF_BASE64_CHARS) throw new Error("File too large.");
          const { validateCopy } = await import("./validate-copy.mjs");
          reply(await validateCopy(Buffer.from(msg.base64, "base64"), msg.format));
          return;
        }
        if (msg.op === "inspect-pdf-form" || msg.op === "fill-pdf-form") {
          if (typeof msg.base64 !== "string" || msg.base64.length > MAX_PDF_BASE64_CHARS) throw new Error("File too large.");
          const { processPdfForm } = await import("./pdf-form.mjs");
          reply(await processPdfForm(Buffer.from(msg.base64, "base64"), msg));
          return;
        }
        if (msg.op === "render-pdf-preview") {
          if (typeof msg.base64 !== "string" || msg.base64.length > MAX_PDF_BASE64_CHARS) {
            reply({ ok: false, code: "too-large", error: "This PDF exceeds the 20 MB preview limit." });
            return;
          }
          const page = Number.isSafeInteger(msg.page) ? msg.page : 1;
          const result = await renderPdfPreviewFromBytes(Buffer.from(msg.base64, "base64"), page);
          reply({ ok: true, result });
          return;
        }
        if (msg.op === "extract-pdf") {
          if (typeof msg.base64 !== "string" || msg.base64.length > MAX_PDF_BASE64_CHARS) {
            reply({ ok: false, code: "too-large", error: "This PDF exceeds the 20 MB text-extraction limit." });
            return;
          }
          const bytes = Buffer.from(msg.base64, "base64");
          const result = await extractPdfTextFromBytes(bytes, {
            startPage: msg.startPage,
            endPage: msg.endPage,
            startAt: msg.startAt,
            maxChars: msg.maxChars,
            ocr: msg.ocr === true || msg.ocr === "skip" ? msg.ocr : false,
          });
          reply({ ok: true, result });
          return;
        }
        if (msg.op === "read-file" || msg.op === "ocr-image") {
          if (typeof msg.base64 !== "string" || msg.base64.length > MAX_PDF_BASE64_CHARS) throw new Error("File too large.");
          const bytes = Buffer.from(msg.base64, "base64");
          if (!bytes.length || bytes.length > MAX_PDF_EXTRACT_BYTES) throw new Error("Empty or oversized file.");
          if (msg.op === "ocr-image") {
            const { ocrJpeg } = await import("./recognize.mjs");
            const pixels = msg.page === undefined ? bytes : await renderPdfPage(bytes, msg.page);
            const jpeg = await ocrJpeg(pixels);
            reply({ ok: true, base64: jpeg.toString("base64") });
            return;
          }
          const limit = Number.isSafeInteger(msg.maxChars) ? Math.min(Math.max(msg.maxChars, 500), 250_000) : 180_000;
          const start = Number.isSafeInteger(msg.startAt) && msg.startAt > 0 ? msg.startAt : 0;
          let text;
          let uncertain;
          if (msg.format === "image") {
            const { imageText } = await import("./recognize.mjs");
            const result = await imageText(bytes);
            text = result.text;
            uncertain = result.uncertain;
          } else if (["docx", "xlsx", "pptx"].includes(msg.format)) {
            const { officeText } = await import("./office-extract.mjs");
            text = await officeText(bytes, msg.format, start + limit);
          } else throw new Error("Unsupported format.");
          const part = textWindow(text, start, limit);
          reply({ ok: true, text: start && !part.text ? "(nothing more in this file)" : part.text, next: part.next, uncertain });
          return;
        }
        if (Buffer.byteLength(line, "utf8") > MAX_RENDER_FRAME_BYTES) {
          throw new Error("Document content exceeds the 2 MiB limit.");
        }
        const bytes = await renderOffice(msg.source, msg.format, typeof msg.author === "string" ? msg.author : undefined);
        reply({ ok: true, base64: bytes.toString("base64") });
      } catch (err) {
        reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
  },
  {
    maxFrameBytes: MAX_WORKER_FRAME_BYTES,
    onOverflow: () => reply({ ok: false, error: "Document input exceeds the maximum allowed size." }),
    onEnd: () => {
      if (!handled) process.exit(1);
    },
  },
);
