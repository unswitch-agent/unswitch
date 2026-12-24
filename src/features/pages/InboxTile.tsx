// The Inbox page: the newest mail of every account or one of its folders, and what a person does with mail.
// Every change is one signed click. The list follows at once, and is read again when the account says no.
import type { InboxMessage, TileContentMap } from "@unswitch/cards/tiles";
import { TileView } from "@unswitch/cards/tiles/react";
import { Archive, Forward, Mail, MailOpen, PenLine, RefreshCw, Reply, ReplyAll, Trash2 } from "lucide-react";
import { type ReactNode, Suspense, use, useRef, useState } from "react";
import { accountOnly, type FolderPage, forwardsFiles, type MailAction, mailActions, type MailFolder, type OpenMessage, type PageAccount, type PageMessage, samePageAccount } from "@shared/pages";
import { Button, IconButton, Notice, Spinner } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { PageFocus, SetFocus } from "./focus";
import { lookAtPage } from "./livePages";
import { answerDraft, answerTo, forwardDraft, type MailDraft } from "./mailDraft";
import { MailEditor } from "./MailEditor";
import { accountKey, FolderMenu, folderName, type Folders, type MailPlace, MoveMenu, useFolders } from "./MailFolders";
import { MessageText } from "./MessageText";
import { readMessage } from "./openMessages";
import { changeProblem, pageApi } from "./pageApi";
import { type ShownAccount, usePageAccounts } from "./pageAccounts";
import { usePageT } from "./usePageT";
import "./pages.css";

interface Row { account: PageAccount; message: PageMessage }
type Change = (action: MailAction, rows: readonly Row[], to?: MailFolder) => void;
interface Listing extends FolderPage { problem?: true }

const marked = (messages: readonly PageMessage[], refs: ReadonlySet<string>, unread: boolean): PageMessage[] =>
  messages.map(({ unread: was, ...message }) => (refs.has(message.ref) ? unread : was) ? { ...message, unread: true } : message);
const after = (messages: readonly PageMessage[], action: MailAction, refs: ReadonlySet<string>): PageMessage[] =>
  action === "read" || action === "unread" ? marked(messages, refs, action === "unread") : messages.filter(message => !refs.has(message.ref));

/** The same messages as one change for each account. */
function byAccount(rows: readonly Row[]): [PageAccount, string[]][] {
  const found = new Map<string, [PageAccount, string[]]>();
  for (const { account, message } of rows) {
    const key = accountKey(account);
    const known = found.get(key);
    if (known) known[1].push(message.ref);
    else found.set(key, [account, [message.ref]]);
  }
  return [...found.values()];
}

/** What can be done with messages where they are now. */
function Actions({ rows, can, folder, folders, onChange }: { rows: readonly Row[]; can: ReadonlySet<MailAction>; folder?: MailFolder; folders: Folders; onChange: Change }) {
  const t = usePageT();
  const [first] = rows;
  if (!first) return null;
  const unread = rows.some(row => row.message.unread);
  const one = rows.every(row => samePageAccount(row.account, first.account));
  const icon = (action: MailAction, label: string, drawn: ReactNode) => can.has(action) && <IconButton size="lg" label={label} onClick={() => onChange(action, rows)}>{drawn}</IconButton>;
  return <>
    {icon(unread ? "read" : "unread", t(unread ? "mail.read" : "mail.unreadMark"), unread ? <MailOpen className="size-5" /> : <Mail className="size-5" />)}
    {folder?.role !== "archive" && folder?.role !== "all" && icon("archive", t("mail.archive"), <Archive className="size-5" />)}
    {can.has("move") && one && <MoveMenu account={first.account} folders={folders} from={folder?.ref} onMove={to => onChange("move", rows, to)} />}
    {folder?.role !== "trash" && icon("trash", t("mail.trash"), <Trash2 className="size-5" />)}
  </>;
}

