// Files on their way out with a message. The window sends them when the person presses Send, and they wait here, in memory
// only, until the message names them by hash. The vault checks the hashes again before anything leaves.
import { createHash } from "node:crypto";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import type { OutgoingFile } from "../../shared/page-changes.ts";
import { PageError } from "./page-error.ts";

const LASTS = 5 * 60_000, MAX_WAITING_BYTES = 3 * MAX_EMAIL_ATTACHMENT_BYTES;
const waiting = new Map<string, { bytes: Buffer; until: number }>();

function tidy(now: number) {
  let total = 0;
  // Newest first, so the message being sent now keeps its files.
  for (const [hash, { bytes, until }] of [...waiting].reverse()) {
    total += bytes.length;
    if (until <= now || total > MAX_WAITING_BYTES) waiting.delete(hash);
  }
}

export function keepOutgoing(bytes: Buffer, now = Date.now()): { sha256: string } {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  waiting.delete(sha256);
  waiting.set(sha256, { bytes, until: now + LASTS });
  tidy(now);
  setTimeout(() => tidy(Date.now()), LASTS + 1_000).unref();
  return { sha256 };
}

/** The content of each file, in order. The window sends them again when one is no longer here. */
export function outgoing(files: readonly OutgoingFile[], now = Date.now()): Buffer[] {
  tidy(now);
  return files.map(({ sha256, bytes }) => {
    const found = waiting.get(sha256)?.bytes;
    if (found?.length !== bytes) throw new PageError(410, "The attached files are no longer here. Send again.");
    return found;
  });
}

export function forgetOutgoing(files: readonly OutgoingFile[]) { for (const { sha256 } of files) waiting.delete(sha256); }
