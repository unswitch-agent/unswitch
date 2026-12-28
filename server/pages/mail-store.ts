// What the Inbox page knows of each account: the newest messages, its folders, the folders that were opened, and the text of
// messages in those lists. It is in memory and in one encrypted file for each account, and goes away with the account. A text
// stays only as long as its message is in a list, so what leaves the mailbox leaves this computer too.
import { isRecord } from "../../shared/record.ts";
import { afterChange, changesFolder, type MailChange } from "../../shared/page-changes.ts";
import { accountOnly, type FolderPage, type InboxSource, type MailFolder, type PageAccount, type PageMessage } from "../../shared/pages.ts";
import { DATA_DIR, user, type UserState } from "../store/db.ts";
import { keepMailCaches, loadMailCache, saveMailCache } from "../store/sealed-mail-cache.ts";

/** What is in one message, as its account sent it. */
export interface MailText {
  plain: string; html: string; to: string; cc?: string; replyTo?: string; messageId?: string;
  files: { name: string; type?: string; size?: number; part?: string }[];
  hasFiles?: boolean;
  /** Pictures inside the message, by the ID its text uses for them. */
  pictures?: { part: string; cid: string }[];
}
type InboxList = Omit<InboxSource, keyof PageAccount>;
interface MailBox {
  inbox?: InboxList;
  folders?: MailFolder[];
  /** By folder. What a search found has a place of its own. */
  lists: Map<string, FolderPage>;
  texts: Map<string, MailText>;
}
/** Raised when what is kept changes shape. An older copy is then read from the account again. */
const VERSION = 2;
const MAX_LISTS = 8, MAX_TEXTS = 5_000_000, MAX_TEXT = 600_000, SOON = 2_000;
/** Not the name of any folder. */
const SEARCH = "\0search";

const boxes = new WeakMap<UserState, Map<string, MailBox>>();
const keyOf = (account: PageAccount) => JSON.stringify(accountOnly(account));
const length = ({ plain, html }: MailText) => plain.length + html.length;
const rowsOf = (box: MailBox, lists: Iterable<FolderPage> = box.lists.values()) => [box.inbox, ...lists].flatMap(list => list?.messages ?? []);

function restored(value: unknown): MailBox {
  // Written by this app and sealed, so only its age is in question.
  if (!isRecord(value) || value.version !== VERSION) return { lists: new Map(), texts: new Map() };
  const { inbox, folders, lists, texts } = value as Pick<MailBox, "inbox" | "folders"> & { lists: [string, FolderPage][]; texts: [string, MailText][] };
  return { inbox, folders, lists: new Map(lists), texts: new Map(texts) };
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
  const lists = [...box.lists].filter(([name]) => name !== SEARCH);
  const listed = new Set(rowsOf(box, lists.map(([, list]) => list)).map(message => message.ref));
  saveMailCache(DATA_DIR, key, { version: VERSION, inbox: box.inbox, folders: box.folders, lists, texts: [...box.texts].filter(([ref]) => listed.has(ref)) });
}

const waiting = new Map<string, NodeJS.Timeout>();
/** Changes what is kept of an account, and writes it down shortly after. */
function keepMail(state: UserState, account: PageAccount, change: (box: MailBox) => void): void {
  const box = mailBox(state, account), key = keyOf(account);
  change(box);
  for (const name of [...box.lists.keys()].slice(0, -MAX_LISTS)) box.lists.delete(name);
  const listed = new Set(rowsOf(box).map(message => message.ref));
  let size = 0;
  for (const [ref, text] of [...box.texts].reverse()) {
    size += length(text);
    if (!listed.has(ref) || size > MAX_TEXTS) box.texts.delete(ref);
  }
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
  keepMail(state, account, box => {
    box.inbox = { messages, ...(checkedAt ? { checkedAt } : {}), ...(problem ? { problem } : {}), ...(partial ? { partial } : {}) };
    if (checkedAt) return;
    box.folders = undefined;
    box.lists.clear();
  });
}
/** The inbox was read and nothing in it is new. The moment goes into the file with the next change. */
export function inboxLooked(state: UserState, account: PageAccount, at: number) {
  const { inbox } = mailBox(state, account);
  if (inbox) inbox.checkedAt = at;
}
/** Something in the account was changed, so every folder is read again when it is looked at next. */
export function foldersChanged(state: UserState, account: PageAccount) {
  const { lists } = mailBox(state, account);
  for (const [name, list] of lists) lists.set(name, { ...list, checkedAt: 0 });
}
export const keepFolders = (state: UserState, account: PageAccount, folders: MailFolder[]) => keepMail(state, account, box => { box.folders = folders; });
/** The one that was used last goes to the end, so it is the last to be dropped. */
export function keepList(state: UserState, account: PageAccount, folder: string | null, page: FolderPage) {
  const name = folder ?? SEARCH;
  keepMail(state, account, box => { box.lists.delete(name); box.lists.set(name, page); });
}
export function keepText(state: UserState, account: PageAccount, ref: string, text: MailText) {
  if (length(text) <= MAX_TEXT) keepMail(state, account, box => { box.texts.delete(ref); box.texts.set(ref, text); });
}

/** Lists of other folders follow a change too. The folder something went to is read again when it is opened. */
export function followInLists(state: UserState, change: MailChange) {
  const stays = change.do === "read" || change.do === "unread";
  keepMail(state, change.account, box => {
    for (const [name, list] of box.lists) {
      box.lists.set(name, { ...list, messages: changesFolder(change, name) ? afterChange(list.messages, change) : list.messages, ...(stays ? {} : { checkedAt: 0 }) });
    }
  });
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
  keepMailCaches(DATA_DIR, keys);
}
/** For a profile that is about to be erased. */
export const forgetMail = (userId: string) => keepOnly(user(userId), []);

/** The rows of an account that are known already, by where each message is. */
export const knownRows = (state: UserState, account: PageAccount) => new Map(rowsOf(mailBox(state, account)).map(message => [message.ref, message]));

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
