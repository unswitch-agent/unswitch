import { setTimeout } from "node:timers/promises";
import { authorizeProviderSend } from "../../broker/provider-authority.ts";
import { hasCapability } from "imapflow/lib/tools.js";
import type { CopyResponseObject, ImapFlow, ListResponse } from "imapflow";

export function formatAddressList(list?: { name?: string; address?: string }[]): string {
  if (!list?.length) return "";
  return list
    .map((a) => (a.name && a.address ? `${a.name} <${a.address}>` : a.address || a.name || ""))
    .filter(Boolean)
    .join(", ");
}

/** A sender can write anything as the date, and then the mail library hands over the text itself. */
function timeOf(value: Date | string | undefined): number | undefined {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(time) ? undefined : time;
}

async function findSpecialFolder(client: ImapFlow, specialUse: string, fallbacks: string[]): Promise<string | null> {
  const boxes = await client.list();
  const flagged = boxes.filter(box => box.specialUse === specialUse || box.flags?.has(specialUse));
  if (flagged.length) return flagged.length === 1 ? (flagged[0]?.path ?? null) : null;
  for (const name of fallbacks) {
    const found = boxes.filter(box => [box.path, box.name].some(value => value?.toLowerCase() === name.toLowerCase()));
    if (found.length) return found.length === 1 ? (found[0]?.path ?? null) : null;
  }
  return null;
}

function findTrash(boxes: ListResponse[]): string | null {
  // Never infer a deletion target from an arbitrary nested folder with a name such as Trash.
  const bySpecial = boxes.filter(box => box.flags?.has("\\Trash") ||
    (box.specialUse === "\\Trash" && (box.specialUseSource === "extension" || box.specialUseSource === "user")));
  if (bySpecial.length) return bySpecial.length === 1 ? (bySpecial[0]?.path ?? null) : null;
  const conventional = boxes.filter(box => (!box.specialUse || box.specialUse === "\\Trash") &&
    !box.flags?.has("\\Junk") && ["trash", "deleted messages", "deleted items"].some(name =>
    box.path.toLowerCase() === name || (box.delimiter && box.path.toLowerCase() === "inbox" + box.delimiter + name),
  ));
  return conventional.length === 1 ? (conventional[0]?.path ?? null) : null;
}

export async function searchMessages(client: ImapFlow, args: Record<string, unknown>) {
  const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "INBOX";
  const limit = Math.min(Math.max(Math.trunc(Number(args.limit)) || 20, 1), 50);
  const unreadOnly = args.unread_only === true || String(args.unread_only).toLowerCase() === "true";
  const criteria: Record<string, unknown> = {};
  if (unreadOnly) criteria.seen = false;
  if (typeof args.from === "string" && args.from.trim()) criteria.from = args.from.trim();
  if (typeof args.subject === "string" && args.subject.trim()) criteria.subject = args.subject.trim();
  if (typeof args.query === "string" && args.query.trim()) criteria.text = args.query.trim();
  if (typeof args.message_id === "string" && args.message_id) criteria.header = { "message-id": args.message_id };
  // Every one of these words, anywhere in the message. An "or" of one is how terms are joined here.
  if (Array.isArray(args.words)) Object.assign(criteria, args.words.reduceRight<Record<string, unknown> | undefined>((rest, word) => ({ text: String(word), ...(rest ? { or: [rest] } : {}) }), undefined));
  if (typeof args.since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.since.trim())) {
    criteria.since = new Date(`${args.since.trim()}T00:00:00Z`);
  }
  const hasFilters = Object.keys(criteria).length > 0;
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    await authorizeProviderSend();
    const exists = client.mailbox ? client.mailbox.exists : 0;
    const matches = hasFilters ? await client.search(criteria, { uid: true }) : false;
    const uids = Array.isArray(matches) ? matches.slice(-limit).reverse() : [];
    if (hasFilters ? !uids.length : !exists) return [];
    // The newest messages are the last ones in a folder, so without a filter nothing has to be searched.
    const wanted = hasFilters ? uids : `${Math.max(1, exists - limit + 1)}:*`;
    const rows: { messageId?: string; parentId?: string; receivedAt: number; uid: number; uidValidity: string; date: string; from: string; to: string; subject: string; unread: boolean; flagged: boolean }[] = [];
    await authorizeProviderSend();
    for await (const msg of client.fetch(wanted, { uid: true, envelope: true, flags: true, internalDate: true }, { uid: hasFilters })) {
      const receivedAt = timeOf(msg.internalDate), date = timeOf(msg.envelope?.date) ?? receivedAt;
      rows.push({
        messageId: msg.envelope?.messageId,
        parentId: msg.envelope?.inReplyTo,
        receivedAt: receivedAt ?? 0,
        uid: msg.uid,
        uidValidity: client.mailbox ? String(client.mailbox.uidValidity) : "",
        date: date === undefined ? "" : new Date(date).toISOString().slice(0, 16).replace("T", " "),
        from: formatAddressList(msg.envelope?.from) || "(unknown sender)",
        to: formatAddressList(msg.envelope?.to),
        subject: msg.envelope?.subject || "(no subject)",
        unread: !msg.flags?.has("\\Seen"),
        flagged: Boolean(msg.flags?.has("\\Flagged")),
      });
    }
    // Mail that arrived meanwhile is in the answer too.
    return rows.sort((a, b) => b.uid - a.uid).slice(0, limit);
  } finally {
    lock.release();
  }
}

