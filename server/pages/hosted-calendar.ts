// Google Calendar and Outlook events for the Calendar page.
import type { CalendarApp } from "../../shared/pages.ts";
import { record } from "../connectors/composio/batch-result.ts";
import type { Occurrence } from "../connectors/direct/calendar-occurrences.ts";
import { zonedInstant } from "../connectors/direct/zoned-time.ts";
import { htmlText } from "../html-text.ts";
import { type HostedRead, list, type Row, text } from "./hosted.ts";

const MAX_CALENDARS = 10, MAX_ROWS = 250;
export type HostedEvent = Occurrence & { link?: string };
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
  const rows = answers.flatMap(data => {
    const items = list(data, "items", "events");
    if (!items) throw new Error("The calendar did not answer completely.");
    return items.flatMap((row): HostedEvent[] => {
      const start = googleTime(row.start);
      return !start || row.status === "cancelled" ? [] : [{ uid: text(row.id), title: text(row.summary), start, end: googleTime(row.end), place: text(row.location),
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
    return !start || row.isCancelled === true ? [] : [{ uid: text(row.id), title: text(row.subject), start, end: outlookTime(row.end, allDay), place: text(record(row.location)?.displayName),
      ...(text(row.bodyPreview).trim() ? { notes: text(row.bodyPreview) } : {}), ...linkTo(row.webLink, /(?:^|\.)(?:live|office|office365|microsoft)\.com$/) }];
  });
  return { rows, partial: items.length >= MAX_ROWS || !!data["@odata.nextLink"] };
}

export const hostedCalendar = (app: Extract<CalendarApp, "google-calendar" | "outlook">, read: HostedRead, from: Date, to: Date) =>
  app === "outlook" ? outlook(read, from, to) : google(read, from, to);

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
