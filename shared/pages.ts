// What the Calendar, Inbox and Tasks pages show from the person's own accounts and notes. The app reads this itself.
// The assistant fills the tile behind the same page, and the two are only put together on screen.
import type { CalendarEvent, InboxMessage, TaskItem } from "@unswitch/cards/tiles";
import type { AppId, ConnectedAccount, Connection } from "./types/connections.ts";
import type { NotesProvider } from "./types/notes.ts";

/** Calendars the app can read by itself. The ones that stay between this computer and the calendar's own server come first. */
export const CALENDAR_APPS = ["mac-calendar", "icloud-calendar", "caldav-calendar", "google-calendar", "outlook"] as const satisfies readonly AppId[];
export type CalendarApp = (typeof CALENDAR_APPS)[number];
export const isCalendarApp = (app: string): app is CalendarApp => CALENDAR_APPS.some(id => id === app);

/** Mail the app can read by itself, in the same order. */
export const MAIL_APPS = ["imap-mail", "icloud-mail", "proton-mail", "yahoo-mail", "gmail", "outlook"] as const satisfies readonly AppId[];
export type MailApp = (typeof MAIL_APPS)[number];
export const isMailApp = (app: string): app is MailApp => MAIL_APPS.some(id => id === app);
export type PageApp = CalendarApp | MailApp;

/** The pages that show accounts, and the apps each one can show. */
export const PAGE_APPS = { calendar: CALENDAR_APPS, inbox: MAIL_APPS } as const satisfies Record<string, readonly PageApp[]>;
export type AccountPage = keyof typeof PAGE_APPS;
/** What a saved permission for each page is called in the vault. */
export const PAGE_CATEGORY = { calendar: "Calendar", inbox: "Mail" } as const satisfies Record<AccountPage, string>;
export const pageTakes = (page: AccountPage, app: string): app is PageApp => PAGE_APPS[page].some(id => id === app);

/** One account, as the vault knows it. A replaced account never matches, even under the same name. */
export interface PageAccount { app: PageApp; accountId: string; connectedAt?: number }

/** Why the last look brought nothing new. `permission`: the choice to show it was withdrawn. `off`: turned off in Connections. */
export type PageProblem = "permission" | "account" | "unreachable" | "off";

export interface PageSource extends PageAccount {
  checkedAt?: number;
  problem?: PageProblem;
  /** The account holds more than the page keeps. */
  partial?: true;
}
/** The version of an event that was on screen. Someone else's change in between is never overwritten. */
export type EventRef = { key: string; version: string; start: string } | { url: string; version: string };
/** Why an event can only be looked at here: it repeats, has guests, or its calendar can't be changed from this page. */
export type FixedEvent = "repeats" | "guests" | "calendar";
/** An event with what the page needs to change it. What it was when it was read is part of `ref`. */
export interface PageEvent extends CalendarEvent {
  notes?: string;
  /** Its page in the account's own calendar. */
  link?: string;
  untitled?: true;
  ref?: EventRef;
  fixed?: FixedEvent;
}
export type EventAction = "create" | "edit" | "delete";
export interface CalendarSource extends PageSource {
  events: PageEvent[];
  /** What this account lets the page do. */
  can?: EventAction[];
  /** The calendars a new event can go to, when there is a choice. */
  calendars?: { url: string; name: string }[];
}
export interface CalendarPage { sources: CalendarSource[] }

/** A message in the list. Its text is read when the person opens it. `ref` is where the account keeps it. */
export interface PageMessage extends InboxMessage { address?: string; ref: string }
export interface InboxSource extends PageSource { messages: PageMessage[] }
export interface InboxPage { sources: InboxSource[] }

export const FOLDER_ROLES = ["inbox", "starred", "drafts", "sent", "archive", "all", "junk", "trash"] as const;
export type FolderRole = (typeof FOLDER_ROLES)[number];
export interface MailFolder { ref: string; name: string; role?: FolderRole; unread?: number }
/** The messages of a folder other than the inbox. They are not kept anywhere. */
export interface FolderPage { messages: PageMessage[]; partial?: true }

export interface MailFile {
  name: string;
  type?: string;
  size?: number;
  /** Set when the page can save it. */
  part?: string;
}
/** An open message. All of it is someone else's words. */
export interface OpenMessage {
  text: string;
  /** The message with its own formatting, made safe, when it has any. */
  html?: string;
  /** Addresses of pictures on the web, by the number the HTML gives them. Nothing loads them until the person asks. */
  pictures?: string[];
  /** Parts of the message that hold the pictures inside it, by number. */
  inside?: (string | null)[];
  links: { label: string; href: string }[];
  to?: string;
  cc?: string;
  /** Where an answer goes, when that is not the sender. */
  replyTo?: string;
  /** The person's own address, so an answer to all leaves it out. */
  own?: string;
  messageId?: string;
  files: MailFile[];
  hasFiles?: true;
  cut?: true;
}

export interface TasksPage {
  provider: NotesProvider;
  /** The note the tasks are kept in, or null while there is none. */
  note: { path: string; name: string } | null;
  items: TaskItem[];
  /** Notes to choose from. */
  notes: string[];
  unavailable?: true;
}
export interface Pages { calendar: CalendarPage; inbox: InboxPage }

