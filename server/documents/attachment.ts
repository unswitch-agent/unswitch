import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { runDocumentWorker } from "./client.ts";
import { extractPdfText, hasPdfMagic, isPdfAttachment } from "./pdf.ts";

interface FileInfo { name: string; mime?: string; bytes?: number }
interface PageRange { startPage?: number; endPage?: number }
const officeTypes = new Map([
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
]);

export function attachmentFormat({ name, mime }: FileInfo) {
  const type = mime?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (isPdfAttachment(name, mime)) return "pdf";
  if (/\.(png|jpe?g)$/i.test(name) || /^image\/(png|jpeg)$/.test(type)) return "image";
  if (/\.(txt|md|csv|tsv|json|log)$/i.test(name) || /^text\/(plain|markdown|csv|tab-separated-values)$/.test(type)) return "text";
  return /\.(docx|xlsx|pptx)$/i.exec(name)?.[1]?.toLowerCase() ?? officeTypes.get(type);
}

export async function attachmentText(info: FileInfo, bytes: Buffer, range: PageRange, signal?: AbortSignal) {
  const format = attachmentFormat(info);
  if (!bytes.length || bytes.length > MAX_EMAIL_ATTACHMENT_BYTES) throw new Error("Empty or oversized file.");
  if (format === "pdf" || hasPdfMagic(bytes)) {
    const res = await extractPdfText(bytes, { ...range, ocr: true, maxChars: 180_000 }, signal);
    if (!res.ok || res.noText || res.startPage > res.pageCount) throw new Error("No readable PDF text.");
    const hint = res.truncated ? `\n[Partial PDF text, pages ${res.startPage}–${res.endPage} of ${res.pageCount}.]` : "";
    return res.text + hint;
  }
  if (format === "text") {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0") || !text.trim()) throw new Error("Invalid text.");
    return text;
  }
  if (!format) throw new Error("Unsupported attachment type.");
  const failure = "The offline document reader could not read this file.";
  return runDocumentWorker<string>({
    payload: { op: "read-file", format, base64: bytes.toString("base64") },
    timeoutMs: 25_000, maxOutputBytes: 2 * 1024 * 1024, signal,
    messages: { cancelled: failure, timedOut: failure, overflow: failure, invalidData: failure, startFailed: failure, stoppedEarly: failure },
    parseResponse: msg => msg.ok === true && typeof msg.text === "string" && msg.text.trim() && msg.text.length <= 180_000
      ? { ok: true, value: msg.text + (msg.truncated ? "\n[Partial document text.]" : "") }
      : { ok: false, error: failure },
  });
}

/** Keep raw attachments out of the Files library. Fetch sequentially so a batch cannot
 * allocate ten workers or ten full attachments at once. Never surface transport errors. */
export async function readTemporaryFiles<T extends FileInfo>(files: T[], fetchFile: (file: T) => Promise<Buffer>,
  range: PageRange, signal?: AbortSignal, citationKey?: (file: T) => string) {
  const results: string[] = [];
  const citationKeys = files.map(() => "");
  let completed = 0;
  const cap = Math.floor(180_000 / files.length);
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
      const text = await attachmentText(file, bytes, range, signal);
      if (citationKey) citationKeys[index] = citationKey(file);
      results.push(file.name + "\n" + (text.length > cap ? text.slice(0, cap) + "\n[Partial text.]" : text));
      completed++;
    } catch {
      signal?.throwIfAborted();
      results.push(file.name + (bytes ? ": Could not extract text offline. Check the file in the original app."
        : ": Download could not be verified. Check the original app."));
    } finally { bytes?.fill(0); }
  }
  signal?.throwIfAborted();
  return {
    isError: completed === 0,
    ...(citationKey ? { citationKeys } : {}),
    summary: `Read ${completed} of ${files.length} files`,
    text: wrapUntrusted("attachment", results.join("\n\n"), "files from a connected account") +
      (completed < files.length ? "\nSome files were skipped or could not be read. Report the missing files. Do not install packages or try web downloads." : ""),
  };
}