/** A message as it was just sent. `renamed`: the service gives it a Message-ID of its own, so it is told by what it says. */
export interface SentMessage { messageId: string; subject: string; to: readonly { address: string }[]; startedAt: number; renamed?: boolean }
/** Services file a message moments after they take it. */
const LOOKS_AFTER_MS = [1_000, 3_000, 6_000];

/** Looks for one message this app wrote. Only whether it is there comes back, and nothing about any other message. */
export async function isInSentMail(client: ImapFlow, { messageId, subject, to, startedAt, renamed }: SentMessage, waits: readonly number[] = LOOKS_AFTER_MS): Promise<boolean | undefined> {
  const folder = await findSpecialFolder(client, "\\Sent", ["Sent", "Sent Mail", "Sent Items", "Sent Messages"]);
  if (!folder) return;
  const people = (list: readonly { address?: string }[]) => list.map(({ address }) => address?.toLowerCase()).sort().join();
  const isThere = async () => {
    await authorizeProviderSend();
    if (!renamed) return !!(await client.search({ header: { "message-id": messageId } }, { uid: true }) || []).length;
    const exists = client.mailbox ? client.mailbox.exists : 0;
    if (!exists) return false;
    for await (const { envelope, internalDate } of client.fetch(`${Math.max(1, exists - 9)}:*`, { envelope: true, internalDate: true })) {
      // Mail servers keep whole seconds.
      if (envelope?.subject === subject && people(envelope.to ?? []) === people(to) && (timeOf(internalDate) ?? 0) >= Math.floor(startedAt / 1_000) * 1_000) return true;
    }
    return false;
  };
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    for (const wait of waits) {
      await setTimeout(wait);
      await authorizeProviderSend();
      // The server tells about new messages when it is spoken to.
      await client.noop();
      if (await isThere()) return true;
    }
    return false;
  } finally { lock.release(); }
}

export interface MailPlacement { folder: string; kind: "share" | "delete"; disposition?: "junk" | "unverified" }
export function assertMailboxGeneration(client: ImapFlow, expected: unknown) {
  if (!client.mailbox || !client.mailbox.uidValidity || String(client.mailbox.uidValidity) !== expected)
    throw new Error("Mailbox changed. Search again for the current message UID and mailbox generation.");
}

export async function mailPlacement(client: ImapFlow, action: unknown, rawFolder: unknown): Promise<MailPlacement> {
  if (action === "trash") {
    const folder = findTrash(await client.list());
    if (!folder) throw new Error("This account has no recognized Trash folder. No message was deleted.");
    return { folder, kind: "delete" };
  }
  if (action === "draft") {
    const folder = await findSpecialFolder(client, "\\Drafts", ["Drafts", "Draft"]);
    if (!folder) throw new Error("Could not identify one Drafts folder for this account.");
    return { folder, kind: "share" };
  }
  if (action === "archive") {
    const folder = await findSpecialFolder(client, "\\Archive", ["Archive", "All Mail"]);
    if (!folder) throw new Error("This account has no recognized Archive folder. Choose a destination folder.");
    return { folder, kind: "share" };
  }
  if (action !== "move") throw new Error("Choose a folder operation.");
  const path = typeof rawFolder === "string" ? rawFolder.trim() : "";
  const boxes = await client.list();
  const box = boxes.find(box => box.path === path);
  if (!box) throw new Error("Choose an existing destination folder.");
  if (findTrash(boxes) === path) return { folder: path, kind: "delete" };
  if (box.specialUse === "\\Junk" || box.flags?.has("\\Junk") || /(?:^|[./\\])(?:junk|spam)$/i.test(path))
    return { folder: path, kind: "delete", disposition: "junk" };
  if (box.specialUse === "\\Trash" || box.flags?.has("\\Trash") || /(?:^|[./\\])(?:trash|deleted(?:\s+(?:messages|items))?|bin|lixeira)$/i.test(path))
    return { folder: path, kind: "delete", disposition: "unverified" };
  return { folder: path, kind: "share" };
}

export function assertReviewedPlacement(placement: MailPlacement, reviewed?: MailPlacement) {
  if (reviewed?.folder !== placement.folder || reviewed.kind !== placement.kind || reviewed.disposition !== placement.disposition) throw new Error("The destination folder changed. Review the action again.");
}