/** Looked at more recently than this, a page is shown as it is. */
export const FRESH_MS = 5 * 60_000;
export const MAX_PAGE_EVENTS = 300;
/** The newest messages of each account. */
export const MAX_PAGE_MESSAGES = 50;

export const MAIL_ACTIONS = ["read", "unread", "archive", "trash", "move"] as const;
export type MailAction = (typeof MAIL_ACTIONS)[number];
/** What the page can do with the mail of an app. Outlook through Composio has no safe way to move a message. */
export const mailActions = (app: PageApp): readonly MailAction[] => app === "outlook" ? ["read", "unread"] : MAIL_ACTIONS;
/** Files of the original can go along where the vault reads the mailbox itself. */
export const forwardsFiles = (app: PageApp) => app !== "gmail" && app !== "outlook";

/** Hosted accounts are known to the vault by Composio's own ID, the others by the app's. */
export function pageAccount(conn: Pick<Connection, "app" | "connector">, account: ConnectedAccount): PageAccount | undefined {
  if (!isCalendarApp(conn.app) && !isMailApp(conn.app)) return;
  if (conn.connector === "direct") return { app: conn.app, accountId: account.id, ...(account.connectedAt === undefined ? {} : { connectedAt: account.connectedAt }) };
  return account.composioId ? { app: conn.app, accountId: account.composioId } : undefined;
}

/** The account alone, without anything that was read from it. */
export const accountOnly = ({ app, accountId, connectedAt }: PageAccount): PageAccount => ({ app, accountId, ...(connectedAt === undefined ? {} : { connectedAt }) });
export const samePageAccount = (a: PageAccount, b: PageAccount) => a.app === b.app && a.accountId === b.accountId && a.connectedAt === b.connectedAt;
/** Reading these costs nothing and goes nowhere but the account's own server, so Start can bring them up to date too. */
export const isFreeToRead = (app: PageApp) => app !== "google-calendar" && app !== "gmail" && app !== "outlook";

const slot = ({ title, start, end }: CalendarEvent) => {
  const at = (value?: string) => value && value.length > 10 ? new Date(value).getTime() : value ?? "";
  return JSON.stringify([title.toLowerCase(), at(start), at(end)]);
};

/** Every event once, even when two accounts bring the same calendar. */
export function pageEvents(sources: readonly CalendarSource[], filled: readonly CalendarEvent[] = [], nameOf?: (source: CalendarSource) => string | undefined): PageEvent[] {
  const live = sources.filter(source => source.problem !== "off");
  const own = live.flatMap(source => {
    const tag = live.length > 1 ? nameOf?.(source) : undefined;
    return tag ? source.events.map(event => ({ ...event, tag })) : source.events;
  });
  const seen = new Map<string, PageEvent>();
  for (const event of [...own, ...filled]) {
    const key = slot(event);
    if (!seen.has(key)) seen.set(key, event);
  }
  return [...seen.values()];
}

/** Two accounts that bring mostly the same things. One meeting or message in both is normal, so a few are needed. */
function twice<S>(sources: readonly S[], keysOf: (source: S) => string[]): [S, S] | undefined {
  for (const [index, first] of sources.entries()) for (const second of sources.slice(index + 1)) {
    const [few, many] = [first, second].map(source => new Set(keysOf(source))).sort((a, b) => a.size - b.size);
    if (!few || !many || few.size < 4) continue;
    if ([...few].filter(key => many.has(key)).length >= few.size * 0.8) return [first, second];
  }
}
export const sameCalendarTwice = (sources: readonly CalendarSource[]) => twice(sources, source => source.events.map(slot));

const words = (value: string) => value.trim().toLowerCase();
const post = ({ from, address, subject, at }: PageMessage) => JSON.stringify([words(address ?? from), words(subject), at ? Math.floor(Date.parse(at) / 60_000) : ""]);
export const sameMailboxTwice = (sources: readonly InboxSource[]) => twice(sources, source => source.messages.map(post));

/**
 * All the mail in one list, newest first. The same message sent to two of the person's addresses stays in both, but one
 * mailbox that is connected twice counts once.
 */
export function pageMessages(sources: readonly InboxSource[], filled: readonly InboxMessage[] = [], nameOf?: (source: InboxSource) => string | undefined): InboxMessage[] {
  const live = sources.filter(source => source.problem !== "off");
  const own = live.flatMap((source, index) => {
    const known = new Set(live.slice(0, index).filter(other => sameMailboxTwice([other, source])).flatMap(other => other.messages.map(post)));
    const tag = live.length > 1 ? nameOf?.(source) : undefined;
    return source.messages.filter(message => !known.has(post(message))).map(message => tag ? { ...message, tag } : message);
  });
  const brief = ({ from, subject }: InboxMessage) => JSON.stringify([words(from), words(subject)]);
  const mine = new Set(own.map(brief));
  const when = ({ at }: InboxMessage) => at ? new Date(at).getTime() : 0;
  return [...own, ...filled.filter(message => !mine.has(brief(message)))].sort((a, b) => when(b) - when(a));
}
