// Gmail and Outlook messages for the Inbox page: folders, a list without the messages' text, or the text of one.
import type { InboxMessage } from "@unswitch/cards/tiles";
import type { FolderRole, MailApp, MailFolder } from "../../shared/pages.ts";
import { record } from "../connectors/composio/batch-result.ts";
import { gmailParts } from "../connectors/composio/payload.ts";
import { type HostedRead, list, type Row, text } from "./hosted.ts";
import type { MailText } from "../store/kept-mail.ts";

type HostedMailApp = Extract<MailApp, "gmail" | "outlook">;
/** One message as its account lists it. `filed`: it is somewhere else than in the inbox. `sender` and `to` may be a name, an address, or both. */
export interface MailRow extends Pick<InboxMessage, "at" | "files" | "preview" | "starred" | "unread"> { ref: string; sender: string; subject: string; to?: string; filed?: boolean }

const incomplete = () => new Error("The mailbox did not answer completely.");
const moment = (value: unknown) => {
  const ms = typeof value === "string" && /^\d{13}$/.test(value) ? Number(value) : typeof value === "string" || typeof value === "number" ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};
const person = (value: unknown) => {
  const { name, address } = record(record(value)?.emailAddress) ?? {};
  return [text(name), text(address) && `<${text(address)}>`].filter(Boolean).join(" ");
};
const people = (data: Row, name: string) => (list(data, name) ?? []).map(person).join(", ");

/** Which messages: the newest of a folder, or those that match `query`, there or in the whole mailbox. `messageId`: that one, wherever it is. */
export interface MailWish { folder?: string; query?: string; messageId?: string }

async function gmail(read: HostedRead, limit: number, { folder, messageId, query = messageId && `rfc822msgid:${messageId.slice(1, -1)}` }: MailWish): Promise<MailRow[]> {
  // Without `verbose` Gmail answers with who, what, when and the labels, and leaves the text out.
  const [data = {}] = await read([{ slug: "GMAIL_FETCH_EMAILS", args: { user_id: "me", ...(query ? { query } : {}), ...(folder || !query ? { label_ids: [folder ?? "INBOX"] } : {}), max_results: limit, verbose: false, include_payload: false } }]);
  const rows = list(data, "messages");
  if (!rows) throw incomplete();
  return rows.flatMap(gmailRow);
}
const gmailId = (row: Row) => text(row.messageId) || text(row.id);
function gmailRow(row: Row): MailRow[] {
  const ref = gmailId(row), labels: unknown = row.labelIds, files = list(row, "attachmentList")?.length;
  return ref ? [{ ref, sender: text(row.sender), to: text(row.to), subject: text(row.subject), at: moment(row.messageTimestamp ?? row.internalDate),
    ...(Array.isArray(labels) ? { unread: labels.includes("UNREAD"), starred: labels.includes("STARRED"), ...(labels.includes("INBOX") ? {} : { filed: true }) } : {}), ...(files ? { files } : {}), preview: text(record(row.preview)?.body) || text(row.snippet) }] : [];
}

const OUTLOOK_FIELDS = ["id", "subject", "from", "receivedDateTime", "isRead", "isDraft", "bodyPreview", "hasAttachments", "flag"];
async function outlook(read: HostedRead, limit: number, { folder, query, messageId }: MailWish): Promise<MailRow[]> {
  // Outlook searches without an order, so the page sorts what comes back.
  const [data = {}] = await read([messageId ? { slug: "OUTLOOK_LIST_MESSAGES", args: { user_id: "me", folder: "allfolders", filter: `internetMessageId eq '${messageId.replaceAll("'", "''")}'`, top: limit, select: [...OUTLOOK_FIELDS, "toRecipients"] } }
    : query ? { slug: "OUTLOOK_LIST_MESSAGES", args: { user_id: "me", folder: folder ?? "allfolders", search: query, top: limit, select: [...OUTLOOK_FIELDS, "toRecipients"] } } : folder === undefined
    ? { slug: "OUTLOOK_LIST_MESSAGES", args: { user_id: "me", folder: "inbox", top: limit, orderby: ["receivedDateTime desc"], select: OUTLOOK_FIELDS } }
    : { slug: "OUTLOOK_LIST_MAIL_FOLDER_MESSAGES", args: { user_id: "me", mail_folder_id: folder, top: limit, orderby: "receivedDateTime desc", select: [...OUTLOOK_FIELDS, "toRecipients"] } }]);
  const rows = list(data, "value", "messages");
  if (!rows) throw incomplete();
  return rows.flatMap(outlookRow);
}
function outlookRow(row: Row): MailRow[] {
  const ref = text(row.id);
  return !ref || row.isDraft === true ? [] : [{ ref, sender: person(row.from), to: people(row, "toRecipients"), subject: text(row.subject), at: moment(row.receivedDateTime),
    ...(typeof row.isRead === "boolean" ? { unread: !row.isRead } : {}), starred: record(row.flag)?.flagStatus === "flagged",
    ...(row.hasAttachments === true ? { files: true } : {}), preview: text(row.bodyPreview) }];
}

