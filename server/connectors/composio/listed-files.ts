import { downloadName } from "../../../shared/connector-files.ts";
import { asRecord } from "../../../shared/record.ts";
import type { PlannedCall } from "../access.ts";
import { effectiveAccountScope } from "./operations.ts";

export const downloadOperations = {
  gmail: "GMAIL_GET_ATTACHMENT",
  outlook: "OUTLOOK_DOWNLOAD_OUTLOOK_ATTACHMENT",
  "google-drive": "GOOGLEDRIVE_DOWNLOAD_FILE",
} as const;
export type FileApp = keyof typeof downloadOperations;
export interface ListedFile {
  app: FileApp;
  id: string;
  message?: string;
  name: string;
  mime: string;
  bytes?: number;
}
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_+/=-]{1,4096}$/.test(value);

/** Indexed independently by the broker (provider route) and the run (account enrollment).
 * Never infer a file from text, previews, filename alone, or two independently issued IDs. */
export class ListedFiles {
  private items = new Map<string, { file: ListedFile; expires: number }>();

  clear() { this.items.clear(); }

  get(scope: string, app: FileApp, message: unknown, id: unknown): ListedFile {
    const key = JSON.stringify([scope, app, message, id]);
    const entry = this.items.get(key);
    if (!entry || Date.now() >= entry.expires || message !== entry.file.message || id !== entry.file.id)
      throw new Error("List the files on this account again, then use the exact message and attachment IDs or Drive file ID.");
    return entry.file;
  }

  observe(scope: string, call: PlannedCall, data: Record<string, unknown>) {
    const add = (app: FileApp, message: unknown, id: unknown, name: unknown, mime: unknown, size: unknown) => {
      if (!validId(id) || (app !== "google-drive" && !validId(message))) return;
      const key = JSON.stringify([scope, app, message, id]);
      const existing = this.items.get(key)?.file;
      const count = typeof size === "string" && /^\d+$/.test(size) ? Number(size) : size;
      const validBytes = typeof count === "number" && count >= 0 && Number.isSafeInteger(count) ? count : existing?.bytes;
      const resolvedName = typeof name === "string" && name.trim() ? downloadName(name) : existing?.name ?? "attachment";
      const resolvedMime = typeof mime === "string" && mime.trim() ? mime.slice(0, 128).toLowerCase() : existing?.mime ?? "";
      const file: ListedFile = {
        app, id, message: typeof message === "string" ? message : undefined,
        name: resolvedName,
        mime: resolvedMime,
        ...(validBytes !== undefined ? { bytes: validBytes } : {}),
      };
      this.items.delete(key);
      this.items.set(key, { file, expires: Date.now() + 15 * 60_000 });
      if (this.items.size > 512) this.items.delete(this.items.keys().next().value!);
    };
    if (call.slug === "GOOGLEDRIVE_LIST_FILES" || call.slug === "GOOGLEDRIVE_FIND_FILE" || call.slug === "GOOGLEDRIVE_GET_FILE_METADATA") {
      const container = asRecord(data.response_data) ?? data;
      const files = call.slug === "GOOGLEDRIVE_GET_FILE_METADATA" ? [container] : container.files ?? data.files;
      if (Array.isArray(files)) for (const raw of files.slice(0, 500)) {
        const f = asRecord(raw);
        if (f && !(typeof f.mimeType === "string" && f.mimeType.startsWith("application/vnd.google-apps."))) add("google-drive", undefined, f.id, f.name, f.mimeType, f.size);
      }
      return;
    }
    if (call.slug === "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS" && call.args.response_detail === "minimal" &&
        effectiveAccountScope("outlook", call.args) === "me") {
      const files = asRecord(data.response_data)?.value ?? data.value;
      if (Array.isArray(files)) for (const raw of files.slice(0, 200)) {
        const f = asRecord(raw);
        if (f && (!f["@odata.type"] || f["@odata.type"] === "#microsoft.graph.fileAttachment"))
          add("outlook", call.args.message_id, f.id, f.name, f.contentType, f.size);
      }
      return;
    }
    if (!["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_FETCH_EMAILS"].includes(call.slug) ||
        effectiveAccountScope("gmail", call.args) !== "me") return;
    const container = asRecord(data.response_data) ?? data;
    const threadMessages = asRecord(container.thread)?.messages;
    const singleMessage = asRecord(container.message);
    const rawMessages = Array.isArray(container.messages)
      ? container.messages
      : Array.isArray(threadMessages)
        ? threadMessages
        : singleMessage
          ? [singleMessage]
          : [container];
    for (const raw of rawMessages.slice(0, 200)) {
      const msg = asRecord(raw);
      if (!msg) continue;
      const id = msg.messageId ?? msg.message_id ?? msg.id;
      if (call.slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" && id !== call.args.message_id) continue;
      const part = (item: unknown, depth: number) => {
        const p = asRecord(item);
        if (!p || depth > 10) return;
        const body = asRecord(p.body);
        add("gmail", id, body?.attachmentId ?? body?.attachment_id, p.filename, p.mimeType, body?.size);
        if (Array.isArray(p.parts)) for (const child of p.parts.slice(0, 200)) part(child, depth + 1);
      };
      part(msg.payload, 0);
      for (const list of [msg.attachments, msg.attachmentList]) if (Array.isArray(list)) {
        for (const item of list.slice(0, 200)) {
          const f = asRecord(item);
          if (f) add("gmail", id, f.attachmentId ?? f.attachment_id ?? f.id, f.filename ?? f.fileName ?? f.name, f.mimeType ?? f.mime_type, f.size);
        }
      }
    }
  }
}

export function fileArguments(file: ListedFile) {
  if (file.app === "google-drive") return { fileId: file.id };
  // The remote staging name never includes a sender-controlled filename.
  const extension = /\.(pdf|docx|pptx|xlsx|txt|csv|tsv|md|png|jpe?g)$/i.exec(file.name)?.[1]?.toLowerCase() ?? "bin";
  return { user_id: "me", message_id: file.message, attachment_id: file.id, file_name: "attachment." + extension };
}
