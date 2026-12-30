import { bool, int, opt } from "@earendil-works/pi-schema";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { isPermissionRefusal } from "../broker/protocol.ts";
import type { ToolContext } from "../core/tools.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { DEFAULT_READ_CHARS } from "../core/read-budget.ts";
import { DocumentTimeout, runDocumentWorker } from "./client.ts";
import { textWindow } from "./text-window.mjs";
import { extractPdfText, hasPdfMagic, isPdfAttachment, pdfNextPosition, textContinuationHint, type PdfExtractOptions, type PdfExtractionResult } from "./pdf.ts";

interface FileInfo { name: string; mime?: string; bytes?: number }
interface PageRange { startPage?: number; endPage?: number; startAt?: number; maxChars?: number }
interface OcrFallback {
  read: NonNullable<ToolContext["onlineOcr"]>;
  requested: boolean;
  current?: () => boolean;
}

export const onlineOcrParameter = opt(bool({
  description: "Omit for offline OCR with automatic review if uncertain. Set true for missing details or a requested visual check. Requires one-time approval per image or scanned page. False keeps OCR offline.",
}));

export const startAtParameter = opt(int({
  description: "Position to continue from inside a long page or file. Copy the start_at a previous read gave.",
}));

export function ocrFallback(ctx: ToolContext, requested?: unknown, current?: () => boolean): OcrFallback | undefined {
  if (!ctx.onlineOcr || ctx.scheduled || requested === false) return;
  return { read: ctx.onlineOcr, requested: requested === true, current };
}

// A high confidence score covers only detected words. Entire columns or large
// numbers can be absent even if every word that survived was read correctly.
const retryHint = "[Offline OCR may omit details. A one-time visual check is available with online_ocr=true.]";
/** A reason written for the person. Every other error may carry private or transport details, so it stays hidden. */
export class ReadFailure extends Error {}

export async function readPdfDocument(name: string, bytes: Buffer, opts: PdfExtractOptions, signal?: AbortSignal,
  fallback?: OcrFallback): Promise<PdfExtractionResult & { ocrNotice?: string }> {
  const result = await extractPdfText(bytes, { ...opts, ocr: true }, signal);
  if (!result.ok || !result.ocrPages?.length || !fallback) return result;
  const supplements: string[] = [];
  let recovered = false;
  const offlinePages: number[] = [];
  for (const { page, uncertain } of result.ocrPages) {
    if (!uncertain && !fallback.requested) {
      offlinePages.push(page);
      continue;
    }
    const online = await fallback.read({ name, bytes, page, current: fallback.current }, signal);
    if ("text" in online) {
      recovered = true;
      supplements.push(`[Online OCR, page ${page}]\n${online.text}`);
    } else {
      supplements.push(`[Page ${page}] ${online.notice}`);
      if (!online.duplicate) break;
    }
  }
  if (result.noText && !recovered) return { ...result, ocrNotice: supplements.join("\n") };
  if (offlinePages.length) supplements.push(`[Pages ${offlinePages.join(", ")}] ${retryHint}`);
  const text = [...supplements, result.text].filter(Boolean).join("\n\n");
  const cap = opts.maxChars ?? 60_000;
  const clipped = `\n[Partial offline text. Read pages ${result.startPage}–${result.endPage} with online_ocr=false for the full offline result.]`;
  return { ...result, text: text.length > cap ? text.slice(0, Math.max(0, cap - clipped.length)) + clipped : text, noText: false };
}

const officeTypes = new Map([
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
]);

// For copies the filename, declared type and actual contents must agree.
const copyTypes = new Map<string, string>([
  ...officeTypes,
  ["application/pdf", "pdf"], ["application/x-pdf", "pdf"],
  ["image/jpeg", "jpeg"], ["image/jpg", "jpeg"], ["image/png", "png"],
  ["text/plain", "txt"], ["text/csv", "csv"], ["application/csv", "csv"],
  ["text/tab-separated-values", "tsv"], ["text/tsv", "tsv"],
]);

