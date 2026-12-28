import { message } from "../../../shared/messages.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
// Direct HTTPS CalDAV connector for Apple iCloud and user-enrolled CalDAV servers.
// Live CalDAV network transport runs exclusively inside the outside Vault Broker
// (`server/broker/direct-caldav-transport.ts`).

import {
  calendarDiscovery, calendarRequest, calendarUrl, caldavFetch, davResponses, directChildTag, discoverCalendars, findFirstTag, type CalDavCalendar,
} from "./caldav-discovery.ts";
import type { DirectAuthorization } from "../../broker/direct-effect.ts";
import { authorizeCalendarSteps, calendarMismatch, type CalendarStep } from "./calendar-authorization.ts";
import { escapeHtml } from "../../../shared/format.ts";
import ICAL from "ical.js";
import { editCalendarResource, type CalendarEdit } from "./calendar-edit.ts";
import { randomUUID } from "node:crypto";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { isPlainEmail, schedulingAudience, type SchedulingAudience } from "./calendar-effect.ts";
export { isPlainEmail } from "./calendar-effect.ts";
import type { ToolSpec } from "../../core/tools.ts";
import { user } from "../../store/db.ts";
import { buildEventCard, type EventTimes } from "../event-card.ts";
import { written } from "./calendar-occurrences.ts";
import { sourceForAccount } from "../access.ts";
import {
  assertICloudEventUrl,
  assertCalDavEventUrl,
  isStrongEventTag,
} from "./caldav-url.ts";
import {
  type DirectAccountSecret,
  checkedDirectConnection,
  directAccountReads,
  directChangeReads,
  directSources,
  resolveDirectAccounts,
  reviewDirectAction,
  secretDisplayLabel,
  touchDirectUsed,
} from "./store.ts";

/**
 * The events this app has itself listed or created since it started, by address. Deleting takes an
 * address, and an address written by the model could be anything on iCloud. So a delete is only
 * accepted for an address found here, and the card shows the title and time recorded here, not the
 * ones the model supplies.
 */
interface ListedEvent {
  href: string;
  summary: string;
  start: string;
  times: EventTimes;
  location?: string;
  calendarName: string;
  recurrence?: string;
  accountId: string;
  connectedAt: number;
  etag: string;
  audience: SchedulingAudience;
}

const knownEvents = new Map<string, ListedEvent>();
const MAX_KNOWN_EVENTS = 5000;

export function clearCalDavCaches(): void {
  knownEvents.clear();
  editTargets.clear();
}

function listedEventKey(chatId: string, href: string, account: DirectAccountSecret) {
  return JSON.stringify([chatId, account.app, account.id, account.connectedAt, href]);
}

export function eventUrlFor(account: DirectAccountSecret, href: string) {
  return account.app === "caldav-calendar" ? assertCalDavEventUrl(account.caldavUrl, href) : assertICloudEventUrl(href);
}

function rememberListedEvent(chatId: string, event: CalDavEvent, account: DirectAccountSecret, audience: SchedulingAudience, etag?: string): void {
  let href: string;
  try { href = eventUrlFor(account, event.href); } catch { return; }
  const key = listedEventKey(chatId, href, account);
  if (!etag || !event.uid || !event.start) { knownEvents.delete(key); return; }
  if (knownEvents.size >= MAX_KNOWN_EVENTS && !knownEvents.has(key)) knownEvents.delete(knownEvents.keys().next().value!);
  knownEvents.set(key, { href, accountId: account.id, connectedAt: account.connectedAt, etag, audience,
    summary: event.summary, start: event.start, times: event.times, location: event.location, calendarName: event.calendarName, recurrence: event.recurrence });
}

function listedEventAt(chatId: string, rawUrl: string, account: DirectAccountSecret): ListedEvent {
  if (account.calendarProvider === "outlook") throw new Error("DavMail cannot verify the version for deletion. Delete the event in Outlook.");
  const event = knownEvents.get(listedEventKey(chatId, eventUrlFor(account, rawUrl), account));
  if (!event) throw new Error("List the event in this account with its current version before deleting it.");
  return event;
}

export interface CalDavEvent {
  uid: string;
  href: string;
  calendarName: string;
  summary: string;
  start: string;
  end?: string;
  /** When it is, for a card. The end is there even if the file only has a length. */
  times: EventTimes;
  allDay?: boolean;
  location?: string;
  description?: string;
  attendees: string[];
  recurrence?: string;
  occurrence?: string;
  expanded?: boolean;
  editId?: string;
}

export async function verifyICloudCalendarAccount(secret: DirectAccountSecret): Promise<{ calendarCount: number }> {
  if (secret.app !== "icloud-calendar") throw new Error("Choose an iCloud Calendar account.");
  return { calendarCount: (await discoverCalendars(secret)).length };
}

