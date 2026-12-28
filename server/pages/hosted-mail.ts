// Gmail and Outlook messages for the Inbox page: folders, a list without the messages' text, or the text of one.
import type { InboxMessage } from "@unswitch/cards/tiles";
import type { FolderRole, MailApp, MailFolder } from "../../shared/pages.ts";
import { record } from "../connectors/composio/batch-result.ts";
import { gmailParts } from "../connectors/composio/payload.ts";
import { type HostedRead, list, type Row, text } from "./hosted.ts";
import type { MailText } from "./mail-store.ts";

type HostedMailApp = Extract<MailApp, "gmail" | "outlook">;
/** One message as its account lists it. `sender` and `to` may be a name, an address, or both. */
export interface MailRow extends Pick<InboxMessage, "at" | "files" | "preview" | "starred" | "unread"> { ref: string; sender: string; subject: string; to?: string }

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
  return rows.flatMap((row): MailRow[] => {
    const ref = text(row.messageId) || text(row.id);
    const labels: unknown = row.labelIds, files = list(row, "attachmentList")?.length;
    return ref ? [{ ref, sender: text(row.sender), to: text(row.to), subject: text(row.subject), at: moment(row.messageTimestamp ?? row.internalDate),
      ...(Array.isArray(labels) ? { unread: labels.includes("UNREAD"), starred: labels.includes("STARRED") } : {}), ...(files ? { files } : {}), preview: text(record(row.preview)?.body) || text(row.snippet) }] : [];
  });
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
  return rows.flatMap((row): MailRow[] => {
    const ref = text(row.id);
    return !ref || row.isDraft === true ? [] : [{ ref, sender: person(row.from), to: people(row, "toRecipients"), subject: text(row.subject), at: moment(row.receivedDateTime),
      ...(typeof row.isRead === "boolean" ? { unread: !row.isRead } : {}), starred: record(row.flag)?.flagStatus === "flagged",
      ...(row.hasAttachments === true ? { files: true } : {}), preview: text(row.bodyPreview) }];
  });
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

export async function hostedMessage(app: HostedMailApp, read: HostedRead, id: string): Promise<MailText> {
  if (app === "gmail") {
    const [data = {}] = await read([{ slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: { user_id: "me", message_id: id, format: "full" } }]);
    const headers = list(record(data.payload) ?? {}, "headers") ?? [];
    const header = (name: string) => text(headers.find(row => text(row.name).toLowerCase() === name)?.value);
    const { plain, html, files } = gmailParts(data);
    return { plain, html, files: files.map(name => ({ name })), to: text(data.to) || header("to"), cc: header("cc"), replyTo: header("reply-to"), messageId: header("message-id") };
  }
  const [data = {}] = await read([{ slug: "OUTLOOK_GET_MESSAGE", args: { user_id: "me", message_id: id,
    select: ["id", "subject", "from", "toRecipients", "ccRecipients", "replyTo", "internetMessageId", "body", "hasAttachments"] } }]);
  const body = record(data.body), content = text(body?.content);
  const html = /^html$/i.test(text(body?.contentType));
  return { plain: html ? "" : content, html: html ? content : "", to: people(data, "toRecipients"), cc: people(data, "ccRecipients"), replyTo: people(data, "replyTo"),
    messageId: text(data.internetMessageId), files: [], hasFiles: data.hasAttachments === true };
}
