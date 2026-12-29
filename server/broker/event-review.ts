// What the broker's card says about a calendar change. Each line comes from the request that will be sent, next to what the
// calendar itself last answered about the same version of that event. Nothing is read for the card. The controller sees cards
// too, so a card must not tell it more about an event than the calendar's answers already did.
import ICAL from "ical.js";
import type { EventAction, EventLine, EventReview, ReviewedEvent } from "../../shared/event-review.ts";
import type { EventTimes } from "../../shared/event-time.ts";
import { isRecord } from "../../shared/record.ts";
import { davResponses, directChildTag, findFirstTag } from "../connectors/direct/caldav-protocol.ts";
import { assertCalDavUrl, assertSafeICloudUrl } from "../connectors/direct/caldav-url.ts";
import { schedulingAudience } from "../connectors/direct/calendar-effect.ts";
import { eventTimes, occurrences, written } from "../connectors/direct/calendar-occurrences.ts";
import { macEvents, type MacEvent } from "../connectors/direct/mac-calendar-protocol.ts";
import { showInvisible } from "../connectors/review-card.ts";
import type { PlannedCall } from "../connectors/access.ts";
import { hostedEvents, HostedNames } from "./hosted-event-review.ts";
import { digest } from "./read-scopes.ts";

type Row = Record<string, unknown>;

const say = (name: Extract<EventLine, { text: string }>["name"], text: string | undefined): EventLine[] => text === undefined ? [] : [{ name, text }];
const at = (name: "when" | "oldTime" | "newTime", times: EventTimes, first = false): EventLine => ({ name, times, ...(first ? { first } : {}) });
const text = (value: unknown) => typeof value === "string" ? value : undefined;
/** The transport sends a method in capitals, however the request has it. */
const sentAs = ({ method }: Row) => typeof method === "string" ? method.toUpperCase() : undefined;
const header = ({ headers }: Row, name: string) => isRecord(headers) ? text(headers[name]) : undefined;

/** A Mac edit names the event by its fingerprint and its start. Its title, place and end are only in the Mac's own list. */
function macReview(mac: Row, listed: MacEvent | undefined): ReviewedEvent[] {
  const { op, span } = mac, guests = typeof mac.guests === "number" ? mac.guests : 0;
  const reach = (verb: "edit" | "delete"): EventAction => span === "one" ? `${verb}One` : span === "all" ? `${verb}All` : verb;
  const sent = isRecord(mac.changes) ? mac.changes : mac;
  const [title, start, end, place, notes] = ["title", "start", "end", "location", "description"].map(name => text(sent[name]));
  const repeat = sent.repeat === undefined ? [] : say("adds", "repeat: " + JSON.stringify(sent.repeat));
  const span_ = (from: string, to: string | undefined): EventTimes => ({ start: from, ...(to === undefined ? {} : { end: to }) });
  if (op === "create") {
    return [{ does: "create", lines: [...say("event", title ?? ""), at("when", span_(start ?? "", end)), ...say("place", place || undefined), ...say("notes", notes || undefined), ...repeat] }];
  }
  const was = span_(String(mac.originalStart), listed?.end), unchecked = listed ? {} : { unchecked: true as const };
  const people = (name: "update" | "cancellation"): EventLine[] => guests ? [{ name, count: guests }] : [];
  if (op === "delete") {
    return [{ does: reach("delete"), ...unchecked, lines: [...say("event", listed?.summary), at("when", was), ...say("place", listed?.location), ...people("cancellation")] }];
  }
  // The Mac keeps the end when only the start changes, and the start when only the end does.
  const moved = start !== undefined || end !== undefined;
  return [{ does: reach("edit"), ...unchecked, lines: [
    ...say("event", listed?.summary), at(moved ? "oldTime" : "when", was), ...(moved ? [at("newTime", span_(start ?? was.start, end ?? was.end))] : []),
    ...say("newTitle", title), ...say(place === undefined ? "place" : "oldPlace", listed?.location), ...say("newPlace", place), ...say("newNotes", notes), ...repeat, ...people("update"),
  ] }];
}