export function matchesAttachmentType(ext: string, mime: string) {
  const type = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "application/octet-stream") return true;
  if (type === "text/plain" && (ext === "csv" || ext === "tsv")) return true;
  return copyTypes.get(type) === (ext === "jpg" ? "jpeg" : ext);
}

let validating = 0;

/** Only the offline worker parses attachments. It returns a verdict, never the document contents. */
export async function validateAttachmentCopy(bytes: Buffer, format: string): Promise<void> {
  if (validating >= 4) throw new Error("Too many files are being checked at once. Try again in a moment.");
  const failure = `The ${format.toUpperCase()} file could not be verified for saving.`;
  validating++;
  try {
    await runDocumentWorker<void>({
      payload: { op: "validate-attachment", format, base64: bytes.toString("base64") },
      timeoutMs: 25_000,
      maxOutputBytes: 1024,
      messages: { cancelled: failure, timedOut: failure, overflow: failure, invalidData: failure, startFailed: failure, stoppedEarly: failure },
      parseResponse: msg => msg.ok === true && msg.passive === true
        ? { ok: true, value: undefined }
        : { ok: false, error: typeof msg.error === "string" ? msg.error : failure },
    });
  } finally {
    validating--;
  }
}

/** The same files whose text the window sends along with a message. */
const TEXT_FILE = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|ts|tsx|jsx|py|rb|go|rs|java|sql|log|ini|toml)$/i;

export function attachmentFormat({ name, mime }: FileInfo) {
  const type = mime?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (isPdfAttachment(name, mime)) return "pdf";
  if (/\.(png|jpe?g)$/i.test(name) || /^image\/(png|jpeg)$/.test(type)) return "image";
  if (TEXT_FILE.test(name) || /^text\/(plain|markdown|csv|tab-separated-values)$/.test(type)) return "text";
  return /\.(docx|xlsx|pptx)$/i.exec(name)?.[1]?.toLowerCase() ?? officeTypes.get(type);
}

/** A PDF by its name, type or contents. A text file may mention the marker, so its contents don't count. */
export function isPdfFile(info: FileInfo, bytes: Buffer): boolean {
  const format = attachmentFormat(info);
  return format === "pdf" || (format !== "text" && hasPdfMagic(bytes));
}

/** A text file arrives inline up to a limit. The copy stored in the chat holds the rest. */
export function inlineTextHint(file: { id: string; text?: string; pagesLabel?: string }, limit: number): string {
  return !file.pagesLabel && file.text?.length === limit && /^art_[a-f0-9]{16}$/.test(file.id)
    ? textContinuationHint(limit, { tool: "read_chat_file", fileId: file.id }) : "";
}

const readOn = (shown: string, position: string) => `\n\n[${shown} To read on, read this file again with ${position}.]`;
const more = (next: number | undefined) => next === undefined ? "" : readOn("There is more text.", "start_at=" + next);

