// Host-side PDF text extraction facade over the offline OS-confined document-worker.
// Never parses untrusted PDF bytes in the main Node process.

import { DocumentTimeout, runDocumentWorker } from "./client.ts";

export const MAX_PDF_EXTRACT_BYTES = 20 * 1024 * 1024;
const MAX_OUTPUT_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_OCR_JPEG_BYTES = 4 * 1024 * 1024;
const MAX_PDF_PREVIEW_PNG_BYTES = 3 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXTRACT_TIMEOUT_MS = 25_000;

let active = 0;

export type PdfExtractErrorCode = "password-protected" | "invalid-pdf" | "too-large" | "extract-failed";
type PdfPreviewErrorCode = "password-protected" | "invalid-pdf" | "too-large" | "page-out-of-range" | "render-failed";

type PdfPreviewResult =
  | {
      ok: true;
      page: number;
      pageCount: number;
      width: number;
      height: number;
      png: Buffer;
    }
  | {
      ok: false;
      code: PdfPreviewErrorCode;
      error: string;
      pageCount?: number;
    };

export type PdfExtractionResult =
  | {
      ok: true;
      pageCount: number;
      startPage: number;
      endPage: number;
      text: string;
      truncated: boolean;
      /** Set when `endPage` was too long for one read. It continues from this position. */
      nextAt?: number;
      scanned?: boolean;
      ocrPages?: { page: number; uncertain: boolean }[];
      noText: boolean;
    }
  | {
      ok: false;
      code: PdfExtractErrorCode;
      error: string;
    };

export interface PdfExtractOptions {
  startPage?: number;
  endPage?: number;
  startAt?: number;
  maxChars?: number;
  /** "skip" only lists the scanned pages, for when reading them offline takes too long. */
  ocr?: boolean | "skip";
}

/** True when a file name or MIME type identifies a PDF document. */
export function isPdfAttachment(name: string, mime?: string): boolean {
  const cleanMime = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return cleanMime === "application/pdf" || cleanMime === "application/x-pdf" || /\.pdf$/i.test(name.trim());
}

/** True when raw bytes carry the `%PDF-` magic header within the first 1024 bytes. */
export function hasPdfMagic(bytes: Buffer): boolean {
  return bytes.length >= 5 && bytes.subarray(0, Math.min(bytes.length, 1024)).includes("%PDF-");
}

/** Prepare one metadata-free JPEG inside the confined worker. A PDF requires an explicit page. */
export async function prepareOcrImage(bytes: Buffer, page?: number, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const failure = "Could not prepare this image for OCR.";
  if (!bytes.length || bytes.length > MAX_PDF_EXTRACT_BYTES || active >= 4) throw new Error(failure);
  if (page !== undefined) {
    if (!Number.isSafeInteger(page) || page < 1 || !hasPdfMagic(bytes)) throw new Error(failure);
  } else if (bytes.subarray(0, 3).toString("hex") !== "ffd8ff" && bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    throw new Error(failure);
  }

  active++;
  try {
    return await runDocumentWorker<string>({
      payload: { op: "ocr-image", base64: bytes.toString("base64"), page },
      timeoutMs: EXTRACT_TIMEOUT_MS,
      maxOutputBytes: Math.ceil(MAX_OCR_JPEG_BYTES / 3) * 4 + 256,
      signal,
      messages: { cancelled: failure, timedOut: failure, overflow: failure, invalidData: failure, startFailed: failure, stoppedEarly: failure },
      parseResponse: msg => {
        if (msg.ok === true && typeof msg.base64 === "string") {
          const jpeg = Buffer.from(msg.base64, "base64");
          if (jpeg.length <= MAX_OCR_JPEG_BYTES && jpeg.subarray(0, 3).toString("hex") === "ffd8ff" &&
              jpeg.subarray(-2).toString("hex") === "ffd9" && jpeg.toString("base64") === msg.base64) {
            return { ok: true, value: msg.base64 };
          }
        }
        return { ok: false, error: failure };
      },
    });
  } finally {
    active--;
  }
}

/**
 * Extracts text from raw PDF bytes inside a short-lived, offline OS-confined broker
 * `document-worker` child process (zero network, zero filesystem writes, bounded heap).
 */