/** These have lines of their own, unless a file has more than one of them or puts something unusual on them. */
const TEXTS = ["summary", "location", "description"], TIMES = ["dtstart", "dtend", "duration"];
/** What every save writes anew. */
const STAMPS = ["dtstamp", "sequence", "last-modified"];
/** What says which events a series has. One event of it has none of this. */
const SERIES = ["rrule", "rdate", "exdate", "exrule", "recurrence-id"];
/** Two starts, or an end next to a length. Another program can read those in another way. */
const unclear = (component: ICAL.Component) => TIMES.some(name => component.getAllProperties(name).length > 1) || component.hasProperty("dtend") && component.hasProperty("duration");
/** One changed event of a series can also stand for every later one. */
const reachesOn = (component: ICAL.Component) => component.getAllProperties("recurrence-id").some(due => due.getParameter("range") !== undefined);

const repeats = (component: ICAL.Component) => SERIES.slice(0, 2).some(name => component.hasProperty(name));
/** What a property says besides its value, once for each time it is there. */
const extras = (component: ICAL.Component, name: string) => component.getAllProperties(name).map(property => JSON.stringify(property.toJSON()[1])).filter(item => item !== "{}").join("\n");

/** Everything in one part of a file, except the named properties. */
const contents = (component: ICAL.Component | undefined, except: readonly string[] = []) => component ? [
  ...component.getAllProperties().filter(({ name }) => !except.includes(name)).map(property => property.toICALString()),
  ...component.getAllSubcomponents().filter(({ name }) => name !== "vevent").map(part => part.toString()),
] : [];

/** What one list has beyond the other, one line each. */
function beyond(list: string[], other: string[]): string[] {
  const left = [...other];
  return list.filter(item => {
    const same = left.indexOf(item);
    if (same >= 0) left.splice(same, 1);
    return same < 0;
  });
}

const rest = (before: string[], after: string[]): EventLine[] =>
  [...beyond(before, after).flatMap(item => say("removes", item)), ...beyond(after, before).flatMap(item => say("adds", item))];

interface Facts { title: string; place: string; notes: string; times: EventTimes }
const facts = (component: ICAL.Component): Facts => {
  const [title = "", place = "", notes = ""] = TEXTS.map(name => String(component.getFirstPropertyValue(name) ?? ""));
  return { title, place, notes, times: eventTimes(component) };
};

const address = (person: ICAL.Property) => String(person.getFirstValue()).replace(/^mailto:/i, "");
function guestList(component: ICAL.Component): string | undefined {
  return component.getAllProperties("attendee").map(guest => {
    const name = guest.getParameter("cn");
    return name ? `${String(name)} <${address(guest)}>` : address(guest);
  }).join(", ") || undefined;
}

/** What an event was and what it becomes. `own`: both are the same part of the file, and not one event taken out of its series. */
function edited(was: Facts, before: ICAL.Component, after: ICAL.Component, own: boolean): EventLine[] {
  const now = facts(after), first = repeats(after), moved = was.times.start !== now.times.start || was.times.end !== now.times.end;
  // Text with something new on it, such as a link, is also shown the way the file has it. So is another clock for the same event.
  const odd = TEXTS.filter(name => [before, after].some(one => one.getAllProperties(name).length > 1) || extras(before, name) !== extras(after, name));
  const clocks = own && !moved || extras(before, "dtstart") !== extras(after, "dtstart") || unclear(after);
  const covered = [...STAMPS, ...TEXTS.filter(name => !odd.includes(name)), ...(clocks ? [] : TIMES)];
  // Out of its series, an event leaves the rule behind and gets the time it was due as its name.
  const named = !own && !reachesOn(after) && after.getAllProperties("recurrence-id").length === 1 ? ["recurrence-id"] : [];
  return [
    ...say("event", was.title), ...(moved ? [at("oldTime", was.times, first), at("newTime", now.times, first)] : [at("when", now.times, first)]),
    ...(now.title === was.title ? [] : say("newTitle", now.title)),
    ...(now.place === was.place ? say("place", now.place || undefined) : [...say("oldPlace", was.place || undefined), ...say("newPlace", now.place)]),
    ...(now.notes === was.notes ? [] : say("newNotes", now.notes)), ...say("guests", guestList(after)),
    ...rest(contents(before, own ? covered : [...covered, ...SERIES]), contents(after, [...covered, ...named])),
  ];
}

