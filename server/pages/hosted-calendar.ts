// Google Calendar and Outlook events for the Calendar page.
import type { CalendarApp, EventPlace, Person } from "../../shared/pages.ts";
import { record } from "../connectors/composio/batch-result.ts";
import type { Told } from "../connectors/direct/calendar-details.ts";
import type { Occurrence } from "../connectors/direct/calendar-occurrences.ts";
import { ruleDetails } from "../connectors/direct/calendar-repeat.ts";
import { zonedInstant } from "../connectors/direct/zoned-time.ts";
import { htmlText } from "../html-text.ts";
import { type HostedRead, list, type Row, text } from "./hosted.ts";

const MAX_CALENDARS = 10, MAX_ROWS = 250;
export type HostedEvent = Occurrence & { link?: string; kept?: HostedPlace };
type HostedPlace = Extract<EventPlace, { id: string }>;
/** Opens in the person's own browser, so only the calendar's own site will do. */
const linkTo = (value: unknown, host: RegExp) => {
  try { const url = new URL(text(value)); return url.protocol === "https:" && host.test(url.hostname) ? { link: url.href } : {}; } catch { return {}; }
};

/** Google keeps notes as text or as HTML. */
const plainNotes = (value: string) => /<[a-z][^>]*>/i.test(value) ? htmlText(value).text : value;

function googleTime(value: unknown): string | undefined {
  const time = record(value);
  const day = text(time?.date), moment = text(time?.dateTime);
  if (/^\d{4}-\d\d-\d\d$/.test(day)) return day;
  if (/T.*(?:Z|[+-]\d\d:\d\d)$/.test(moment) && Number.isFinite(Date.parse(moment))) return new Date(moment).toISOString();
  return moment ? zonedInstant(moment.slice(0, 19), text(time?.timeZone)) ?? moment.slice(0, 19) : undefined;
}

function outlookTime(value: unknown, allDay: boolean): string | undefined {
  const time = record(value);
  const local = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.exec(text(time?.dateTime))?.[0];
  if (!local) return;
  if (allDay) return local.slice(0, 10);
  if (/(?:Z|[+-]\d\d:\d\d)$/.test(text(time?.dateTime))) return new Date(text(time?.dateTime)).toISOString();
  return zonedInstant(local, text(time?.timeZone) || "UTC") ?? local;
}

/** The same ones Google's own calendar shows. */
async function googleCalendars(read: HostedRead) {
  const [found] = await read([{ slug: "GOOGLECALENDAR_LIST_CALENDARS", args: { max_results: 100 } }]);
  return (found && list(found, "items", "calendars") || []).filter(row => row.selected === true && text(row.id))
    .map(row => ({ id: row.primary === true ? "primary" : text(row.id), own: !text(row.accessRole) || row.accessRole === "owner" }));
}

async function google(read: HostedRead, from: Date, to: Date) {
  const shown = (await googleCalendars(read)).map(({ id }) => id);
  // Without that detail, only the person's main calendar.
  const ids = [...new Set(shown.length ? shown : ["primary"])];
  const answers = await read(ids.slice(0, MAX_CALENDARS).map(calendarId => ({ slug: "GOOGLECALENDAR_EVENTS_LIST", args: {
    calendarId, timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: true, orderBy: "startTime", maxResults: MAX_ROWS,
    fields: "items(id,status,summary,location,description,htmlLink,start,end),nextPageToken",
  } })));
  const rows = answers.flatMap((data, index) => {
    const items = list(data, "items", "events");
    if (!items) throw new Error("The calendar did not answer completely.");
    return items.flatMap((row): HostedEvent[] => {
      const start = googleTime(row.start);
      return !start || row.status === "cancelled" ? [] : [{ uid: text(row.id), kept: { id: text(row.id), calendar: ids[index] }, title: text(row.summary), start, end: googleTime(row.end), place: text(row.location),
        ...(text(row.description) ? { notes: plainNotes(text(row.description)) } : {}), ...linkTo(row.htmlLink, /(?:^|\.)google\.com$/) }];
    });
  });
  return { rows, partial: ids.length > MAX_CALENDARS || answers.some(data => !!data.nextPageToken) };
}