export async function extractPdfText(
  bytes: Buffer,
  opts: PdfExtractOptions = {},
  signal?: AbortSignal,
): Promise<PdfExtractionResult> {
  signal?.throwIfAborted();
  if (bytes.length === 0) {
    return { ok: false, code: "invalid-pdf", error: "The PDF file is empty." };
  }
  if (bytes.length > MAX_PDF_EXTRACT_BYTES) {
    return { ok: false, code: "too-large", error: "This PDF exceeds the 20 MB text-extraction limit." };
  }
  if (!hasPdfMagic(bytes)) {
    return { ok: false, code: "invalid-pdf", error: "This file does not appear to be a valid PDF document." };
  }
  if (active >= 4) {
    return { ok: false, code: "extract-failed", error: "Too many PDF files are being read at once. Try again in a moment." };
  }

  active++;
  try {
    return await runDocumentWorker<PdfExtractionResult>({
      payload: {
        op: "extract-pdf",
        ocr: opts.ocr ?? false,
        base64: bytes.toString("base64"),
        ...(opts.startPage !== undefined ? { startPage: opts.startPage } : {}),
        ...(opts.endPage !== undefined ? { endPage: opts.endPage } : {}),
        ...(opts.startAt !== undefined ? { startAt: opts.startAt } : {}),
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      },
      timeoutMs: EXTRACT_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_FRAME_BYTES,
      signal,
      messages: {
        cancelled: "PDF reading cancelled.",
        timedOut: "Reading this PDF timed out.",
        overflow: "Extracted PDF text exceeded the output limit.",
        invalidData: "The PDF reader returned invalid data.",
        startFailed: "The PDF reader could not start.",
        stoppedEarly: "The PDF reader stopped early.",
      },
      parseResponse: (msg) => {
        const typed = msg as {
          ok?: boolean;
          result?: PdfExtractionResult;
          code?: PdfExtractErrorCode;
          error?: string;
        };
        if (typed.ok && typed.result && typeof typed.result === "object") {
          return { ok: true, value: typed.result };
        }
        return {
          ok: true,
          value: {
            ok: false,
            code: typed.code ?? "extract-failed",
            error: typed.error || "Could not extract text from this PDF file.",
          },
        };
      },
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (!(err instanceof DocumentTimeout) || opts.ocr !== true) {
      return {
        ok: false,
        code: "extract-failed",
        error: err instanceof Error ? err.message : "Could not extract text from this PDF file.",
      };
    }
  } finally {
    active--;
  }
  // Scanned pages took too long. Keep the pages with text, and leave the others for a visual check.
  return extractPdfText(bytes, { ...opts, ocr: "skip" }, signal);
}

/** Renders one PDF page to a passive PNG image inside the offline OS-confined document-worker. */
export async function renderPdfPreview(
  bytes: Buffer,
  page = 1,
  signal?: AbortSignal,
): Promise<PdfPreviewResult> {
  signal?.throwIfAborted();
  if (bytes.length === 0) {
    return { ok: false, code: "invalid-pdf", error: "The PDF file is empty." };
  }
  if (bytes.length > MAX_PDF_EXTRACT_BYTES) {
    return { ok: false, code: "too-large", error: "This PDF exceeds the 20 MB preview limit." };
  }
  if (!hasPdfMagic(bytes)) {
    return { ok: false, code: "invalid-pdf", error: "This file does not appear to be a valid PDF document." };
  }
  if (!Number.isSafeInteger(page) || page < 1) {
    return { ok: false, code: "page-out-of-range", error: "Choose a page in the PDF." };
  }
  if (active >= 4) {
    return { ok: false, code: "render-failed", error: "Too many PDF files are being rendered at once. Try again in a moment." };
  }

  active++;
  try {
    return await runDocumentWorker<PdfPreviewResult>({
      payload: { op: "render-pdf-preview", base64: bytes.toString("base64"), page },
      timeoutMs: EXTRACT_TIMEOUT_MS,
      maxOutputBytes: Math.ceil(MAX_PDF_PREVIEW_PNG_BYTES / 3) * 4 + 4096,
      signal,
      messages: {
        cancelled: "PDF preview cancelled.",
        timedOut: "Rendering this PDF timed out.",
        overflow: "The PDF preview image is too large.",
        invalidData: "The PDF preview worker returned invalid data.",
        startFailed: "The PDF preview worker could not start.",
        stoppedEarly: "The PDF preview worker stopped early.",
      },
      parseResponse: (msg) => {
        const raw = msg as {
          ok?: unknown;
          code?: unknown;
          error?: unknown;
          result?: Record<string, unknown>;
        };
        if (raw.ok === true && raw.result && typeof raw.result === "object") {
          const r = raw.result;
          if (
            r.ok === true &&
            typeof r.base64 === "string" &&
            typeof r.page === "number" && Number.isSafeInteger(r.page) && r.page >= 1 &&
            typeof r.pageCount === "number" && Number.isSafeInteger(r.pageCount) && r.pageCount >= 1 &&
            typeof r.width === "number" && Number.isSafeInteger(r.width) && r.width >= 1 &&
            typeof r.height === "number" && Number.isSafeInteger(r.height) && r.height >= 1
          ) {
            const png = Buffer.from(r.base64, "base64");
            if (png.length > 0 && png.length <= MAX_PDF_PREVIEW_PNG_BYTES && png.subarray(0, 8).equals(PNG_MAGIC)) {
              return {
                ok: true,
                value: { ok: true, page: r.page, pageCount: r.pageCount, width: r.width, height: r.height, png },
              };
            }
            return { ok: false, error: "The PDF preview worker returned invalid data." };
          }
          if (r.ok === false) {
            const allowedCodes = new Set<PdfPreviewErrorCode>(["password-protected", "invalid-pdf", "too-large", "page-out-of-range", "render-failed"]);
            const code = typeof r.code === "string" && allowedCodes.has(r.code as PdfPreviewErrorCode)
              ? (r.code as PdfPreviewErrorCode)
              : "render-failed";
            const error = typeof r.error === "string" && r.error.trim() ? r.error : "Could not render this PDF page.";
            const pageCount = typeof r.pageCount === "number" && Number.isSafeInteger(r.pageCount) && r.pageCount >= 0
              ? r.pageCount
              : undefined;
            return { ok: true, value: { ok: false, code, error, ...(pageCount !== undefined ? { pageCount } : {}) } };
          }
          return { ok: false, error: "The PDF preview worker returned invalid data." };
        }
        const allowedCodes = new Set<PdfPreviewErrorCode>(["password-protected", "invalid-pdf", "too-large", "page-out-of-range", "render-failed"]);
        const code = typeof raw.code === "string" && allowedCodes.has(raw.code as PdfPreviewErrorCode)
          ? (raw.code as PdfPreviewErrorCode)
          : "render-failed";
        const error = typeof raw.error === "string" && raw.error.trim() ? raw.error : "Could not render this PDF page.";
        return { ok: true, value: { ok: false, code, error } };
      },
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      ok: false,
      code: "render-failed",
      error: err instanceof Error ? err.message : "Could not render this PDF page.",
    };
  } finally {
    active--;
  }
}

type ReadAgain = { tool: "read_chat_file" | "search_saved_files"; fileId: string } | { tool: "files_read" | "icloud_drive_read"; path: string };

function readAgain(opts: ReadAgain): string {
  return `Call ${opts.tool} with ${"fileId" in opts ? `file_id="${opts.fileId}"` : `path="${opts.path}"`} and `;
}

/** Where the next read of this PDF starts, or nothing when the last page was reached. */
export function pdfNextPosition(res: Extract<PdfExtractionResult, { ok: true }>): string | undefined {
  if (res.nextAt !== undefined) return `start_page=${res.endPage} start_at=${res.nextAt}`;
  return res.truncated && res.endPage < res.pageCount ? `start_page=${res.endPage + 1}` : undefined;
}

/** Formats a pagination hint when extracted PDF text was truncated before the final page. */
export function pdfPaginationHint(res: Extract<PdfExtractionResult, { ok: true }>, opts: ReadAgain): string {
  const next = pdfNextPosition(res);
  return next ? `\n\n[Showing pages ${res.startPage}–${res.endPage} of ${res.pageCount}. ${readAgain(opts)}${next} to read more.]` : "";
}

/** The same hint for text, which has no pages. */
export function textContinuationHint(next: number | undefined, opts: ReadAgain): string {
  return next === undefined ? "" : `\n\n[There is more text. ${readAgain(opts)}start_at=${next} to read on.]`;
}
