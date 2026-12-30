// What the Inbox page knows of each account: the newest messages, its folders, the folders that were opened, and the text of
// messages in those lists. It is in memory and in one encrypted file for each account, and goes away with the account. A text
// stays only as long as its message is in a list, so what leaves the mailbox leaves this computer too. The mail that is kept
// to be searched is in kept-mail.ts. It follows the same changes and goes away at the same moments.
import { isRecord } from "../../shared/record.ts";
import { afterChange, changesFolder, changesInbox, type MailChange } from "../../shared/page-changes.ts";
import { type FolderPage, type InboxSource, isFreeToRead, type MailFolder, type PageAccount, type PageMessage } from "../../shared/pages.ts";
import { foldSearchText } from "../../shared/skill-categories.ts";
import { emailForPerson } from "../html-text.ts";
import { DATA_DIR, user, type UserState } from "../store/db.ts";
import { accountKey, closeKeptMail, forgetKeptMail, keptMail, type MailText } from "../store/kept-mail.ts";
import { keepMailCaches, loadMailCache, saveMailCache } from "../store/sealed-mail-cache.ts";

type InboxList = Omit<InboxSource, keyof PageAccount>;
interface MailBox {
  inbox?: InboxList;
  folders?: MailFolder[];
  /** By folder. */
  lists: Map<string, FolderPage>;
  /** What the last searches found, the newest last. Two windows can each show another one, and so can one whose answers cross. */
  searches: readonly FolderPage[];
  texts: Map<string, MailText>;
}
/** Raised when what is kept changes shape. An older copy is then read from the account again. */
const VERSION = 2;
const MAX_LISTS = 8, MAX_SEARCHES = 8, MAX_TEXTS = 5_000_000, MAX_TEXT = 600_000, SOON = 2_000;

const boxes = new WeakMap<UserState, Map<string, MailBox>>();
const keyOf = accountKey;
const length = ({ plain, html }: MailText) => plain.length + html.length;
const rowsOf = (box: MailBox, searches = box.searches) => [box.inbox, ...box.lists.values(), ...searches].flatMap(list => list?.messages ?? []);

function restored(value: unknown): MailBox {
  // Written by this app and sealed, so only its age is in question.
  if (!isRecord(value) || value.version !== VERSION) return { lists: new Map(), searches: [], texts: new Map() };
  const { inbox, folders, lists, texts } = value as Pick<MailBox, "inbox" | "folders"> & { lists: [string, FolderPage][]; texts: [string, MailText][] };
  return { inbox, folders, lists: new Map(lists), searches: [], texts: new Map(texts) };
}

export function mailBox(state: UserState, account: PageAccount): Readonly<MailBox> {
  const known = boxes.get(state) ?? new Map<string, MailBox>(), key = keyOf(account);
  boxes.set(state, known);
  const box = known.get(key) ?? restored(loadMailCache(DATA_DIR, key));
  known.set(key, box);
  return box;
}

function write(key: string, box: MailBox) {
  // What a search found is for this visit only.
  const listed = new Set(rowsOf(box, []).map(message => message.ref));
  saveMailCache(DATA_DIR, key, { version: VERSION, inbox: box.inbox, folders: box.folders, lists: [...box.lists], texts: [...box.texts].filter(([ref]) => listed.has(ref)) });
}

const waiting = new Map<string, NodeJS.Timeout>();
/** Changes what is kept of an account, and writes it down shortly after, unless it is `passing`. */
function keepMail(state: UserState, account: PageAccount, change: (box: MailBox) => void, passing = false): void {
  const box = mailBox(state, account), key = keyOf(account);
  change(box);
  for (const name of [...box.lists.keys()].slice(0, -MAX_LISTS)) box.lists.delete(name);
  const listed = new Set(rowsOf(box).map(message => message.ref));
  let size = 0;
  for (const [ref, text] of [...box.texts].reverse()) {
    size += length(text);
    if (!listed.has(ref) || size > MAX_TEXTS) box.texts.delete(ref);
  }
  if (passing) return;
  clearTimeout(waiting.get(key));
  // An account that was hidden, or a profile that was reset in between, is not written again.
  const timer = setTimeout(() => { waiting.delete(key); if (boxes.get(state)?.get(key) === box) write(key, box); }, SOON);
  timer.unref();
  waiting.set(key, timer);
}