export async function attachmentText(info: FileInfo, bytes: Buffer, range: PageRange, signal?: AbortSignal, fallback?: OcrFallback) {
  const { startAt = 0, maxChars = DEFAULT_READ_CHARS } = range;
  const format = attachmentFormat(info);
  if (!bytes.length || bytes.length > MAX_EMAIL_ATTACHMENT_BYTES) throw new Error("Empty or oversized file.");
  if (isPdfFile(info, bytes)) {
    const res = await readPdfDocument(info.name, bytes, { ...range, maxChars }, signal, fallback);
    if (res.ocrNotice) throw new ReadFailure(res.ocrNotice);
    if (!res.ok || res.noText || res.startPage > res.pageCount) throw new Error("No readable PDF text.");
    const next = pdfNextPosition(res);
    return res.text + (next ? readOn(`Pages ${res.startPage}–${res.endPage} of ${res.pageCount}.`, next) : "");
  }
  if (format === "text") {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0") || !text.trim()) throw new Error("Invalid text.");
    const part = textWindow(text, startAt, maxChars);
    return (part.text || "(nothing more in this file)") + more(part.next);
  }
  if (!format) throw new Error("Unsupported attachment type.");
  const failure = "The offline document reader could not read this file.";
  const result = await runDocumentWorker<{ text: string; uncertain: boolean }>({
    payload: { op: "read-file", format, base64: bytes.toString("base64"), startAt, maxChars },
    timeoutMs: 25_000, maxOutputBytes: 2 * 1024 * 1024, signal,
    messages: { cancelled: failure, timedOut: "This file took too long to read offline. The file itself may be fine.", overflow: failure,
      invalidData: failure, startFailed: failure, stoppedEarly: failure },
    parseResponse: msg => msg.ok === true && typeof msg.text === "string" && msg.text.length <= Math.max(maxChars, 500) &&
        (msg.text.trim() || (format === "image" && msg.uncertain === true))
      ? { ok: true, value: { text: msg.text + more(typeof msg.next === "number" ? msg.next : undefined), uncertain: msg.uncertain === true } }
      : { ok: false, error: failure },
  }).catch((error: unknown) => {
    if (!(error instanceof DocumentTimeout)) throw error;
    // Too slow is not unreadable. The visual check decodes the image itself, in the same confined worker.
    if (format === "image" && fallback) return { text: "", uncertain: true };
    throw new ReadFailure(error.message);
  });
  if (format === "image" && fallback) {
    if (!result.uncertain && !fallback.requested) return retryHint + "\n" + result.text;
    const online = await fallback.read({ name: info.name, bytes, current: fallback.current }, signal);
    if ("text" in online) return "[Online OCR]\n" + online.text + (result.text ? "\n\n" + result.text : "");
    if (!result.text) throw new ReadFailure(online.notice);
    return online.notice + "\n" + result.text;
  }
  if (!result.text) throw new Error(failure);
  return result.text;
}

/** Keep raw attachments out of the Files library. Fetch sequentially so a batch cannot
 * allocate ten workers or ten full attachments at once. Only a ReadFailure explains itself. */
export async function readTemporaryFiles<T extends FileInfo>(files: T[], fetchFile: (file: T) => Promise<Buffer>,
  range: PageRange, signal?: AbortSignal, citationKey?: (file: T) => string, fallback?: OcrFallback) {
  const results: string[] = [];
  const citationKeys = files.map(() => "");
  let completed = 0;
  if (range.startAt && files.length > 1) throw new Error("Continue one file at a time when using start_at.");
  let room = range.maxChars ?? DEFAULT_READ_CHARS;
  for (const [index, file] of files.entries()) {
    signal?.throwIfAborted();
    if (!attachmentFormat(file) || (file.bytes ?? 0) > MAX_EMAIL_ATTACHMENT_BYTES) {
      results.push(file.name + ": Unsupported format or over 20 MiB. Skipped.");
      continue;
    }
    let bytes: Buffer | undefined;
    try {
      bytes = await fetchFile(file);
      signal?.throwIfAborted();
      // Space a short file leaves unused goes to the files after it.
      const maxChars = Math.max(500, Math.floor(room / (files.length - index)));
      const text = await attachmentText(file, bytes, { ...range, maxChars }, signal, fallback);
      room = Math.max(0, room - text.length);
      if (citationKey) citationKeys[index] = citationKey(file);
      results.push(file.name + "\n" + text);
      completed++;
    } catch (error) {
      signal?.throwIfAborted();
      // Whoever took the access back is not asked again for each of the other files.
      if (isPermissionRefusal(error)) throw error;
      results.push(file.name + (error instanceof ReadFailure ? ": " + error.message
        : bytes ? ": Could not extract text offline. Check the file in the original app."
        : ": Download could not be verified. Check the original app."));
    } finally { bytes?.fill(0); }
  }
  signal?.throwIfAborted();
  return {
    isError: completed === 0,
    paged: true,
    ...(citationKey ? { citationKeys } : {}),
    summary: `Read ${completed} of ${files.length} files`,
    text: wrapUntrusted("attachment", results.join("\n\n"), "files from a connected account") +
      (completed < files.length ? "\nSome files were skipped or could not be read. Report the missing files. Do not install packages or try web downloads." : ""),
  };
}
