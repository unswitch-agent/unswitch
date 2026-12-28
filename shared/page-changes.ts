// What a person can change on the Inbox and Calendar pages. The window signs one of these, the app carries it out, and the
// vault lets through exactly that change. See server/broker/page-changes.ts.
import { downloadName, MAX_EMAIL_ATTACHMENT_BYTES } from "./connector-files.ts";
import type { SendFailure } from "./mail-send.ts";
import { isRecord } from "./record.ts";
import { dayIn, type EventRepeat, readRepeat, runsThrough } from "./repeat.ts";
import { type EventRef, type Guests, isCalendarApp, isMailApp, MAIL_ACTIONS, type MailAction, type PageAccount, type PageMessage, type Which } from "./pages.ts";

/** Where one message is: folder, number and generation of a mailbox, or the ID a hosted account gave it. */
export type MailPlace = { folder: string; uid: number; uidValidity: string } | { id: string };
/** `from` is the label the messages were listed under, where an account has labels and no folders. */
export interface MailChange { account: PageAccount; do: MailAction; refs: string[]; to?: string; from?: string }
/** What a list looks like after a change to messages in it. */
export function afterChange(messages: readonly PageMessage[], { do: action, refs }: Pick<MailChange, "do" | "refs">): PageMessage[] {
  const named = new Set(refs);
  return action === "read" || action === "unread"
    ? messages.map(({ unread, ...message }) => (named.has(message.ref) ? action === "unread" : unread) ? { ...message, unread: true } : message)
    : messages.filter(message => !named.has(message.ref));
}
/** Whether a change shows in the inbox. A Gmail message can leave another label and stay there. */
export const changesInbox = ({ account, do: action, from = "INBOX" }: MailChange) => account.app !== "gmail" || action !== "move" || from === "INBOX";
/** Whether a change shows in the list of a folder. Gmail keeps one message under several labels, and only leaves the one it was taken from. Trash takes it from all. */
export const changesFolder = ({ account, do: action, from = "INBOX" }: MailChange, folder: string) =>
  action === "read" || action === "unread" || (account.app !== "gmail" || action === "trash" ? folder !== "TRASH" : folder === from);
/** A file that goes along. Its content waits in the app under the hash, and the vault checks the two against each other. */
export interface OutgoingFile { name: string; type: string; bytes: number; sha256: string }
export interface OutgoingMail {
  account: PageAccount;
  to: string; cc: string; bcc: string; subject: string; text: string;
  /** The same words with their formatting, when there is any. */
  html?: string;
  files?: OutgoingFile[];
  /** Message-ID of the message this answers. */
  answers?: string;
  /** The message whose attached files go along. */
  forwards?: string;
}

/** `missed` names the addresses that did not take it, when others did. Of the blind copies it only says how many. */
export type MailAnswer = { ok: true; missed?: string[]; missedBlind?: number } | { ok: false } & SendFailure;
/** A draft goes to the account the same way as a sent message. Accounts through Composio can't take one from here yet. */
export const keepsDrafts = (app: string) => isMailApp(app) && app !== "gmail" && app !== "outlook";

export const EVENT_FIELDS = ["title", "start", "end", "place", "notes", "repeat"] as const;
export type EventField = (typeof EVENT_FIELDS)[number];
/** An event as the person sees it. A whole day has its last day as `end`. `repeat` is only there when it changes, and null when the event no longer repeats. */
export interface EventFields { title: string; start: string; end?: string; place?: string; notes?: string; repeat?: EventRepeat | null }
export type EventChange =
  | { account: PageAccount; do: "create"; calendar?: string; event: EventFields }
  | { account: PageAccount; do: "edit"; ref: EventRef; event: EventFields; only: EventField[] } & Reach
  | { account: PageAccount; do: "delete"; ref: EventRef } & Reach;
/** How far a change goes, as the person read it before they clicked: which ones of a series, and which guests may hear of it. */
export interface Reach { which?: Which; guests?: Guests }

