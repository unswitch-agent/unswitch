import { arr, bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import { OFFICE_MIME, officeName } from "../../shared/office.ts";
import type { ToolContext, ToolOutcome, ToolSpec } from "../core/tools.ts";
import { runDocumentWorker } from "../documents/client.ts";
import { hasPdfMagic, MAX_PDF_EXTRACT_BYTES } from "../documents/pdf.ts";
import { passivePdfCopy } from "../files/binary-inspectors.mjs";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { chatFile, readChatFile, storeChatFile } from "../store/chat-files.ts";
import { emit, save, user } from "../store/db.ts";

interface PdfSource {
  bytes: Buffer;
  title: string;
  connector?: boolean;
}

type FolderReader = (path: unknown, ctx: ToolContext, signal?: AbortSignal) => Promise<PdfSource>;

function attachedPdf(id: unknown, ctx: ToolContext): PdfSource {
  const file = chatFile(ctx.userId, ctx.chatId, id);
  return { title: file.title, bytes: readChatFile(file.id), connector: file.file?.source === "connector" };
}

type FormResult = { bytes: Buffer; viewerDependent: boolean } | { inspection: string; preview?: string };

async function processForm(source: PdfSource, op: "inspect-pdf-form" | "fill-pdf-form", options: object, signal?: AbortSignal) {
  const { bytes } = source;
  if (!hasPdfMagic(bytes)) throw new Error("Choose a valid PDF form.");
  if (bytes.length > MAX_PDF_EXTRACT_BYTES) throw new Error("PDF forms must be at most 20 MiB.");
  if (Buffer.byteLength(JSON.stringify(options)) > 512 * 1024) throw new Error("Too many form entries.");
  const invalidData = "The completed PDF form could not be verified.";
  return runDocumentWorker<FormResult>({
    payload: { op, ...options, base64: bytes.toString("base64") },
    timeoutMs: 25_000,
    maxOutputBytes: op === "fill-pdf-form" ? 28 * 1024 * 1024 : 5 * 1024 * 1024,
    signal,
    messages: {
      cancelled: "PDF form processing cancelled.",
      timedOut: "PDF form processing timed out.",
      overflow: "The PDF form result is too large.",
      invalidData,
      startFailed: "The PDF form worker could not start.",
      stoppedEarly: "The PDF form worker stopped early.",
    },
    parseResponse: msg => {
      if (msg.ok !== true) return { ok: false, error: typeof msg.error === "string" ? msg.error : invalidData };
      if (op === "inspect-pdf-form" && typeof msg.inspection === "string") {
        return { ok: true, value: { inspection: msg.inspection, preview: typeof msg.preview === "string" ? msg.preview : undefined } };
      }
      if (op === "fill-pdf-form" && typeof msg.base64 === "string") {
        const copy = Buffer.from(msg.base64, "base64");
        if (msg.sanitized === true) {
          if (copy.length > 0 && copy.length <= MAX_PDF_EXTRACT_BYTES &&
              /^%PDF-(?:1\.[0-7]|2\.0)\s/.test(copy.subarray(0, 10).toString("latin1")) &&
              /%%EOF[\t\r\n\f ]*$/.test(copy.subarray(-1024).toString("latin1")) &&
              !copy.includes("/ByteRange") &&
              passivePdfCopy(copy, false)) {
            return { ok: true, value: { bytes: copy, viewerDependent: msg.viewerDependent === true } };
          }
          return { ok: false, error: invalidData };
        }
        // PDF.js incremental saves must retain every byte of the original.
        if (copy.length <= MAX_PDF_EXTRACT_BYTES && copy.subarray(0, bytes.length).equals(bytes)) {
          return { ok: true, value: { bytes: copy, viewerDependent: msg.viewerDependent === true } };
        }
      }
      return { ok: false, error: invalidData };
    },
  });
}

export function pdfFormTools(readFolder?: FolderReader): ToolSpec[] {
  const input: Record<string, ReturnType<typeof str>> = readFolder
    ? { path: str({ description: "Absolute PDF path in a shared folder." }) }
    : { file_id: str({ description: "PDF file_id (art_...) in this chat." }) };
  const prefix = readFolder ? "files_" : "";
  const common = {
    readsPrivateData: true,
    readsUntrustedExternal: true,
    ...(readFolder
      ? { app: "local-files" as const, live: true, scheduledScopes: () => ["documents"] }
      : { scheduledConnector: "documents", sources: () => ["attachment"] }),
  };
  const read = (a: Record<string, unknown>, ctx: ToolContext, signal?: AbortSignal) =>
    readFolder ? readFolder(a.path, ctx, signal) : attachedPdf(a.file_id, ctx);
  return [
    {
      ...common,
      name: prefix + "inspect_pdf_form",
      label: "Inspect PDF form",
      description: "Inspect one page of an existing PDF before filling. Lists field names, types, values, options and label positions. Request a preview for printed blanks and to check the finished copy.",
      parameters: obj({
        ...input,
        page: opt(int({ description: "Page number, starting at 1 (default 1)." })),
        preview: opt(bool({ description: "Include an image of the displayed page." })),
      }),
      running: () => "Checking PDF form fields",
      run: async (a, ctx, signal): Promise<ToolOutcome> => {
        const source = await read(a, ctx, signal);
        const result = await processForm(source, "inspect-pdf-form", { page: a.page, preview: a.preview }, signal);
        if (!("inspection" in result)) throw new Error("PDF inspection failed.");
        return {
          summary: "Checked PDF form",
          text: wrapUntrusted("pdf-form", result.inspection, "a PDF form"),
          images: result.preview ? [{ data: result.preview, mimeType: "image/png" }] : undefined,
        };
      },
    },
    {
      ...common,
      name: prefix + "fill_pdf_form",
      label: "Fill PDF form",
      description: `Fill an existing PDF after ${prefix}inspect_pdf_form. Return a downloadable copy preserving all original pages. Prefer fields. Use placements only for measured printed blanks. Earlier values remain in the file. Never use for redaction or signing.`,
      parameters: obj({
        ...input,
        fields: opt(arr(obj({
          name: str({ description: "Exact field name from inspection. Use each once." }),
          value: str({ description: "Text, choice or radio export value, or checkbox export value / Off." }),
        }))),
        placements: opt(arr(obj({
          page: int({ description: "1-based page number." }),
          x: num({ description: "Left of text, in displayed PDF points from the left." }),
          y: num({ description: "Top of text, in displayed PDF points from the top." }),
          text: str({ description: "One line of text." }),
          font_size: opt(num({ description: "Font size in points (default 11)." })),
        }))),
      }),
      running: () => "Filling a copy of the PDF",
      run: async (a, ctx, signal) => {
        const source = await read(a, ctx, signal);
        const result = await processForm(source, "fill-pdf-form", { fields: a.fields, placements: a.placements }, signal);
        signal?.throwIfAborted();
        if (!("bytes" in result)) throw new Error("PDF filling failed.");
        const stem = Array.from(source.title.replace(/\.pdf$/i, "")).slice(0, 165).join("");
        const filename = officeName(stem + "-filled", "pdf");
        // A downloaded attachment must remain subject to the original forwarding restriction.
        const copy = storeChatFile(user(ctx.userId), ctx.chatId, filename, OFFICE_MIME.pdf, result.bytes, source.connector ? "connector" : "generated");
        copy.file!.pdfForm = true;
        save();
        emit(ctx.userId, { type: "artifact", artifact: copy });
        return {
          artifactId: copy.id,
          summary: result.viewerDependent ? "Check filled text in your PDF viewer" : "Filled PDF ready",
          text: `Filled a copy in this chat. Downloadable PDF file_id: ${copy.id}. The original is unchanged. Check placements with inspect_pdf_form and preview=true. Only if requested, save with files_save_artifact at a new path.` +
            (result.viewerDependent ? " Some text depends on the PDF viewer. Tell the user to check it before printing or sending." : ""),
        };
      },
    },
  ];
}
