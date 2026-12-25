// Google Calendar and Outlook events for the Calendar page.
import type { CalendarApp } from "../../shared/pages.ts";
import { record } from "../connectors/composio/batch-result.ts";
import type { Occurrence } from "../connectors/direct/calendar-occurrences.ts";
import { zonedInstant } from "../connectors/direct/zoned-time.ts";
import { htmlText } from "../html-text.ts";
import { type HostedRead, list, text } from "./hosted.ts";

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

async function google(read: HostedRead, from: Date, to: Date) {
  const [found] = await read([{ slug: "GOOGLECALENDAR_LIST_CALENDARS", args: { max_results: 100 } }]);
  const calendars = found && list(found, "items", "calendars") || [];
  // The same ones Google's own calendar shows. Without that detail, only the person's main calendar.
  const shown = calendars.filter(row => row.selected === true && text(row.id)).map(row => row.primary === true ? "primary" : text(row.id));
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

async function outlook(read: HostedRead, from: Date, to: Date) {
  const stamp = (date: Date) => date.toISOString().slice(0, 19) + "Z";
  const [data = {}] = await read([{ slug: "OUTLOOK_LIST_EVENTS", args: {
    user_id: "me", expand_recurring_events: true, timezone: "UTC", top: MAX_ROWS, orderby: ["start/dateTime asc"],
    filter: `start/dateTime lt '${stamp(to)}' and end/dateTime gt '${stamp(from)}'`,
    select: ["id", "subject", "start", "end", "isAllDay", "location", "isCancelled", "bodyPreview", "webLink"],
  } }]);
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
