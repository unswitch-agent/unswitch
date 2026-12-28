// What an approval card says about a calendar event: its name, then when it is, as people write it.
// The exact request stays on the card, under "Show everything".
import { message, translator, type RuntimeMessageKey } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import type { ActionKind, SourceId } from "../../shared/types.ts";
import type { ApprovalRequest } from "../core/tools.ts";
import { zonedInstant } from "./direct/zoned-time.ts";
import { BODY_CHARS, cut, showInvisible } from "./review-card.ts";

/** Days such as 2027-01-21, with the end on the day after, instants, or clock times when their zone is not known here. */
export interface EventTimes {
  start: string;
  end?: string;
  /** The time zone the event names, whether or not it is known here. */
  zone?: string;
}

const DAY = 86_400_000;
/** Someone who reads a date without its year takes the nearest one, so the year is left out only this close to today. */
const NEAR = 182 * DAY;
/** Longer notes get the box below the lines, which scrolls. */
const LINE_CHARS = 600;

/** `fixed`: the same day or clock time wherever it is read. */
interface Moment { at: number; day: boolean; fixed: boolean }
function moment(text: string): Moment | undefined {
  const day = /^\d{4}-\d\d-\d\d$/.test(text);
  if (!day && !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(text)) return;
  const fixed = day || !/(?:Z|[+-]\d\d:?\d\d)$/.test(text);
  const at = Date.parse(fixed && !day ? text + "Z" : text);
  // February 31 is read as a day in March.
  if (!Number.isFinite(at) || fixed && !new Date(at).toISOString().startsWith(text.slice(0, 10))) return;
  return { at, day, fixed };
}

/** When an event is, in the language and time zone of the person: "Thursday, January 21, 2:00 to 2:45 PM". */
export function eventTime({ start, end, zone }: EventTimes, locale: string, now = Date.now()): string {
  const words = inWords({ start, end }, locale, now), first = moment(start);
  return zone && first?.fixed && !first.day ? `${words} (${zone})` : words;
}

function inWords({ start, end }: EventTimes, locale: string, now: number): string {
  const t = translator(locale), from = moment(start), until = end === undefined ? from : moment(end);
  // Not a time that can be read here, so it is shown the way it was written.
  if (!from || !until) return [start, end].filter(Boolean).join(" → ");
  const whole = from.day && until.day;
  const last = whole && until.at > from.at ? { ...until, at: until.at - DAY } : until;
  const year = [from, last].some(({ at }) => Math.abs(at - now) > NEAR), seconds = [from, last].some(({ at }) => at % 60_000);
  const format = ({ fixed }: Moment, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { ...options, ...(fixed ? { timeZone: "UTC" } : {}) });
  const day = (one: Moment) => format(one, { weekday: "long", month: "long", day: "numeric", ...(year ? { year: "numeric" } : {}) }).format(one.at);
  const clock = (one: Moment) => format(one, { hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });
  const days = [day(from), day(last)], sameDay = days[0] === days[1];
  if (whole) return t("connector.calendar.allDay", { day: sameDay ? day(from) : t("connector.calendar.days", { start: day(from), end: day(last) }) });
  const full = (one: Moment) => one.day ? day(one) : `${day(one)}, ${clock(one).format(one.at)}`;
  if (from.at === last.at) return full(from);
  if (!sameDay || from.fixed !== last.fixed || from.day || last.day) return t("connector.calendar.days", { start: full(from), end: full(last) });
  // The language decides what both times share, such as one PM. The dash between them becomes a word.
  const parts = clock(from).formatRangeToParts(from.at, last.at), dash = parts.findIndex(part => part.type === "literal" && /[–-]/.test(part.value));
  const words = (some: typeof parts) => some.map(part => part.value).join("");
  return `${day(from)}, ${dash < 0 ? words(parts) : t("connector.calendar.times", { start: words(parts.slice(0, dash)), end: words(parts.slice(dash + 1)) })}`;
}

type Row = ApprovalRequest["fields"][number];
const row = (locale: string, key: RuntimeMessageKey, value: string | undefined): Row[] => value === undefined ? []
  : [{ label: message(locale, key), value: value.trim() ? showInvisible(value) : message(locale, "connector.calendar.empty") }];
const when = (times: EventTimes, series: boolean | undefined, locale: string) => {
  const words = eventTime(times, locale);
  return series ? message(locale, "connector.calendar.first", { when: words }) : words;
};

