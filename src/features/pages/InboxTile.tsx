// The Inbox page: the newest mail of every account, one of its folders or what a search found, and what a person does with
// mail. Every change is one signed click. The list follows at once, and is read again when the account says no. What arrives
// meanwhile never closes the open message, moves the rows under the pointer or takes back what the person just did.
import type { InboxMessage, TileContentMap } from "@unswitch/cards/tiles";
import { type InboxFilter, TileView } from "@unswitch/cards/tiles/react";
import { Archive, FolderInput, Forward, type LucideIcon, Mail, MailOpen, PenLine, RefreshCw, Reply, ReplyAll, Trash2 } from "lucide-react";
import { type ButtonHTMLAttributes, type KeyboardEvent, Suspense, use, useRef, useState } from "react";
import { afterChange, changesFolder, type MailChange, MAX_CHANGED, readMailRef } from "@shared/page-changes";
import { accountOnly, type FolderPage, forwardsFiles, MAIL_ACTIONS, type MailAction, mailActions, type MailFolder, type OpenMessage, type PageAccount, type PageMessage, samePageAccount } from "@shared/pages";
import type { DraftWords, ScreenAnswer } from "@shared/screen";
import { Button, IconButton, Notice, Spinner } from "@/design/ui";
import { askPerson } from "@/features/screen/confirm";
import { useLocale, useT } from "@/lib/i18n";
import { type Asker, type Outcome, useScreenPart } from "@/lib/screenParts";
import { sameSession, useApp } from "@/lib/store";
import type { PageFocus, SetFocus } from "./focus";
import { MakeFrom } from "./FromMail";
import { useAskedMail, useAskedTurn } from "./linkedMail";
import { useEachLook } from "./livePages";
import { answerDraft, answerTo, forwardDraft, type MailDraft } from "./mailDraft";
import { MailEditor } from "./MailEditor";
import { accountKey, FolderMenu, folderName, type Folders, type MailPlace, MoveMenu, useFolders } from "./MailFolders";
import { type Found, foundRows, MailSearch, matching, followed, type Row, together } from "./MailSearch";
import { MessageText } from "./MessageText";
import { KeptHere, PageAccounts } from "./PageSources";
import { readMessage } from "./openMessages";
import { changeProblem, pageApi } from "./pageApi";
import { lookAtPage, type ShownAccount, usePageAccounts } from "./pageAccounts";
import { SkillsHere } from "./SkillsHere";
import { Steady } from "./Steady";
import { askForMail, changeMail, useInbox } from "./underway";
import { addressesOf } from "./people";
import { usePageT } from "./usePageT";
import { useTold, useUnread } from "./useUnread";
import "./pages.css";

type Change = (action: MailAction, rows: readonly Row[], to?: MailFolder) => void;
type Allows = (row: Row) => readonly MailAction[];
interface Listing extends FolderPage { problem?: true }
/** A folder that was read this recently is shown as it is. */
const RECENT = 60_000;
/** The pause after a letter before the mail on this computer is searched. */
const PAUSE = 150;

/** The same messages as changes, each for one account and no larger than one may be. */
function byAccount(rows: readonly Row[]): [PageAccount, string[]][] {
  const found = new Map<string, [PageAccount, string[]]>();
  for (const { account, message } of rows) {
    const key = accountKey(account);
    const known = found.get(key);
    if (known) known[1].push(message.ref);
    else found.set(key, [account, [message.ref]]);
  }
  return [...found.values()].flatMap(([account, refs]) => Array.from({ length: Math.ceil(refs.length / MAX_CHANGED) }, (_, part): [PageAccount, string[]] => [account, refs.slice(part * MAX_CHANGED, (part + 1) * MAX_CHANGED)]));
}

/** A search also finds what was filed away before. */
const filed = ({ account, message }: Row) => { const place = readMailRef(account.app, message.ref); return !!place && "folder" in place && place.folder.toUpperCase() !== "INBOX"; };

