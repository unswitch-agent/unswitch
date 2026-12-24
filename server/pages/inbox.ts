// The Inbox page's mail: who wrote, about what and when, for the newest messages of each account. A message's text is read
// when the person opens it, and goes straight to their window. Nothing here is saved, and reading never marks anything as read.
import { createHash } from "node:crypto";
import { mailRef, readMailRef, type MailPlace } from "../../shared/page-changes.ts";
import { accountOnly, type FolderPage, type FolderRole, type InboxSource, isMailApp, type MailFolder, MAX_PAGE_MESSAGES, type OpenMessage, type PageAccount, type PageMessage, samePageAccount } from "../../shared/pages.ts";
import { translator } from "../../shared/messages.ts";
import { mailFolders, newestMail, oneFile, oneMessage } from "../connectors/direct/mail-page.ts";
import type { DirectMailAppId } from "../connectors/direct/mail-rules.ts";
import { listDirectSecrets } from "../connectors/direct/store.ts";
import { emailForPerson } from "../html-text.ts";
import { user, type UserState } from "../store/db.ts";
import { hostedReader } from "./hosted.ts";
import { hostedFolders, hostedMail, hostedMessage, type MailRow, type MailText } from "./hosted-mail.ts";
import { mailHtml } from "./mail-html.ts";
import { PageError } from "./page-error.ts";
import { type Look, lookAt, pageRefresher } from "./refresh.ts";
import { connected, inboxShelf } from "./shown-accounts.ts";

const MAX_TEXT = 200_000, MAX_FOLDERS = 100;
const clean = (value: string, length: number) => value.replace(/\p{Cf}/gu, "").replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, length);

/** Where each listed message is, by the ID its row has. A folder's list replaces the one it had before. */
type Known = { account: PageAccount; ref: string; folder: string };
const places = new WeakMap<UserState, Map<string, Known>>();
const INBOX = "";

/** A name that looks like an address could pretend to be someone else, so then the real address is shown. */
function sender(value: string): { from: string; address?: string } {
  const [, name = "", address = value] = /^([^<]*)<([^<>]+)>\s*$/.exec(value.trim()) ?? [];
  const plain = clean(name.replace(/^\s*"|"\s*$/g, ""), 120), where = clean(address, 254);
  return { from: plain && !plain.includes("@") ? plain : where.slice(0, 120), ...(where.includes("@") ? { address: where } : {}) };
}

export const secretOf = (app: DirectMailAppId, account: PageAccount) => {
  const secret = listDirectSecrets(app).find(item => item.id === account.accountId && item.connectedAt === account.connectedAt);
  if (!secret) throw new Error("This account is no longer connected.");
  return secret;
};

/** The person's own address in an account, when its name is one. */
function ownAddress(state: UserState, account: PageAccount): string | undefined {
  const { app } = account;
  if (isMailApp(app) && app !== "gmail" && app !== "outlook") return secretOf(app, account).email;
  const label = connected(state, account).account?.label.trim();
  return label && /^[^\s@]+@[^\s@]+$/.test(label) ? label : undefined;
}

async function newest(userId: string, { account, signal, run }: Look, folder?: string): Promise<MailRow[]> {
  const { app } = account;
  if (!isMailApp(app)) throw new Error("This account has no mail.");
  if (app === "gmail" || app === "outlook") return run(() => hostedMail(app, hostedReader(userId, account.accountId, signal), MAX_PAGE_MESSAGES, folder));
  const { authorize, read } = newestMail(app, secretOf(app, account), MAX_PAGE_MESSAGES, folder);
  return (await run(read, authorize)).map(({ uid, uidValidity, from, to, subject, receivedAt, unread }) => ({
    ref: mailRef({ folder: folder ?? "INBOX", uid, uidValidity }), unread, ...(receivedAt ? { at: new Date(receivedAt).toISOString() } : {}), to,
    // The assistant's tools name what is missing in English. The page says it in the person's language.
    sender: from === "(unknown sender)" ? "" : from, subject: subject === "(no subject)" ? "" : subject,
  }));
}