function outlookEvents(from: Date, to: Date, select: string[]) {
  const stamp = (date: Date) => date.toISOString().slice(0, 19) + "Z";
  return { slug: "OUTLOOK_LIST_EVENTS", args: {
    user_id: "me", expand_recurring_events: true, timezone: "UTC", top: MAX_ROWS, orderby: ["start/dateTime asc"],
    filter: `start/dateTime lt '${stamp(to)}' and end/dateTime gt '${stamp(from)}'`, select,
  } };
}

async function outlook(read: HostedRead, from: Date, to: Date) {
  const [data = {}] = await read([outlookEvents(from, to, ["id", "subject", "start", "end", "isAllDay", "location", "isCancelled", "bodyPreview", "webLink"])]);
  const items = list(data, "value", "events", "items");
  if (!items) throw new Error("The calendar did not answer completely.");
  const rows = items.flatMap((row): HostedEvent[] => {
    const allDay = row.isAllDay === true;
    const start = outlookTime(row.start, allDay);
    return !start || row.isCancelled === true ? [] : [{ uid: text(row.id), kept: { id: text(row.id) }, title: text(row.subject), start, end: outlookTime(row.end, allDay), place: text(record(row.location)?.displayName),
      ...(text(row.bodyPreview).trim() ? { notes: text(row.bodyPreview) } : {}), ...linkTo(row.webLink, /(?:^|\.)(?:live|office|office365|microsoft)\.com$/) }];
  });
  return { rows, partial: items.length >= MAX_ROWS || !!data["@odata.nextLink"] };
}

export const hostedCalendar = (app: Extract<CalendarApp, "google-calendar" | "outlook">, read: HostedRead, from: Date, to: Date) =>
  app === "outlook" ? outlook(read, from, to) : google(read, from, to);

const GOOGLE_ANSWERS: Partial<Record<string, Person["answer"]>> = { accepted: "yes", declined: "no", tentative: "maybe", needsAction: "none" };
async function googleDetails(read: HostedRead, { id, calendar = "primary" }: HostedPlace, shown: string): Promise<Told> {
  const get = async (event_id: string) => (await read([{ slug: "GOOGLECALENDAR_EVENTS_GET", args: { calendar_id: calendar, event_id, max_attendees: 200 } }]))[0] ?? {};
  // One of a series only names the event that holds the rule.
  const event = await get(id), series = text(event.recurringEventId), master = series ? await get(series) : event;
  const person = (value: unknown): Person | undefined => {
    const row = record(value), answer = GOOGLE_ANSWERS[text(row?.responseStatus)];
    return row ? { name: text(row.displayName), address: text(row.email), ...(answer ? { answer } : {}), ...(row.self === true ? { you: true } : {}) } : undefined;
  };
  const rules = Array.isArray(master.recurrence) ? master.recurrence.map(text).filter(Boolean) : [], begun = record(master.start);
  const video = list(record(event.conferenceData) ?? {}, "entryPoints")?.find(({ entryPointType }) => entryPointType === "video");
  return {
    notes: plainNotes(text(event.description)), people: (list(event, "attendees") ?? []).filter(row => row.resource !== true).flatMap(row => person(row) ?? []), organizer: person(event.organizer),
    join: text(video?.uri) || text(event.hangoutLink), ...(rules.length ? { repeat: ruleDetails(rules, googleTime(begun), text(begun?.timeZone) || undefined, shown) } : {}),
  };
}