/** Gmail archives by taking a message out of the inbox, which says nothing about any other label. */
const archives = (rows: readonly Row[], folder?: MailFolder) => folder?.role !== "archive" && folder?.role !== "all" && !(folder && folder.role !== "inbox" && rows.some(row => row.account.app === "gmail")) && !(!folder && rows.some(filed));

type Look = "icons" | "words" | "quick";
/** One thing to do with messages: an icon with a tip, or its icon over a short word where several are chosen. */
function Act({ look, name, word, children, ...rest }: { look: Look; name: string; word: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  if (look === "words") return <button type="button" className="mail-act" title={name} {...rest}>{children}<span>{word}</span></button>;
  return <IconButton size={look === "quick" ? "sm" : "lg"} label={name} {...rest}>{children}</IconButton>;
}

/** What can be done with messages where they are now. */
function Actions({ rows, allows, folder, folders, onChange, look = "icons" }: { rows: readonly Row[]; allows: Allows; folder?: MailFolder; folders: Folders; onChange: Change; look?: Look }) {
  const t = usePageT();
  // Each button takes the messages that allow it. What it leaves out is said below.
  const able = (action: MailAction) => rows.filter(row => allows(row).includes(action));
  const unread = able("read").some(row => row.message.unread);
  const movable = able("move"), [first] = movable;
  const size = look === "quick" ? "size-4" : "size-5";
  const act = (action: MailAction, name: string, Icon: LucideIcon) => able(action).length > 0 && <Act look={look} name={name} word={t(`mail.act.${action}`)} onClick={() => onChange(action, able(action))}><Icon className={size} aria-hidden /></Act>;
  return <>
    {act(unread ? "read" : "unread", t(unread ? "mail.read" : "mail.unreadMark"), unread ? MailOpen : Mail)}
    {archives(rows, folder) && act("archive", t("mail.archive"), Archive)}
    {look !== "quick" && first && movable.every(row => samePageAccount(row.account, first.account)) && <MoveMenu account={first.account} folders={folders} from={folder?.ref} onMove={to => onChange("move", movable, to)}
      trigger={<Act look={look} name={t("mail.move")} word={t("mail.act.move")}><FolderInput className={size} aria-hidden /></Act>} />}
    {folder?.role !== "trash" && act("trash", t("mail.trash"), Trash2)}
  </>;
}

function Answers({ row, opened, onWrite }: { row: Row; opened?: OpenMessage | null; onWrite: (draft: MailDraft, title: string) => void }) {
  const t = usePageT(), locale = useLocale();
  const { message, account } = row, ready = !!opened;
  const everyone = opened && answerTo(message, opened, true);
  const answer = (all: boolean) => { if (opened) onWrite(answerDraft(message, opened, account, all, t, locale), t(all ? "mail.replyAll" : "mail.reply")); };
  return <>
    <Button variant="primary" disabled={!ready} icon={<Reply className="size-4 max-sm:hidden" aria-hidden />} onClick={() => answer(false)}>{t("mail.reply")}</Button>
    {everyone && everyone.to.length + everyone.cc.length > 1 && <Button icon={<ReplyAll className="size-4 max-sm:hidden" aria-hidden />} onClick={() => answer(true)}>{t("mail.replyAll")}</Button>}
    <Button disabled={!ready} icon={<Forward className="size-4 max-sm:hidden" aria-hidden />} onClick={() => { if (opened) onWrite(forwardDraft(message, opened, account, forwardsFiles(account.app), t, locale), t("mail.forward")); }}>{t("mail.forward")}</Button>
  </>;
}
const AnswersTo = ({ onWrite, row }: { row: Row; onWrite: (draft: MailDraft, title: string) => void }) => <Answers row={row} onWrite={onWrite} opened={use(readMessage(row.message.id))} />;
const MakeFromIt = ({ message }: { message: PageMessage }) => <MakeFrom message={message} opened={use(readMessage(message.id))} />;
const Making = ({ message }: { message: PageMessage }) => <Suspense fallback={<MakeFrom message={message} />}><MakeFromIt key={message.id} message={message} /></Suspense>;

/** Whether the person lets the app change things in this account at all. Turning a connection off, or to reading only, counts here too. */
const changeable = ({ conn, account, source }: ShownAccount) => conn.state === "ready" && conn.access !== "read" && account.status === "active" && source?.problem === undefined;

interface InboxProps { content: TileContentMap["inbox"]; view?: string; onView: (view: string) => void; focus: PageFocus; onFocus: SetFocus }
/** Starts afresh when a task or an event asks for its email. */
export const InboxTile = (props: InboxProps) => <Mailboxes key={useAskedTurn()} {...props} />;

function Mailboxes({ content, view, onView, focus, onFocus }: InboxProps) {
  const app = useT(), t = usePageT();
  const accounts = usePageAccounts("inbox").filter(item => item.source);
  const sources = useInbox();
  const folders = useFolders();
  const [place, setPlace] = useState<MailPlace>();
  const [listing, setListing] = useState<Listing>();
  const [checking, setChecking] = useState(false);
  const linked = useAskedMail(subject => t("mail.results", { query: subject }), onFocus);
  const [query, setQuery] = useState(linked?.subject ?? "");
  const [found, setFound] = useState<Found | undefined>(() => linked && foundRows(linked.found, accounts));
  /** What is kept on this computer and holds the words in the search field. */
  const [near, setNear] = useState<{ query: string; rows: Row[] }>();
  const [filter, setFilter] = useState<InboxFilter>();
  const [writing, setWriting] = useState<{ draft: MailDraft; title: string; say?: DraftWords }>();
  const turn = useRef(0), search = useRef(0), root = useRef<HTMLDivElement>(null);
  /** What is on screen now, for an answer or an undo that comes later. */
  const here = useRef<{ place?: MailPlace; query: string; looked?: true }>(linked ? { query: linked.subject, looked: true } : { query: "" });
  /** The open message and where it was in the list. It stays there until it is closed, also when it was filed away elsewhere. */
  const reading = useRef<{ row: Row; index: number }>(undefined);

  const listed: readonly InboxMessage[] = place ? listing?.messages ?? [] : content.messages;
  const inOrder = (list: readonly Row[]): readonly InboxMessage[] => list.map(({ message, tag }) => tag ? { ...message, tag } : message);
  /** By the ID of its row, whatever is searched for. */
  const own = new Map<string, Row>(place ? listing?.messages.map(message => [message.id, { account: place.account, message }]) : sources.flatMap(source => source.messages.map(message => [message.id, { account: accountOnly(source), message }] as const)));
  const rows = found ? new Map(found.rows.map(row => [row.message.id, row])) : new Map(own);
  /** The list on screen with what else is on this computer. */
  const allNear = (list: readonly InboxMessage[], more: readonly Row[]) => together(list.flatMap(({ id, tag }) => { const row = own.get(id); return row ? { ...row, ...(tag ? { tag } : {}) } : []; }), more);
  const withNear = (list: readonly InboxMessage[], more: readonly Row[]) => inOrder(allNear(list, more));
  const nearby = found || !query.trim() ? [] : near?.rows ?? [];
  let messages: readonly InboxMessage[] = found ? inOrder(found.rows) : nearby.length ? withNear(matching(listed, query), nearby) : matching(listed, query);
  const shown = messages.length;
  for (const row of nearby) if (!rows.has(row.message.id)) rows.set(row.message.id, row);
  const narrowed = filter === "unread";
  const unread = useUnread({ words: query.trim(), place, narrowed, accounts, list: place ? listing?.messages : content.messages }), { rest } = unread;
  const withRest = rest ? together(messages.flatMap(({ id }) => rows.get(id) ?? []), rest.rows) : undefined;
  // It counts what the filter will show, so the number stays when it is pressed.
  const unreadCount = (withRest ? withRest.map(row => row.message) : messages).filter(message => message.unread).length + (rest?.more ?? 0);
  if (narrowed && withRest) {
    for (const row of withRest) if (!rows.has(row.message.id)) rows.set(row.message.id, row);
    messages = inOrder(withRest);
  }
  const inView = narrowed ? messages.filter(message => message.unread) : undefined;
  const open = rows.get(focus.picked ?? ""), left = reading.current;
  if (open) reading.current = { row: open, index: messages.findIndex(({ id }) => id === focus.picked) };
  else if (left && left.row.message.id === focus.picked && left.index >= 0) {
    rows.set(left.row.message.id, left.row);
    messages = messages.toSpliced(left.index, 0, ...inOrder([left.row]));
  }
  const chosen = focus.chosen.filter(id => rows.has(id));
  const shownAt = (account: PageAccount) => accounts.find(item => samePageAccount(item.known, account));
  const allows: Allows = ({ account }) => { const item = shownAt(account); return item && changeable(item) ? mailActions(account.app) : []; };
  /** Why an account allows less than the others. An action that is missing, or that leaves a message out, always says so. */
  const limits = (list: readonly Row[]) => {
    const some = list.some(row => allows(row).length === MAIL_ACTIONS.length);
    const why = new Set(list.flatMap(({ account }) => {
      const item = shownAt(account);
      if (!item) return [];
      const app = item.conn.name;
      if (!changeable(item)) return item.conn.access === "read" ? t(some ? "mail.skips" : "change.readOnly", { app }) : t(some ? "mail.skipsNow" : "change.notNow", { app });
      return mailActions(account.app).length < MAIL_ACTIONS.length ? t(some ? "mail.skipsSome" : "mail.onlyRead", { app }) : [];
    }));
    return why.size > 0 && <p className="mail-why">{[...why].join(" ")}</p>;
  };
  const senders = accounts.filter(changeable);

  const ask = ({ account, folder }: MailPlace, when?: { kept?: true; due?: true }) => askForMail(() => pageApi.folder(account, folder.ref, when), (page, change) =>
    samePageAccount(account, change.account) && changesFolder(change, folder.ref) ? { ...page, messages: afterChange(page.messages, change) } : page);
  const show = (to: MailPlace, page: FolderPage) => {
    setListing(page);
    if (!here.current.query) onFocus({ folder: { name: folderName(to.folder, t), messages: page.messages } });
  };
  /** Shows the folder as it was last time, and looks again behind it. */
  const read = async (to: MailPlace, kept = false) => {
    const mine = ++turn.current;
    setChecking(true);
    try {
      for (const last of kept ? [true, false] : [false]) {
        const page = await ask(to, last ? { kept: true } : undefined);
        if (mine !== turn.current) return;
        show(to, page);
        if (last && Date.now() - (page.checkedAt ?? 0) < RECENT) return;
      }
    } catch {
      if (mine === turn.current) setListing(was => ({ messages: was?.messages ?? [], problem: true }));
    } finally {
      if (mine === turn.current) setChecking(false);
    }
  };
  /** An open folder follows along with the inbox. Nobody asked for that, so nothing is said about it. */
  useEachLook(() => {
    const mine = turn.current;
    if (!place || !listing || checking || here.current.looked) return;
    void ask(place, { due: true }).then(page => {
      if (mine === turn.current && (page.checkedAt ?? 0) > (listing.checkedAt ?? 0) && (listing.problem || JSON.stringify(page.messages) !== JSON.stringify(listing.messages))) show(place, page);
    }, () => undefined);
  });
  const results = (words: string, list: readonly InboxMessage[]) => ({ name: t("mail.results", { query: words }), messages: list });
  const followRows = (now: Row[], change: MailChange) => followed(now, change);
  /** Without a connection too. When it fails, the accounts are still there to ask. */
  const lookNear = (words: string, at?: MailPlace): Promise<Row[]> =>
    askForMail(async () => foundRows((await pageApi.searchKept(words, at && { account: at.account, folder: at.folder.ref })).found, accounts).rows, followRows).catch(() => []);
  const type = (words: string) => {
    const plain = words.trim(), mine = ++search.current;
    reading.current = undefined;
    here.current = { place, query: plain };
    setQuery(words);
    setFound(undefined);
    // What was found for the first letters holds what the next ones find, so the list doesn't jump in between.
    setNear(was => was && plain.startsWith(was.query) ? was : undefined);
    if (plain) setTimeout(() => {
      if (mine !== search.current) return;
      void lookNear(plain, place).then(more => {
        if (mine !== search.current) return;
        setNear({ query: plain, rows: more });
        onFocus({ folder: results(plain, withNear(matching(listed, plain), more)) });
      });
    }, PAUSE);
    // Ticks on rows that are now out of sight would be acted on by surprise.
    onFocus({ chosen: [], folder: plain ? results(plain, matching(listed, plain)) : place && { name: folderName(place.folder, t), messages: listing?.messages ?? [] } });
  };
  const look = (words: string) => {
    const mine = ++search.current, at = here.current.place;
    reading.current = undefined;
    here.current = { place: at, query: words, looked: true };
    const onScreen = matching(listed, words), known = allNear(onScreen, near?.query === words ? near.rows : []);
    setFound({ rows: known, busy: true, missed: [] });
    onFocus({ chosen: [], folder: results(words, inOrder(known)) });
    const kept = lookNear(words, at).then(rows => allNear(onScreen, rows));
    void askForMail(() => kept, followRows).then(rows => { if (mine === search.current) setFound(was => was?.busy ? { ...was, rows } : was); });
    // What is here is part of the answer, so a message that is deleted in the meantime doesn't come back with it.
    const asked = async (): Promise<Found> => {
      const answer = await pageApi.search(words, at && { account: at.account, folder: at.folder.ref }).then(({ found }) => foundRows(found, accounts), (): Found => ({ rows: [], missed: [""] }));
      return { ...answer, rows: together(answer.rows, await kept) };
    };
    void askForMail(asked, (now, change) => ({ ...now, rows: followed(now.rows, change) })).then(next => {
      if (mine !== search.current) return;
      setFound(next);
      onFocus({ folder: results(words, inOrder(next.rows)) });
    });
  };
  /** The page's message box is about what is in view, so it follows the filter. */
  useTold(inView, focus.folder?.messages, messages => onFocus({ folder: { name: query.trim() ? t("mail.results", { query: query.trim() }) : place ? folderName(place.folder, t) : t("folder.inbox"), messages } }));
  const narrow = (to: InboxFilter | undefined) => {
    setFilter(to);
    const words = query.trim();
    // Ticks on rows that are now out of sight would be acted on by surprise.
    onFocus({ chosen: [], folder: found ? results(words, inOrder(found.rows)) : words ? results(words, nearby.length ? withNear(matching(listed, words), nearby) : matching(listed, words)) : place && { name: folderName(place.folder, t), messages: listing?.messages ?? [] } });
  };
  const go = (to?: MailPlace) => {
    setFilter(undefined);
    turn.current++;
    search.current++;
    reading.current = undefined;
    here.current = { place: to, query: "" };
    setPlace(to);
    setListing(undefined);
    setChecking(false);
    setQuery("");
    setFound(undefined);
    setNear(undefined);
    onFocus({ picked: undefined, chosen: [], folder: to && { name: folderName(to.folder, t), messages: [] } });
    if (to) void read(to, true);
  };

  /** The inbox follows by itself, see underway.ts. */
  const follow = (changes: readonly MailChange[]) => {
    setNear(was => was && { ...was, rows: changes.reduce(followRows, was.rows) });
    unread.follow(changes);
    if (found) {
      const next = changes.reduce(followed, found.rows);
      setFound({ ...found, rows: [...next] });
      onFocus({ folder: results(query.trim(), inOrder(next)) });
    }
    if (place && listing) {
      const next = changes.filter(({ account }) => samePageAccount(account, place.account)).reduce<readonly PageMessage[]>(afterChange, listing.messages);
      setListing({ ...listing, messages: [...next] });
      if (!query.trim()) onFocus({ folder: { name: folderName(place.folder, t), messages: next } });
    }
  };
  /** What is really there now, in the inbox and in what is open. */
  const again = () => {
    const { place, query, looked } = here.current;
    if (looked) look(query);
    if (place) void read(place);
    void lookAtPage("inbox", { force: true }).catch(() => undefined);
  };
  const takeBack = async (changes: readonly MailChange[]) => {
    const here = sameSession(), problem = await Promise.all(changes.map(changeMail)).then(() => undefined, (err: unknown) => changeProblem(err, t));
    if (!here()) return;
    useApp.getState().toast(problem ?? t("mail.undone", { count: changes.flatMap(item => item.refs).length }), problem ? "bad" : "ok");
    again();
  };
  /** The rows as they are on screen, in the order the person chose. */
  const drawn = () => [...root.current?.querySelectorAll<HTMLElement>("[data-message]") ?? []];
  const change: Change = (action, list, to) => {
    const { toast } = useApp.getState();
    const gone = action !== "read" && action !== "unread";
    // The next message on screen takes the place of what leaves, so the keyboard doesn't fall back to the top.
    const leaves = new Set<string | undefined>(list.map(row => row.message.id)), order = drawn().map(button => button.dataset["message"]);
    const last = order.findLastIndex(id => leaves.has(id));
    const next = gone ? [...order.slice(last + 1), ...order.slice(0, Math.max(0, last)).toReversed()].find(id => !leaves.has(id)) : undefined;
    const changes = byAccount(list).map(([account, refs]): MailChange => ({ account, do: action, refs, ...(to ? { to: to.ref } : {}), ...(gone && place && account.app === "gmail" ? { from: place.folder.ref } : {}) }));
    follow(changes);
    onFocus({ chosen: [], ...(gone && list.some(row => row.message.id === focus.picked) ? { picked: undefined } : {}) });
    if (next) requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-message="${CSS.escape(next)}"]`)?.focus({ preventScroll: true }));
    const here = sameSession();
    void Promise.all(changes.map(changeMail)).then(done => {
      if (!here()) return;
      unread.again();
      // Only when all of it can come back. Some servers don't say where a message went.
      const back = done.every(answer => answer.undo) ? done.flatMap(answer => answer.undo ?? []) : [];
      if (gone) toast(t(`mail.done.${action}`, { count: list.length, ...(to ? { folder: folderName(to, t) } : {}) }), "ok", back.length ? { run: () => void takeBack(back) } : undefined);
      if (to?.role === "inbox") void lookAtPage("inbox", { force: true }).catch(() => undefined);
    }, (err: unknown) => {
      if (!here()) return;
      toast(changeProblem(err, t), "bad");
      again();
    });
  };

  const ticked = chosen.flatMap(id => rows.get(id) ?? []);
  const write = (draft: MailDraft, title: string, say?: DraftWords) => setWriting({ draft, title, say });
  const writeNew = (say?: DraftWords) => write({ key: "new", to: "", cc: "", bcc: "", subject: "", start: "" }, t("mail.write"), say);

  // By voice: the rows that are drawn, in their order, and what can be done with the open message or the ones with a tick.
  const locale = useLocale();
  const named = () => drawn().flatMap(button => {
    const message = rows.get(button.dataset["message"] ?? "")?.message;
    return message ? [{ words: [message.from, message.subject, message.address, message.at && new Date(message.at).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" })], open: () => button.click() }] : [];
  });
  const changeNow = useRef(change);
  changeNow.current = change;
  const spoken = (action: MailAction) => (by: Asker): Outcome => {
    const on = rows.get(focus.picked ?? ""), list = chosen.length ? chosen.flatMap(id => rows.get(id) ?? []) : on ? [on] : [];
    const able = list.filter(row => allows(row).includes(action)), [first] = able;
    if (!list.length || action === "archive" && !archives(list, place?.folder) || action === "trash" && place?.folder.role === "trash") return "not_here";
    if (!first) return "not_allowed";
    const run = () => changeNow.current(action, able);
    if (by === "person") { run(); return "done"; }
    return askPerson({
      kind: action === "trash" ? "delete" : "write", app: first.account.app, account: shownAt(first.account)?.name, title: t(action === "read" ? "mail.read" : action === "unread" ? "mail.unreadMark" : action === "archive" ? "mail.archive" : "mail.trash"),
      fields: able.map(({ message }) => ({ label: message.from, value: message.subject })), run: () => { run(); return Promise.resolve(undefined); },
    });
  };
  const answer = async (kind: "reply" | "reply_all" | "forward", say: DraftWords): Promise<ScreenAnswer> => {
    const row = rows.get(focus.picked ?? ""), item = row && shownAt(row.account);
    if (!row) return "not_here";
    if (!item || !changeable(item)) return "not_allowed";
    const { message, account } = row, opened = await readMessage(message.id);
    if (!opened) return "failed";
    const to = say.to ? addressesOf(say.to) : undefined, words = { ...say, to: to?.to };
    if (kind === "forward") write(forwardDraft(message, opened, account, forwardsFiles(account.app), t, locale), t("mail.forward"), words);
    else write(answerDraft(message, opened, account, kind === "reply_all", t, locale), t(kind === "reply_all" ? "mail.replyAll" : "mail.reply"), words);
    return to?.unknown || kind === "forward" && !to ? "missing" : "done";
  };
  const back = root.current?.querySelector<HTMLElement>(".uc-reader-back");
  useScreenPart({
    root: () => root.current,
    items: named,
    loading: !!found?.busy || !!place && !listing,
    step: by => { const list = drawn(), at = list.findIndex(button => button.dataset["message"] === focus.picked), next = at < 0 ? list[0] : list[at + by]; next?.click(); return next ? "done" : "not_found"; },
    search: what => { type(what); look(what); return "done"; },
    acts: {
      archive: spoken("archive"), trash: spoken("trash"), delete: spoken("trash"), read: spoken("read"), unread: spoken("unread"),
      ...(focus.picked && back ? { back: () => { root.current?.querySelector<HTMLElement>(".uc-reader-back")?.click(); return "done"; } } : {}),
    },
    write: (kind, say) => {
      if (kind === "event") return "not_here";
      if (kind !== "mail") return answer(kind, say);
      if (!senders.length) return "not_allowed";
      const to = say.to ? addressesOf(say.to) : undefined;
      writeNew({ ...say, to: to?.to });
      return !to || to.unknown ? "missing" : "done";
    },
  });
  const name = place && folderName(place.folder, t);
  const tools = accounts.length > 0 && <>
    <div className="mail-top">
      <MailSearch query={query} folder={!!place} found={found} near={nearby.length ? shown : 0} onType={type} onLook={look} />
      {senders.length > 0 && <Button variant="primary" className="h-11 px-3!" aria-label={t("mail.write")} title={t("mail.write")} onClick={() => writeNew()}><PenLine className="size-5" aria-hidden /></Button>}
    </div>
    <FolderMenu accounts={accounts} folders={folders} place={place} onPlace={go} />
    {place && <IconButton size="lg" label={t("mail.folderRefresh")} disabled={checking} onClick={() => void read(place)}><RefreshCw className={checking ? "size-5 animate-spin motion-reduce:animate-none" : "size-5"} /></IconButton>}
    <div className="mail-accounts"><PageAccounts page="inbox" /></div>
  </>;
  /** Delete works as it does in any mail: on the ones with a tick, or else on the one the keyboard is on. */
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Delete" && event.key !== "Backspace" || !(event.target instanceof HTMLElement) || event.target.matches("input, textarea, select, [contenteditable]")) return;
    const on = rows.get(event.target.dataset["message"] ?? "");
    const list = (ticked.length ? ticked : on ? [on] : []).filter(row => allows(row).includes("trash"));
    if (!list.length || place?.folder.role === "trash") return;
    event.preventDefault();
    change("trash", list);
  };
  const waiting = <p role="status" className="flex items-center gap-2"><Spinner className="size-4" />{t("mail.folderOpening", { folder: name ?? "" })}</p>;
  const nothing = found ? !found.busy && !found.missed.length && t("mail.searchNone", { query: query.trim() }) : query.trim() && listed.length > 0 ? t("mail.searchHere")
    : place && (!listing ? waiting : !listing.problem && t("mail.folderEmpty", { folder: name ?? "" }));
  const anyChange = accounts.some(changeable);
  const picked = (list: readonly Row[]) => list.map(({ message }) => ({ id: message.id, title: message.subject }));
  return (
    <div ref={root} onKeyDown={keys}>
      {place && listing?.problem && <Notice tone="warn" className="mb-3 max-w-3xl" action={<Button size="sm" loading={checking} onClick={() => void read(place)}>{app("common.tryAgain")}</Button>}>{t(listing.messages.length ? "mail.folderOld" : "mail.folderFailed", { folder: name ?? "" })}</Notice>}
      <Steady key={place ? `${accountKey(place.account)} ${place.folder.ref}` : "inbox"} within={root} rows="[data-message]"><TileView content={{ type: "inbox", messages: [...messages] }} view={view} onView={onView} onFilter={narrow} counts={{ unread: unreadCount }} tools={tools}
        empty={query.trim() || place ? nothing || "" : undefined}
        open={linked?.id} chosen={chosen} onChosen={accounts.length ? ids => onFocus({ chosen: ids }) : undefined} onPick={picked => onFocus({ picked })}
        chosenActions={<div><div role="group" aria-label={t("mail.actionsChosen")} className="mail-acts"><Actions look="words" rows={ticked} allows={allows} folder={place?.folder} folders={folders} onChange={change} /><SkillsHere bar kind="messages" items={picked(ticked)} /></div>{limits(ticked)}</div>}
        quickActions={anyChange ? message => { const row = rows.get(message.id); return row && <Actions look="quick" rows={[row]} allows={allows} folder={place?.folder} folders={folders} onChange={change} />; } : undefined}
        messageBy={message => { const address = rows.get(message.id)?.message.address; return address === message.from ? undefined : address; }}
        messageBody={message => { const row = rows.get(message.id); return row && <MessageText row={row.message} />; }}
        messageActions={message => {
          const row = rows.get(message.id), item = row && shownAt(row.account);
          if (!row || !item) return null;
          const making = <Making message={row.message} />;
          const skills = <SkillsHere items={picked([row])} />;
          if (!changeable(item)) return <div role="group" aria-label={t("mail.actions")} className="mail-actions">{skills}<span>{making}</span>{limits([row])}</div>;
          return (
            <div role="group" aria-label={t("mail.actions")} className="mail-actions">
              <Suspense fallback={<Answers row={row} onWrite={write} />}><AnswersTo key={message.id} row={row} onWrite={write} /></Suspense>
              {skills}
              <span>{making}<Actions rows={[row]} allows={allows} folder={place?.folder} folders={folders} onChange={change} /></span>
              {limits([row])}
            </div>
          );
        }} /></Steady>
      {place && !narrowed && !query.trim() && listing?.partial && <p className="mt-4 text-sm text-ink-3">{t("mail.folderPartial", { count: listing.messages.length })}</p>}
      {narrowed && !!rest?.more && <Button className="mt-4 min-h-11" onClick={unread.showMore}>{t("mail.unreadMore", { count: rest.more })}</Button>}
      {!place && !query.trim() && <KeptHere />}
      {writing && <MailEditor key={writing.draft.key} {...writing} accounts={senders} onClose={() => setWriting(undefined)} />}
    </div>
  );
}