function Answers({ row, opened, onWrite }: { row: Row; opened?: OpenMessage | null; onWrite: (draft: MailDraft, title: string) => void }) {
  const t = usePageT(), locale = useLocale();
  const { message, account } = row, ready = !!opened;
  const everyone = opened && answerTo(message, opened, true);
  const answer = (all: boolean) => { if (opened) onWrite(answerDraft(message, opened, account, all, t, locale), t(all ? "mail.replyAll" : "mail.reply")); };
  return <>
    <Button variant="primary" disabled={!ready} icon={<Reply className="size-4" aria-hidden />} onClick={() => answer(false)}>{t("mail.reply")}</Button>
    {everyone && everyone.to.length + everyone.cc.length > 1 && <Button icon={<ReplyAll className="size-4" aria-hidden />} onClick={() => answer(true)}>{t("mail.replyAll")}</Button>}
    <Button disabled={!ready} icon={<Forward className="size-4" aria-hidden />} onClick={() => { if (opened) onWrite(forwardDraft(message, opened, account, forwardsFiles(account.app), t, locale), t("mail.forward")); }}>{t("mail.forward")}</Button>
  </>;
}
const AnswersTo = ({ onWrite, row }: { row: Row; onWrite: (draft: MailDraft, title: string) => void }) => <Answers row={row} onWrite={onWrite} opened={use(readMessage(row.message.id))} />;

/** Whether the person lets the app change things in this account at all. Turning a connection off, or to reading only, counts here too. */
const changeable = ({ conn, account, source }: ShownAccount) => conn.state === "ready" && conn.access !== "read" && account.status === "active" && source?.problem === undefined;

