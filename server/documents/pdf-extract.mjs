// Offline PDF text extractor executed strictly inside the OS-confined document-worker.
// Never imported in the privileged host runtime; runs with zero network, zero writes, and bounded heap.

import { createRequire } from "node:module";
import path from "node:path";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

import { textWindow } from "./text-window.mjs";

export const MAX_PDF_EXTRACT_BYTES = 20 * 1024 * 1024;
export const MAX_PDF_EXTRACT_CHARS = 250_000;
export const MAX_PDF_PAGES_PER_CALL = 200;
export const MAX_PDF_PREVIEW_PNG_BYTES = 3 * 1024 * 1024;
const MAX_PDF_PREVIEW_PIXELS = 4_000_000;
// No new scanned page starts after this, so the pages already read are returned before the worker is stopped at 25 seconds.
const OCR_BUDGET_MS = 10_000;

const require = createRequire(import.meta.url);
const pdfjsRoot = path.dirname(require.resolve("pdfjs-dist/package.json"));
const CMAP_DIR = path.join(pdfjsRoot, "cmaps").replaceAll("\\", "/") + "/";
const STANDARD_FONT_DIR = path.join(pdfjsRoot, "standard_fonts").replaceAll("\\", "/") + "/";

/** Checks whether the first 1024 bytes contain the `%PDF-` file header per ISO 32000. */
export function hasPdfHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 5) return false;
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024));
  return head.includes("%PDF-");
}

function cleanPdfText(str) {
  return String(str ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

/**
 * Reconstructs readable lines and table columns from PDF.js TextContent items using
 * baseline `y` coordinates, horizontal gaps `dx`, and explicit `hasEOL` markers.
 */
function formatPageItems(items) {
  const lines = [];
  let currentLine = "";
  let prevY = null;
  let prevEndX = null;
  let prevFontSize = 11;

  const flushLine = () => {
    lines.push(currentLine.replace(/[ \t]+$/g, ""));
    currentLine = "";
  };

  for (const item of items) {
    if (!item || typeof item.str !== "string") continue;
    const text = cleanPdfText(item.str);
    const transform = Array.isArray(item.transform) && item.transform.length >= 6 ? item.transform : null;
    const x = transform ? Number(transform[4]) : null;
    const y = transform ? Number(transform[5]) : null;
    const rawScale = transform ? Math.hypot(Number(transform[0]) || 0, Number(transform[1]) || 0) : 0;
    const fontSize = rawScale > 1 ? rawScale : (typeof item.height === "number" && item.height > 1 ? item.height : prevFontSize);
    const width = typeof item.width === "number" && Number.isFinite(item.width) ? item.width : 0;

    if (!text) {
      if (item.hasEOL && currentLine.length > 0) {
        flushLine();
        prevY = y;
        prevEndX = null;
      }
      continue;
    }

    if (prevY !== null && y !== null) {
      const dy = Math.abs(y - prevY);
      const lineTol = Math.max(2, Math.min(fontSize, prevFontSize) * 0.45);
      if (dy > lineTol) {
        flushLine();
        if (dy > Math.max(fontSize, prevFontSize) * 2.2 && lines.length > 0 && lines[lines.length - 1] !== "") {
          lines.push("");
        }
        prevEndX = null;
      } else if (prevEndX !== null && x !== null && currentLine.length > 0) {
        const dx = x - prevEndX;
        const trimmedStart = text.trimStart();
        const isSpaceOnly = text.trim() === "";
        if (!isSpaceOnly) {
          if (dx > Math.max(fontSize * 1.5, 14)) {
            currentLine = currentLine.replace(/[ ]+$/, "");
            if (!currentLine.endsWith("\t")) currentLine += "\t";
          } else if (
            dx > Math.max(fontSize * 0.16, 1.2) &&
            !currentLine.endsWith(" ") &&
            !currentLine.endsWith("\t") &&
            trimmedStart.length === text.length
          ) {
            currentLine += " ";
          }
        }
      }
    }

    if (text.trim() === "") {
      if (currentLine.length > 0 && !currentLine.endsWith(" ") && !currentLine.endsWith("\t")) {
        currentLine += " ";
      }
    } else {
      currentLine += currentLine.length === 0 ? text.trimStart() : text;
    }

    if (x !== null) prevEndX = x + width;
    if (y !== null) prevY = y;
    prevFontSize = fontSize;

    if (item.hasEOL) {
      flushLine();
      prevEndX = null;
    }
  }

  if (currentLine.length > 0) flushLine();
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function classifyPdfError(err) {
  const name = typeof err?.name === "string" ? err.name : "";
  const msg = typeof err?.message === "string" ? err.message : String(err ?? "");
  if (name === "PasswordException" || /password/i.test(msg)) {
    return {
      ok: false,
      code: "password-protected",
      error: "This PDF is password-protected and cannot be read without its password.",
    };
  }
  if (name === "InvalidPDFException" || name === "FormatError" || name === "MissingPDFException" || /invalid pdf/i.test(msg)) {
    return {
      ok: false,
      code: "invalid-pdf",
      error: "This PDF file appears corrupted or invalid and could not be read.",
    };
  }
  return {
    ok: false,
    code: "extract-failed",
    error: "Could not extract text from this PDF file.",
  };
}

/** The reader and form editor must share the same offline PDF.js configuration. */
export function loadOfflinePdf(bytes, stopAtErrors = false) {
  return pdfjs.getDocument({
    data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    useWasm: false,
    enableXfa: false,
    maxImageSize: 16_000_000,
    disableAutoFetch: true,
    disableRange: true,
    disableStream: true,
    cMapUrl: CMAP_DIR,
    cMapPacked: true,
    standardFontDataUrl: STANDARD_FONT_DIR,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
    stopAtErrors,
  });
}

async function withPdf(bytes, read, stopAtErrors = false) {
  const loadingTask = loadOfflinePdf(bytes, stopAtErrors);
  try {
    return await read(await loadingTask.promise);
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      // Ignore cleanup errors during shutdown.
    }
  }
}

export async function renderPageToPng(doc, page, opts = {}) {
  const maxEdge = opts.maxEdge ?? 1400;
  const maxScale = opts.maxScale ?? 2;
  const annotationMode = opts.annotationMode ?? pdfjs.AnnotationMode.ENABLE;
  const size = page.getViewport({ scale: 1 });
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width < 1 || size.height < 1) {
    throw new Error("Invalid PDF page dimensions.");
  }
  const scale = Math.min(
    maxScale,
    maxEdge / Math.max(size.width, size.height),
    Math.sqrt(MAX_PDF_PREVIEW_PIXELS / (size.width * size.height)),
  );
  const viewport = page.getViewport({ scale });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));
  if (width * height > MAX_PDF_PREVIEW_PIXELS) {
    throw new Error("Invalid PDF page dimensions.");
  }
  const target = doc.canvasFactory.create(width, height);
  try {
    await page.render({
      canvasContext: target.context,
      viewport,
      annotationMode,
      background: "white",
    }).promise;
    const png = Buffer.from(target.canvas.toBuffer("image/png"));
    if (!png.length || png.length > MAX_PDF_PREVIEW_PNG_BYTES) {
      throw Object.assign(new Error("PDF preview image exceeded size limit."), { code: "preview-too-large" });
    }
    return { png, width, height };
  } finally {
    doc.canvasFactory.destroy(target);
  }
}

