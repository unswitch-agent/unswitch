// CalDAV for the Calendar page. Each step is a single request with a check that allows no other. Nothing is remembered here, so
// a chat can't change an event it never listed itself. The person's own changes are allowed by server/broker/page-changes.ts.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { calendarEnd, type EventFields, isWholeDay } from "../../../shared/page-changes.ts";
import type { PageEvent } from "../../../shared/pages.ts";
import type { DirectAuthorization } from "../../broker/direct-effect.ts";
import { calendarMismatch } from "./calendar-authorization.ts";
import { type CalDavCalendar, calendarRequest, calendarUrl, caldavFetch, davResponses, directChildTag, discoverCalendars, findFirstTag } from "./caldav-discovery.ts";
import { isStrongEventTag } from "./caldav-url.ts";
import { calendarAuthorization, type CalendarApp, createRequest, eventQuery, eventUrlFor, pickCalendar, veventComponents } from "./caldav.ts";
import { calendarEffect, schedulingAudience } from "./calendar-effect.ts";
import { type Occurrence, occurrences } from "./calendar-occurrences.ts";
import { startRepeating } from "./calendar-repeat.ts";
import type { DirectAccountSecret } from "./store.ts";

/** One account for the Calendar page. Repeats are worked out here, because not every server can. */
export function calDavRange(app: CalendarApp, account: DirectAccountSecret, from: Date, to: Date) {
  const args = { account: account.id, start: from.toISOString(), end: to.toISOString() };
  const query = eventQuery(args);
  return {
    authorize: calendarAuthorization(app, (app === "icloud-calendar" ? "icloud_calendar_" : "caldav_calendar_") + "list_events", args, undefined, false, "page"),
    read: async () => {
      const rows: CalDavOccurrence[] = [];
      const calendars = query.select(await discoverCalendars(account));
      const property = app === "caldav-calendar" ? directChildTag : findFirstTag;
      for (const cal of calendars) {
        const { body } = await caldavFetch(query.request(account, cal.url));
        for (const node of davResponses(account, body)) {
          const data = property(node, "calendar-data")?.text.trim();
          if (!data) continue;
          const found = occurrences(data, from, to);
          if (!found.length) continue;
          const audience = schedulingAudience(veventComponents(data), account.email);
          const fixed = audience.role === "attendee" ? "invited" : audience.role === "unknown" ? "guests" : undefined;
          const who = audience.role === "organizer" ? audience.recipients : [];
          const ref = eventRef(account, cal, directChildTag(node, "href")?.text.trim() ?? "", property(node, "getetag")?.text.trim() ?? "");
          rows.push(...found.map(({ occurrence, repeats, ...row }): CalDavOccurrence => {
            const place = ref && { ...ref, ...(occurrence ? { occurrence } : {}) };
            // One of a series has to have a name there before it can be changed.
            return { ...row, ...(repeats ? { repeats } : {}), ...(who.length ? { guests: { count: who.length, who } } : {}), ...(fixed ? { fixed } : {}),
              ...(place && (fixed || repeats && !occurrence) ? { kept: place } : place ? { ref: place } : {}) };
          }));
        }
      }
      return { rows, calendars: calendars.map(({ url, name }) => ({ url, name })), usual: calendars.length ? pickCalendar(calendars).url : undefined };
    },
  };
}

/** An event on the Calendar page, and the exact version of it that a change would replace. */
export type CalDavOccurrence = Omit<Occurrence, "occurrence"> & Pick<PageEvent, "ref" | "kept" | "fixed" | "guests">;

/** Nothing when the server gives no safe address or version. Then the page only shows the event. */
function eventRef(account: DirectAccountSecret, cal: CalDavCalendar, href: string, version: string) {
  if (!href || !isStrongEventTag(version)) return;
  try {
    const folder = cal.url.endsWith("/") ? cal.url : cal.url + "/";
    const url = eventUrlFor(account, calendarUrl(account, href, folder));
    return new URL(".", url).href === new URL(folder).href ? { url, version } : undefined;
  } catch { return; }
}

/** What each kind of calendar server can do safely. Google's needs its own app for new events, and Outlook's for deleting. */
export const calDavCan = ({ calendarProvider }: DirectAccountSecret) =>
  (["create", "edit", "delete", "repeat"] as const).filter(action => !(action === "create" && calendarProvider === "google") && !(action === "delete" && calendarProvider === "outlook"));

/** One request, and a check that lets nothing else out. */
function calDavOnce(account: DirectAccountSecret, request: ReturnType<typeof calendarRequest>) {
  let used = false;
  const authorize: DirectAuthorization = (method, params) => {
    if (used || method !== "direct.caldavOp" || !isDeepStrictEqual(request, params)) throw calendarMismatch();
    used = true;
    return calendarEffect(params, account.email ?? "");
  };
  return { authorize, read: async () => {
    const { ok, status, body } = await caldavFetch(request);
    // iCloud's answers to a conditional request come back unread, because the assistant's tools explain them in their own way.
    if (!ok) throw new Error([404, 409, 412].includes(status) ? "The event changed in the meantime." : `The calendar did not confirm this (HTTP ${status}).`);
    return body;
  } };
}

/** The Calendar page's changes to one event. The file is read as it was on screen, and written only while that is still its version. */
export const calDavEvent = (account: DirectAccountSecret, url: string, version: string) => ({
  read: calDavOnce(account, calendarRequest(account, url, { method: "GET", etag: version })),
  write: (body: string) => calDavOnce(account, calendarRequest(account, url, { method: "PUT", etag: version, body, contentType: "text/calendar; charset=utf-8" })),
  remove: () => calDavOnce(account, calendarRequest(account, url, { method: "DELETE", etag: version })),
});
export function calDavCreate(account: DirectAccountSecret, calendar: string, event: EventFields) {
  const { title, start, place, notes, repeat } = event;
  const request = createRequest(account, calendar, { title, start, end: calendarEnd(event), all_day: isWholeDay(start), location: place, description: notes }, `${randomUUID()}@unswitch`);
  return calDavOnce(account, repeat && request.body ? { ...request, body: startRepeating(request.body, event, repeat) } : request);
}