const OUTLOOK_ANSWERS: Partial<Record<string, Person["answer"]>> = { accepted: "yes", declined: "no", tentativelyAccepted: "maybe", notResponded: "none", none: "none" };
const NTH: Partial<Record<string, number>> = { first: 1, second: 2, third: 3, fourth: 4, last: -1 };
/** Outlook has fields of its own for a rule. This writes them the way every other calendar does. */
function outlookRule(value: unknown): { rule: string; since: string } | undefined {
  const pattern = record(record(value)?.pattern), range = record(record(value)?.range), type = text(pattern?.type);
  const every = /^(daily|weekly|(?:absolute|relative)(?:Monthly|Yearly))$/.exec(type)?.[1]?.replace(/^absolute|^relative/, "").toUpperCase();
  if (!pattern || !range || !every) return;
  const days = Array.isArray(pattern.daysOfWeek) ? pattern.daysOfWeek.map(day => text(day).slice(0, 2).toUpperCase()).join(",") : "", nth = NTH[text(pattern.index)];
  const parts = [`FREQ=${every}`, `INTERVAL=${Number(pattern.interval) || 1}`, ...(days && type !== "daily" && !type.startsWith("absolute") ? [`BYDAY=${days}`] : []), ...(type.startsWith("relative") && nth ? [`BYSETPOS=${nth}`] : []),
    ...(type.endsWith("Yearly") ? [`BYMONTH=${Number(pattern.month)}`] : []), ...(type.startsWith("absolute") ? [`BYMONTHDAY=${Number(pattern.dayOfMonth)}`] : []), `WKST=${text(pattern.firstDayOfWeek).slice(0, 2).toUpperCase() || "MO"}`,
    ...(range.type === "endDate" ? [`UNTIL=${text(range.endDate).slice(0, 10).replaceAll("-", "")}`] : range.type === "numbered" ? [`COUNT=${Number(range.numberOfOccurrences)}`] : [])];
  return { rule: parts.join(";"), since: text(range.startDate).slice(0, 10) };
}
async function outlookDetails(read: HostedRead, { id }: HostedPlace, shown: string): Promise<Told> {
  const get = async (event_id: string) => (await read([{ slug: "OUTLOOK_GET_USER_CALENDAR_EVENT", args: { user_id: "me", event_id } }]))[0] ?? {};
  const event = await get(id), series = text(event.seriesMasterId), master = series ? await get(series) : event;
  const person = (row: Row): Person => {
    const { name, address } = record(row.emailAddress) ?? {}, answer = OUTLOOK_ANSWERS[text(record(row.status)?.response)];
    return { name: text(name), address: text(address), ...(answer ? { answer } : {}) };
  };
  const body = record(event.body), content = text(body?.content), host = record(event.organizer), rule = outlookRule(master.recurrence);
  return {
    notes: /^html$/i.test(text(body?.contentType)) ? htmlText(content).text : content || text(event.bodyPreview), people: (list(event, "attendees") ?? []).filter(row => row.type !== "resource").map(person),
    ...(host ? { organizer: { ...person(host), ...(event.isOrganizer === true ? { you: true } : {}) } } : {}), join: text(record(event.onlineMeeting)?.joinUrl) || text(event.onlineMeetingUrl),
    ...(rule ? { repeat: ruleDetails([rule.rule], rule.since, undefined, shown) } : {}),
  };
}

/** The rest of one event, for the person who has it open. */
export const hostedDetails = (app: Extract<CalendarApp, "google-calendar" | "outlook">, read: HostedRead, place: HostedPlace, shown: string) =>
  app === "outlook" ? outlookDetails(read, place, shown) : googleDetails(read, place, shown);

/** Only the times that are taken, for someone who may not see more. An answer with anything missing is an error, because it would look like free time. */
export async function hostedBusy(app: Extract<CalendarApp, "google-calendar" | "outlook">, read: HostedRead, from: Date, to: Date): Promise<Pick<Occurrence, "start" | "end">[]> {
  const incomplete = () => new Error("The calendar did not answer completely.");
  const taken = (items: Row[] | undefined, more: unknown, free: (row: Row) => boolean, times: (row: Row) => [string | undefined, string | undefined]) => {
    if (!items || more || items.length >= MAX_ROWS) throw incomplete();
    return items.filter(row => !free(row)).map(row => {
      const [start, end] = times(row);
      if (!start || !end) throw incomplete();
      return { start, end };
    });
  };
  if (app === "outlook") {
    const [data = {}] = await read([outlookEvents(from, to, ["start", "end", "isAllDay", "showAs", "isCancelled"])]);
    return taken(list(data, "value", "events", "items"), data["@odata.nextLink"], row => row.isCancelled === true || row.showAs === "free",
      row => [outlookTime(row.start, row.isAllDay === true), outlookTime(row.end, row.isAllDay === true)]);
  }
  // Someone else's calendar can be shown too, but says nothing about when this person is busy.
  const ids = [...new Set(["primary", ...(await googleCalendars(read)).filter(({ own }) => own).map(({ id }) => id)])];
  if (ids.length > MAX_CALENDARS) throw incomplete();
  const answers = await read(ids.map(calendarId => ({ slug: "GOOGLECALENDAR_EVENTS_LIST", args: {
    calendarId, timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: true, orderBy: "startTime", maxResults: MAX_ROWS,
    fields: "items(status,transparency,start,end),nextPageToken",
  } })));
  return answers.flatMap(data => taken(list(data, "items", "events"), data.nextPageToken, row => row.status === "cancelled" || row.transparency === "transparent",
    row => [googleTime(row.start), googleTime(row.end)]));
}
