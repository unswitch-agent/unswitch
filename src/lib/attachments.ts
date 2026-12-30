import type { Artifact, Attachment, Chat, ModelRef, ThinkingEffort } from "@shared/types";
import { MAX_ATTACHED_CHARS, MAX_ATTACHMENT_CHARS, MAX_CONNECTOR_FILE_BYTES } from "@shared/connector-files";
import type { ChatAbout } from "@shared/chat-about";
import type { DockFocus } from "@shared/docks";
import type { SkillStart } from "@shared/saved-skills";
import type { ScreenSight } from "@shared/screen";
import { api, apiFetch } from "./api";
import { t } from "./i18n";

const picked = new WeakMap<Attachment, File>();
let stored = new WeakMap<File, { chatId: string; id: string }>();
let retryChats = new WeakMap<File, string>();

export function clearAttachmentCache(): void {
  stored = new WeakMap();
  retryChats = new WeakMap();
}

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

export function checkAttachmentSizes(attachments: Attachment[] = []): void {
  for (const attachment of attachments) {
    const file = picked.get(attachment);
    if (file && file.size > MAX_CONNECTOR_FILE_BYTES) throw new Error(t("errors.attachmentTooLarge"));
  }
}

async function uploadAttachments(chatId: string, attachments: Attachment[] | undefined, check: () => void): Promise<Attachment[] | undefined> {
  if (!attachments) return undefined;
  // A successful upload can finish after cancellation. Retain its receipt for a retry,
  // but never populate a new session's cache after lock or reset.
  const receipts = stored;
  const result: Attachment[] = [];
  for (const attachment of attachments) {
    const file = picked.get(attachment);
    if (!file) { result.push(attachment); continue; }
    check();
    let uploaded = receipts.get(file);
    if (uploaded?.chatId !== chatId) {
      const res = await apiFetch(`/api/chats/${encodeURIComponent(chatId)}/files?name=${encodeURIComponent(file.name)}`, {
        method: "POST", headers: { "Content-Type": "application/octet-stream", "X-File-Type": attachment.mime }, body: file,
      });
      if (!res.ok) throw new Error(t("errors.attachmentUploadFailed"));
      const artifact: Artifact = await res.json();
      uploaded = { chatId, id: artifact.id };
      receipts.set(file, uploaded);
      check();
    }
    result.push({ ...attachment, id: uploaded.id });
  }
  return result;
}

/** Each text goes along up to its limit. Once there is too much together, the app reads the rest from its own copies. */
function withinReach(attachments: Attachment[] | undefined): Attachment[] | undefined {
  let room = MAX_ATTACHED_CHARS;
  return attachments?.map(({ text, ...rest }) => {
    const part = text?.slice(0, MAX_ATTACHMENT_CHARS);
    if (part === undefined || part.length > room) return rest;
    room -= part.length;
    return { ...rest, text: part };
  });
}

interface DraftOptions {
  attachments?: Attachment[];
  projectId?: string | null;
  viaVoice?: boolean;
  signal?: AbortSignal;
  model?: ModelRef | null;
  thinkingEffort?: ThinkingEffort | null;
  /** The saved chart whose card wrote the text. */
  card?: string;
  /** What the page showed when it was written. */
  about?: ChatAbout;
  /** The skill it starts with. */
  skill?: SkillStart;
  /** The controls on the page someone was talking to. */
  screen?: ScreenSight;
}

/** A failed new-chat batch belongs to these File objects, never to a name or a later unrelated draft. */
export async function sendDraft(
  chatId: string | null, text: string, opts: DraftOptions,
  target: {
    destination?: ModelRef | null;
    dock?: DockFocus;
    current: () => boolean;
    findEmpty: (id: string) => Chat | undefined;
    created: (chat: Chat) => void;
    chatGuard: (id: string) => () => boolean;
    retained: () => void;
  },
): Promise<string | null> {
  const files = (opts.attachments ?? []).flatMap(a => picked.get(a) ?? []);
  const projectId = opts.projectId ?? null;
  let valid = target.current;
  const check = () => {
    opts.signal?.throwIfAborted();
    if (!valid()) throw new Error(t("errors.sendFailed"));
  };
  let id = chatId;
  try {
    check();
    if (!id) {
      const retryId = files.map(f => retryChats.get(f)).find(Boolean);
      const retry = retryId ? target.findEmpty(retryId) : undefined;
      const existing = retry && retry.projectId === projectId ? retry : undefined;
      const chat = existing ?? await api.createChat(projectId);
      if (!valid()) return null;
      id = chat.id;
      if (!existing) target.created(chat);
      const live = target.chatGuard(id);
      valid = () => target.current() && live();
      for (const file of files) retryChats.set(file, id);
      check();
      if (opts.model || opts.thinkingEffort || existing?.model || existing?.thinkingEffort) {
        await api.patchChat(id, {
          ...(opts.model || existing ? { model: opts.model ?? null } : {}),
          ...(opts.thinkingEffort || existing ? { thinkingEffort: opts.thinkingEffort ?? null } : {}),
        });
      }
    }
    check();
    const attachments = withinReach(await uploadAttachments(id, opts.attachments, check));
    check();
    await api.send(id, { text, attachments, viaVoice: opts.viaVoice,
      ...(target.destination ? { destination: target.destination } : {}),
      ...(target.dock ? { dock: target.dock } : {}),
      ...(opts.card ? { card: opts.card } : {}),
      ...(opts.about ? { about: opts.about } : {}),
      ...(opts.skill ? { skill: { id: opts.skill.id, version: opts.skill.version } } : {}),
      ...(opts.screen ? { screen: opts.screen } : {}),
    });
    for (const file of files) retryChats.delete(file);
    return valid() ? id : null;
  } catch (err) {
    if (!valid()) return null;
    if (id && files.some(file => stored.get(file)?.chatId === id)) target.retained();
    throw err;
  }
}
