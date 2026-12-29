// Mail that is kept on this computer. `overview` tells which messages the folders hold, and `download` brings many of them in
// a few requests. Both only read, and neither marks a message as read. Files stay on the mail server.
import type { FetchMessageObject, ImapFlow } from "imapflow";
import { isRecord } from "../../shared/record.ts";
import { assertMailboxGeneration, formatAddressList } from "../connectors/direct/imap-operations.ts";
import { isRefusal, partText, picturesIn, type ReadMailBodyResult, type TextPart, walkMimeStructure } from "./direct-mail-transport.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

/** Where each message is, when it arrived in seconds, and its marks: 1 for unread, 2 for starred. */
export type MailMark = [uid: number, at: number, marks: number];
/** `messages` is left out when the folder is as it was. `more`: it holds older ones too. `missing`: there is no such folder. */
export interface FolderOverview { folder: string; uidValidity: string; token: string; messages?: MailMark[]; more?: true; missing?: true }
/** `text` and `html` are only the start of a message that is too long to keep, and then `cut` says so. */
export interface DownloadedMail extends ReadMailBodyResult { uid: number; at: number; unread: boolean; starred: boolean; parentId?: string; cut?: true }

export const MAX_OVERVIEW_FOLDERS = 40, MAX_DOWNLOAD = 100;
const MAX_LISTED = 100_000;
/** Of one part, of one message, and of everything in one answer. They are counted as the server sends them. */
const PART_BYTES = 900_000, MESSAGE_BYTES = 1_000_000, ANSWER_BYTES = 8_000_000, START_BYTES = 200_000;

const seconds = (value: Date | string | undefined) => { const time = value ? new Date(value).getTime() : NaN; return Number.isNaN(time) ? 0 : Math.floor(time / 1_000); };
const marksOf = (flags?: Set<string>) => (flags?.has("\\Seen") ? 0 : 1) + (flags?.has("\\Flagged") ? 2 : 0);

/** `limit`: how many of the newest messages of each folder matter. */
export async function mailOverview(client: ImapFlow, args: Record<string, unknown>): Promise<FolderOverview[]> {
  const limit = Math.min(Math.max(Math.trunc(Number(args.limit)) || 0, 1), MAX_LISTED), found: FolderOverview[] = [];
  for (const asked of Array.isArray(args.folders) ? args.folders.slice(0, MAX_OVERVIEW_FOLDERS) : []) {
    if (!isRecord(asked) || typeof asked.folder !== "string" || !asked.folder) throw new Error("Name the folders to look at.");
    const { folder, known } = asked;
    await authorizeProviderSend();
    let lock;
    try { lock = await client.getMailboxLock(folder, { readOnly: true }); } catch (error) {
      if (!isRefusal(error) && !(isRecord(error) && error["mailboxMissing"])) throw error;
      found.push({ folder, uidValidity: "", token: "", missing: true });
      continue;
    }
    try {
      const box = client.mailbox;
      if (!box) throw new Error("The folder could not be opened.");
      // Without a number for its last change, a server doesn't say that only a mark is different.
      const uidValidity = String(box.uidValidity), changes = box.highestModseq ? String(box.highestModseq) : "", token = [uidValidity, box.uidNext, box.exists, changes].join(":");
      const more = box.exists > limit ? { more: true as const } : {};
      if (changes && known === token) { found.push({ folder, uidValidity, token, ...more }); continue; }
      const messages: MailMark[] = [];
      await authorizeProviderSend();
      if (box.exists) for await (const { uid, internalDate, flags } of client.fetch(`${Math.max(1, box.exists - limit + 1)}:*`, { uid: true, flags: true, internalDate: true })) messages.push([uid, seconds(internalDate), marksOf(flags)]);
      found.push({ folder, uidValidity, token, messages, ...more });
    } finally { lock.release(); }
  }
  return found;
}

/** Joins the lines that a mail program broke while it sent them, as RFC 3676 says. What is quoted stays quoted. */
function unflowed(text: string, tight: boolean): string {
  const lines: string[] = [];
  let open: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    const depth = /^>*/.exec(line)![0].length, said = line.slice(depth).replace(/^ /, ""), last = lines.length - 1;
    if (open === depth) lines[last] = (tight ? lines[last]!.slice(0, -1) : lines[last]!) + said;
    else lines.push(depth ? `${">".repeat(depth)} ${said}` : said);
    open = said.endsWith(" ") && said !== "-- " ? depth : undefined;
  }
  return lines.join("\n");
}

interface Wanted { message: FetchMessageObject; walked: ReturnType<typeof walkMimeStructure>; size: number; cut: boolean }