export const hostedMail = (app: HostedMailApp, read: HostedRead, limit: number, wish: MailWish = {}) => app === "outlook" ? outlook(read, limit, wish) : gmail(read, limit, wish);

const GMAIL_ROLES: Record<string, FolderRole> = { INBOX: "inbox", STARRED: "starred", DRAFT: "drafts", SENT: "sent", SPAM: "junk", TRASH: "trash" };
const OUTLOOK_ROLES: Record<string, FolderRole> = { inbox: "inbox", drafts: "drafts", "sent items": "sent", archive: "archive", "junk email": "junk", "deleted items": "trash" };

export async function hostedFolders(app: HostedMailApp, read: HostedRead): Promise<MailFolder[]> {
  if (app === "gmail") {
    const [data = {}] = await read([{ slug: "GMAIL_LIST_LABELS", args: { user_id: "me" } }]);
    const rows = list(data, "labels");
    if (!rows) throw incomplete();
    // Gmail also calls its categories and marks labels. Those are not places a person looks in.
    return rows.flatMap((row): MailFolder[] => {
      const ref = text(row.id), role = GMAIL_ROLES[ref];
      return ref && (role || text(row.type).toLowerCase() === "user") ? [{ ref, name: text(row.name) || ref, ...(role ? { role } : {}) }] : [];
    });
  }
  const [data = {}] = await read([{ slug: "OUTLOOK_LIST_MAIL_FOLDERS", args: { user_id: "me", top: 100 } }]);
  const rows = list(data, "value", "folders");
  if (!rows) throw incomplete();
  return rows.flatMap((row): MailFolder[] => {
    const ref = text(row.id), name = text(row.displayName), role = OUTLOOK_ROLES[name.toLowerCase()];
    const unread = row.unreadItemCount;
    return ref && name ? [{ ref, name, ...(role ? { role } : {}), ...(typeof unread === "number" && unread > 0 ? { unread } : {}) }] : [];
  });
}

function gmailText(data: Row): MailText {
  const headers = list(record(data.payload) ?? {}, "headers") ?? [];
  const header = (name: string) => text(headers.find(row => text(row.name).toLowerCase() === name)?.value);
  const { plain, html, files } = gmailParts(data);
  return { plain, html, files: files.map(name => ({ name })), to: text(data.to) || header("to"), cc: header("cc"), replyTo: header("reply-to"), messageId: header("message-id") };
}
function outlookText(data: Row): MailText {
  const body = record(data.body), content = text(body?.content);
  const html = /^html$/i.test(text(body?.contentType));
  return { plain: html ? "" : content, html: html ? content : "", to: people(data, "toRecipients"), cc: people(data, "ccRecipients"), replyTo: people(data, "replyTo"),
    messageId: text(data.internetMessageId), files: [], hasFiles: data.hasAttachments === true };
}

export async function hostedMessage(app: HostedMailApp, read: HostedRead, id: string): Promise<MailText> {
  if (app === "gmail") {
    const [data = {}] = await read([{ slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: { user_id: "me", message_id: id, format: "full" } }]);
    return gmailText(data);
  }
  const [data = {}] = await read([{ slug: "OUTLOOK_GET_MESSAGE", args: { user_id: "me", message_id: id,
    select: ["id", "subject", "from", "toRecipients", "ccRecipients", "replyTo", "internetMessageId", "body", "hasAttachments"] } }]);
  return outlookText(data);
}

const isFiled = (row: Row, inbox?: string) => !!inbox && text(row.parentFolderId) !== inbox;

/** Everything but what a person put away: drafts, junk and deleted mail. Gmail leaves the last two out by itself. */
const GMAIL_KEPT = "-in:drafts -in:chats";
/** `from` and `to` are in seconds, and count too. `bare`: without what the messages say. `without`: folders to leave out. `inbox`: which folder that is, for Outlook. */
export interface Stretch { from?: number; to?: number; limit: number; bare?: boolean; without: readonly string[]; inbox?: string }
export interface StretchFound { mail: { row: MailRow; text?: MailText }[]; oldest?: number; newest?: number; ended: boolean }