export async function verifyCalDavCalendarAccount(secret: DirectAccountSecret): Promise<{ calendarCount: number }> {
  if (secret.app !== "caldav-calendar") throw new Error("Choose a CalDAV account.");
  const calendars = await discoverCalendars(secret);
  if (!calendars.length) throw new Error("No event calendars were found. Check the CalDAV address and calendar permissions.");
  return { calendarCount: calendars.length };
}

function escapeIcs(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

function unknownAudience(locale: string) {
  return message(locale, "connector.calendar.unknownAudience");
}

function notificationFields(audience: Exclude<SchedulingAudience, { role: "unknown" }>, deletion: boolean, locale: string) {
  if (!audience.recipients.length) return {};
  const label = message(locale, audience.role === "attendee" ? "connector.calendar.reply"
    : deletion ? "connector.calendar.cancellation" : "connector.calendar.update");
  return { [label]: audience.recipients };
}

export function veventComponents(ics: string): ICAL.Component[] {
  return new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
}

function componentEvents(components: ICAL.Component[], href: string, calendarName: string): CalDavEvent[] {
  return components.map(component => {
    const event = new ICAL.Event(component);
    const date = (name: string) => {
      const prop = component.getFirstProperty(name);
      const value = prop?.getFirstValue();
      if (!(value instanceof ICAL.Time)) return undefined;
      const tzid = prop?.getParameter("tzid");
      return value.toString() + (tzid && !value.isDate && !value.toString().endsWith("Z") ? ` (${tzid})` : "");
    };
    const recurrence = [...component.getAllProperties("rrule"), ...component.getAllProperties("rdate")];
    const zone = component.getFirstProperty("dtstart")?.getParameter("tzid"), endZone = component.getFirstProperty("dtend")?.getParameter("tzid") ?? zone;
    return {
      uid: event.uid, href, calendarName, summary: event.summary || "(untitled event)", start: date("dtstart") ?? "",
      times: event.startDate instanceof ICAL.Time ? { start: written(event.startDate, zone), end: written(event.endDate, endZone), ...(typeof zone === "string" ? { zone } : {}) } : { start: "" },
      end: date("dtend"), allDay: Boolean(event.startDate?.isDate), location: event.location, description: event.description,
      recurrence: recurrence.map(p => p.getValues().map(String).join(",")).join(";") || undefined, occurrence: date("recurrence-id"),
      attendees: event.attendees.map(attendee => {
        const email = String(attendee.getFirstValue()).replace(/^mailto:/i, "");
        const name = attendee.getParameter("cn");
        return name ? `${name} <${email}>` : email;
      }),
    };
  });
}

function toCalDavUtcStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** When a new event will be, read as `parseUserDate` does. */
function requestedTimes(args: Record<string, unknown>): EventTimes {
  const read = (value: unknown) => {
    const text = String(value ?? "").trim(), at = Date.parse(text);
    return args.all_day === true ? text.slice(0, 10) : Number.isNaN(at) ? text : new Date(at).toISOString();
  };
  return { start: read(args.start), end: read(args.end) };
}

/** When an edited event will be. With a new start alone it keeps its length, as in `editCalendarResource`. */
function editedTimes(times: EventTimes, { start, end }: CalendarEdit): EventTimes | undefined {
  if (!start) return end ? { ...times, end } : undefined;
  if (end) return { start, end };
  const until = Date.parse(start) + Date.parse(times.end ?? times.start) - Date.parse(times.start);
  return { start, ...(Number.isFinite(until) ? { end: new Date(until).toISOString().slice(0, start.length === 10 ? 10 : undefined) } : {}) };
}

function parseUserDate(raw: string, allDay: boolean): string {
  const trimmed = raw.trim();
  if (allDay) {
    const dateMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!dateMatch) throw new Error(`Invalid all-day date "${raw}". Use YYYY-MM-DD.`);
    return `${dateMatch[1]}${dateMatch[2]}${dateMatch[3]}`;
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date/time "${raw}". Use ISO 8601 format like 2026-05-01T14:00:00Z.`);
  return toCalDavUtcStamp(d);
}

/** Generates a valid RFC 5545 VCALENDAR/VEVENT payload. */
export function buildVEventIcs(opts: {
  uid: string;
  title: string;
  start: string;
  end: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  attendees?: string[];
  organizerEmail?: string;
}, stamp = toCalDavUtcStamp(new Date())): string {
  const allDay = Boolean(opts.allDay);
  const dtStart = parseUserDate(opts.start, allDay);
  const dtEnd = parseUserDate(opts.end, allDay);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Unswitch//CalDAV//EN",
    "BEGIN:VEVENT",
    `UID:${opts.uid}`,
    `DTSTAMP:${stamp}`,
    allDay ? `DTSTART;VALUE=DATE:${dtStart}` : `DTSTART:${dtStart}`,
    allDay ? `DTEND;VALUE=DATE:${dtEnd}` : `DTEND:${dtEnd}`,
    `SUMMARY:${escapeIcs(opts.title)}`,
    ...(opts.location ? [`LOCATION:${escapeIcs(opts.location)}`] : []),
    ...(opts.description ? [`DESCRIPTION:${escapeIcs(opts.description)}`] : []),
    ...(opts.attendees?.length && opts.organizerEmail ? [`ORGANIZER:mailto:${opts.organizerEmail}`] : []),
    ...(opts.attendees ?? []).map((email) => {
      // An address is written into the event as it is, so anything that could start a new property is refused.
      if (!isPlainEmail(email)) throw new Error("Attendees must be plain email addresses.");
      return `ATTENDEE;RSVP=TRUE;PARTSTAT=NEEDS-ACTION:mailto:${email.trim()}`;
    }),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.join("\r\n")}\r\n`;
}

const editTargets = new Map<string, { chatId: string; event: CalDavEvent; audience: SchedulingAudience; etag: string; app: string; account: string; connectedAt: number }>();

export function eventQuery(args: Record<string, unknown>) {
  const now = new Date();
  const start = typeof args.start === "string" && args.start.trim() ? new Date(args.start.trim()) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (Number.isNaN(start.getTime())) throw new Error("Invalid `start` date. Use ISO 8601 format (e.g. 2026-05-01T00:00:00Z).");
  const end = typeof args.end === "string" && args.end.trim() ? new Date(args.end.trim()) : new Date(start.getTime() + 14 * 24 * 60 * 60 * 1000);
  if (Number.isNaN(end.getTime())) throw new Error("Invalid `end` date. Use ISO 8601 format.");
  const startStamp = toCalDavUtcStamp(start), endStamp = toCalDavUtcStamp(end);
  const expand = args.expand_recurring === true;
  const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    ${expand ? `<c:calendar-data><c:expand start="${startStamp}" end="${endStamp}"/></c:calendar-data>` : "<c:calendar-data/>"}
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${escapeHtml(startStamp)}" end="${escapeHtml(endStamp)}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const requested = typeof args.calendar === "string" && args.calendar.trim();
  return {
    expand,
    select: (all: CalDavCalendar[]) => requested ? [pickCalendar(all, requested)] : all,
    request: (account: DirectAccountSecret, url: string) =>
      calendarRequest(account, url, { method: "REPORT", depth: "1", contentType: "application/xml; charset=utf-8", body }),
  };
}

async function queryCalendarEvents(chatId: string, secret: DirectAccountSecret, cal: CalDavCalendar, query: ReturnType<typeof eventQuery>) {
  const { expand } = query;
  const res = await caldavFetch(query.request(secret, cal.url));
  const events: CalDavEvent[] = [];
  for (const responseNode of davResponses(secret, res.body)) {
    const href = directChildTag(responseNode, "href")?.text.trim() ?? "";
    const property = secret.app === "caldav-calendar" ? directChildTag : findFirstTag;
    const calData = property(responseNode, "calendar-data")?.text.trim() ?? "";
    if (!calData && secret.app === "caldav-calendar") throw new Error("The calendar server returned incomplete events.");
    if (!calData) continue;
    // An entry with no address of its own gets none. (The calendar's address used to stand in
    // for it, and a delete sent to that address would have removed the whole calendar.)
    const etag = property(responseNode, "getetag")?.text.trim() ?? "";
    const safeEtag = isStrongEventTag(etag) ? etag : undefined;
    let safeHref = "";
    if (href) {
      try {
        if (secret.app === "caldav-calendar") {
          const folder = cal.url.endsWith("/") ? cal.url : cal.url + "/";
          safeHref = calendarUrl(secret, href, folder);
          if (new URL(".", safeHref).href !== folder) throw new Error("Unexpected event address.");
        } else safeHref = calendarUrl(secret, href, cal.url);
      } catch {
        if (secret.app === "caldav-calendar") throw new Error("The calendar server returned an event outside this calendar.");
        continue;
      }
    }
    const components = veventComponents(calData);
    const audience = schedulingAudience(components, secret.email);
    for (const event of componentEvents(components, safeHref, cal.name)) {
      event.expanded = expand;
      if (event.href && event.uid && event.start && safeEtag && (!event.occurrence || expand)) {
        try {
          eventUrlFor(secret, event.href);
          event.editId = randomUUID();
          if (editTargets.size >= MAX_KNOWN_EVENTS) editTargets.delete(editTargets.keys().next().value!);
          editTargets.set(event.editId, { chatId, event, audience, etag: safeEtag, app: secret.app, account: secret.id, connectedAt: secret.connectedAt });
        } catch {
          // Skip invalid event URL for edit binding without aborting the entire calendar listing.
        }
      }
      if (!expand && !event.occurrence) {
        rememberListedEvent(chatId, event, secret, audience, safeEtag);
      }
      events.push(event);
    }
  }
  return events;
}

export function pickCalendar(calendars: CalDavCalendar[], requested?: string): CalDavCalendar {
  const first = calendars[0];
  if (!first) throw new Error("No calendars were found in this account.");
  if (requested?.trim()) {
    const needle = requested.trim().toLowerCase();
    const exact = calendars.find(c => c.url === requested.trim() || c.href === requested.trim());
    if (exact) return exact;
    const matches = calendars.filter(c => c.name.toLowerCase() === needle);
    if (matches.length > 1) throw new Error("Multiple calendars have that name. Choose the calendar by its address.");
    const matched = matches[0];
    if (!matched) {
      throw new Error(`Calendar "${requested}" was not found. Available calendars: ${calendars.map((c) => c.name).join(", ")}.`);
    }
    return matched;
  }
  return calendars.find((c) => /^(home|personal|calendar)$/i.test(c.name)) ?? first;
}

function checkCreation(account: DirectAccountSecret) {
  if (account.calendarProvider === "google") {
    throw new Error("Google CalDAV does not support safe event creation. Create the event in Google Calendar.");
  }
}

function reviewedCalendar(identity: string | undefined, account: DirectAccountSecret): { name: string; url: string } {
  checkCreation(account);
  const cal = identity && JSON.parse(identity);
  if (!cal || cal.accountId !== account.id || !account.connectedAt || cal.connectedAt !== account.connectedAt ||
      typeof cal.name !== "string" || !cal.name || typeof cal.url !== "string" || !cal.url ||
      calendarUrl(account, cal.url) !== cal.url || /[?#]/.test(cal.url)) {
    throw new Error("The calendar could not be verified. List the calendars and choose one again.");
  }
  return { name: cal.name, url: cal.url };
}

export type CalendarApp = "icloud-calendar" | "caldav-calendar";

const requestedText = (value: unknown) => typeof value === "string" ? value.trim() || undefined : undefined;

function requestedAttendees(args: Record<string, unknown>) {
  return Array.isArray(args.attendees) ? args.attendees.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0) : [];
}

export function createRequest(acct: DirectAccountSecret, calendar: string, args: Record<string, unknown>, uid: string, stamp?: string) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}@unswitch$/.test(uid)) throw calendarMismatch();
  const url = calendarUrl(acct, `${uid}.ics`, calendar.endsWith("/") ? calendar : `${calendar}/`);
  const body = buildVEventIcs({
    uid,
    title: requestedText(args.title) ?? "Untitled event",
    start: String(args.start ?? ""),
    end: String(args.end ?? ""),
    allDay: args.all_day === true,
    location: requestedText(args.location),
    description: requestedText(args.description),
    attendees: requestedAttendees(args),
    organizerEmail: acct.email,
  }, stamp);
  return calendarRequest(acct, url, { method: "PUT", contentType: "text/calendar; charset=utf-8", ifNoneMatch: "*", body });
}