/** An event with nothing to compare it with. All of it is new, as far as the card can tell. */
function whole(component: ICAL.Component, except: readonly string[]): EventLine[] {
  const { title, place, notes, times } = facts(component);
  const odd = [...TEXTS.filter(name => component.getAllProperties(name).length > 1 || extras(component, name)), ...(unclear(component) ? TIMES : [])];
  const covered = [...STAMPS, ...except, ...TEXTS, ...TIMES].filter(name => !odd.includes(name));
  return [...say("event", title), at("when", times, repeats(component)), ...say("place", place || undefined), ...say("notes", notes || undefined),
    ...say("guests", guestList(component)), ...rest([], contents(component, covered))];
}

/** The events of a file by when they were due in their series. The series itself has no such time. */
function byTime(calendar: ICAL.Component): Map<string, ICAL.Component> {
  const parts = calendar.getAllSubcomponents("vevent");
  const named = new Map(parts.map(part => {
    const due = part.getFirstProperty("recurrence-id"), time = due?.getFirstValue();
    return [time instanceof ICAL.Time ? written(time, due?.getParameter("tzid")) : "", part];
  }));
  if (named.size !== parts.length) throw new Error("This calendar file names an event twice.");
  return named;
}

/** One event of a series as it is before it gets a part of its own. Nothing when the series has no event at that time. */
function occurrence(file: string, parts: Map<string, ICAL.Component>, due: string, own: ICAL.Component): { was: Facts; component: ICAL.Component } | undefined {
  const series = parts.get(""), named = own.getFirstPropertyValue("recurrence-id"), day = new Date(due);
  if (!series || !(named instanceof ICAL.Time) || Number.isNaN(+day)) return;
  const found = occurrences(file, day, day).find(one => one.occurrence === due);
  if (!found) return;
  const event = new ICAL.Event(series, { exceptions: [...parts].flatMap(([time, part]) => time ? [part] : []), strictExceptions: true });
  const { component } = event.getOccurrenceDetails(named.convertToZone(event.startDate.zone)).item;
  const { title, start, end = start, place = "", notes = "" } = found, { zone } = eventTimes(own);
  return { was: { title, place, notes, times: { start, end, ...(zone === undefined ? {} : { zone }) } }, component };
}

/** Who may hear about a change to this file. When that can't be told, it is everyone the file names. */
function audience(file: ICAL.Component, owner: string): { replies: boolean; people: string[] } {
  const parts = file.getAllSubcomponents("vevent"), found = schedulingAudience(parts, owner);
  return found.role !== "unknown" ? { replies: found.role === "attendee", people: found.recipients }
    : { replies: false, people: parts.flatMap(part => ["organizer", "attendee"].flatMap(name => part.getAllProperties(name).map(address))) };
}