export interface EventCard {
  kind: ActionKind;
  app: SourceId;
  targetName: string;
  account: string;
  action: RuntimeMessageKey;
  /** The event as it is, or the one to create. */
  event: { title: string; times: EventTimes; place?: string; notes?: string; calendar?: string; guests?: readonly string[] };
  /** Everything an edit writes. The times are those the event will have, worked out the way this calendar saves them. */
  changes?: { title?: string; times?: EventTimes; place?: string; notes?: string };
  /** The times are for the first event of a series. */
  series?: boolean;
  /** Who may hear about it, under what they may receive. */
  notified?: Readonly<Record<string, readonly string[]>>;
  /** The exact request. */
  details: unknown;
}

export function buildEventCard({ event, changes = {}, notified = {}, series, ...card }: EventCard, locale: string): ApprovalRequest {
  const t = translator(locale), notes = changes.notes ?? (event.notes || undefined), long = notes !== undefined && notes.length > LINE_CHARS;
  const text = (key: RuntimeMessageKey, value: string | undefined) => row(locale, key, value);
  return {
    kind: card.kind, app: card.app, account: card.account,
    title: t(`connector.review.${card.kind}`, { app: card.targetName }),
    fields: [
      ...text("connector.calendar.event", event.title),
      ...text(changes.times ? "connector.calendar.oldTime" : "connector.calendar.when", when(event.times, series, locale)),
      ...text("connector.calendar.newTime", changes.times && when(changes.times, series, locale)),
      ...text("connector.calendar.newTitle", changes.title),
      ...text(changes.place === undefined ? "connector.calendar.place" : "connector.calendar.oldPlace", event.place || undefined),
      ...text("connector.calendar.newPlace", changes.place),
      ...text(changes.notes === undefined ? "connector.calendar.notes" : "connector.calendar.newNotes", long ? t("connector.calendar.below") : notes),
      ...text("connector.review.action", t(card.action)),
      ...text("connector.review.account", card.account),
      ...text("connector.calendar.calendar", event.calendar),
      ...text("connector.calendar.guests", event.guests?.join(", ") || undefined),
      ...Object.entries(notified).map(([label, people]) => ({ label, value: showInvisible(people.join(", ")) })),
    ],
    body: long ? showInvisible(cut(notes, BODY_CHARS, locale)) : undefined,
    ...jsonDetails(card.details),
    partial: long && notes.length > BODY_CHARS,
  };
}

const HOSTED_TIMES = ["start_datetime", "end_datetime", "start_date", "end_date", "timezone", "event_duration_hour", "event_duration_minutes"];
/** The name and time of an event that Google Calendar creates through Composio, and the arguments these lines don't cover. */
export function hostedEvent(slug: string, args: Record<string, unknown>, locale: string): { rows: Row[]; rest: Record<string, unknown> } {
  const times = slug === "GOOGLECALENDAR_CREATE_EVENT" && typeof args.summary === "string" ? hostedTimes(args) : undefined;
  if (!times) return { rows: [], rest: args };
  const series = Array.isArray(args.recurrence) && args.recurrence.length > 0;
  return {
    rows: [...row(locale, "connector.calendar.event", String(args.summary)), ...row(locale, "connector.calendar.when", when(times, series, locale))],
    rest: Object.fromEntries(Object.entries(args).filter(([key]) => key !== "summary" && !HOSTED_TIMES.includes(key))),
  };
}

/** Nothing unless the arguments leave no doubt. Then the card shows them as they are. */
function hostedTimes(args: Record<string, unknown>): EventTimes | undefined {
  const given = HOSTED_TIMES.filter(key => args[key] !== undefined && args[key] !== null && args[key] !== "");
  const only = (...keys: string[]) => given.every(key => keys.includes(key));
  const { start_date, end_date, timezone } = args;
  if (typeof start_date === "string") {
    return only("start_date", "end_date") && moment(start_date)?.day && typeof end_date === "string" && moment(end_date)?.day ? { start: start_date, end: end_date } : undefined;
  }
  const instant = (value: unknown) => {
    const read = typeof value === "string" ? moment(value) : undefined;
    if (!read || read.day || typeof value !== "string") return;
    if (!read.fixed) return timezone === undefined || timezone === "UTC" && value.endsWith("Z") ? new Date(read.at).toISOString() : undefined;
    return typeof timezone === "string" ? zonedInstant(value, timezone) : undefined;
  };
  const start = instant(args.start_datetime);
  if (!start) return;
  if (args.end_datetime !== undefined) {
    const end = instant(args.end_datetime);
    return end && only("start_datetime", "end_datetime", "timezone") ? { start, end } : undefined;
  }
  const { event_duration_hour: hours = 0, event_duration_minutes: minutes = 0 } = args;
  if (typeof hours !== "number" || typeof minutes !== "number" || !only("start_datetime", "timezone", "event_duration_hour", "event_duration_minutes")) return;
  const length = hours * 60 + minutes;
  // Without a length, Google Calendar decides on one.
  return length > 0 ? { start, end: new Date(Date.parse(start) + length * 60_000).toISOString() } : undefined;
}