export async function renderPdfPreviewFromBytes(bytes, pageNum = 1) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return { ok: false, code: "invalid-pdf", error: "The PDF file is empty." };
  }
  if (bytes.byteLength > MAX_PDF_EXTRACT_BYTES) {
    return { ok: false, code: "too-large", error: "This PDF exceeds the 20 MB preview limit." };
  }
  if (!hasPdfHeader(bytes)) {
    return { ok: false, code: "invalid-pdf", error: "This file does not appear to be a valid PDF document." };
  }
  if (!Number.isSafeInteger(pageNum) || pageNum < 1) {
    return { ok: false, code: "page-out-of-range", error: "Choose a page in the PDF." };
  }

  return withPdf(bytes, async (doc) => {
    const pageCount = Math.max(0, Number(doc.numPages) || 0);
    if (pageCount === 0) {
      return { ok: false, code: "invalid-pdf", error: "This PDF has no pages." };
    }
    if (pageNum > pageCount) {
      return { ok: false, code: "page-out-of-range", pageCount, error: "Choose a page in the PDF." };
    }
    const page = await doc.getPage(pageNum);
    try {
      const renderAt = (edge, mode) => renderPageToPng(doc, page, { maxEdge: edge, maxScale: 2, annotationMode: mode });
      const renderWithFallback = async (mode) => {
        try {
          return await renderAt(1600, mode);
        } catch (err) {
          if (err?.code === "preview-too-large") {
            return await renderAt(1000, mode);
          }
          throw err;
        }
      };
      let rendered;
      try {
        rendered = await renderWithFallback(pdfjs.AnnotationMode.ENABLE);
      } catch (err) {
        if (err?.code === "preview-too-large") throw err;
        console.error("[pdf-preview] retrying page without annotations:", err instanceof Error ? err.name : typeof err);
        rendered = await renderWithFallback(pdfjs.AnnotationMode.DISABLE);
      }
      return {
        ok: true,
        page: pageNum,
        pageCount,
        width: rendered.width,
        height: rendered.height,
        base64: rendered.png.toString("base64"),
      };
    } finally {
      page.cleanup();
    }
  }, false).catch((err) => {
    const classified = classifyPdfError(err);
    if (classified.code === "extract-failed") {
      console.error("[pdf-preview] failed:", err instanceof Error ? err.name : typeof err);
      return { ok: false, code: "render-failed", error: "Could not render this PDF page." };
    }
    return classified;
  });
}

