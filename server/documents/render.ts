import { brandCopy } from "../../shared/brand.ts";
import type { OfficeFormat, OfficeSource } from "../../shared/office.ts";
import { MAX_STANDARD_BODY_BYTES } from "../security/http-gateway.ts";
import { runDocumentWorker } from "./client.ts";

const MAX_OUTPUT_FRAME_BYTES = 24 * 1024 * 1024;
let active = 0;

/** Each export runs in a short-lived, offline OS-confined broker child process with bounded heap & lifetime. */
export async function renderOffice(source: OfficeSource, format: OfficeFormat, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  if (active >= 2) throw new Error("Two files are being prepared. Try again when one finishes.");
  const { kind, title, markdown, columns, rows, formulas, formats, slides, presentation } = source;
  const input = { kind, title, markdown, columns, rows, formulas, formats, slides, presentation };
  const payload = { source: input, format, author: brandCopy().name };
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_STANDARD_BODY_BYTES) throw new Error("Document content exceeds the 2 MiB limit.");

  active++;
  try {
    return await runDocumentWorker<Buffer>({
      payload,
      timeoutMs: 12_000,
      maxOutputBytes: MAX_OUTPUT_FRAME_BYTES,
      signal,
      captureStderr: true,
      messages: {
        cancelled: "File export cancelled.",
        timedOut: "File export timed out. Split the content into smaller documents.",
        overflow: "Generated document exceeds the 16 MiB size limit.",
        invalidData: "The file export returned invalid data.",
        startFailed: "The file export could not start.",
        stoppedEarly: "The file export stopped early.",
      },
      parseResponse: (msg) => {
        const typed = msg as { ok?: boolean; base64?: string; error?: string };
        if (typed.ok && typeof typed.base64 === "string") {
          return { ok: true, value: Buffer.from(typed.base64, "base64") };
        }
        return { ok: false, error: typed.error || "The file export failed." };
      },
    });
  } finally {
    active--;
  }
}
