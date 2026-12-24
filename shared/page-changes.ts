// What a person can change on the Inbox and Calendar pages. The window signs one of these, the app carries it out, and the
// vault lets through exactly that change. See server/broker/page-changes.ts.
import { isRecord } from "./record.ts";
import { type EventRef, isCalendarApp, isMailApp, MAIL_ACTIONS, type MailAction, type PageAccount } from "./pages.ts";

/** Where one message is: folder, number and generation of a mailbox, or the ID a hosted account gave it. */
export type MailPlace = { folder: string; uid: number; uidValidity: string } | { id: string };
export interface MailChange { account: PageAccount; do: MailAction; refs: string[]; to?: string }
export interface OutgoingMail {
  account: PageAccount;
  to: string; cc: string; bcc: string; subject: string; text: string;
  /** Message-ID of the message this answers. */
  answers?: string;
  /** The message whose attached files go along. */
  forwards?: string;
}

export const EVENT_FIELDS = ["title", "start", "end", "place", "notes"] as const;
export type EventField = (typeof EVENT_FIELDS)[number];
/** An event as the person sees it. A whole day has its last day as `end`. */
export interface EventFields { title: string; start: string; end?: string; place?: string; notes?: string }
export type EventChange =
  | { account: PageAccount; do: "create"; calendar?: string; event: EventFields }
  | { account: PageAccount; do: "edit"; ref: EventRef; event: EventFields; only: EventField[] }
  | { account: PageAccount; do: "delete"; ref: EventRef };

/** One change at a time stays quick, and a slip stays small. */
export const MAX_CHANGED = 50;
export const MAX_MAIL_TEXT = 200_000;
export const MAX_NOTES = 2_000;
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
  if (!isRecord(value) || !only(value, "account", "do", "refs", "to")) return;
  const account = readAccount(value.account), action = MAIL_ACTIONS.find(name => name === value.do);
  if (!account || !isMailApp(account.app) || !action || !Array.isArray(value.refs) || !value.refs.length || value.refs.length > MAX_CHANGED) return;
  const refs = value.refs.filter((ref: unknown): ref is string => !!readMailRef(account.app, ref));
  if (refs.length !== value.refs.length || new Set(refs).size !== refs.length || (action === "move") !== (value.to !== undefined)) return;
  if (action !== "move") return { account, do: action, refs };
  return line(value.to, 1_000) && value.to ? { account, do: action, refs, to: value.to } : undefined;
}

export function readOutgoingMail(value: unknown): OutgoingMail | undefined {
  if (!isRecord(value) || !only(value, "account", "to", "cc", "bcc", "subject", "text", "answers", "forwards")) return;
  const account = readAccount(value.account), { to, cc, bcc, subject, text, answers, forwards } = value;
  if (!account || !isMailApp(account.app) || !line(to, 8_000) || !to.trim() || !line(cc, 8_000) || !line(bcc, 8_000) || !line(subject, 900) || !words(text, MAX_MAIL_TEXT)) return;
  if (answers !== undefined && !line(answers, 990) || forwards !== undefined && !readMailRef(account.app, forwards)) return;
  return { account, to, cc, bcc, subject, text, ...(answers ? { answers: String(answers) } : {}), ...(forwards ? { forwards: String(forwards) } : {}) };
}

const DAY = /^\d{4}-\d\d-\d\d$/, MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z?$/;
const time = (value: unknown): value is string => line(value, 40) && (DAY.test(value) || MOMENT.test(value)) && Number.isFinite(Date.parse(value));
export const isWholeDay = (value: string) => DAY.test(value);

function readEvent(value: unknown): EventFields | undefined {
  if (!isRecord(value) || !only(value, ...EVENT_FIELDS)) return;
  const { title, start, end, place, notes } = value;
  if (!line(title, 1_000) || !time(start) || end !== undefined && (!time(end) || isWholeDay(end) !== isWholeDay(start) || Date.parse(end) < Date.parse(start))) return;
  if (place !== undefined && !line(place, 1_000) || notes !== undefined && !words(notes, 20_000)) return;
  return { title, start, ...(end === undefined ? {} : { end }), ...(place === undefined ? {} : { place }), ...(notes === undefined ? {} : { notes }) };
}

function readEventRef(app: string, value: unknown): EventRef | undefined {
  if (!isRecord(value)) return;
  if (app === "mac-calendar") return only(value, "key", "version", "start") && line(value.key, 100) && line(value.version, 100) && time(value.start)
    ? { key: value.key, version: value.version, start: value.start } : undefined;
  return (app === "icloud-calendar" || app === "caldav-calendar") && only(value, "url", "version") && line(value.url, 4_000) && line(value.version, 1_000) && value.version
    ? { url: value.url, version: value.version } : undefined;
}

export function readEventChange(value: unknown): EventChange | undefined {
  if (!isRecord(value)) return;
  const account = readAccount(value.account);
  if (!account || !isCalendarApp(account.app)) return;
  if (value.do === "create") {
    const event = readEvent(value.event), { calendar } = value;
    if (!event?.title.trim() || !event.end || !only(value, "account", "do", "calendar", "event") || calendar !== undefined && !line(calendar, 4_000)) return;
    return { account, do: "create", event, ...(calendar ? { calendar: String(calendar) } : {}) };
  }
  const ref = readEventRef(account.app, value.ref);
  if (!ref) return;
  if (value.do === "delete") return only(value, "account", "do", "ref") ? { account, do: "delete", ref } : undefined;
  const event = readEvent(value.event);
  if (value.do !== "edit" || !event || !only(value, "account", "do", "ref", "event", "only") || !Array.isArray(value.only)) return;
  const changed = EVENT_FIELDS.filter(name => (value.only as unknown[]).includes(name));
  // An event without a title keeps being one, unless the person writes a title.
  if (!event.title.trim() && changed.includes("title")) return;
  return changed.length && changed.length === value.only.length ? { account, do: "edit", ref, event, only: changed } : undefined;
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