/** Rows for the window, and a note of where each message is so it can be opened. */
function listed(userId: string, source: PageAccount, folder: string, rows: readonly MailRow[]): PageMessage[] {
  const state = user(userId), account = accountOnly(source), t = translator(state.settings.locale);
  const known = places.get(state) ?? new Map<string, Known>();
  for (const [id, place] of known) if (place.folder === folder && samePageAccount(place.account, account)) known.delete(id);
  places.set(state, known);
  const own = folder ? ownAddress(state, account)?.toLowerCase() : undefined;
  return rows.slice(0, MAX_PAGE_MESSAGES).map((row): PageMessage => {
    const id = createHash("sha256").update(JSON.stringify([account, row.ref])).digest("hex").slice(0, 24);
    known.set(id, { account, ref: row.ref, folder });
    const { from, address } = sender(row.sender), preview = clean(row.preview ?? "", 300);
    // In Sent and Drafts every sender is the person. Whom they wrote to says more.
    const to = own && address?.toLowerCase() === own && row.to ? clean(sender(/^[^<]*<[^<>]+>/.exec(row.to)?.[0] ?? row.to.split(",")[0] ?? "").from, 120) : "";
    return {
      id, ref: row.ref, from: to ? t("pages.toPerson", { name: to }) : from || t("pages.noSender"), subject: clean(row.subject, 300) || t("pages.noSubject"),
      ...(address ? { address } : {}), ...(row.at ? { at: row.at } : {}), ...(row.unread ? { unread: true } : {}), ...(preview ? { preview } : {}),
    };
  });
}

export const refreshInbox = pageRefresher(inboxShelf, async (userId, look): Promise<InboxSource> =>
  ({ ...accountOnly(look.account), messages: listed(userId, look.account, INBOX, await newest(userId, look)) }));

const ROLES: Record<string, FolderRole> = { "\\Inbox": "inbox", "\\Flagged": "starred", "\\Drafts": "drafts", "\\Sent": "sent", "\\Archive": "archive", "\\All": "all", "\\Junk": "junk", "\\Trash": "trash" };

/** One account's folders, looked up when the person asks for them. */
export async function inboxFolders(userId: string, account: PageAccount): Promise<{ folders: MailFolder[] }> {
  const { app } = account;
  if (!isMailApp(app)) throw new PageError(404, "This account has no mail.");
  const answer = await lookAt(inboxShelf, userId, account, async ({ signal, run }): Promise<MailFolder[]> => {
    if (app === "gmail" || app === "outlook") return run(() => hostedFolders(app, hostedReader(userId, account.accountId, signal)));
    const { authorize, read } = mailFolders(app, secretOf(app, account));
    return (await run(read, authorize)).map(({ path, specialUse, unseen }) => {
      const role = path.toUpperCase() === "INBOX" ? "inbox" : specialUse ? ROLES[specialUse] : undefined;
      // Some servers keep every folder below the inbox. That says nothing to a person.
      const name = path.replace(/^(?:INBOX[./](?=.)|\[(?:Gmail|Google Mail)\]\/)/i, "").replace(/[/]/g, " / ");
      return { ref: path, name: clean(name, 120) || path, ...(role ? { role } : {}), ...(unseen && role !== "trash" && role !== "junk" ? { unread: unseen } : {}) };
    });
  });
  if (!answer) throw new PageError(409, "The folders could not be read.");
  return { folders: answer.found.slice(0, MAX_FOLDERS) };
}

/** The newest messages of one folder. They go to the window and are not kept. */
export async function folderMessages(userId: string, account: PageAccount, folder: string): Promise<FolderPage> {
  const answer = await lookAt(inboxShelf, userId, account, look => newest(userId, look, folder));
  if (!answer) throw new PageError(409, "This folder could not be read.");
  return { messages: listed(userId, account, folder, answer.found), ...(answer.found.length >= MAX_PAGE_MESSAGES ? { partial: true } : {}) };
}

function placeOf(userId: string, id: string): { account: PageAccount; app: PageAccount["app"]; place: MailPlace } {
  const known = places.get(user(userId))?.get(id);
  const place = known && readMailRef(known.account.app, known.ref);
  if (!known || !place || !inboxShelf.read(user(userId)).some(source => samePageAccount(source, known.account))) throw new PageError(404, "This message is no longer here.");
  return { account: known.account, app: known.account.app, place };
}