function calendarEdit(acct: DirectAccountSecret, args: Record<string, unknown>, chatId: string) {
  const target = editTargets.get(String(args.edit_id));
  if (!target || target.chatId !== chatId || target.app !== acct.app || target.account !== acct.id || target.connectedAt !== acct.connectedAt) {
    throw new Error("List events in this account and choose the returned edit_id.");
  }
  const changes: CalendarEdit = {};
  for (const key of ["title", "location", "description", "start", "end"] as const) {
    if (typeof args[key] === "string") changes[key] = args[key];
  }
  if (!Object.keys(changes).length) throw new Error("Specify what to change.");
  const identity = JSON.stringify([acct.id, acct.connectedAt, target.event.href, target.etag, target.event.occurrence ?? null]);
  return { acct, target, changes, identity };
}

export function calendarAuthorization(app: CalendarApp, tool: string, args: Record<string, unknown>, target: string | undefined,
  lookup: boolean, chatId: string): DirectAuthorization {
  const prefix = app === "icloud-calendar" ? "icloud_calendar_" : "caldav_calendar_";
  const name = tool.startsWith(prefix) ? tool.slice(prefix.length) : "";
  const listing = name === "list_events" || name === "list_calendars";
  const accounts = structuredClone(resolveDirectAccounts(app, app, args.account, { requireSingle: !listing }));
  function* steps(acct: DirectAccountSecret): Generator<CalendarStep, void, string> {
    if (lookup && name !== "create_event") throw calendarMismatch();
    if (lookup || listing) {
      const query = name === "list_events" ? eventQuery(args) : undefined;
      for (const account of accounts) {
        const found = yield* calendarDiscovery(account);
        if (query) for (const cal of query.select(found)) yield query.request(account, cal.url);
      }
    } else if (name === "create_event") {
      const cal = reviewedCalendar(target, acct);
      yield fields => createRequest(acct, cal.url, args, fields.uid, fields.stampFor(0).toICALString());
    } else if (name === "edit_event") {
      const edit = calendarEdit(acct, args, chatId);
      const { event, etag, audience } = edit.target;
      if (edit.identity !== target || audience.role === "unknown") throw calendarMismatch();
      const before = yield calendarRequest(acct, event.href, { method: "GET", etag });
      yield fields => {
        if (JSON.stringify(schedulingAudience(veventComponents(before), acct.email)) !== JSON.stringify(audience) ||
            JSON.stringify(fields.audience) !== JSON.stringify(audience)) throw calendarMismatch();
        const body = editCalendarResource(before, event.uid, event.occurrence, edit.changes, event.expanded ? event.start : undefined, fields.stampFor);
        return calendarRequest(acct, event.href, { method: "PUT", etag, body, contentType: "text/calendar; charset=utf-8" });
      };
    } else if (name === "delete_event") {
      const event = listedEventAt(chatId, String(args.event_href ?? ""), acct);
      if (JSON.stringify(event) !== target || event.audience.role === "unknown") throw calendarMismatch();
      yield calendarRequest(acct, event.href, { method: "DELETE", etag: event.etag });
    } else throw calendarMismatch();
  }
  const acct = accounts[0];
  if (!acct?.email) throw calendarMismatch();
  return authorizeCalendarSteps(steps(acct), acct.email);
}

