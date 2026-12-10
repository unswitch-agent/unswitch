import type { Artifact, Attachment } from "@shared/types";
import { MAX_CONNECTOR_FILE_BYTES } from "@shared/connector-files";
import { apiFetch } from "./api";
import { t } from "./i18n";

const picked = new WeakMap<Attachment, File>();
const stored = new WeakMap<File, { chatId: string; id: string }>();

const TEXT_TYPES = /^(text\/|application\/(json|xml|x-yaml|yaml|csv))/;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|ts|tsx|jsx|py|rb|go|rs|java|sql|log|ini|toml)$/i;
const MAX_TEXT = 200_000;

export async function toAttachment(file: File): Promise<Attachment> {
  const inferredMime = file.type || (/\.pdf$/i.test(file.name) ? "application/pdf" : "application/octet-stream");
  const base: Attachment = { id: `att_${Math.random().toString(36).slice(2)}`, name: file.name, size: file.size, mime: inferredMime };
  if ((TEXT_TYPES.test(file.type) || TEXT_EXT.test(file.name)) && file.size <= MAX_TEXT) {
    try {
      base.text = await file.text();
    } catch {
      // The original bytes can still be attached without a text preview.
    }
  }
  picked.set(base, file);
  return base;
}

export async function uploadAttachments(chatId: string, attachments?: Attachment[]): Promise<Attachment[] | undefined> {
  if (!attachments) return undefined;
  const result: Attachment[] = [];
  for (const attachment of attachments) {
    const file = picked.get(attachment);
    if (!file) { result.push(attachment); continue; }
    if (file.size > MAX_CONNECTOR_FILE_BYTES) throw new Error(t("errors.attachmentTooLarge"));
    let uploaded = stored.get(file);
    if (uploaded?.chatId !== chatId) {
      const res = await apiFetch(`/api/chats/${encodeURIComponent(chatId)}/files?name=${encodeURIComponent(file.name)}`, {
        method: "POST", headers: { "Content-Type": "application/octet-stream", "X-File-Type": attachment.mime }, body: file,
      });
      if (!res.ok) throw new Error(t("errors.attachmentUploadFailed"));
      const artifact: Artifact = await res.json();
      uploaded = { chatId, id: artifact.id };
      stored.set(file, uploaded);
    }
    result.push({ ...attachment, id: uploaded.id });
  }
  return result;
}