/** The inbox as it was last read. A look that brought nothing at all takes everything else of the account along. */
export function keepInbox(state: UserState, { messages, checkedAt, problem, partial, ...account }: InboxSource) {
  const { inbox } = mailBox(state, account);
  if (inbox && inbox.messages === messages && inbox.checkedAt === checkedAt && inbox.problem === problem) return;
  // What is new may not be among the kept mail yet, and what is gone may still be there. A withdrawn permission ends all of it.
  if (!checkedAt) forgetKeptMail(state, account);
  else if (inbox?.messages !== messages) keptMail(state, account).folders.delete("INBOX");
  keepMail(state, account, box => {
    box.inbox = { messages, ...(checkedAt ? { checkedAt } : {}), ...(problem ? { problem } : {}), ...(partial ? { partial } : {}) };
    if (checkedAt) return;
    box.folders = undefined;
    box.lists.clear();
    box.searches = [];
  });
}
/** The inbox was read and nothing in it is new. The moment goes into the file with the next change. */
export function inboxLooked(state: UserState, account: PageAccount, at: number) {
  const { inbox } = mailBox(state, account), { folders } = keptMail(state, account), covered = folders.get("INBOX");
  if (inbox) inbox.checkedAt = at;
  if (covered) folders.set("INBOX", { ...covered, checkedAt: at });
}
/** Something in the account was changed, so every folder is read again when it is looked at next. */
export function foldersChanged(state: UserState, account: PageAccount) {
  const { lists } = mailBox(state, account);
  for (const [name, list] of lists) lists.set(name, { ...list, checkedAt: 0 });
  keptMail(state, account).folders.clear();
}
export const keepFolders = (state: UserState, account: PageAccount, folders: MailFolder[]) => keepMail(state, account, box => { box.folders = folders; });
/** The one that was used last goes to the end, so it is the last to be dropped. Without a folder it is what a search found. */
export function keepList(state: UserState, account: PageAccount, folder: string | null, page: FolderPage) {
  keepMail(state, account, box => {
    if (folder === null) { const same = (list: FolderPage) => list.messages.length === page.messages.length && list.messages.every(({ id }, at) => id === page.messages[at]?.id);
      box.searches = [...box.searches.filter(list => !same(list)), page].slice(-MAX_SEARCHES); return; }
    box.lists.delete(folder);
    box.lists.set(folder, page);
  }, folder === null);
}
export function keepText(state: UserState, account: PageAccount, ref: string, text: MailText) {
  if (length(text) <= MAX_TEXT) keepMail(state, account, box => { box.texts.delete(ref); box.texts.set(ref, text); });
}

/** Lists of other folders and searches follow a change too. The folder something went to is read again when it is opened. */
export function followInLists(state: UserState, change: MailChange) {
  const stays = change.do === "read" || change.do === "unread";
  // A search looked in no folder in particular, so it has no name here.
  const after = ({ messages }: FolderPage, name = "") => changesFolder(change, name) ? afterChange(messages, change) : messages;
  keepMail(state, change.account, box => {
    for (const [name, list] of box.lists) box.lists.set(name, { ...list, messages: after(list, name), ...(stays ? {} : { checkedAt: 0 }) });
    box.searches = box.searches.map(found => ({ ...found, messages: after(found) }));
  });
  const kept = keptMail(state, change.account), refs = new Set(change.refs);
  // A message that Gmail files elsewhere stays what it was. On a mail server it is another one in its new folder.
  const follows = stays ? kept.mark({ unread: change.do === "unread" ? refs : new Set() }, refs) : change.do === "trash" || isFreeToRead(change.account.app) ? kept.drop(refs)
    : changesInbox(change) || change.to === "INBOX" ? kept.mark({ filed: change.to === "INBOX" ? new Set() : refs }, refs) : undefined;
  follows?.catch(() => console.warn("A change did not reach the mail that is kept."));
}

/** Forgets every account but these, here and on the disk. */
export function keepOnly(state: UserState, accounts: readonly PageAccount[]) {
  const keys = accounts.map(keyOf), known = boxes.get(state);
  for (const key of [...known?.keys() ?? [], ...waiting.keys()]) {
    if (keys.includes(key)) continue;
    known?.delete(key);
    clearTimeout(waiting.get(key));
    waiting.delete(key);
  }
  closeKeptMail(state, keys);
  keepMailCaches(DATA_DIR, keys);
}
/** For a profile that is about to be erased. */
export const forgetMail = (userId: string) => keepOnly(user(userId), []);

/** The rows of an account that are known already, by where each message is. */
export const knownRows = (state: UserState, account: PageAccount) => new Map(rowsOf(mailBox(state, account)).map(message => [message.ref, message]));

/** What a text says in small plain letters, worked out once. */
const said = new WeakMap<MailText, string>();
/** Messages whose text was opened before and holds every word. */
export function findOpened(state: UserState, account: PageAccount, words: string): PageMessage[] {
  const { texts } = mailBox(state, account), every = foldSearchText(words).split(/\s+/).filter(Boolean);
  return every.length ? [...knownRows(state, account).values()].filter(({ ref, from, subject }) => {
    const text = texts.get(ref);
    if (!text) return false;
    const all = said.get(text) ?? foldSearchText([from, subject, emailForPerson(text.plain, text.html).text].join("\n"));
    said.set(text, all);
    return every.every(word => all.includes(word));
  }) : [];
}

/** A message by the ID its sender gave it, when its text was read before. */
export function findByMessageId(state: UserState, messageId: string): { account: PageAccount; message: PageMessage } | undefined {
  for (const account of state.pages?.inbox ?? []) {
    const box = mailBox(state, account);
    const refs = new Set([...box.texts].flatMap(([ref, text]) => text.messageId?.trim() === messageId ? [ref] : []));
    const message = refs.size && rowsOf(box).find(item => refs.has(item.ref));
    if (message) return { account, message };
  }
}

/** A message in any list of the shown accounts, by the ID its row has. */
export function findMail(state: UserState, id: string): { account: PageAccount; message: PageMessage } | undefined {
  for (const account of state.pages?.inbox ?? []) {
    const message = rowsOf(mailBox(state, account)).find(item => item.id === id);
    if (message) return { account, message };
  }
}