/**
 * Up to a hundred messages of one folder. The answer ends early when it gets too large, and `gone` names the ones that are no
 * longer there. Whatever is in neither is asked for again.
 */
export async function downloadMail(client: ImapFlow, { folder, uid_validity: generation, uids }: Record<string, unknown>): Promise<{ found: DownloadedMail[]; gone: number[] }> {
  const asked = Array.isArray(uids) ? uids.filter((uid): uid is number => typeof uid === "number" && Number.isSafeInteger(uid) && uid > 0) : [];
  if (typeof folder !== "string" || !folder || !asked.length || asked.length > MAX_DOWNLOAD || asked.length !== (uids as unknown[]).length) throw new Error("Say which messages to download.");
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    assertMailboxGeneration(client, generation);
    const all = new Map<number, Wanted>();
    await authorizeProviderSend();
    for await (const message of client.fetch(asked, { uid: true, envelope: true, bodyStructure: true, flags: true, internalDate: true }, { uid: true })) {
      let walked: Wanted["walked"] = { attachments: [], pictures: [], bodyParts: [] }, cut = false;
      try { if (message.bodyStructure) walked = walkMimeStructure(message.bodyStructure); } catch { cut = true; } // Far too many parts. It is found by its subject, and opened over the connection.
      const size = walked.bodyParts.reduce((sum, part) => sum + (part.size ?? 0), 0);
      cut ||= size > MESSAGE_BYTES || walked.bodyParts.some(part => (part.size ?? 0) > PART_BYTES);
      all.set(message.uid, { message, walked, size: cut ? Math.min(size, START_BYTES) : size, cut });
    }
    let bytes = 0;
    const taken = asked.flatMap(uid => {
      const item = all.get(uid);
      if (!item || bytes && bytes + item.size > ANSWER_BYTES) return [];
      bytes += item.size;
      return [item];
    });
    // Most messages keep their text in the same places, so a few requests read all of them.
    const places = new Map<string, { key: string; maxLength: number; uids: number[] }>(), texts = new Map<string, string>();
    for (const { message: { uid }, walked, cut } of taken) for (const part of cut ? walked.bodyParts.slice(0, 1) : walked.bodyParts) {
      if (part.size === 0) continue;
      const maxLength = cut ? START_BYTES : PART_BYTES, name = `${part.part} ${maxLength}`, same = places.get(name);
      if (same) same.uids.push(uid); else places.set(name, { key: part.part, maxLength, uids: [uid] });
    }
    for (const { key, maxLength, uids: some } of places.values()) {
      await authorizeProviderSend();
      for await (const { uid, bodyParts } of client.fetch(some, { uid: true, bodyParts: [{ key, start: 0, maxLength }] }, { uid: true })) {
        const part = all.get(uid)?.walked.bodyParts.find(item => item.part === key), read = bodyParts?.get(key);
        if (part && read) texts.set(`${uid} ${key}`, part.flowed && part.type === "text/plain" ? unflowed(partText(read, part), part.flowed === "tight") : partText(read, part));
      }
    }
    return { found: taken.map(item => mailOf(item, texts, String(generation))), gone: asked.filter(uid => !all.has(uid)) };
  } finally { lock.release(); }
}

function mailOf({ message: { uid, envelope, flags, internalDate }, walked, cut }: Wanted, texts: ReadonlyMap<string, string>, uidValidity: string): DownloadedMail {
  const said = (type: TextPart["type"]) => walked.bodyParts.flatMap(part => part.type === type ? texts.get(`${uid} ${part.part}`) ?? [] : []).join("");
  // A part the server left out is not an empty one.
  const missing = !cut && walked.bodyParts.some(part => part.size && !texts.has(`${uid} ${part.part}`)), marks = marksOf(flags), at = seconds(internalDate);
  const pictures = picturesIn(walked);
  return {
    uid, at: at || seconds(envelope?.date), unread: (marks & 1) > 0, starred: (marks & 2) > 0, ...(envelope?.inReplyTo ? { parentId: envelope.inReplyTo } : {}), ...(cut || missing ? { cut: true } : {}),
    from: formatAddressList(envelope?.from), replyTo: formatAddressList(envelope?.replyTo), to: formatAddressList(envelope?.to), cc: formatAddressList(envelope?.cc),
    subject: envelope?.subject ?? "", date: envelope?.date instanceof Date && !Number.isNaN(envelope.date.getTime()) ? envelope.date.toISOString() : typeof envelope?.date === "string" ? envelope.date : "",
    messageId: envelope?.messageId ?? "", text: said("text/plain"), html: said("text/html"),
    attachments: walked.attachments.map(({ part, filename, contentType, size }) => ({ part, filename, contentType, size })), ...(pictures.length ? { pictures } : {}), uidValidity,
  };
}
