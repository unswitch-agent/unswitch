// Brings the newest mail of the accounts on the Inbox page to this computer, as much of it as the person chose, so it can be
// read and searched without a connection. It runs while the app is open, a little after each look at the inbox. What was
// deleted in the mailbox goes away here too. Where the mail is and what a search does with it is in kept-mail.ts.
import { setImmediate } from "node:timers/promises";
import { mailRef } from "../../shared/page-changes.ts";
import { accountOnly, HOSTED_AT_ONCE, isFreeToRead, isMailApp, KEEP_EVERYTHING, type KeepAmount, type MailFolder, type MailKept, MAX_PAGE_MESSAGES, type PageAccount, samePageAccount, type SeenOn, usualAmount } from "../../shared/pages.ts";
import type { DownloadedMail, FolderOverview, MailMark } from "../broker/mail-download.ts";
import { mailDownload, mailOverview } from "../connectors/direct/mail-page.ts";
import type { DirectMailAppId } from "../connectors/direct/mail-rules.ts";
import { emailForPerson } from "../html-text.ts";
import { save, user } from "../store/db.ts";
import { forgetKeptMail, type KeptMail, type KeptMessage, keptAmount, keptMail, MAX_KEPT, NotKept, type Reach } from "../store/kept-mail.ts";
import { isSealed } from "../store/sealed.ts";
import { type HostedRead, hostedReader } from "./hosted.ts";
import { hostedIds, hostedStretch, type Stretch, type StretchFound, unreadIds } from "./hosted-mail.ts";
import { directText, firstWords, foldersOf, refreshInbox, secretOf } from "./inbox.ts";
import { keepFolders, mailBox } from "./mail-store.ts";
import { lookEvery } from "./pace.ts";
import { lookAt } from "./refresh.ts";
import { inboxShelf } from "./shown-accounts.ts";

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** Every folder is looked through this often, and at once when the inbox changed. */
const OVERVIEW_MS = 5 * MINUTE, FOLDERS_MS = 6 * 60 * MINUTE;
/** A window asks once a minute. When nobody does any more, the download waits for the next one that does. */
const STILL_OPEN_MS = 100_000;
/** After a full disk, or an account that answers nothing at all. */
const REST_MS = 30 * MINUTE;
const FEW = 25, MANY = 100;
/** What is beyond the chosen amount goes away in one step, so a new message doesn't rewrite the oldest file each time. */
const SLACK = 100;
const FOLDERS_AT_ONCE = 8;

/** How often Gmail and Outlook through Composio are asked what is still there. The more is kept, the more requests that takes. */
const compareEvery = (amount: number) => DAY * Math.min(7, Math.max(1, amount / 2_000));

interface Keeper {
  asked: number; running?: boolean; rest?: number; full?: true; done?: true;
  /** Direct accounts: what each folder held at the last overview, and what the inbox was then. */
  folders: Map<string, FolderOverview & { messages: MailMark[] }>;
  foldersAt?: number; overviewAt?: number; listed?: number; inbox?: object; changes?: number;
  /** What the account no longer had when it was asked for. */
  gone: Set<string>;
}
/** With the kept mail they are about, so they go away together. */
const keepers = new WeakMap<KeptMail, Keeper>();
function keeperOf(kept: KeptMail): Keeper {
  const keeper = keepers.get(kept) ?? { asked: 0, folders: new Map(), gone: new Set() };
  keepers.set(kept, keeper);
  return keeper;
}

interface Job { userId: string; account: PageAccount; kept: KeptMail; keeper: Keeper; amount: number }
/** Whether it still matters: the window is open, and the person still wants this account and this much of it. */
const goesOn = ({ userId, account, kept, keeper, amount }: Job) =>
  Date.now() - keeper.asked < STILL_OPEN_MS && keptMail(user(userId), account) === kept && keptAmount(user(userId), account) === amount;

