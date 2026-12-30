// The Inbox page's mail: who wrote, about what and when, for the newest messages of each account, and the text of one the
// person opens. mail-store.ts keeps what was read, so the next look at it is immediate, and keep-mail.ts brings older mail to
// this computer. Reading never marks anything as read.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mailRef, readMailRef, type MailPlace } from "../../shared/page-changes.ts";
import { accountOnly, type FolderPage, type FolderRole, type InboxSource, isFreeToRead, isMailApp, type MailFolder, type MailFound, type MailUnread, MAX_UNREAD, MAX_MAIL_QUERY, MAX_PAGE_MESSAGES, type OpenMessage, type PageAccount, type PageMessage, sameMailboxTwice, samePageAccount } from "../../shared/pages.ts";
import { translator } from "../../shared/messages.ts";
import { mailFolders, newestMail, oneFile, oneMessage } from "../connectors/direct/mail-page.ts";
import type { ReadMailBodyResult } from "../broker/direct-mail-transport.ts";
import type { DirectMailAppId } from "../connectors/direct/mail-rules.ts";
import { listDirectSecrets } from "../connectors/direct/store.ts";
import { emailForPerson } from "../html-text.ts";
import { user, type UserState } from "../store/db.ts";
import { type FoundRow, keptMail, type MailText } from "../store/kept-mail.ts";
import { hostedReader } from "./hosted.ts";
import { hostedFolders, hostedMail, hostedMessage, type MailRow, type MailWish } from "./hosted-mail.ts";
import { mailHtml } from "./mail-html.ts";
import { findByMessageId, findMail, findOpened, keepFolders, keepList, keepText, knownRows, mailBox } from "./mail-store.ts";
import { lookEvery, Pace } from "./pace.ts";
import { PageError } from "./page-error.ts";
import { type Look, lookAt, pageRefresher } from "./refresh.ts";
import { connected, inboxShelf } from "./shown-accounts.ts";

const MAX_TEXT = 200_000, MAX_FOLDERS = 100;
const clean = (value: string, length: number) => value.replace(/\p{Cf}/gu, "").replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, length);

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

async function newest(userId: string, { account, signal, run }: Look, { folder, query, messageId }: MailWish = {}): Promise<MailRow[]> {
  const { app } = account, path = folder ?? "INBOX";
  if (!isMailApp(app)) throw new Error("This account has no mail.");
  if (app === "gmail" || app === "outlook") return run(() => hostedMail(app, hostedReader(userId, account.accountId, signal), MAX_PAGE_MESSAGES, { folder, query, messageId }));
  // What a message says never changes, so its first words are read once.
  const known = knownRows(user(userId), account);
  const places = [...known.keys()].flatMap(ref => { const place = readMailRef(app, ref); return place && "uid" in place && place.folder === path ? [place] : []; });
  const { authorize, read } = newestMail(app, secretOf(app, account), MAX_PAGE_MESSAGES, path, places, { words: query?.split(" ").slice(0, 8), messageId });
  return (await run(read, authorize)).map(({ uid, uidValidity, from, to, subject, receivedAt, unread, flagged, preview, files }) => {
    const ref = mailRef({ folder: path, uid, uidValidity }), before = known.get(ref);
    return {
      ref, unread, starred: flagged, ...(receivedAt ? { at: new Date(receivedAt).toISOString() } : {}), to, preview: preview ?? before?.preview, files: files ?? before?.files,
      // The assistant's tools name what is missing in English. The page says it in the person's language.
      sender: from === "(unknown sender)" ? "" : from, subject: subject === "(no subject)" ? "" : subject,
    };
  });
}