/** One change at a time stays quick, and a slip stays small. */
export const MAX_CHANGED = 50;
export const MAX_MAIL_TEXT = 200_000;
const MAX_MAIL_HTML = 500_000;
export const MAX_MAIL_FILES = 10;
/** How much one message can carry. Outlook through Composio takes files in one request, which Microsoft keeps to 3 MB. */
export const mailFileLimit = (app: string) => app === "outlook" ? 3_000_000 : MAX_EMAIL_ATTACHMENT_BYTES;
export const MAX_NOTES = 2_000;
/** How much of the notes of an open event is shown, and can be changed. The Mac takes 32 KB, and a character can need three bytes. */
export const MAX_OPEN_NOTES = 10_000;
export const MAX_PICTURES = 60;

const words = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max && !value.includes("\0");
const line = (value: unknown, max: number): value is string => words(value, max) && !/[\r\n]/.test(value);
const only = (value: Record<string, unknown>, ...keys: string[]) => Object.keys(value).every(key => keys.includes(key));

function readAccount(value: unknown): PageAccount | undefined {
  if (!isRecord(value) || !only(value, "app", "accountId", "connectedAt") || !line(value.app, 40) || !line(value.accountId, 200) || !value.accountId) return;
  const { app, accountId, connectedAt } = value;
  if (!isMailApp(app) && !isCalendarApp(app) || connectedAt !== undefined && typeof connectedAt !== "number") return;
  return { app, accountId, ...(connectedAt === undefined ? {} : { connectedAt }) };
}

export const mailRef = (place: MailPlace) => "id" in place ? place.id : JSON.stringify([place.folder, place.uid, place.uidValidity]);

export function readMailRef(app: string, ref: unknown): MailPlace | undefined {
  if (!line(ref, 2_000) || !ref) return;
  if (app === "gmail" || app === "outlook") return /^[\w=+/-]+$/.test(ref) ? { id: ref } : undefined;
  let value: unknown;
  try { value = JSON.parse(ref); } catch { return; }
  if (!Array.isArray(value) || value.length !== 3) return;
  const [folder, uid, uidValidity] = value as unknown[];
  return line(folder, 1_000) && folder && typeof uid === "number" && Number.isSafeInteger(uid) && uid > 0 && line(uidValidity, 20) && uidValidity
    ? { folder, uid, uidValidity } : undefined;
}

export function readMailChange(value: unknown): MailChange | undefined {
  if (!isRecord(value) || !only(value, "account", "do", "refs", "to", "from")) return;
  const { from } = value;
  const account = readAccount(value.account), action = MAIL_ACTIONS.find(name => name === value.do);
  if (!account || !isMailApp(account.app) || !action || !Array.isArray(value.refs) || !value.refs.length || value.refs.length > MAX_CHANGED) return;
  const refs = value.refs.filter((ref: unknown): ref is string => !!readMailRef(account.app, ref));
  if (refs.length !== value.refs.length || new Set(refs).size !== refs.length || (action === "move") !== (value.to !== undefined)) return;
  if (from !== undefined && (account.app !== "gmail" || !line(from, 1_000) || !from)) return;
  const change = { account, do: action, refs, ...(from === undefined ? {} : { from: String(from) }) };
  if (action !== "move") return change;
  return line(value.to, 1_000) && value.to ? { ...change, to: value.to } : undefined;
}