function fileReview(request: Row, before: string | undefined, owner: string, calendar: string | undefined): ReviewedEvent[] {
  const read = (file: string) => ICAL.Component.fromString(file), old = before === undefined ? undefined : read(before), was = old && byTime(old);
  const heard = (name: "update" | "cancellation", ...files: (ICAL.Component | undefined)[]) => {
    const all = files.flatMap(file => file ? [audience(file, owner)] : []);
    return say(all[0]?.replies ? "reply" : name, [...new Set(all.flatMap(({ people }) => people))].join(", ") || undefined);
  };
  if (sentAs(request) === "DELETE") {
    const series = was?.get("");
    if (!series) return [{ does: "delete", unchecked: true, lines: say("calendar", calendar) }];
    const { title, place, times } = facts(series), again = repeats(series);
    return [{ does: again ? "deleteAll" : "delete", lines: [...say("event", title), at("when", times, again), ...say("place", place || undefined), ...say("calendar", calendar),
      ...say("guests", guestList(series)), ...heard("cancellation", old)] }];
  }
  const next = read(String(request.body)), parts = byTime(next), events: ReviewedEvent[] = [];
  const create = header(request, "if-none-match") === "*";
  const again = [was, parts].some(some => some && (some.size > 1 || [...some.values()].some(repeats)));
  const does = (due: string, ...one: ICAL.Component[]): EventAction => due && !one.some(reachesOn) ? "editOne" : again ? "editAll" : "edit";
  for (const [due, part] of parts) {
    const same = was?.get(due), found = same ? { was: facts(same), component: same } : due && was && before !== undefined ? occurrence(before, was, due, part) : undefined;
    if (create) events.push({ does: part.hasProperty("attendee") ? "invite" : "create", lines: whole(part, ["uid", "attendee", ...(part.getAllProperties("organizer").every(host => address(host).toLowerCase() === owner.toLowerCase()) ? ["organizer"] : [])]) });
    else if (!found) events.push({ does: does(due, part), unchecked: true, lines: whole(part, []) });
    else if (!same || contents(same, STAMPS).join("\n") !== contents(part, STAMPS).join("\n")) events.push({ does: does(due, part, found.component), lines: edited(found.was, found.component, part, !!same) });
  }
  // One that had been changed by itself goes back to its series, or out of it.
  for (const [due, part] of was ?? []) if (!parts.has(due)) events.push({ does: does(due, part), lines: [...whole(part, SERIES).slice(0, 2), ...say("removes", part.toString())] });
  const series = parts.get("");
  if (!events.length && series) events.push({ does: does("", series), lines: edited(facts(series), series, series, true) });
  // Everything around the events, such as how a time zone is defined.
  const [first] = events;
  first?.lines.push(...rest(contents(old), contents(next, create || !old ? ["version", "prodid"] : [])));
  // The guests of a new event are already there as its guests.
  first?.lines.push(...say("calendar", calendar), ...(create ? [] : heard("update", next, old)));
  return events;
}

/** A name can hold characters that change how the rest of a line looks. */
const visible = (line: EventLine): EventLine => "text" in line ? { ...line, text: showInvisible(line.text) }
  : "times" in line && line.times.zone !== undefined ? { ...line, times: { ...line.times, zone: showInvisible(line.times.zone).slice(0, 100) } } : line;

const shown = (events: ReviewedEvent[]): EventReview => ({ clock: new Intl.DateTimeFormat().resolvedOptions().timeZone,
  events: events.map(event => ({ ...event, ...(event.account === undefined ? {} : { account: showInvisible(event.account) }), lines: event.lines.map(visible) })) });

const CALENDARS = ["mac-calendar", "icloud-calendar", "caldav-calendar"];
export const isCalendar = ({ app }: Row) => CALENDARS.includes(String(app));

/** How much of the calendars' answers is kept, in characters. The newest answer always stays. */
const KEPT = 8 * 1024 * 1024;

/** What the calendars answered while this process ran. It stays in memory. */
export class EventReviews {
  private answers = new Map<string, { request: Row; body: string }>();
  /** For Google Calendar through Composio, which gives the version of an event no place in a request. */
  readonly names = new HostedNames();

  clear() { this.answers.clear(); this.names.clear(); }