async function textOf(userId: string, { account, signal, run }: Look, place: MailPlace): Promise<MailText> {
  const { app } = account;
  if (!isMailApp(app)) throw new Error("This account has no mail.");
  if (app === "gmail" || app === "outlook") {
    if (!("id" in place)) throw new Error("This message is no longer here.");
    return run(() => hostedMessage(app, hostedReader(userId, account.accountId, signal), place.id));
  }
  if ("id" in place) throw new Error("This message is no longer here.");
  const { authorize, read } = oneMessage(app, secretOf(app, account), place);
  const { text, html, to, cc, replyTo, messageId, attachments, pictures } = await run(read, authorize);
  return { plain: text, html, to, cc, replyTo, messageId, pictures, files: attachments.map(({ part, filename = "", contentType, size }) => ({ name: filename, type: contentType, size, part })) };
}

/** Messages the person is on, with where each one is. A folder is not kept, so its list is looked up again. */
export async function messagesOnPage(userId: string, ids: readonly string[]): Promise<{ account: PageAccount; place: MailPlace; message: PageMessage }[]> {
  const known = places.get(user(userId)), wanted = ids.flatMap(id => known?.get(id) ?? []);
  const lists = [...new Map(wanted.map(place => [JSON.stringify([place.account, place.folder]), place])).values()];
  const rows = (await Promise.all(lists.map(async ({ account, folder }) => folder === INBOX
    ? inboxShelf.read(user(userId)).find(source => samePageAccount(source, account))?.messages ?? []
    : (await folderMessages(userId, account, folder)).messages))).flat();
  return ids.flatMap(id => {
    const message = rows.find(row => row.id === id);
    return message && places.get(user(userId))?.has(id) ? [{ ...placeOf(userId, id), message }] : [];
  });
}

/** Reads one message of the list for the person who opened it. */
export async function openMessage(userId: string, id: string): Promise<OpenMessage> {
  const { account, place } = placeOf(userId, id);
  const answer = await lookAt(inboxShelf, userId, account, look => textOf(userId, look, place));
  if (!answer) throw new PageError(409, "This message could not be read.");
  const { plain, html, to, cc = "", replyTo = "", messageId = "", files, hasFiles, pictures = [] } = answer.found;
  const { text, links } = emailForPerson(plain, html);
  const rich = mailHtml(html);
  const inside = rich?.inside.map(cid => pictures.find(item => item.cid === cid)?.part ?? null) ?? [];
  const named = files.map(file => ({ ...file, name: clean(file.name, 200) })).filter(({ name, part }) => name && !(part && inside.includes(part)));
  const own = ownAddress(user(userId), account);
  const line = (name: "to" | "cc" | "replyTo", value: string) => { const short = clean(value, 8_000); return short ? { [name]: short } : {}; };
  return {
    text: text.slice(0, MAX_TEXT), links, files: named, ...line("to", to), ...line("cc", cc), ...line("replyTo", replyTo), ...(own ? { own } : {}),
    ...(rich ? { html: rich.html, ...(rich.pictures.length ? { pictures: rich.pictures } : {}), ...(inside.length ? { inside } : {}) } : {}),
    ...(/^<[^<>\s]+>$/.test(messageId.trim()) ? { messageId: messageId.trim() } : {}),
    ...(hasFiles || files.some(file => !file.name.trim()) ? { hasFiles: true } : {}), ...(text.length > MAX_TEXT ? { cut: true } : {}),
  };
}

/** A file or picture of a message, for the person who asked for it. */
export async function messageFile(userId: string, id: string, part: string): Promise<{ name: string; bytes: Buffer }> {
  const { account, app, place } = placeOf(userId, id);
  if (!/^\d+(?:\.\d+)*$/.test(part) || "id" in place || !isMailApp(app) || app === "gmail" || app === "outlook") throw new PageError(404, "This file is not available here.");
  const answer = await lookAt(inboxShelf, userId, account, ({ run }) => {
    const { authorize, read } = oneFile(app, secretOf(app, account), place, part);
    return run(read, authorize);
  });
  if (!answer) throw new PageError(409, "This file could not be read.");
  return { name: answer.found.filename, bytes: Buffer.from(answer.found.data, "base64") };
}