/** The places a person keeps mail in. Where one folder holds everything that was filed, the others are only views of it. */
function placesOf(folders: readonly MailFolder[]): string[] {
  const all = folders.find(folder => folder.role === "all");
  if (all && !folders.some(folder => folder.role === "archive")) return ["INBOX", all.ref];
  const apart = new Set(["inbox", "starred", "drafts", "all", "junk", "trash"]);
  return ["INBOX", ...folders.filter(({ ref, role }) => ref.toUpperCase() !== "INBOX" && !apart.has(role ?? "")).map(({ ref }) => ref)];
}

interface Item { ref: string; folder: string; uidValidity: string; uid: number; at: number; marks: number }
/** Every message the folders hold, newest first. A copy of one that is in the inbox too says `twin`. */
function itemsOf(folders: Keeper["folders"], all?: string): (Item & { twin?: true })[] {
  const inbox = new Map<number, number>();
  for (const [, at] of folders.get("INBOX")?.messages ?? []) inbox.set(at, (inbox.get(at) ?? 0) + 1);
  return [...folders.values()].flatMap(({ folder, uidValidity, messages }) => messages.map(([uid, at, marks]) => {
    const item = { ref: mailRef({ folder, uid, uidValidity }), folder, uidValidity, uid, at, marks }, same = folder === all ? inbox.get(at) : undefined;
    if (!same) return item;
    inbox.set(at, same - 1);
    return { ...item, twin: true as const };
  })).sort((a, b) => b.at - a.at || b.uid - a.uid);
}