  /** Called with the answer to a read that was allowed, and with the request as it was sent. */
  seen(request: Row, answer: unknown) {
    const listed = isRecord(request.mac) ? request.mac.op === "list" : ["GET", "REPORT", "PROPFIND"].includes(sentAs(request) ?? "");
    if (!listed || !isRecord(answer) || answer.ok !== true || typeof answer.body !== "string") return;
    const { app, accountId, connectedAt, url, headers, mac } = request;
    const key = digest([app, accountId, connectedAt, url, sentAs(request), headers, request.body, mac]);
    this.answers.delete(key);
    this.answers.set(key, { request, body: answer.body });
    let size = [...this.answers.values()].reduce((sum, { body }) => sum + body.length, 0);
    for (const [old, { body }] of this.answers) {
      if (size <= KEPT || old === key) break;
      this.answers.delete(old);
      size -= body.length;
    }
  }

  /** The newest answer about the same event, at the version that the request names. */
  private find<T>(change: Row, look: (request: Row, body: string) => T | undefined): T | undefined {
    for (const { request, body } of [...this.answers.values()].reverse()) {
      if (request.app !== change.app || request.accountId !== change.accountId || request.connectedAt !== change.connectedAt) continue;
      try {
        const found = look(request, body);
        if (found !== undefined) return found;
      } catch {
        // An answer that can't be read says nothing. An older one still might.
      }
    }
  }

  /** One property of what a list says about an address, once `known` agrees with the rest of that row. */
  private listed(change: Row, method: string, wanted: string, name: string, known: (property: (name: string) => string | undefined) => boolean) {
    const icloud = change.app === "icloud-calendar", app = icloud ? "icloud-calendar" : "caldav-calendar";
    return this.find(change, (request, body) => {
      const { url } = request;
      // With its repeats written out, a list no longer has the file that a change replaces.
      if (sentAs(request) !== method || typeof url !== "string" || String(request.body).includes("<c:expand")) return;
      const folder = url.endsWith("/") ? url : url + "/";
      for (const node of davResponses({ app }, body)) {
        const property = (key: string) => (icloud ? findFirstTag : directChildTag)(node, key)?.text.trim() || undefined, href = directChildTag(node, "href")?.text.trim();
        if (href && known(property) && (icloud ? assertSafeICloudUrl(href, folder) : assertCalDavUrl(url, href, folder)).replace(/\/$/, "") === wanted.replace(/\/$/, "")) return property(name);
      }
    });
  }

  /** The file that a change replaces or deletes. */
  private file(change: Row): string | undefined {
    const version = header(change, "if-match"), url = text(change.url);
    if (version === undefined || url === undefined) return;
    return this.find(change, (request, body) => sentAs(request) === "GET" && request.url === url && header(request, "if-match") === version ? body : undefined)
      ?? this.listed(change, "REPORT", url, "calendar-data", property => property("getetag") === version);
  }

  /** The lines for a change, or nothing when it can't be put in words. Then the card shows the request as it is. */
  describe(change: Row, owner = "", account?: string): EventReview | undefined {
    try {
      const { mac } = change;
      let events: ReviewedEvent[];
      if (isRecord(mac)) {
        events = macReview(mac, mac.op === "create" ? undefined : this.find(change, (_request, body) => macEvents(JSON.parse(body)).find(({ key, version, start }) => key === mac.key && version === mac.version && start === mac.originalStart)));
      } else {
        // The calendar an event goes to is always named. Its address does when no list had it.
        const folder = new URL(".", String(change.url)).href;
        events = fileReview(change, this.file(change), owner, this.listed(change, "PROPFIND", folder, "displayname", () => true) ?? (header(change, "if-none-match") === "*" ? folder : undefined));
      }
      return { ...(account === undefined ? {} : { account: showInvisible(account) }), ...shown(events) };
    } catch {
      return undefined;
    }
  }

  /** The same for a request to Composio, which can hold several operations. `signIn`: the one that will send it. */
  describeHosted(calls: readonly PlannedCall[], signIn: string | undefined): EventReview | undefined {
    try {
      const events = hostedEvents(calls, (...ids) => signIn === undefined ? undefined : this.names.get(signIn, ...ids));
      return events && shown(events);
    } catch {
      return undefined;
    }
  }
}
