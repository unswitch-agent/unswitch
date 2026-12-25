import type { AccountSelector } from "./account-routing.ts";
import { parseSafeRecipients } from "../../../shared/mail-address.ts";

interface TransferFile {
  /** The file of a chat it is. A page sends one the person just chose. */
  file_id?: string;
  name: string; mimetype: string; bytes: number; sha256: string;
}
export const GOOGLE_DRIVE_FOLDER_ID_RE = /^[a-zA-Z0-9_.-]{1,256}$/;

export interface AttachmentPlan {
  app: "gmail" | "outlook" | "onedrive" | "google-drive";
  chatId?: string;
  accountId: string;
  connectedAt: number;
  selector: AccountSelector;
  fields: Record<string, unknown>;
  files: TransferFile[];
}

export function attachmentRecipients(raw: unknown): string[] {
  if (raw === undefined) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > 100 || list.some((v) => typeof v !== "string")) {
    throw new Error("Provide each recipient as a complete email address.");
  }
  const parsed = parseSafeRecipients(list, "recipients", false);
  if (parsed.length !== list.length || parsed.some((m) => m.name)) {
    throw new Error("Provide each recipient as a complete email address.");
  }
  return parsed.map((m) => m.address);
}

export const FILE_CHUNK_BYTES = 256 * 1024;

export type FileStage = { action: "write"; offset: number; encoded: string } | { action: "upload"; digest: string } | { action: "clean" };

/** Only the broker constructs the remote file-transfer instructions. */
export function fileStageArgs(input: Record<string, unknown>) {
  const { session, nonce, action, offset, encoded, digest } = input;
  if (typeof session !== "string" || !/^[\w-]{1,180}$/.test(session) || typeof nonce !== "string" || !/^[a-f0-9]{32}$/.test(nonce)) throw new Error("Invalid file staging session.");
  const path = `/tmp/unswitch-${nonce}`;
  let code: string;
  if (action === "write") {
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > 64 * 1024 * 1024 ||
        typeof encoded !== "string" || encoded.length > 4 * Math.ceil(FILE_CHUNK_BYTES / 3) || Buffer.from(encoded, "base64").toString("base64") !== encoded) throw new Error("Invalid attachment chunk.");
    code = [
        "import base64",
        `with open("${path}", "${offset ? "ab" : "xb"}") as f:`,
        `    assert f.tell() == ${offset}`,
        `    f.write(base64.b64decode("${encoded}", validate=True))`,
      ].join("\n");
  } else if (action === "upload") {
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid attachment digest.");
    code = [
      "import hashlib",
      `with open("${path}", "rb") as f:`,
      `    assert hashlib.sha256(f.read()).hexdigest() == "${digest}"`,
      `_upload = upload_local_file("${path}")`,
      "_key = _upload[0] if isinstance(_upload, tuple) else _upload",
      '_key = (_key.get("s3key") or _key.get("key")) if isinstance(_key, dict) else _key',
      "assert isinstance(_key, str)",
      `print("USW_${nonce}=" + _key + "=END")`,
    ].join("\n");
  } else if (action === "clean") {
    code = `import os\nif os.path.exists("${path}"):\n    os.remove("${path}")`;
  } else throw new Error("Invalid attachment operation.");
  return { session_id: session, current_step: "STAGING_FILE", code_to_execute: code };
}