/** A link says little in so few words, and one can sign its reader in. Lines, padding and notes to mail programs that newsletters start with say nothing. */
export const firstWords = (value: string) => clean(value.replace(/<!--[\s\S]*?(?:-->|$)/g, " ").replace(/[<([]?\bhttps?:\/\/[^\s<>()[\]]*[>)\]]?/gi, " ").replace(/\u034F/g, "").replace(/([-_=*~#.·•])\1{3,}/g, " "), 300);

/** Rows for the window. `ref` says where a message is, so it can be opened. */
function listed(userId: string, source: PageAccount, rows: readonly MailRow[], inbox = false, most = MAX_PAGE_MESSAGES): PageMessage[] {
  const state = user(userId), account = accountOnly(source), t = translator(state.settings.locale);
  const own = inbox ? undefined : ownAddress(state, account)?.toLowerCase();
  return rows.slice(0, most).map((row): PageMessage => {
    const id = createHash("sha256").update(JSON.stringify([account, row.ref])).digest("hex").slice(0, 24);
    const { from, address } = sender(row.sender), preview = firstWords(row.preview ?? "");
    // In Sent and Drafts every sender is the person. Whom they wrote to says more.
    const to = own && address?.toLowerCase() === own && row.to ? clean(sender(/^[^<]*<[^<>]+>/.exec(row.to)?.[0] ?? row.to.split(",")[0] ?? "").from, 120) : "";
    return {
      id, ref: row.ref, from: to ? t("pages.toPerson", { name: to }) : from || t("pages.noSender"), subject: clean(row.subject, 300) || t("pages.noSubject"),
      ...(address ? { address } : {}), ...(row.at ? { at: row.at } : {}), ...(row.unread ? { unread: true } : {}), ...(row.starred ? { starred: true } : {}),
      ...(row.files ? { files: row.files } : {}), ...(preview ? { preview } : {}),
    };
  });
}

export const refreshInbox = pageRefresher(inboxShelf, async (userId, look): Promise<InboxSource> =>
  ({ ...accountOnly(look.account), messages: listed(userId, look.account, await newest(userId, look), true) }));

const ROLES: Record<string, FolderRole> = { "\\Inbox": "inbox", "\\Flagged": "starred", "\\Drafts": "drafts", "\\Sent": "sent", "\\Archive": "archive", "\\All": "all", "\\Junk": "junk", "\\Trash": "trash" };

export async function foldersOf(userId: string, { account, signal, run }: Look): Promise<MailFolder[]> {
  const { app } = account;
  if (!isMailApp(app)) throw new Error("This account has no mail.");
  if (app === "gmail" || app === "outlook") return run(() => hostedFolders(app, hostedReader(userId, account.accountId, signal)));
  const { authorize, read } = mailFolders(app, secretOf(app, account));
  return (await run(read, authorize)).map(({ path, specialUse, unseen }) => {
    const role = path.toUpperCase() === "INBOX" ? "inbox" : specialUse ? ROLES[specialUse] : undefined;
    // Some servers keep every folder below the inbox. That says nothing to a person.
    const name = path.replace(/^(?:INBOX[./](?=.)|\[(?:Gmail|Google Mail)\]\/)/i, "").replace(/[/]/g, " / ");
    return { ref: path, name: clean(name, 120) || path, ...(role ? { role } : {}), ...(unseen && role !== "trash" && role !== "junk" ? { unread: unseen } : {}) };
  });
}

/** What is kept of an account, as long as the page shows it. */
function keptOf(userId: string, account: PageAccount) {
  const state = user(userId);
  if (!inboxShelf.read(state).some(source => samePageAccount(source, account))) throw new PageError(404, "This account is not shown here.");
  return mailBox(state, account);
}

/** One account's folders. `kept`: as they were last time, when they are known. */
export async function inboxFolders(userId: string, account: PageAccount, kept = false): Promise<{ folders: MailFolder[]; kept?: true }> {
  const known = keptOf(userId, account).folders;
  if (kept && known) return { folders: known, kept: true };
  const answer = await lookAt(inboxShelf, userId, account, look => foldersOf(userId, look));
  if (!answer) throw new PageError(409, "The folders could not be read.");
  const folders = answer.found.slice(0, MAX_FOLDERS);
  keepFolders(user(userId), account, folders);
  return { folders };
}

const folderPace = new Pace();
/**
 * The newest messages of one folder. `kept`: as they were last time, when they are known. `due`: the same, unless the
 * folder is open for long enough to be looked at again. Nobody asked for that look, so when it fails the known ones stay.
 */
export async function folderMessages(userId: string, account: PageAccount, folder: string, when: "now" | "kept" | "due" = "now"): Promise<FolderPage> {
  const known = () => keptOf(userId, account).lists.get(folder);
  const last = known(), key = JSON.stringify([userId, accountOnly(account), folder]), now = Date.now();
  if (last && (when === "kept" || when === "due" && !folderPace.due(key, lookEvery("page", isFreeToRead(account.app)), now, last.checkedAt))) return last;
  for (let round = 1; ; round++) {
    const before = refreshInbox.changes(userId, account);
    folderPace.began(key, now);
    const answer = await lookAt(inboxShelf, userId, account, look => newest(userId, look, { folder }), { quiet: when === "due", part: true });
    folderPace.ended(key, !!answer);
    const overtaken = refreshInbox.changes(userId, account) !== before, list = known();
    // The known list followed whatever overtook this look, and the look itself may not have. Without one it is read again.
    if (list && (overtaken || !answer && when === "due")) return list;
    if (!answer) throw new PageError(409, "This folder could not be read.");
    if (overtaken && round < 3) continue;
    const page: FolderPage = { messages: listed(userId, account, answer.found), ...(answer.found.length >= MAX_PAGE_MESSAGES ? { partial: true } : {}), checkedAt: Date.now() };
    // Nothing is written for a folder that is as it was.
    if (list && isDeepStrictEqual({ ...list, checkedAt: page.checkedAt }, page)) list.checkedAt = page.checkedAt;
    else keepList(user(userId), account, folder, page);
    return page;
  }
}

/** Where to look when no folder is named. A mail server searches one folder at a time, so the ones people file things in come first. */
async function searchedFolders(userId: string, look: Look): Promise<(string | undefined)[]> {
  if (look.account.app === "gmail" || look.account.app === "outlook") return [undefined];
  let { folders } = mailBox(user(userId), look.account);
  if (!folders) keepFolders(user(userId), look.account, folders = (await foldersOf(userId, look)).slice(0, MAX_FOLDERS));
  const of = (role: FolderRole) => folders.find(folder => folder.role === role)?.ref;
  const all = of("all");
  return all ? [all] : ["INBOX", of("archive"), of("sent")].filter(folder => folder !== undefined);
}

/** Looks in every account on the page, or in the folder that is open. An account that fails leaves the others alone. */
async function lookFor(userId: string, wish: Omit<MailWish, "folder">, only?: { account: PageAccount; folder: string }): Promise<{ found: MailFound[] }> {
  const accounts = inboxShelf.read(user(userId)).filter(source => source.problem !== "off" && (!only || samePageAccount(source, only.account))).map(accountOnly);
  return { found: await Promise.all(accounts.map(async (account): Promise<MailFound> => {
    const answer = await lookAt(inboxShelf, userId, account, async look => {
      const rows: MailRow[] = [];
      for (const folder of only ? [only.folder] : await searchedFolders(userId, look)) rows.push(...await newest(userId, look, { folder, ...wish }));
      return rows.sort((a, b) => Date.parse(b.at ?? "") - Date.parse(a.at ?? "") || 0);
    }, { part: true });
    if (!answer) return { ...account, messages: [], problem: true };
    const messages = listed(userId, account, answer.found);
    keepList(user(userId), account, null, { messages });
    return { ...account, messages };
  })) };
}

export async function searchMail(userId: string, words: string, only?: { account: PageAccount; folder: string }): Promise<{ found: MailFound[] }> {
  const query = clean(words, MAX_MAIL_QUERY);
  if (!query) throw new PageError(400, "Say what to look for.");
  return lookFor(userId, { query }, only);
}
const keptRow = ({ ref, from, to, subject, at, files, preview, unread, starred }: FoundRow): MailRow =>
  ({ ref, sender: from, to, subject, ...(at ? { at: new Date(at).toISOString() } : {}), ...(files ? { files } : {}), preview, unread, starred });
/** Messages of the mail that is kept here. They get the place of a search, so one of them can be opened. */
async function inKept(userId: string, account: PageAccount, wish: { words?: string; messageId?: string; folder?: string }): Promise<MailFound> {
  const state = user(userId), rows = await keptMail(state, account).find({ ...wish, limit: MAX_PAGE_MESSAGES });
  const messages = listed(userId, account, rows.map(keptRow));
  // Where nothing more than the list is kept, there is still what the person opened.
  if (!rows.length && wish.words && !wish.folder) messages.push(...findOpened(state, account, wish.words));
  if (messages.length) keepList(state, account, null, { messages });
  return { ...accountOnly(account), messages };
}
/** Looks in the mail that is kept on this computer. Nothing is asked over a connection, so it works without one. */
export async function searchKept(userId: string, words: string, only?: { account: PageAccount; folder: string }): Promise<{ found: MailFound[] }> {
  const query = clean(words, MAX_MAIL_QUERY);
  const accounts = query ? inboxShelf.read(user(userId)).filter(source => source.problem !== "off" && (!only || samePageAccount(source, only.account))) : [];
  return { found: await Promise.all(accounts.map(account => inKept(userId, account, { words: query, folder: only?.folder }))) };
}

/**
 * The unread mail that is kept on this computer beyond what the page lists: of the inboxes, or of the folder that is open.
 * With words, wherever they are found, as in a search. `limit`: how many rows of each account. `more` says how many are left.
 */
export async function unreadKept(userId: string, words: string, limit: number, only?: { account: PageAccount; folder: string }): Promise<{ found: MailUnread[] }> {
  const state = user(userId), query = clean(words, MAX_MAIL_QUERY), most = Math.min(Math.max(0, Math.trunc(limit) || 0), MAX_UNREAD);
  const shown = inboxShelf.read(state).filter(source => source.problem !== "off");
  // One mailbox that is connected twice is in the list once.
  const accounts = shown.filter((source, index) => only ? samePageAccount(source, only.account) : !shown.slice(0, index).some(other => sameMailboxTwice([other, source])));
  return { found: await Promise.all(accounts.map(async (source): Promise<MailUnread> => {
    const account = accountOnly(source), box = mailBox(state, account), kept = keptMail(state, account), hosted = !isFreeToRead(account.app);
    const inbox = !only || only.folder === "INBOX" || box.folders?.find(({ ref }) => ref === only.folder)?.role === "inbox";
    // The ID of a hosted message doesn't say in which folder it is, only the inbox is told apart.
    if (hosted && !inbox) return { ...account, messages: [], more: 0 };
    const list = (only && box.lists.get(only.folder) || (inbox ? box.inbox : undefined))?.messages ?? [], listing = new Map(list.map(message => [message.ref, message]));
    // The newest of a hosted inbox are all in the list. One that came later than its last and isn't there was filed away since.
    const last = !hosted || !list.length ? Infinity : list.length < MAX_PAGE_MESSAGES ? -Infinity : Math.min(...list.map(({ at }) => at ? Date.parse(at) : Infinity));
    let refs: string[];
    if (query) {
      const rows = await kept.find({ words: query, folder: hosted ? undefined : only?.folder, unread: true, limit: Infinity });
      const there = hosted && only ? new Set((await kept.unreadIn()).map(({ ref }) => ref)) : undefined;
      refs = rows.flatMap(({ ref }) => (listing.get(ref)?.unread ?? !listing.has(ref)) && (!there || there.has(ref)) ? [ref] : []);
    } else refs = (await kept.unreadIn(hosted ? undefined : only?.folder ?? "INBOX")).flatMap(({ ref, at }) => listing.has(ref) || at > last ? [] : [ref]);
    const messages = most ? listed(userId, account, (await kept.rows(refs.slice(0, most))).map(keptRow), !only && !query, most) : [];
    if (messages.length) keepList(state, account, null, { messages });
    return { ...account, messages, more: refs.length - messages.length };
  })) };
}

/** The email that a task or an event links to. */
export async function linkedMessage(userId: string, messageId: string): Promise<{ found: MailFound[] }> {
  const state = user(userId), known = findByMessageId(state, messageId);
  if (known) return { found: [{ ...accountOnly(known.account), messages: [known.message] }] };
  for (const account of state.pages?.inbox ?? []) {
    const found = await inKept(userId, account, { messageId });
    if (found.messages.length) return { found: [found] };
  }
  return lookFor(userId, { messageId });
}

function placeOf(userId: string, id: string): { account: PageAccount; app: PageAccount["app"]; place: MailPlace; message: PageMessage } {
  const known = findMail(user(userId), id);
  const place = known && readMailRef(known.account.app, known.message.ref);
  if (!known || !place) throw new PageError(404, "This message is no longer here.");
  return { ...known, app: known.account.app, place };
}

export const directText = ({ text, html, to, cc, replyTo, messageId, attachments, pictures }: ReadMailBodyResult): MailText =>
  ({ plain: text, html, to, cc, replyTo, messageId, pictures, files: attachments.map(({ part, filename = "", contentType, size }) => ({ name: filename, type: contentType, size, part })) });

async function textOf(userId: string, { account, signal, run }: Look, place: MailPlace): Promise<MailText> {
  const { app } = account;
  if (!isMailApp(app)) throw new Error("This account has no mail.");
  if (app === "gmail" || app === "outlook") {
    if (!("id" in place)) throw new Error("This message is no longer here.");
    return run(() => hostedMessage(app, hostedReader(userId, account.accountId, signal), place.id));
  }
  if ("id" in place) throw new Error("This message is no longer here.");
  const { authorize, read } = oneMessage(app, secretOf(app, account), place);
  return directText(await run(read, authorize));
}

/** Messages the person is on, with where each one is. */
export const messagesOnPage = (userId: string, ids: readonly string[]) =>
  ids.flatMap(id => findMail(user(userId), id) ? [placeOf(userId, id)] : []);

/** One message of a list, for the person who opened it. */
export async function openMessage(userId: string, id: string): Promise<OpenMessage> {
  const { account, place, message } = placeOf(userId, id);
  let found = mailBox(user(userId), account).texts.get(message.ref) ?? (await keptMail(user(userId), account).text(message.ref))?.text;
  if (!found) {
    const answer = await lookAt(inboxShelf, userId, account, look => textOf(userId, look, place), { part: true });
    if (!answer) throw new PageError(409, "This message could not be read.");
    found = answer.found;
    keepText(user(userId), account, message.ref, found);
  }
  const { plain, html, to, cc = "", replyTo = "", messageId = "", files, hasFiles, pictures = [] } = found;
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
  }, { part: true });
  if (!answer) throw new PageError(409, "This file could not be read.");
  return { name: answer.found.filename, bytes: Buffer.from(answer.found.data, "base64") };
}
