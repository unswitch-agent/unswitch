// What an approval card says about a calendar event: its name, then when it is, as people write it.
// The exact request stays on the card, under "Show everything".
import { type EventTimes, eventTime, moment } from "../../shared/event-time.ts";
import { message, translator, type RuntimeMessageKey } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import type { ActionKind, SourceId } from "../../shared/types.ts";
import type { ApprovalRequest } from "../core/tools.ts";
import { zonedInstant } from "./direct/zoned-time.ts";
import { BODY_CHARS, cut, showInvisible } from "./review-card.ts";

/** Longer notes get the box below the lines, which scrolls. */
const LINE_CHARS = 600;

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
  const found = slug === "GOOGLECALENDAR_CREATE_EVENT" && typeof args.summary === "string" ? hostedTimes(args) : undefined;
  if (!found) return { rows: [], rest: args };
  const series = Array.isArray(args.recurrence) && args.recurrence.length > 0;
  return {
    rows: [...row(locale, "connector.calendar.event", String(args.summary)), ...row(locale, "connector.calendar.when", when(found.times, series, locale))],
    rest: Object.fromEntries(Object.entries(args).filter(([key]) => key !== "summary" && !HOSTED_TIMES.includes(key))),
  };
}

/** When that event is, and the arguments that say so. Nothing unless they leave no doubt. Then the card shows them as they are. */
export function hostedTimes(args: Record<string, unknown>): { times: EventTimes; from: readonly string[] } | undefined {
  const from = HOSTED_TIMES.filter(key => args[key] !== undefined && args[key] !== null && args[key] !== "");
  const only = (...keys: string[]) => from.every(key => keys.includes(key));
  const { start_date, end_date, timezone } = args;
  if (typeof start_date === "string") {
    return only("start_date", "end_date") && moment(start_date)?.day && typeof end_date === "string" && moment(end_date)?.day ? { times: { start: start_date, end: end_date }, from } : undefined;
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
    return end && only("start_datetime", "end_datetime", "timezone") ? { times: { start, end }, from } : undefined;
  }
  const { event_duration_hour: hours = 0, event_duration_minutes: minutes = 0 } = args;
  if (typeof hours !== "number" || typeof minutes !== "number" || !only("start_datetime", "timezone", "event_duration_hour", "event_duration_minutes")) return;
  const length = hours * 60 + minutes;
  // Without a length, Google Calendar decides on one.
  return length > 0 ? { times: { start, end: new Date(Date.parse(start) + length * 60_000).toISOString() }, from } : undefined;
}