export async function renderPdfPage(bytes, pageNum) {
  if (!hasPdfHeader(bytes) || bytes.byteLength > MAX_PDF_EXTRACT_BYTES || !Number.isSafeInteger(pageNum) || pageNum < 1) {
    throw new Error("Expected a PDF and a page number.");
  }
  return withPdf(bytes, async doc => {
    if (pageNum > doc.numPages) throw new Error("PDF page out of range.");
    const { renderScannedPage } = await import("./recognize.mjs");
    const page = await doc.getPage(pageNum);
    try {
      return await renderScannedPage(doc, page);
    } finally { page.cleanup(); }
  }, true);
}

export async function extractPdfTextFromBytes(bytes, opts = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return { ok: false, code: "invalid-pdf", error: "The PDF file is empty." };
  }
  if (bytes.byteLength > MAX_PDF_EXTRACT_BYTES) {
    return { ok: false, code: "too-large", error: "This PDF exceeds the 20 MB text-extraction limit." };
  }
  if (!hasPdfHeader(bytes)) {
    return { ok: false, code: "invalid-pdf", error: "This file does not appear to be a valid PDF document." };
  }

  const maxChars = Math.min(
    MAX_PDF_EXTRACT_CHARS,
    Math.max(500, Number.isFinite(Number(opts.maxChars)) ? Math.floor(Number(opts.maxChars)) : 60_000),
  );

  return withPdf(bytes, async doc => {
    const pageCount = Math.max(0, Number(doc.numPages) || 0);
    if (pageCount === 0) {
      return { ok: true, pageCount: 0, startPage: 1, endPage: 0, text: "", truncated: false, noText: true };
    }

    const reqStart = Number.isSafeInteger(opts.startPage) && opts.startPage >= 1 ? opts.startPage : 1;
    if (reqStart > pageCount) {
      return {
        ok: true,
        pageCount,
        startPage: reqStart,
        endPage: pageCount,
        text: "",
        truncated: false,
        noText: false,
      };
    }

    const defaultEnd = Math.min(pageCount, reqStart + MAX_PDF_PAGES_PER_CALL - 1);
    const reqEnd = Number.isSafeInteger(opts.endPage) && opts.endPage >= reqStart
      ? Math.min(pageCount, opts.endPage, reqStart + MAX_PDF_PAGES_PER_CALL - 1)
      : defaultEnd;

    const sections = [];
    let usedChars = 0;
    let lastPageIncluded = reqStart - 1;
    let truncated = reqEnd < pageCount;
    let nextAt;
    const startAt = Number.isSafeInteger(opts.startAt) && opts.startAt > 0 ? opts.startAt : 0;
    let hasAnyText = false;
    const ocrPages = [];
    const ocrDeadline = performance.now() + OCR_BUDGET_MS;

    for (let pageNum = reqStart; pageNum <= reqEnd; pageNum++) {
      const page = await doc.getPage(pageNum);
      let pageText = "";
      let uncertain;
      try {
        const tc = await page.getTextContent({ includeMarkedContent: false });
        pageText = formatPageItems(tc.items);
        if (!pageText && opts.ocr) {
          if (ocrPages.length >= 4 || (ocrPages.length && performance.now() > ocrDeadline)) { truncated = true; break; }
          if (opts.ocr === "skip") uncertain = true;
          else try {
            const { renderScannedPage, recognize } = await import("./recognize.mjs");
            const result = await recognize(await renderScannedPage(doc, page));
            pageText = result.text;
            uncertain = result.uncertain;
          } catch {
            // Keep readable pages even when an embedded image cannot be rendered or recognized.
            uncertain = true;
          }
        }
      } finally {
        page.cleanup();
      }
      if (pageText.length > 0) hasAnyText = true;
      const header = pageCount > 1 ? `--- Page ${pageNum} of ${pageCount} ---\n` : "";
      if (startAt && pageNum === reqStart) pageText = pageText.slice(startAt) || "(nothing more on this page)";
      const section = header + (pageText || "(no selectable text on this page)");
      const separator = sections.length > 0 ? "\n\n" : "";

      if (usedChars + separator.length + section.length > maxChars) {
        // A page longer than one read continues from the same page.
        if (sections.length === 0) {
          const part = textWindow(pageText, 0, maxChars - header.length);
          sections.push(header + part.text);
          if (part.next !== undefined) nextAt = (pageNum === reqStart ? startAt : 0) + part.next;
          lastPageIncluded = pageNum;
          if (uncertain !== undefined) ocrPages.push({ page: pageNum, uncertain });
        }
        truncated = true;
        break;
      }

      sections.push(section);
      if (uncertain !== undefined) ocrPages.push({ page: pageNum, uncertain });
      usedChars += separator.length + section.length;
      lastPageIncluded = pageNum;
    }

    return {
      ok: true,
      pageCount,
      startPage: reqStart,
      endPage: Math.max(reqStart, lastPageIncluded),
      text: hasAnyText ? sections.join("\n\n") : "",
      truncated,
      ...(nextAt !== undefined ? { nextAt } : {}),
      noText: !hasAnyText,
      scanned: ocrPages.length > 0,
      ...(ocrPages.length ? { ocrPages } : {}),
    };
  }).catch(classifyPdfError);
}
