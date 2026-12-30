// What the Calendar, Inbox and Tasks pages show: the person's own accounts and to-do note. The app reads this itself, and
// nothing else is shown there, so whatever is on a page can be opened and changed.
import type { CalendarEvent, InboxMessage, TaskItem } from "@unswitch/cards/tiles";
import type { AppId, ConnectedAccount, Connection } from "./types/connections.ts";
import type { NotesProvider } from "./types/notes.ts";
import type { SeenRepeat } from "./repeat.ts";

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
/** Grows each time what a page shows changes, so an older answer never replaces a newer one. */
export interface PageRevision { revision?: number }
/** The version of an event that was on screen. Someone else's change in between is never overwritten. */
export type EventRef = { key: string; version: string; start: string; series?: string } | { url: string; version: string; occurrence?: string };
/** Where an account keeps an event, to read the rest of it when the person opens it. */
export type EventPlace = EventRef | { id: string; calendar?: string };
/** What a change to an event that repeats is for: the one on screen, or every one of them. */
export type Which = "one" | "all";
/** The guests who may hear about a change. The Mac's calendar only says how many there are. */
export interface Guests { count: number; who?: string[] }
/**
 * Why an event can only be looked at here: it repeats in a way this account can't change, someone else invited the person,
 * who would hear of a change isn't clear, or its calendar can't be changed from this page.
 */
export type FixedEvent = "repeats" | "invited" | "guests" | "calendar";
/** An event with what the page needs to change it. What it was when it was read is part of `ref`. */
export interface PageEvent extends CalendarEvent {
  notes?: string;
  /** Its page in the account's own calendar. */
  link?: string;
  untitled?: true;
  ref?: EventRef;
  /** The event itself, whatever its time and version are now. Only where its calendar tells one event from another. */
  identity?: string;
  /** `alone`: one of a series that was changed by itself, so it no longer follows the others. */
  repeats?: "series" | "alone";
  guests?: Guests;
  fixed?: FixedEvent;
  /** For an event that can only be looked at. The others are where their `ref` says. */
  kept?: EventPlace;
}
/** Someone who takes part. `none`: no answer yet. Nothing about an answer when the calendar doesn't say. */
export interface Person { name?: string; address?: string; answer?: "yes" | "no" | "maybe" | "none"; organizer?: true; you?: true }
/** The rest of an event, read when the person opens it and shown to nobody else. The page never keeps it. */
export interface EventDetails {
  /** `cut`: there is more than fits here, so it can't be changed here either. */
  notes?: string;
  cut?: true;
  /** `others`: how many more there are. */
  people?: Person[];
  others?: number;
  /** Where to join an online meeting. */
  join?: string;
  /** A web page the event names. */
  url?: string;
  repeat?: SeenRepeat;
  /** The Mac app is too old to tell. */
  outdated?: true;
}
/** `repeat`: new events, and the ones that can be changed, can also get another rule. */
export type EventAction = "create" | "edit" | "delete" | "repeat";
export interface CalendarSource extends PageSource {
  events: PageEvent[];
  /** What this account lets the page do. */
  can?: EventAction[];
  /** The calendars a new event can go to, when there is a choice. */
  calendars?: { url: string; name: string }[];
}
export interface CalendarPage extends PageRevision { sources: CalendarSource[] }

/** A message in the list. Its text is read when the person opens it. `ref` is where the account keeps it. */
export interface PageMessage extends InboxMessage { address?: string; ref: string }
export interface InboxSource extends PageSource { messages: PageMessage[] }
export interface InboxPage extends PageRevision { sources: InboxSource[] }

export const FOLDER_ROLES = ["inbox", "starred", "drafts", "sent", "archive", "all", "junk", "trash"] as const;
export type FolderRole = (typeof FOLDER_ROLES)[number];
export interface MailFolder { ref: string; name: string; role?: FolderRole; unread?: number }
/** The messages of a folder other than the inbox, and when they were read. 0: something was changed since. */
export interface FolderPage { messages: PageMessage[]; partial?: true; checkedAt?: number }
/** What a search found in one account. `problem`: that account could not be searched. */
export interface MailFound extends PageAccount { messages: PageMessage[]; problem?: true }

/** Unread mail that is kept on this computer and isn't in the list. `more`: how many there are beyond these. */
export interface MailUnread extends PageAccount { messages: PageMessage[]; more: number }
/** How many of them come at a time, and at most. */
export const UNREAD_AT_ONCE = 200, MAX_UNREAD = 5_000;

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

/** `mail`: the ID of the email it was made from. */
export interface PageTask extends TaskItem { mail?: string }
/**
 * The note a task is in. `folder` tells notes folders apart, and `version` changes with the words or the order of the tasks in the
 * note. A change names all of it, so it can't reach a task of another note, or another task of this one.
 */