export function InboxTile({ content, focus, onFocus }: { content: TileContentMap["inbox"]; focus: PageFocus; onFocus: SetFocus }) {
  const app = useT(), t = usePageT();
  const accounts = usePageAccounts("inbox").filter(item => item.source);
  const sources = useApp(s => s.pages.inbox.sources);
  const folders = useFolders();
  const [place, setPlace] = useState<MailPlace>();
  const [listing, setListing] = useState<Listing>();
  const [writing, setWriting] = useState<{ draft: MailDraft; title: string }>();
  const turn = useRef(0), root = useRef<HTMLDivElement>(null);
  const { chosen } = focus;

  const messages: readonly InboxMessage[] = place ? listing?.messages ?? [] : content.messages;
  const rows = new Map<string, Row>(place ? listing?.messages.map(message => [message.id, { account: place.account, message }]) : sources.flatMap(source => source.messages.map(message => [message.id, { account: accountOnly(source), message }] as const)));
  const shownAt = (account: PageAccount) => accounts.find(item => samePageAccount(item.known, account));
  const can = (list: readonly Row[]): ReadonlySet<MailAction> => {
    const each = list.map(row => { const item = shownAt(row.account); return item && changeable(item) ? mailActions(row.account.app) : []; });
    return new Set((each[0] ?? []).filter(action => each.every(actions => actions.includes(action))));
  };
  const senders = accounts.filter(changeable);

  const read = async (to: MailPlace) => {
    const mine = ++turn.current;
    const found: Listing = await pageApi.folder(to.account, to.folder.ref).catch(() => ({ messages: [], problem: true }));
    if (mine !== turn.current) return;
    setListing(found);
    onFocus({ folder: { name: folderName(to.folder, t), messages: found.messages } });
  };
  const go = (to?: MailPlace) => {
    turn.current++;
    setPlace(to);
    setListing(undefined);
    onFocus({ picked: undefined, chosen: [], folder: to && { name: folderName(to.folder, t), messages: [] } });
    if (to) void read(to);
  };

  const follow = (action: MailAction, list: readonly Row[]) => {
    const refs = new Map(byAccount(list).map(([account, own]) => [accountKey(account), new Set(own)]));
    if (place) {
      const next = after(listing?.messages ?? [], action, refs.get(accountKey(place.account)) ?? new Set());
      setListing(was => was && { ...was, messages: next });
      onFocus({ folder: { name: folderName(place.folder, t), messages: next } });
    } else useApp.setState(s => ({ pages: { ...s.pages, inbox: { sources: s.pages.inbox.sources.map(source => { const own = refs.get(accountKey(source)); return own ? { ...source, messages: after(source.messages, action, own) } : source; }) } } }));
  };
  const change: Change = (action, list, to) => {
    const { toast } = useApp.getState();
    const gone = action !== "read" && action !== "unread";
    // The next message takes the place of what leaves, so the keyboard doesn't fall back to the top.
    const last = messages.findIndex(message => message.id === list.at(-1)?.message.id);
    const next = gone ? [...messages.slice(last + 1), ...messages.slice(0, last).toReversed()].find(message => !list.some(row => row.message.id === message.id)) : undefined;
    follow(action, list);
    onFocus({ chosen: [], ...(gone && list.some(row => row.message.id === focus.picked) ? { picked: undefined } : {}) });
    if (next) requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-message="${CSS.escape(next.id)}"]`)?.focus({ preventScroll: true }));
    void Promise.all(byAccount(list).map(([account, own]) => pageApi.changeMail({ account, do: action, refs: own, ...(to ? { to: to.ref } : {}) }))).then(() => {
      if (gone) toast(t(`mail.done.${action}`, { count: list.length, ...(to ? { folder: folderName(to, t) } : {}) }), "ok");
      if (to?.role === "inbox") void lookAtPage("inbox", { force: true }).catch(() => undefined);
    }, (err: unknown) => {
      toast(changeProblem(err, t), "bad");
      // What is really there now comes back, whatever part of it worked.
      if (place) void read(place);
      else void lookAtPage("inbox", { force: true }).catch(() => undefined);
    });
  };

  const ticked = chosen.flatMap(id => rows.get(id) ?? []);
  const write = (draft: MailDraft, title: string) => setWriting({ draft, title });
  const name = place && folderName(place.folder, t);
  const tools = ticked.length ? <div role="group" aria-label={t("mail.actionsChosen")} className="flex flex-wrap items-center"><Actions rows={ticked} can={can(ticked)} folder={place?.folder} folders={folders} onChange={change} /></div>
    : accounts.length > 0 && <>
      <FolderMenu accounts={accounts} folders={folders} place={place} onPlace={go} />
      {place && <IconButton size="lg" label={t("mail.folderRefresh")} disabled={!listing} onClick={() => { setListing(undefined); void read(place); }}><RefreshCw className="size-5" /></IconButton>}
      {senders.length > 0 && <IconButton size="lg" label={t("mail.write")} onClick={() => write({ key: "new", to: "", cc: "", bcc: "", subject: "", text: "" }, t("mail.write"))}><PenLine className="size-5" /></IconButton>}
    </>;
  const anyChange = accounts.some(changeable);
  return (
    <div ref={root}>
      {place && listing?.problem && <Notice tone="warn" className="mb-3 max-w-3xl" action={<Button size="sm" onClick={() => { setListing(undefined); void read(place); }}>{app("common.tryAgain")}</Button>}>{t("mail.folderFailed", { folder: name ?? "" })}</Notice>}
      <TileView key={place ? `${accountKey(place.account)} ${place.folder.ref}` : "inbox"} content={{ type: "inbox", messages: [...messages] }} tools={tools}
        empty={place && (!listing ? <p role="status" className="flex items-center gap-2"><Spinner className="size-4" />{t("mail.folderOpening", { folder: name ?? "" })}</p> : !listing.problem && t("mail.folderEmpty", { folder: name ?? "" }))}
        chosen={chosen} onChosen={anyChange ? ids => onFocus({ chosen: ids }) : undefined} onPick={picked => onFocus({ picked })}
        messageBy={message => { const address = rows.get(message.id)?.message.address; return address === message.from ? undefined : address; }}
        messageBody={message => { const row = rows.get(message.id); return row ? <MessageText row={row.message} /> : message.preview && <p className="uc-prose">{message.preview}</p>; }}
        messageActions={message => {
          const row = rows.get(message.id), item = row && shownAt(row.account);
          if (!row || !item) return null;
          if (!changeable(item)) return item.conn.access === "read" && <p className="text-sm text-ink-3">{t("change.readOnly", { app: item.conn.name })}</p>;
          return (
            <div role="group" aria-label={t("mail.actions")} className="mail-actions">
              <Suspense fallback={<Answers row={row} onWrite={write} />}><AnswersTo key={message.id} row={row} onWrite={write} /></Suspense>
              <span><Actions rows={[row]} can={can([row])} folder={place?.folder} folders={folders} onChange={change} /></span>
            </div>
          );
        }} />
      {place && listing?.partial && <p className="mt-4 text-sm text-ink-3">{t("mail.folderPartial", { count: listing.messages.length })}</p>}
      {writing && <MailEditor draft={writing.draft} title={writing.title} accounts={senders} onClose={() => setWriting(undefined)} />}
    </div>
  );
}