/** The newest messages between two moments, in one request. */
export async function hostedStretch(app: HostedMailApp, read: HostedRead, { from, to, limit, bare = false, without, inbox }: Stretch): Promise<StretchFound> {
  if (app === "gmail") {
    // Gmail reads a number as seconds. Neither moment counts for it, so each is one further out.
    const query = [GMAIL_KEPT, from === undefined ? "" : `after:${from - 1}`, to === undefined ? "" : `before:${to + 1}`].filter(Boolean).join(" ");
    const [data = {}] = await read([{ slug: "GMAIL_FETCH_EMAILS", args: { user_id: "me", query, max_results: limit, verbose: !bare, include_payload: !bare, include_spam_trash: false } }]);
    const rows = list(data, "messages");
    if (!rows) throw incomplete();
    const mail = rows.flatMap(row => gmailRow(row).map(item => ({ row: item, ...(bare ? {} : { text: gmailText(row) }) })));
    // A message that could not be read is left out, so a short answer may not be the last one.
    return { mail, ...ends(mail.map(({ row }) => row)), ended: rows.length < limit && !text(data.nextPageToken) };
  }
  const time = (seconds: number) => new Date(seconds * 1_000).toISOString().replace(".000Z", "Z");
  const filter = [from === undefined ? "" : `receivedDateTime ge ${time(from)}`, to === undefined ? "" : `receivedDateTime le ${time(to)}`].filter(Boolean).join(" and ");
  const [data = {}] = await read([{ slug: "OUTLOOK_LIST_MESSAGES", args: { user_id: "me", folder: "allfolders", ...(filter ? { filter } : {}), top: limit, orderby: ["receivedDateTime desc"],
    select: [...OUTLOOK_FIELDS, "toRecipients", "parentFolderId", ...(bare ? [] : ["ccRecipients", "replyTo", "internetMessageId", "body"])] } }]);
  const rows = list(data, "value", "messages");
  if (!rows) throw incomplete();
  const mail = rows.filter(row => !without.includes(text(row.parentFolderId))).flatMap(row => outlookRow(row).map(item => ({ row: { ...item, ...(isFiled(row, inbox) ? { filed: true } : {}) }, ...(bare ? {} : { text: outlookText(row) }) })));
  return { mail, ...ends(rows.map(row => ({ at: moment(row.receivedDateTime) }))), ended: rows.length < limit };
}
function ends(rows: readonly Pick<MailRow, "at">[]) {
  const times = rows.flatMap(({ at }) => at ? Math.floor(Date.parse(at) / 1_000) : []);
  return times.length ? { oldest: Math.min(...times), newest: Math.max(...times) } : {};
}

const IDS_AT_ONCE = 500;
/** Which messages are still there and how they are marked, newest first and without what is in them. Each answer is one step. */
export async function* hostedIds(app: HostedMailApp, read: HostedRead, without: readonly string[], inbox?: string): AsyncGenerator<{ ids: string[]; unread?: string[]; starred?: string[]; filed?: string[]; ended: boolean }, void> {
  if (app === "outlook") {
    for (let skip = 0; ; skip += IDS_AT_ONCE) {
      const [data = {}] = await read([{ slug: "OUTLOOK_LIST_MESSAGES", args: { user_id: "me", folder: "allfolders", top: IDS_AT_ONCE, skip, orderby: ["receivedDateTime desc"], select: ["id", "isRead", "isDraft", "flag", "parentFolderId"] } }]);
      const rows = list(data, "value", "messages");
      if (!rows) throw incomplete();
      const there = rows.filter(row => !without.includes(text(row.parentFolderId))).flatMap(row => outlookRow(row).map(item => ({ ...item, filed: isFiled(row, inbox) }))), ids = (some: MailRow[]) => some.map(({ ref }) => ref);
      yield { ids: ids(there), unread: ids(there.filter(row => row.unread)), starred: ids(there.filter(row => row.starred)), ...(inbox ? { filed: ids(there.filter(row => row.filed)) } : {}), ended: rows.length < IDS_AT_ONCE };
      if (rows.length < IDS_AT_ONCE) return;
    }
  }
  yield* gmailIds(read, GMAIL_KEPT);
}
/** Unread Gmail messages since a moment, in the inbox or `filed` elsewhere. A list of IDs doesn't say how each one is marked, so it is asked for. */
export const unreadIds = (read: HostedRead, since: number, filed: boolean) => gmailIds(read, `${GMAIL_KEPT} is:unread ${filed ? "-in:inbox" : "in:inbox"} after:${since - 1}`);
async function* gmailIds(read: HostedRead, query: string): AsyncGenerator<{ ids: string[]; ended: boolean }, void> {
  for (let token = ""; ;) {
    const [data = {}] = await read([{ slug: "GMAIL_FETCH_EMAILS", args: { user_id: "me", query, max_results: IDS_AT_ONCE, ids_only: true, include_spam_trash: false, ...(token ? { page_token: token } : {}) } }]);
    const rows = list(data, "messages");
    if (!rows) throw incomplete();
    token = text(data.nextPageToken);
    yield { ids: rows.map(gmailId).filter(Boolean), ended: !token };
    if (!token) return;
  }
}