function buildCalendarTools(app: CalendarApp): ToolSpec[] {
  const apple = app === "icloud-calendar";
  const appName = apple ? "iCloud Calendar" : "CalDAV Calendar";
  const prefix = apple ? "icloud_calendar" : "caldav_calendar";
  const accountParam = opt(str({ description: `Optional account email or label. Choose one for changes when multiple ${appName} accounts are connected.` }));

  function changeAccount(selection: unknown) {
    const acct = resolveDirectAccounts(app, appName, selection, { requireSingle: true })[0];
    if (!acct) throw calendarMismatch();
    return acct;
  }

  function editRequest(args: Record<string, unknown>, chatId: string) {
    return calendarEdit(changeAccount(args.account), args, chatId);
  }

  return [
    {
      name: `${prefix}_list_calendars`,
      label: `List ${apple ? "iCloud" : "CalDAV"} calendars`,
      app,
      live: true,
      description: `List all calendars available in connected ${appName} account(s).`,
      parameters: obj({ account: accountParam }),
      running: () => `Checking ${apple ? "iCloud" : "CalDAV"} calendars`,
      sources: (args) => directSources(app, args.account, "all"),
      accountReads: (args) => directAccountReads(app, "List calendars", args, "all"),
      review: (_args, ctx) => reviewDirectAction(ctx.userId, app, null),
      run: async (args, ctx) => {
        const accounts = resolveDirectAccounts(app, appName, args.account);
        const sections: string[] = [];
        const accountEvidence: { source: string; text: string }[] = [];
        for (const acct of accounts) {
          const cals = await discoverCalendars(acct);
          const section = `${accounts.length > 1 ? `## ${secretDisplayLabel(acct)}\n` : ""}${cals.map((c) => `- ${c.name}`).join("\n") || "(no calendars)"}`;
          sections.push(section);
          accountEvidence.push({ source: sourceForAccount(app, acct.id), text: section });
        }
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("calendar", sections.join("\n\n"), appName),
          summary: `Listed ${apple ? "iCloud" : "CalDAV"} calendars`,
          ...(accounts.length > 1 ? { accountEvidence } : {}),
        };
      },
    },
    {
      name: `${prefix}_list_events`,
      label: `List ${appName} events`,
      app,
      live: true,
      description: `List events from ${appName} within a date/time range. For single occurrences set expand_recurring=true. For the entire series leave it false. Use the edit_id for the intended scope.`,
      parameters: obj({
        expand_recurring: opt(bool()),
        start: opt(str({ description: "Start ISO date/time (default: start of today UTC)." })),
        end: opt(str({ description: "End ISO date/time (default: 14 days after start)." })),
        calendar: opt(str({ description: "Optional calendar name (e.g. Home, Work). Leave empty to check all calendars." })),
        account: accountParam,
      }),
      running: () => `Checking ${appName} events`,
      sources: (args) => directSources(app, args.account, "all"),
      accountReads: (args) => directAccountReads(app, "List events", args, "all"),
      review: (_args, ctx) => reviewDirectAction(ctx.userId, app, null),
      run: async (args, ctx) => {
        const accounts = resolveDirectAccounts(app, appName, args.account);
        const query = eventQuery(args);
        const observations: import("../../../shared/types/triggers.ts").ProviderObservation[] = [];
        const citationKeys: string[] = [];
        const sections: string[] = [];
        const accountEvidence: { source: string; text: string }[] = [];
        let total = 0;

        for (const acct of accounts) {
          const allCals = await discoverCalendars(acct);
          const targetCals = query.select(allCals);
          const events: CalDavEvent[] = [];
          for (const cal of targetCals) {
            const items = await queryCalendarEvents(ctx.chatId, acct, cal, query);
            events.push(...items);
          }
          events.sort((a, b) => a.start.localeCompare(b.start));
          for (const event of events) {
            citationKeys.push(JSON.stringify([event.href, event.uid, event.occurrence ?? (event.expanded ? event.start : null)]));
          }
          for (const event of events) {
            if (event.uid && !event.expanded && !event.recurrence && !event.occurrence) observations.push({
              app, accountId: acct.id, connectedAt: acct.connectedAt,
              kind: "calendar-event-moved", target: event.uid, start: event.start,
            });
          }
          total += events.length;
          const header = accounts.length > 1 ? `## ${secretDisplayLabel(acct)}\n` : "";
          const body = events.length
            ? events
                .map((e) => {
                  const extras = [
                    e.location ? `Location: ${e.location}` : "",
                    e.attendees.length ? `Attendees: ${e.attendees.join(", ")}` : "",
                    e.editId ? `edit_id: ${e.editId} (${e.expanded ? "one occurrence" : e.recurrence ? "entire series" : "event"})` : "",
                    e.recurrence ? `Repeats: ${e.recurrence}` : "",
                  ].filter(Boolean);
                  return `- [${e.calendarName}] ${e.summary} | ${e.start}${e.end ? ` → ${e.end}` : ""}${extras.length ? ` | ${extras.join(" | ")}` : ""} (uid: ${e.uid}${e.expanded ? "" : `, href: ${e.href}`})`;
                })
                .join("\n")
            : "(no events in this range)";
          const section = header + body;
          sections.push(section);
          accountEvidence.push({ source: sourceForAccount(app, acct.id), text: section });
        }

        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("calendar", sections.join("\n\n"), appName),
          observations,
          citationKeys,
          summary: total ? `Found ${total} ${total === 1 ? "event" : "events"}` : "No events found",
          ...(accounts.length > 1 ? { accountEvidence } : {}),
        };
      },
    },
    {
      name: `${prefix}_create_event`,
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, `${prefix}_create_event`, args),
      label: `Create ${appName} event`,
      app,
      live: true,
      description: `Create a new event in ${appName}. Include attendees to send invitations.`,
      parameters: obj({
        title: str({ description: "Event title / summary." }),
        start: str({ description: "Start time in ISO 8601 (e.g. 2026-05-01T14:00:00-07:00) or YYYY-MM-DD when all_day is true." }),
        end: str({ description: "End time in ISO 8601, or YYYY-MM-DD (exclusive) when all_day is true." }),
        calendar: opt(str({ description: "Calendar name (defaults to Home/first calendar)." })),
        all_day: opt(bool({ description: "Set true for an all-day event." })),
        location: opt(str({ description: "Optional event location." })),
        description: opt(str({ description: "Optional event notes/description." })),
        attendees: opt(arr(str(), { description: "Optional list of attendee email addresses." })),
        account: accountParam,
      }),
      running: (a) => `Creating event “${String(a.title ?? "event").slice(0, 40)}” in ${appName}`,
      sources: (args) => directSources(app, args.account, "single"),
      targetReadsAccount: true,
      targetIdentity: async (args, ctx) => {
        const checked = checkedDirectConnection(ctx.userId, app, true);
        if (checked.outcome === "refuse") throw new Error(checked.reason);
        const acct = changeAccount(args.account);
        checkCreation(acct);
        if (!acct.connectedAt) throw new Error("Reconnect the calendar account before creating an event.");
        const cal = pickCalendar(await discoverCalendars(acct), typeof args.calendar === "string" ? args.calendar : undefined);
        return JSON.stringify({ accountId: acct.id, connectedAt: acct.connectedAt, url: cal.url, name: cal.name });
      },
      review: (args, ctx) => {
        const checked = checkedDirectConnection(ctx.userId, app, true);
        if (checked.outcome === "refuse") return checked;
        let acct: DirectAccountSecret, cal: { name: string; url: string };
        try {
          acct = changeAccount(args.account);
          cal = reviewedCalendar(ctx.reviewedTarget, acct);
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Choose a calendar before creating an event." };
        }
        const attendees = requestedAttendees(args);
        if (attendees.some((a: string) => !isPlainEmail(a))) {
          return { outcome: "refuse", reason: "Attendees must be plain email addresses (name@example.com), one per entry." };
        }
        const kind = attendees.length > 0 ? "invite" : "write";
        return reviewDirectAction(ctx.userId, app, kind, () =>
          buildEventCard({
            kind,
            app,
            targetName: appName,
            action: attendees.length > 0 ? "connector.calendar.invite" : "connector.calendar.create",
            account: secretDisplayLabel(acct),
            event: { title: requestedText(args.title) ?? "Untitled event", times: requestedTimes(args), calendar: cal.name, guests: attendees,
              place: requestedText(args.location), notes: requestedText(args.description) },
            details: {
              title: args.title,
              start: args.start,
              end: args.end,
              ...(args.all_day !== undefined ? { all_day: args.all_day === true } : {}),
              calendar: cal.name,
              calendar_url: cal.url,
              ...(args.location ? { location: args.location } : {}),
              ...(attendees.length ? { attendees } : {}),
              ...(args.description ? { description: args.description } : {}),
            },
          }, user(ctx.userId).settings.locale),
          { ...ctx, sendsContent: true, accountId: acct.id, sensitive: attendees.length
            ? [{ effect: "calendarPublish", target: cal.url }, { effect: "calendarInvite", target: cal.url }]
            : [{ effect: "calendarPublish", target: cal.url }] },
        );
      },
      run: async (args, ctx) => {
        const acct = changeAccount(args.account);
        const cal = reviewedCalendar(ctx.reviewedTarget, acct);
        const uid = `${randomUUID()}@unswitch`;
        const request = createRequest(acct, cal.url, args, uid);
        const eventUrl = request.url;
        await caldavFetch(request);
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted(app, `Created event "${String(args.title)}" in ${secretDisplayLabel(acct)} → ${cal.name} (${String(args.start)} → ${String(args.end)}, uid: ${uid}, href: ${eventUrl}).`, appName),
          summary: `Created event "${String(args.title)}"`,
        };
      },
    },
    {
      name: `${prefix}_edit_event`,
      disclosurePayload: (args, ctx) => {
        try {
          const { target, changes } = editRequest(args, ctx.chatId);
          return { event_href: target.event.href, changes };
        } catch {
          return Object.fromEntries(Object.entries(args ?? {}).filter(([field]) => field !== "account"));
        }
      },
      targetIdentity: (args, ctx) => editRequest(args, ctx.chatId).identity,
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, `${prefix}_edit_event`, args),
      label: `Edit ${appName} event`, app, live: true,
      description: "Edit a listed event, a whole series, or one listed occurrence using its edit_id. Omitted fields keep their values.",
      parameters: obj({ edit_id: str(), title: opt(str()), start: opt(str()), end: opt(str()), location: opt(str()), description: opt(str()), account: accountParam }),
      running: () => `Editing ${appName} event`,
      sources: (args) => directSources(app, args.account, "single"),
      review: (args, ctx) => {
        let req: ReturnType<typeof editRequest>;
        try {
          req = editRequest(args, ctx.chatId);
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Unable to edit that calendar event." };
        }
        const { acct, target, changes } = req;
        const event = target.event;
        const locale = user(ctx.userId).settings.locale;
        if (target.audience.role === "unknown") return { outcome: "refuse", reason: unknownAudience(locale) };
        const notifications = notificationFields(target.audience, false, locale);
        const kind = Object.keys(notifications).length ? "invite" : "write";
        return reviewDirectAction(ctx.userId, app, kind, () => buildEventCard({
          app, kind, targetName: appName, account: secretDisplayLabel(acct),
          action: event.expanded ? "connector.calendar.editOne" : event.recurrence ? "connector.calendar.editAll" : "connector.calendar.edit",
          event: { title: event.summary, times: event.times, place: event.location, calendar: event.calendarName, guests: event.attendees },
          changes: { title: changes.title, times: editedTimes(event.times, changes), place: changes.location, notes: changes.description },
          series: !event.expanded && !!event.recurrence, notified: notifications,
          details: { event: event.summary, when: event.start, calendar: event.calendarName, attendees: event.attendees, ...notifications, changes, version: target.etag },
        }, locale), { ...ctx, sendsContent: true, sensitive: [{ effect: "calendarUpdate", target: event.href }], accountId: acct.id });
      },
      run: async (args, ctx) => {
        const { acct, target, changes } = editRequest(args, ctx.chatId);
        const { event, etag } = target;
        const before = await caldavFetch(calendarRequest(acct, event.href, { method: "GET", etag }));
        if (!before.ok) throw new Error("The event changed or is unavailable. List it again before editing.");
        // Re-verify scheduling audience against the full `.ics` resource before PUT (listed `<c:expand>`
        // responses only cover one window and may omit attendees/organizers on the master or sibling exceptions).
        let fullComponents: ICAL.Component[];
        try {
          fullComponents = new ICAL.Component(ICAL.parse(before.body)).getAllSubcomponents("vevent");
        } catch {
          throw new Error("Could not verify the event attendees before saving. Refresh the event and try again.");
        }
        const fullAudience = schedulingAudience(fullComponents, acct.email);
        const locale = user(ctx.userId).settings.locale;
        if (fullAudience.role === "unknown") throw new Error(unknownAudience(locale));
        if (JSON.stringify(fullAudience) !== JSON.stringify(target.audience)) {
          throw new Error("The event attendees or organizer differ from what was reviewed. List the event again before editing.");
        }
        const body = editCalendarResource(before.body, event.uid, event.occurrence, changes, event.expanded ? event.start : undefined);
        const after = await caldavFetch(calendarRequest(acct, event.href, { method: "PUT", etag, body, contentType: "text/calendar; charset=utf-8" }));
        if (!after.ok) throw new Error("The edit could not be saved. Refresh the event before retrying.");
        editTargets.delete(args.edit_id);
        knownEvents.delete(listedEventKey(ctx.chatId, event.href, acct));
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted(app, `Updated ${event.summary} in ${event.calendarName}.`, appName),
          summary: "Updated calendar event",
        };
      },
    },
    {
      name: `${prefix}_delete_event`,
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, `${prefix}_delete_event`, args),
      label: `Delete ${appName} event`,
      app,
      live: true,
      description: `Delete an event from ${appName} using its event href (returned by ${prefix}_list_events).`,
      parameters: obj({
        event_href: str({ description: `Full event URL (href) returned by ${prefix}_list_events.` }),
        title: opt(str({ description: "Event title shown for user confirmation." })),
        account: accountParam,
      }),
      running: () => `Deleting ${appName} event`,
      targetIdentity: (args, ctx) => JSON.stringify(listedEventAt(ctx.chatId, String(args.event_href ?? ""),
        changeAccount(args.account))),
      sources: (args) => directSources(app, args.account, "single"),
      review: (args, ctx) => {
        let acct: DirectAccountSecret;
        let event: ReturnType<typeof listedEventAt>;
        try {
          acct = changeAccount(args.account);
          event = listedEventAt(ctx.chatId, String(args.event_href ?? ""), acct);
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : `Invalid ${appName} event address.` };
        }
        const locale = user(ctx.userId).settings.locale;
        if (event.audience.role === "unknown") return { outcome: "refuse", reason: unknownAudience(locale) };
        const notifications = notificationFields(event.audience, true, locale);
        return reviewDirectAction(ctx.userId, app, "delete", () => buildEventCard({
          kind: "delete",
          app,
          targetName: appName,
          action: event.recurrence ? "connector.calendar.deleteAll" : "connector.calendar.delete",
          account: secretDisplayLabel(acct),
          // What the calendar itself said this event is, not what the request calls it.
          event: { title: event.summary || "(no title)", times: event.times, place: event.location, calendar: event.calendarName },
          series: !!event.recurrence,
          notified: notifications,
          details: {
            event: event.summary || "(no title)",
            when: event.start,
            calendar: event.calendarName,
            event_href: event.href,
            version: event.etag,
            ...notifications,
            ...(event.recurrence ? { scope: "Entire recurring series", recurrence: event.recurrence } : {}),
          },
        }, locale), { ...ctx, sensitive: [{ effect: "calendarDelete", target: event.href }], accountId: acct.id });
      },
      run: async (args, ctx) => {
        const acct = changeAccount(args.account);
        const event = listedEventAt(ctx.chatId, String(args.event_href ?? ""), acct);
        if (JSON.stringify(event) !== ctx.reviewedTarget) throw new Error("The event changed. Review it again before deleting.");
        const res = await caldavFetch(calendarRequest(acct, event.href, { method: "DELETE", etag: event.etag }));
        if (res.status === 412) throw new Error("The event changed. List it again before deleting.");
        knownEvents.delete(listedEventKey(ctx.chatId, event.href, acct));
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted(app, `Deleted event "${event.summary || "(no title)"}" from ${secretDisplayLabel(acct)}.`, appName),
          summary: `Deleted ${appName} event`,
        };
      },
    },
  ];
}

export function buildICloudCalendarTools(): ToolSpec[] {
  return buildCalendarTools("icloud-calendar");
}

export function buildCalDavCalendarTools(): ToolSpec[] {
  return buildCalendarTools("caldav-calendar");
}

export function readyICloudCalendarTools(userId: string): ToolSpec[] {
  const conn = user(userId).connections.find((c) => c.app === "icloud-calendar");
  return conn?.state === "ready" ? buildICloudCalendarTools() : [];
}

export function readyCalDavCalendarTools(userId: string): ToolSpec[] {
  const conn = user(userId).connections.find(c => c.app === "caldav-calendar");
  return conn?.state === "ready" ? buildCalDavCalendarTools() : [];
}