/** The few tags the mail window writes. Anything else, such as a picture or a hidden style, can't leave from there. */
const WRITTEN = /<(?!(?:div style="font-family:sans-serif"|\/?(?:div|strong|em|u|s|ul|ol|li|h[1-3])|br|\/blockquote|blockquote type="cite"|\/a|a href="(?:https?:\/\/|mailto:)[^"<>]*")>)/;
export const isWrittenHtml = (html: string) => !WRITTEN.test(html);

function readOutgoingFiles(app: string, value: unknown): OutgoingFile[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MAX_MAIL_FILES) return;
  const files = value.flatMap((file: unknown): OutgoingFile[] => {
    if (!isRecord(file) || !only(file, "name", "type", "bytes", "sha256")) return [];
    const { name, type, bytes, sha256 } = file;
    return line(name, 180) && name.trim() && downloadName(name) === name && line(type, 200) && /^[\w.+-]+\/[\w.+-]+$/.test(type) &&
      typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0 && line(sha256, 64) && /^[a-f\d]{64}$/.test(sha256) ? [{ name, type, bytes, sha256 }] : [];
  });
  return files.length === value.length && files.reduce((sum, { bytes }) => sum + bytes, 0) <= mailFileLimit(app) ? files : undefined;
}

export function readOutgoingMail(value: unknown): OutgoingMail | undefined {
  if (!isRecord(value) || !only(value, "account", "to", "cc", "bcc", "subject", "text", "html", "files", "answers", "forwards")) return;
  const account = readAccount(value.account), { to, cc, bcc, subject, text, html, answers, forwards } = value;
  if (!account || !isMailApp(account.app) || !line(to, 8_000) || !to.trim() || !line(cc, 8_000) || !line(bcc, 8_000) || !line(subject, 900) || !words(text, MAX_MAIL_TEXT)) return;
  if (answers !== undefined && !line(answers, 990) || forwards !== undefined && !readMailRef(account.app, forwards)) return;
  if (html !== undefined && (!words(html, MAX_MAIL_HTML) || !html || !isWrittenHtml(html))) return;
  const files = value.files === undefined ? [] : readOutgoingFiles(account.app, value.files);
  if (!files) return;
  return { account, to, cc, bcc, subject, text, ...(html === undefined ? {} : { html }), ...(files.length ? { files } : {}), ...(answers ? { answers: String(answers) } : {}), ...(forwards ? { forwards: String(forwards) } : {}) };
}

const DAY = /^\d{4}-\d\d-\d\d$/, MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z?$/;
const time = (value: unknown): value is string => line(value, 40) && (DAY.test(value) || MOMENT.test(value)) && Number.isFinite(Date.parse(value));
export const isWholeDay = (value: string) => DAY.test(value);

function readEvent(value: unknown): EventFields | undefined {
  if (!isRecord(value) || !only(value, ...EVENT_FIELDS)) return;
  const { title, start, end, place, notes } = value;
  if (!line(title, 1_000) || !time(start) || end !== undefined && (!time(end) || isWholeDay(end) !== isWholeDay(start) || Date.parse(end) < Date.parse(start))) return;
  if (place !== undefined && !line(place, 1_000) || notes !== undefined && !words(notes, 20_000)) return;
  const repeat = value.repeat === undefined || value.repeat === null ? value.repeat : readRepeat(value.repeat);
  if (value.repeat && !repeat) return;
  return { title, start, ...(end === undefined ? {} : { end }), ...(place === undefined ? {} : { place }), ...(notes === undefined ? {} : { notes }), ...(repeat === undefined ? {} : { repeat }) };
}

/** Whether an event is on a day that its new rule has, on the clock the rule follows. `series`: it had a rule before, so the click says where the new one begins. */
function repeats({ start, repeat }: EventFields, series: boolean): boolean {
  if (!repeat) return repeat === undefined || series;
  const { zone, first } = repeat, day = isWholeDay(start) ? start : zone && start.endsWith("Z") ? dayIn(zone, start) : undefined;
  return !!day && isWholeDay(start) === !zone && series === !!first && runsThrough(repeat, day, first);
}