function messageOf({ uid, at, unread, starred, parentId, cut, ...mail }: DownloadedMail, folder: string): KeptMessage {
  const says = emailForPerson(mail.text, mail.html).text, { from, to, subject, date, messageId, attachments, pictures = [], uidValidity = "" } = mail;
  const files = attachments.filter(({ part, contentType }) => !/^image\//i.test(contentType) || !pictures.some(picture => picture.part === part)).length;
  const row = { ref: mailRef({ folder, uid, uidValidity }), from, to, subject, at: at * 1_000, date, ...(messageId ? { messageId } : {}), ...(parentId ? { parentId } : {}), ...(files ? { files } : {}), preview: firstWords(says.slice(0, 1_000)) };
  return { row, says, unread, starred, ...(cut ? {} : { text: directText(mail) }) };
}

/** Notes from which moment on each folder is here completely, so a search knows when it can answer by itself. */
function cover({ userId, account, kept, keeper }: Job, items: readonly Item[], here: ReadonlyMap<string, number>) {
  const absent = new Map<string, number>();
  for (const { ref, folder, at } of items) if (!absent.has(folder) && !here.has(ref) && !keeper.gone.has(ref)) absent.set(folder, at);
  // Something happened since, so what is here may be old already.
  if (keeper.changes !== refreshInbox.changes(userId, account)) return;
  const inboxMoved = keeper.inbox !== mailBox(user(userId), account).inbox?.messages;
  for (const { folder, messages, more } of keeper.folders.values()) {
    if (folder === "INBOX" && inboxMoved) continue;
    const since = Math.max(absent.get(folder) ?? -1, more ? messages.reduce((least, [, at]) => Math.min(least, at), Infinity) : -1);
    kept.folders.set(folder, { checkedAt: Math.max(keeper.overviewAt ?? 0, kept.folders.get(folder)?.checkedAt ?? 0), ...(since < 0 ? {} : { since: (since + 1) * 1_000 }) });
  }
}

/** One overview, and the download of what is missing. Says whether there is more to do right away. */
async function keepDirect(job: Job, app: DirectMailAppId): Promise<boolean> {
  const { userId, account, kept, keeper, amount } = job, state = user(userId), now = Date.now();
  const ask = async <T>({ authorize, read }: { authorize: Parameters<Parameters<Parameters<typeof lookAt>[3]>[0]["run"]>[1]; read: () => Promise<T> }) =>
    (await lookAt(inboxShelf, userId, account, ({ run }) => run(read, authorize), { quiet: true }))?.found;
  const box = mailBox(state, account), inbox = box.inbox?.messages, changes = refreshInbox.changes(userId, account);
  const moved = () => keeper.changes !== refreshInbox.changes(userId, account) || keeper.inbox !== mailBox(state, account).inbox?.messages;

  let { folders } = box;
  if (!folders || now - (keeper.foldersAt ?? 0) >= FOLDERS_MS) {
    const answer = await lookAt(inboxShelf, userId, account, look => foldersOf(userId, look), { quiet: true });
    if (!answer) return false;
    keepFolders(state, account, folders = answer.found);
    keeper.foldersAt = now;
  }
  const places = placesOf(folders), wide = amount + SLACK;
  if (keeper.listed !== wide) keeper.folders.clear();
  const due = moved() || !keeper.folders.size || now - (keeper.overviewAt ?? 0) >= OVERVIEW_MS;
  if (!due && keeper.done) return false;
  if (due) {
    const found: FolderOverview[] = [];
    for (let index = 0; index < places.length; index += FOLDERS_AT_ONCE) {
      const some = places.slice(index, index + FOLDERS_AT_ONCE).map(folder => { const known = keeper.folders.get(folder)?.token; return { folder, ...(known ? { known } : {}) }; });
      const answer = await ask(mailOverview(app, secretOf(app, account), some, wide));
      if (!answer) return false;
      found.push(...answer);
    }
    const before = keeper.folders;
    keeper.folders = new Map(found.filter(item => !item.missing).map(item => [item.folder, { ...item, messages: item.messages ?? before.get(item.folder)?.messages ?? [] }]));
    Object.assign(keeper, { listed: wide, overviewAt: now, inbox, changes, done: undefined });
  }

  const items = itemsOf(keeper.folders, folders.find(folder => folder.role === "all" && places.includes(folder.ref))?.ref);
  const wanted = items.filter(item => !item.twin).slice(0, amount), there = new Set(items.map(({ ref }) => ref)), chosen = new Set(wanted.map(({ ref }) => ref));
  let here = await kept.refs();
  const deleted = [...here.keys()].filter(ref => !there.has(ref)), beyond = [...here.keys()].filter(ref => there.has(ref) && !chosen.has(ref));
  await kept.drop([...deleted, ...beyond.length > SLACK ? beyond : []]);
  if (due) await kept.mark({ unread: new Set(items.filter(({ marks }) => marks & 1).map(({ ref }) => ref)), starred: new Set(items.filter(({ marks }) => marks & 2).map(({ ref }) => ref)) });
  here = await kept.refs();

  // The top of the inbox comes first, because that is what the person opens.
  const inboxFirst = (list: Item[]) => { const top = new Set(list.filter(({ folder }) => folder === "INBOX").slice(0, MAX_PAGE_MESSAGES)); return [...top, ...list.filter(item => !top.has(item))]; };
  let missing = inboxFirst(wanted.filter(({ ref }) => !here.has(ref) && !keeper.gone.has(ref)));
  cover(job, items, here);
  while (missing[0]) {
    if (!goesOn(job)) return false;
    if (moved()) return true;
    const { folder, uidValidity } = missing[0], batch = missing.filter(item => item.folder === folder).slice(0, here.size < FEW ? FEW : MANY);
    const answer = await ask(mailDownload(app, secretOf(app, account), folder, uidValidity, batch.map(({ uid }) => uid)));
    if (!answer) return false;
    const messages: KeptMessage[] = [];
    for (const mail of answer.found) { messages.push(messageOf(mail, folder)); await setImmediate(); }
    await kept.add(messages);
    for (const uid of answer.gone) keeper.gone.add(mailRef({ folder, uid, uidValidity }));
    here = await kept.refs();
    const left = missing.filter(({ ref }) => !here.has(ref) && !keeper.gone.has(ref));
    if (left.length === missing.length) return false;
    missing = left;
    cover(job, items, here);
  }
  keeper.done = true;
  await kept.checked(keeper.overviewAt ?? now);
  return moved();
}

const hostedMessageOf = ({ row, text }: StretchFound["mail"][number]): KeptMessage => {
  const said = text ? emailForPerson(text.plain, text.html).text : "", preview = firstWords((said || row.preview || "").slice(0, 1_000));
  return {
    row: { ref: row.ref, from: row.sender, to: row.to ?? "", subject: row.subject, at: row.at ? Date.parse(row.at) : 0, ...(text?.messageId ? { messageId: text.messageId } : {}),
      ...(typeof row.files === "number" ? { files: row.files } : {}), preview },
    // An answer without a text doesn't say that there is none.
    says: said || row.preview || "", ...(text && said ? { text } : {}), unread: !!row.unread, starred: !!row.starred, filed: !!row.filed,
  };
};

/**
 * Gmail and Outlook, through Composio. Each request counts there, so nothing is asked for twice: what is here is one stretch
 * of time that grows at both ends. What was deleted elsewhere is looked for now and then, see compareEvery.
 */
async function keepHosted(job: Job, app: "gmail" | "outlook"): Promise<void> {
  const { userId, account, kept, keeper, amount } = job, state = user(userId);
  const ask = async <T>(work: (read: ReturnType<typeof hostedReader>) => Promise<T>) =>
    (await lookAt(inboxShelf, userId, account, ({ run, signal }) => run(() => work(hostedReader(userId, account.accountId, signal))), { quiet: true }))?.found;
  let { folders } = mailBox(state, account);
  if (app === "outlook" && !folders) {
    const answer = await lookAt(inboxShelf, userId, account, look => foldersOf(userId, look), { quiet: true });
    if (!answer) return;
    keepFolders(state, account, folders = answer.found);
  }
  const without = (folders ?? []).filter(({ role }) => role === "drafts" || role === "junk" || role === "trash").map(({ ref }) => ref);
  const inbox = folders?.find(({ role }) => role === "inbox")?.ref;
  /** An answer can be too large to come through, so then fewer messages are asked for, and in the end one without its text. */
  const stretch = async (part: Pick<Stretch, "from" | "to">): Promise<StretchFound | undefined> => {
    for (const step of [{ limit: HOSTED_AT_ONCE }, { limit: 3 }, { limit: 1 }, { limit: 1, bare: true }]) {
      if (!goesOn(job)) return;
      const found = await ask(read => hostedStretch(app, read, { ...part, ...step, without, inbox }));
      if (found) { await kept.add(found.mail.map(hostedMessageOf)); return found; }
    }
    keeper.rest = Date.now() + REST_MS;
  };

  const newest = mailBox(state, account).inbox?.messages, changes = refreshInbox.changes(userId, account);
  let { reach } = await kept.size();
  if (!reach) {
    const first = await stretch({});
    if (!first) return;
    if (first.oldest === undefined || first.newest === undefined) { keeper.done = true; return; }
    reach = { from: first.oldest, to: first.newest, comparedAt: Date.now(), sorted: true, ...(first.ended ? { whole: true } : {}) };
    await kept.checked(Date.now(), reach);
  } else if (keeper.inbox !== newest || keeper.changes !== changes) {
    const known = await kept.refs(), last = reach.to;
    if (newest?.some(({ ref, at }) => !known.has(ref) && Date.parse(at ?? "") >= last * 1_000)) {
      let to: number | undefined, top = reach.to;
      for (;;) {
        const found = await stretch({ from: reach.to, ...(to === undefined ? {} : { to }) });
        if (!found) return;
        top = Math.max(top, found.newest ?? 0);
        if (found.ended || found.oldest === undefined || found.oldest <= reach.to || found.mail.every(({ row }) => known.has(row.ref))) break;
        to = found.oldest === to ? to - 1 : found.oldest;
      }
      reach = { ...reach, to: top };
      await kept.checked(Date.now(), reach);
    }
    // The newest ones say how they are marked now.
    const listed = newest ?? [], marked = (mark: "unread" | "starred") => new Set(listed.filter(item => item[mark]).map(({ ref }) => ref));
    await kept.mark({ unread: marked("unread"), starred: marked("starred"), filed: new Set() }, listed.map(({ ref }) => ref));
  }
  Object.assign(keeper, { inbox: newest, changes });

  for (let { count } = await kept.size(); count < amount && !reach.whole; { count } = await kept.size()) {
    keeper.done = undefined;
    const found = await stretch({ to: reach.from });
    if (!found) return;
    const from: number = found.oldest === undefined ? reach.from : found.oldest === reach.from && !found.ended ? reach.from - 1 : found.oldest;
    reach = { ...reach, from, ...(found.ended ? { whole: true } : {}) };
    await kept.checked(Date.now(), reach);
  }
  if ((await kept.size()).count > amount + SLACK) await kept.keepNewest(amount);
  keeper.done = true;
  // Mail that was kept before it was noted what is in the inbox is looked through once more.
  if (!reach.sorted || Date.now() - (reach.comparedAt ?? 0) >= compareEvery(amount)) await compareHosted(job, app, ask, without, inbox);
}

/** Drops what is no longer in the account, as far as what is kept goes back, and notes how the rest is marked now. */
async function compareHosted(job: Job, app: "gmail" | "outlook", ask: <T>(work: (read: ReturnType<typeof hostedReader>) => Promise<T>) => Promise<T | undefined>, without: readonly string[], inbox?: string) {
  const { kept } = job, here = await kept.refs(), there = new Set<string>(), unread = new Set<string>(), starred = new Set<string>(), filed = new Set<string>();
  /** Each answer is a look of its own, and the next one goes on where the last one stopped. False when one of them failed. */
  const each = async <T>(begin: (read: HostedRead) => AsyncGenerator<T, void>, take: (step: T) => boolean): Promise<boolean> => {
    let steps: AsyncGenerator<T, void> | undefined, read: HostedRead | undefined;
    for (;;) {
      if (!goesOn(job)) return false;
      const next = await ask(async now => { read = now; steps ??= begin(calls => read!(calls)); return steps.next(); });
      if (!next) return false;
      if (next.done || take(next.value)) return true;
    }
  };
  let ended = false;
  const all = await each(read => hostedIds(app, read, without, inbox), next => {
    for (const id of next.ids) there.add(id);
    for (const id of next.unread ?? []) unread.add(id);
    for (const id of next.starred ?? []) starred.add(id);
    for (const id of next.filed ?? []) filed.add(id);
    ended = next.ended;
    return ended || there.size >= here.size + SLACK;
  });
  if (!all) return;
  const { reach: known } = await kept.size();
  // An empty answer isn't believed below, so there is nothing to ask about either.
  if (app === "gmail" && known && there.size) for (const elsewhere of [false, true]) {
    const done = await each(read => unreadIds(read, known.from, elsewhere), ({ ids, ended }) => {
      for (const id of ids) { unread.add(id); if (elsewhere) filed.add(id); }
      return ended;
    });
    if (!done) return;
  }
  const oldest = ended ? 0 : [...here].reduce((least, [ref, at]) => there.has(ref) ? Math.min(least, at) : least, Infinity);
  // An account that lists mail on the page has some, so an empty answer waits for the next time. Believed, it would have everything read again.
  if (there.size || !mailBox(user(job.userId), job.account).inbox?.messages.length) await kept.drop([...here].filter(([ref, at]) => !there.has(ref) && at > oldest).map(([ref]) => ref));
  // Gmail only says which of the unread ones are filed. The others keep what is known of them.
  await kept.mark({ unread, filed, ...(app === "outlook" ? { starred } : {}) }, app === "outlook" ? there : [...there].filter(ref => unread.has(ref)));
  if (app === "gmail") await kept.mark({ unread }, there);
  const { reach } = await kept.size();
  if (reach) await kept.checked(Date.now(), { ...reach, comparedAt: Date.now(), sorted: true } satisfies Reach);
}

/** `seen`: where the person is. An account that costs something per request is only read where its mail is on screen. */
export async function keepUp(userId: string, seen: SeenOn = "page"): Promise<void> {
  if (!isSealed()) return;
  const state = user(userId);
  await Promise.all(inboxShelf.read(state).map(async source => {
    const { app } = source, account = accountOnly(source), free = isFreeToRead(app);
    if (source.problem || !source.checkedAt || !isMailApp(app) || lookEvery(seen, free) === Infinity || !free && keptAmount(state, account) <= MAX_PAGE_MESSAGES) return;
    const kept = keptMail(state, account), keeper = keeperOf(kept);
    keeper.asked = Date.now();
    if (keeper.running || keeper.rest && keeper.rest > Date.now()) return;
    Object.assign(keeper, { running: true, rest: undefined, full: undefined });
    const job = (): Job => ({ userId, account, kept, keeper, amount: keptAmount(state, account) });
    try {
      if (app === "gmail" || app === "outlook") await keepHosted(job(), app);
      else while (await keepDirect(job(), app) && goesOn(job()));
    } catch (error) {
      // Nobody asked for this, so a failure is not theirs to see. Without room on the disk the accounts window says so.
      Object.assign(keeper, { rest: Date.now() + REST_MS, ...(error instanceof NotKept ? { full: true } : {}) });
      console.warn("The mail of an account could not be kept here.", error instanceof NotKept ? "This computer has no room for it." : "");
    } finally { keeper.running = false; }
  }));
}

/** How much is kept of each account on the page. Nothing is, where it can't be encrypted. */
export async function mailKept(userId: string): Promise<{ kept: MailKept[] }> {
  if (!isSealed()) return { kept: [] };
  const state = user(userId);
  return { kept: await Promise.all(inboxShelf.read(state).map(async (source): Promise<MailKept> => {
    const account = accountOnly(source), amount = state.pages?.mailKept?.find(item => samePageAccount(item, account))?.amount ?? usualAmount(account.app);
    // The list of the page itself, as it always was.
    if (!isFreeToRead(account.app) && keptAmount(state, account) <= MAX_PAGE_MESSAGES) return { ...account, amount, count: source.messages.length, bytes: 0, done: true };
    const kept = keptMail(state, account), { done, full } = keeperOf(kept), { count, bytes } = await kept.size();
    return { ...account, amount, count, bytes, ...(done ? { done } : {}), ...(full ? { full } : {}), ...(amount === KEEP_EVERYTHING && count >= MAX_KEPT ? { most: true } : {}) };
  })) };
}

/** Keeps more or less of an account from now on. Less takes effect before this answers. */
export async function keepAmount(userId: string, account: PageAccount, amount: KeepAmount): Promise<{ kept: MailKept[] }> {
  const state = user(userId), others = state.pages?.mailKept?.filter(item => !samePageAccount(item, account)) ?? [];
  state.pages = { ...state.pages, mailKept: [...others, { ...accountOnly(account), amount }] };
  save();
  if (!isFreeToRead(account.app) && keptAmount(state, account) <= MAX_PAGE_MESSAGES) forgetKeptMail(state, account);
  else {
    const kept = keptMail(state, account);
    await kept.keepNewest(keptAmount(state, account));
    // What was found for the other amount says nothing about this one.
    Object.assign(keeperOf(kept), { done: undefined, rest: undefined, full: undefined });
    kept.folders.clear();
  }
  void keepUp(userId);
  return mailKept(userId);
}