/** One message, or up to fifty from the same folder that a person chose together. */
const MAX_TOGETHER = 50;
function chosenUids(args: Record<string, unknown>): number[] {
  const uids: unknown[] = args.uids === undefined ? [Number(args.uid)] : Array.isArray(args.uids) && args.uid === undefined ? args.uids : [];
  const valid = uids.filter((uid): uid is number => typeof uid === "number" && Number.isSafeInteger(uid) && uid > 0);
  if (!valid.length || valid.length !== uids.length || valid.length > MAX_TOGETHER || new Set(valid).size !== valid.length) throw new Error("Provide a valid message UID.");
  return valid;
}

/** Where messages are after a move, in the order they were named. Not every server says. */
export interface MovedMail { folder: string; uidValidity: string; uids: number[] }
function movedMail(answer: CopyResponseObject, folder: string, uids: readonly number[]): MovedMail | undefined {
  const now = uids.flatMap(uid => answer.uidMap?.get(uid) ?? []);
  return answer.uidValidity && now.length === uids.length ? { folder, uidValidity: String(answer.uidValidity), uids: now } : undefined;
}

async function confirmMutation<T>(result: Promise<T | false>, message: string): Promise<T> {
  let confirmed: T | false;
  try { confirmed = await result; }
  catch (cause) { throw new Error(message, { cause }); }
  if (!confirmed) throw new Error(message);
  return confirmed;
}

export async function changeMessage(client: ImapFlow, op: "delete" | "update", args: Record<string, unknown>, reviewed?: MailPlacement): Promise<{ note: string; moved?: MovedMail }> {
  const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "INBOX";
  const uids = chosenUids(args), uid = uids.join(",");
  const action = String(args.action ?? "").trim().toLowerCase();
  const lock = await client.getMailboxLock(folder);
  try {
    await authorizeProviderSend();
    assertMailboxGeneration(client, args.uid_validity);
    if (op === "delete" || action === "archive" || action === "move") {
      const placement = await mailPlacement(client, op === "delete" ? "trash" : action, args.destination_folder);
      await authorizeProviderSend();
      if (op === "delete" && args.permanently_delete === true) {
        if (uids.length > 1) throw new Error("Permanently delete one message at a time.");
        if ((client.mailbox && client.mailbox.path) !== placement.folder) throw new Error("Only a message already in Trash can be permanently deleted.");
        if (!hasCapability(client, "UIDPLUS")) throw new Error("This server cannot safely delete an individual message.");
        await confirmMutation(client.messageDelete(uid, { uid: true }), "Deletion was not confirmed. Check the mailbox before retrying.");
        return { note: `Permanently deleted UID ${uid} from ${placement.folder}.` };
      }
      if (op === "delete" && (client.mailbox && client.mailbox.path) === placement.folder) throw new Error("The message is already in Trash. Permanent deletion requires its own approval.");
      assertReviewedPlacement(placement, reviewed);
      let answer: CopyResponseObject;
      if (hasCapability(client, "MOVE")) {
        const moved = client.messageMove(uid, placement.folder, { uid: true }).then(answer => {
          // A server that reports each moved message must name all of them.
          if (answer && answer.uidMap && answer.uidMap.size > 0 && answer.uidMap.size < uids.length) throw new Error("Some messages did not move.");
          return answer;
        });
        answer = await confirmMutation(moved, "Move was not confirmed. Check both folders before retrying.");
      } else {
        if (!hasCapability(client, "UIDPLUS")) throw new Error("This server cannot safely move an individual message.");
        answer = await confirmMutation(client.messageCopy(uid, placement.folder, { uid: true }), "Copy was not confirmed. Check both folders before retrying.");
        try {
          await authorizeProviderSend();
          if (!await client.messageDelete(uid, { uid: true })) throw new Error();
        } catch {
          throw new Error("The message was copied. Removal of the original was not confirmed. Check both folders before retrying.");
        }
      }
      const moved = movedMail(answer, placement.folder, uids);
      return { note: `Moved UID ${uid} from ${folder} to ${placement.folder}.`, ...(moved ? { moved } : {}) };
    }
    if (action === "mark_read") {
      if (!await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true })) throw new Error("The flag change was not confirmed.");
      return { note: `Marked UID ${uid} as read.` };
    }
    if (action === "mark_unread") {
      if (!await client.messageFlagsRemove(uid, ["\\Seen"], { uid: true })) throw new Error("The flag change was not confirmed.");
      return { note: `Marked UID ${uid} as unread.` };
    }
    if (action === "star") {
      if (!await client.messageFlagsAdd(uid, ["\\Flagged"], { uid: true })) throw new Error("The flag change was not confirmed.");
      return { note: `Starred UID ${uid}.` };
    }
    if (action === "unstar") {
      if (!await client.messageFlagsRemove(uid, ["\\Flagged"], { uid: true })) throw new Error("The flag change was not confirmed.");
      return { note: `Removed star from UID ${uid}.` };
    }
    throw new Error(`Unsupported action "${action}". Use mark_read, mark_unread, star, unstar, archive, or move.`);
  } finally {
    lock.release();
  }
}