function readEventRef(app: string, value: unknown): EventRef | undefined {
  if (!isRecord(value)) return;
  const { series, occurrence } = value;
  if (app === "mac-calendar") return only(value, "key", "version", "start", "series") && line(value.key, 100) && line(value.version, 100) && time(value.start) && (series === undefined || line(series, 100) && !!series)
    ? { key: value.key, version: value.version, start: value.start, ...(series ? { series } : {}) } : undefined;
  return (app === "icloud-calendar" || app === "caldav-calendar") && only(value, "url", "version", "occurrence") && line(value.url, 4_000) && line(value.version, 1_000) && value.version && (occurrence === undefined || time(occurrence))
    ? { url: value.url, version: value.version, ...(occurrence ? { occurrence } : {}) } : undefined;
}

/** Nothing when it doesn't say which ones of a series it means, or names guests the account doesn't tell apart. */
function readReach(ref: EventRef, { which, guests }: Record<string, unknown>): Reach | undefined {
  const repeats = "key" in ref ? !!ref.series : !!ref.occurrence;
  if (repeats ? which !== "one" && which !== "all" : which !== undefined) return;
  const said: Reach = which === "one" || which === "all" ? { which } : {};
  if (guests === undefined) return said;
  if (!isRecord(guests) || !only(guests, "count", "who") || typeof guests.count !== "number" || !Number.isInteger(guests.count) || guests.count < 1 || guests.count > 10_000) return;
  const { count, who } = guests;
  if ("key" in ref) return who === undefined ? { ...said, guests: { count } } : undefined;
  if (!Array.isArray(who) || who.length !== count) return;
  const names = who.filter((name: unknown): name is string => line(name, 320) && !!name);
  return names.length === count ? { ...said, guests: { count, who: names } } : undefined;
}

export function readEventChange(value: unknown): EventChange | undefined {
  if (!isRecord(value)) return;
  const account = readAccount(value.account);
  if (!account || !isCalendarApp(account.app)) return;
  if (value.do === "create") {
    const event = readEvent(value.event), { calendar } = value;
    if (!event?.title.trim() || !event.end || !repeats(event, false) || !only(value, "account", "do", "calendar", "event") || calendar !== undefined && !line(calendar, 4_000)) return;
    return { account, do: "create", event, ...(calendar ? { calendar: String(calendar) } : {}) };
  }
  const ref = readEventRef(account.app, value.ref);
  const reach = ref && readReach(ref, value);
  if (!ref || !reach) return;
  if (value.do === "delete") return only(value, "account", "do", "ref", "which", "guests") ? { account, do: "delete", ref, ...reach } : undefined;
  const event = readEvent(value.event);
  if (value.do !== "edit" || !event || !only(value, "account", "do", "ref", "event", "only", "which", "guests") || !Array.isArray(value.only)) return;
  const changed = EVENT_FIELDS.filter(name => (value.only as unknown[]).includes(name));
  // How often it repeats is about all of a series, and one of them has no rule of its own.
  if (changed.includes("repeat") !== (event.repeat !== undefined) || reach.which === "one" && event.repeat !== undefined || !repeats(event, reach.which === "all")) return;
  // An event without a title keeps being one, unless the person writes a title.
  if (!event.title.trim() && changed.includes("title")) return;
  return changed.length && changed.length === value.only.length ? { account, do: "edit", ref, event, only: changed, ...reach } : undefined;
}

/** Remote pictures of one message, as it named them. */
export function readPictures(value: unknown): string[] | undefined {
  if (!isRecord(value) || !only(value, "urls") || !Array.isArray(value.urls) || !value.urls.length || value.urls.length > MAX_PICTURES) return;
  const urls = value.urls.filter((url: unknown): url is string => line(url, 8_192) && /^https?:\/\/[^/]/i.test(url));
  return urls.length === value.urls.length ? [...new Set(urls)] : undefined;
}

/** Calendars end a whole-day event on the morning after its last day. */
export const dayAfter = (day: string) => new Date(Date.parse(day + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
export const calendarEnd = ({ start, end }: Pick<EventFields, "start" | "end">) => isWholeDay(start) ? dayAfter(end ?? start) : end;
