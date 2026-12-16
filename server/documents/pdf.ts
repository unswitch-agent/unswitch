// Host-side PDF text extraction facade over the offline OS-confined document-worker.
// Never parses untrusted PDF bytes in the main Node process.

import { runDocumentWorker } from "./client.ts";

export const MAX_PDF_EXTRACT_BYTES = 20 * 1024 * 1024;
const MAX_OUTPUT_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_OCR_JPEG_BYTES = 4 * 1024 * 1024;
const EXTRACT_TIMEOUT_MS = 25_000;

let active = 0;

export type PdfExtractErrorCode = "password-protected" | "invalid-pdf" | "too-large" | "extract-failed";

export type PdfExtractionResult =
  | {
      ok: true;
      pageCount: number;
      startPage: number;
      endPage: number;
      text: string;
      truncated: boolean;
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
  maxChars?: number;
  ocr?: boolean;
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
        ocr: opts.ocr === true,
        base64: bytes.toString("base64"),
        ...(opts.startPage !== undefined ? { startPage: opts.startPage } : {}),
        ...(opts.endPage !== undefined ? { endPage: opts.endPage } : {}),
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
    return {
      ok: false,
      code: "extract-failed",
      error: err instanceof Error ? err.message : "Could not extract text from this PDF file.",
    };
  } finally {
    active--;
  }
}

/** Formats a pagination hint when extracted PDF text was truncated before the final page. */
export function pdfPaginationHint(
  res: Extract<PdfExtractionResult, { ok: true }>,
  opts: { tool: "read_chat_file"; fileId: string } | { tool: "files_read" | "icloud_drive_read"; path: string },
): string {
  if (!res.truncated) return "";
  const nextPage = Math.min(res.pageCount, res.endPage + 1);
  if (opts.tool === "read_chat_file") {
    return `\n\n[Showing pages ${res.startPage}–${res.endPage} of ${res.pageCount}. Call read_chat_file with file_id="${opts.fileId}" and start_page=${nextPage} to read more.]`;
  }
  return `\n\n[Showing pages ${res.startPage}–${res.endPage} of ${res.pageCount}. Call ${opts.tool} with path="${opts.path}" and start_page=${nextPage} to read more.]`;
}