export interface TaskNote { path: string; folder: string; version: string }
export interface TaskPlace { id: string; note: TaskNote }
export interface TasksPage {
  provider: NotesProvider;
  /** The note the tasks are kept in, or null while there is none. */
  note: TaskNote & { name: string } | null;
  items: PageTask[];
  /** Notes to choose from. */
  notes: string[];
  /** Lines of a list in a note that has no tasks, because none of them has a checkbox. */
  loose?: number;
  unavailable?: true;
}
/** `task`: where the task that was changed or added is now. */
export interface TaskChanged extends TasksPage { task: TaskPlace }
export interface Pages { calendar: CalendarPage; inbox: InboxPage }

/** What a window shows once an answer is there. One that isn't newer than what it has changes nothing, so nothing is drawn again. */
export function withNewer(pages: Pages, next: Partial<Pages>): Pages {
  const news = <P extends AccountPage>(page: P): Partial<Pages> => {
    const value = next[page];
    return value && (value.revision ?? Infinity) > (pages[page].revision ?? 0) ? { [page]: value } : {};
  };
  const found = { ...news("calendar"), ...news("inbox") };
  return Object.keys(found).length ? { ...pages, ...found } : pages;
}
/** Where the person has a page's accounts in front of them. Elsewhere in the app, only the count in the menu shows them. */
export const SEEN_ON = ["page", "start", "elsewhere"] as const;
export type SeenOn = (typeof SEEN_ON)[number];
/** When an account was last read. Sent alone when nothing else about the page is new. */
export type LastLook = PageAccount & Pick<PageSource, "checkedAt">;
export interface NothingNew { revision: number; looked: LastLook[] }
export const MAX_PAGE_EVENTS = 300;
/** The newest messages of each account. */
export const MAX_PAGE_MESSAGES = 50;
export const MAX_MAIL_QUERY = 200;

/** How many of an account's newest messages can be kept on this computer, to be read and searched without a connection. */
export const KEEP_EVERYTHING = 0;
export const KEEP_AMOUNTS = [50, 500, 2_000, 10_000, KEEP_EVERYTHING] as const;
export type KeepAmount = (typeof KEEP_AMOUNTS)[number];
export const isKeepAmount = (value: unknown): value is KeepAmount => KEEP_AMOUNTS.some(amount => amount === value);
/** Reading more through Composio counts against the person's plan there, so that is a choice they make. */
export const usualAmount = (app: PageApp): KeepAmount => isFreeToRead(app) ? 2_000 : 50;
/** Hosted mail comes ten messages to a request. */
export const HOSTED_AT_ONCE = 10;
/**
 * What is kept of one account now. `bytes`: on the disk. `done`: everything asked for is here. `full`: this computer has no
 * room for more. `most`: as many as the app can keep are here, and the account has more.
 */
export interface MailKept extends PageAccount { amount: KeepAmount; count: number; bytes: number; done?: true; full?: true; most?: true }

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
/** Reading these costs nothing and goes nowhere but the account's own server. The others count against a monthly limit. */
export const isFreeToRead = (app: PageApp) => app !== "google-calendar" && app !== "gmail" && app !== "outlook";

/** What makes two events the same one, whoever brought them. */
export const eventSlot = ({ title, start, end }: CalendarEvent) => {
  const at = (value?: string) => value && value.length > 10 ? new Date(value).getTime() : value ?? "";
  return JSON.stringify([title.toLowerCase(), at(start), at(end)]);
};

/** Every event once, even when two accounts bring the same calendar. */
export function pageEvents(sources: readonly CalendarSource[], nameOf?: (source: CalendarSource) => string | undefined): PageEvent[] {
  const live = sources.filter(source => source.problem !== "off");
  const own = live.flatMap(source => {
    const tag = live.length > 1 ? nameOf?.(source) : undefined;
    return tag ? source.events.map(event => ({ ...event, tag })) : source.events;
  });
  const seen = new Map<string, PageEvent>();
  for (const event of own) {
    const key = eventSlot(event);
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
export const sameCalendarTwice = (sources: readonly CalendarSource[]) => twice(sources, source => source.events.map(eventSlot));

const words = (value: string) => value.trim().toLowerCase();
/** What tells one message from another wherever it is, in another folder or another account. */
export const sameLetter = ({ from, address, subject, at }: PageMessage) => JSON.stringify([words(address ?? from), words(subject), at ? Math.floor(Date.parse(at) / 60_000) : ""]);
export const sameMailboxTwice = (sources: readonly InboxSource[]) => twice(sources, source => source.messages.map(sameLetter));

/**
 * All the mail in one list, newest first. The same message sent to two of the person's addresses stays in both, but one
 * mailbox that is connected twice counts once.
 */
export function pageMessages(sources: readonly InboxSource[], nameOf?: (source: InboxSource) => string | undefined): InboxMessage[] {
  const live = sources.filter(source => source.problem !== "off");
  const own = live.flatMap((source, index) => {
    const known = new Set(live.slice(0, index).filter(other => sameMailboxTwice([other, source])).flatMap(other => other.messages.map(sameLetter)));
    const tag = live.length > 1 ? nameOf?.(source) : undefined;
    return source.messages.filter(message => !known.has(sameLetter(message))).map(message => tag ? { ...message, tag } : message);
  });
  const when = ({ at }: InboxMessage) => at ? new Date(at).getTime() : 0;
  return own.sort((a, b) => when(b) - when(a));
}
