import { message } from "../../../shared/messages.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
// Direct HTTPS CalDAV connector for Apple iCloud Calendar (https://caldav.icloud.com/).
// Live CalDAV network transport runs exclusively inside the outside Vault Broker
// (`server/broker/direct-caldav-transport.ts`).

import { Parser } from "htmlparser2";
import { escapeHtml } from "../../../shared/format.ts";
import ICAL from "ical.js";
import { editCalendarResource, type CalendarEdit } from "./calendar-edit.ts";
import { randomUUID } from "node:crypto";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { parseSafeRecipients } from "../../../shared/mail-address.ts";
import { getBrokerClient } from "../../broker/client.ts";
import type { ToolSpec } from "../../core/tools.ts";
import { user } from "../../store/db.ts";
import { buildSingleActionCard } from "../review-card.ts";
import { sourceForAccount } from "../access.ts";
import {
  assertICloudEventUrl,
  assertSafeICloudUrl,
  ICLOUD_CALDAV_BASE,
  isStrongEventTag,
} from "./caldav-url.ts";
export { assertICloudEventUrl, assertSafeICloudUrl } from "./caldav-url.ts";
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

function listedEventKey(chatId: string, href: string, account: Pick<DirectAccountSecret, "id" | "connectedAt">) {
  return JSON.stringify([chatId, account.id, account.connectedAt, href]);
}

function rememberListedEvent(chatId: string, event: CalDavEvent, account: DirectAccountSecret, audience: SchedulingAudience, etag?: string): void {
  let href: string;
  try { href = assertICloudEventUrl(event.href); } catch { return; }
  const key = listedEventKey(chatId, href, account);
  if (!etag || !event.uid || !event.start) { knownEvents.delete(key); return; }
  if (knownEvents.size >= MAX_KNOWN_EVENTS && !knownEvents.has(key)) knownEvents.delete(knownEvents.keys().next().value!);
  knownEvents.set(key, { href, accountId: account.id, connectedAt: account.connectedAt, etag, audience,
    summary: event.summary, start: event.start, calendarName: event.calendarName, recurrence: event.recurrence });
}

function listedEventAt(chatId: string, rawUrl: string, account: DirectAccountSecret): ListedEvent {
  const event = knownEvents.get(listedEventKey(chatId, assertICloudEventUrl(rawUrl), account));
  if (!event) throw new Error("List the event in this account with its current version before deleting it.");
  return event;
}

interface XmlNode {
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

/** Parses WebDAV/CalDAV XML safely without DTD/XXE expansion or CDATA/tag-boundary confusion. */
export function parseDavXml(xml: string): XmlNode {
  const root: XmlNode = { localName: "", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const idx = name.indexOf(":");
        const localName = (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase();
        const node: XmlNode = { localName, attrs: attribs, children: [], text: "" };
        stack[stack.length - 1].children.push(node);
        stack.push(node);
      },
      ontext(data) {
        stack[stack.length - 1].text += data;
      },
      onclosetag() {
        if (stack.length > 1) stack.pop();
      },
    },
    { xmlMode: true, decodeEntities: true },
  );
  parser.write(xml);
  parser.end();
  return root;
}

function findFirstTag(node: XmlNode, localName: string): XmlNode | undefined {
  for (const child of node.children) {
    if (child.localName === localName) return child;
    const hit = findFirstTag(child, localName);
    if (hit) return hit;
  }
  return undefined;
}

function findAllTags(node: XmlNode, localName: string, out: XmlNode[] = []): XmlNode[] {
  for (const child of node.children) {
    if (child.localName === localName) out.push(child);
    else findAllTags(child, localName, out);
  }
  return out;
}

function directChildTag(node: XmlNode, localName: string): XmlNode | undefined {
  return node.children.find((child) => child.localName === localName);
}

export interface CalDavCalendar {
  href: string;
  url: string;
  name: string;
}

export interface CalDavEvent {
  uid: string;
  href: string;
  calendarName: string;
  summary: string;
  start: string;
  end?: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  attendees: string[];
  recurrence?: string;
  occurrence?: string;
  expanded?: boolean;
  editId?: string;
}

async function caldavFetch(
  secret: DirectAccountSecret,
  rawUrl: string,
  opts: { method: string; depth?: string; body?: string; contentType?: string; etag?: string; ifNoneMatch?: string },
): Promise<{ status: number; ok: boolean; body: string }> {
  const url = assertSafeICloudUrl(rawUrl);
  const extraHeaders: Record<string, string> = {};
  if (opts.etag) extraHeaders["If-Match"] = opts.etag;
  if (opts.ifNoneMatch) extraHeaders["If-None-Match"] = opts.ifNoneMatch;
  if (opts.depth !== undefined) extraHeaders.Depth = opts.depth;
  if (opts.contentType) extraHeaders["Content-Type"] = opts.contentType;
  return getBrokerClient().call<{ status: number; ok: boolean; body: string }>("direct.caldavOp", {
    accountId: secret.id,
    connectedAt: secret.connectedAt,
    ...(secret.password ? { verifyCredentials: { email: secret.email, password: secret.password } } : {}),
    url,
    method: opts.method,
    headers: extraHeaders,
    body: opts.body,
  });
}

function explainCalDavStatus(status: number): Error {
  if (status === 401 || status === 403) {
    return new Error("iCloud Calendar rejected the sign-in. Use your Apple ID email and an Apple App-Specific Password generated at account.apple.com.");
  }
  return new Error(`iCloud Calendar returned HTTP ${status}.`);
}

/** Runs the standard 3-step iCloud CalDAV discovery (principal -> calendar-home-set -> calendars). */
export async function discoverICloudCalendars(secret: DirectAccountSecret): Promise<CalDavCalendar[]> {
  const principalXml = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop><d:current-user-principal/></d:prop>
</d:propfind>`;

  const pRes = await caldavFetch(secret, ICLOUD_CALDAV_BASE, {
    method: "PROPFIND",
    depth: "0",
    contentType: "application/xml; charset=utf-8",
    body: principalXml,
  });
  if (!pRes.ok && pRes.status !== 207) throw explainCalDavStatus(pRes.status);
  const pRoot = parseDavXml(pRes.body);
  const principalNode = findFirstTag(pRoot, "current-user-principal") ?? pRoot;
  const principalHref = findFirstTag(principalNode, "href")?.text.trim() ?? "";
  if (!principalHref) throw new Error("iCloud Calendar did not return a user principal path.");
  const principalUrl = assertSafeICloudUrl(principalHref, ICLOUD_CALDAV_BASE);

  const homeXml = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><c:calendar-home-set/></d:prop>
</d:propfind>`;

  const hRes = await caldavFetch(secret, principalUrl, {
    method: "PROPFIND",
    depth: "0",
    contentType: "application/xml; charset=utf-8",
    body: homeXml,
  });
  if (!hRes.ok && hRes.status !== 207) throw explainCalDavStatus(hRes.status);
  const hRoot = parseDavXml(hRes.body);
  const homeNode = findFirstTag(hRoot, "calendar-home-set") ?? hRoot;
  const homeHref = findFirstTag(homeNode, "href")?.text.trim() ?? "";
  if (!homeHref) throw new Error("iCloud Calendar did not return a calendar-home-set address.");
  const homeUrl = assertSafeICloudUrl(homeHref, principalUrl);

  const listXml = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:resourcetype/>
    <d:displayname/>
    <c:supported-calendar-component-set/>
  </d:prop>
</d:propfind>`;

  const lRes = await caldavFetch(secret, homeUrl, {
    method: "PROPFIND",
    depth: "1",
    contentType: "application/xml; charset=utf-8",
    body: listXml,
  });
  if (!lRes.ok && lRes.status !== 207) throw explainCalDavStatus(lRes.status);
  const lRoot = parseDavXml(lRes.body);

  const calendars: CalDavCalendar[] = [];
  for (const responseNode of findAllTags(lRoot, "response")) {
    const resourceType = findFirstTag(responseNode, "resourcetype");
    if (!resourceType || !findFirstTag(resourceType, "calendar")) continue;
    // Skip Reminders/VTODO-only calendars if VEVENT is explicitly absent.
    const compSet = findFirstTag(responseNode, "supported-calendar-component-set");
    if (compSet && compSet.children.length > 0) {
      const comps = findAllTags(compSet, "comp");
      if (!comps.some((c) => String(c.attrs.name ?? "").toUpperCase() === "VEVENT")) continue;
    }
    const href = (directChildTag(responseNode, "href") ?? findFirstTag(responseNode, "href"))?.text.trim() ?? "";
    if (!href || /\/(inbox|outbox|notification)\/?$/i.test(href)) continue;
    const displayName = findFirstTag(responseNode, "displayname")?.text.trim() || "Calendar";
    const url = assertSafeICloudUrl(href, homeUrl);
    if (url === homeUrl) continue;
    calendars.push({ href, url, name: displayName });
  }
  return calendars;
}

/** Verifies iCloud Calendar credentials via live CalDAV discovery. */
export async function verifyICloudCalendarAccount(secret: DirectAccountSecret): Promise<{ calendarCount: number }> {
  const calendars = await discoverICloudCalendars(secret);
  return { calendarCount: calendars.length };
}

function escapeIcs(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

type SchedulingAudience = { role: "personal" | "organizer" | "attendee"; recipients: string[] } | { role: "unknown" };

/** The server can notify attendees of overridden instances as well as those on the master. */
function schedulingAudience(components: ICAL.Component[], account?: string): SchedulingAudience {
  const organizers = new Set<string>(), guests = new Set<string>();
  const serverGuests = new Set<string>(), serverOrganizers = new Set<string>();
  const owner = account?.toLowerCase();
  const ids = new Set(components.map(c => String(c.getFirstPropertyValue("uid") ?? "")));
  if (!components.length || ids.size !== 1 || ids.has("")) return { role: "unknown" };
  for (const c of components) {
    for (const name of ["organizer", "attendee"]) {
      for (const p of c.getAllProperties(name)) {
        const addr = String(p.getFirstValue()).replace(/^mailto:/i, "");
        if (!isPlainEmail(addr) || p.getParameter("member") || p.getParameter("delegated-to") || p.getParameter("delegated-from") ||
            p.getParameter("sent-by") || !["INDIVIDUAL", "RESOURCE", "ROOM"].includes(String(p.getParameter("cutype") ?? "INDIVIDUAL").toUpperCase()))
          return { role: "unknown" };
        const agent = String(p.getParameter("schedule-agent") ?? "SERVER").toUpperCase();
        if (!["SERVER", "CLIENT", "NONE"].includes(agent)) return { role: "unknown" };
        (name === "organizer" ? organizers : guests).add(addr.toLowerCase());
        if (agent === "SERVER") (name === "organizer" ? serverOrganizers : serverGuests).add(addr);
      }
    }
  }
  if (!organizers.size && !guests.size) return { role: "personal", recipients: [] };
  if (organizers.size !== 1 || !owner) return { role: "unknown" };
  const [organizer] = organizers;
  if (organizer === owner) return { role: "organizer", recipients: [...serverGuests].filter(g => g.toLowerCase() !== owner).sort() };
  return guests.has(owner) ? { role: "attendee", recipients: [...serverOrganizers].sort() } : { role: "unknown" };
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

function veventComponents(ics: string): ICAL.Component[] {
  return new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
}

/** Read the top-level event properties, including timezone and recurrence information. */
export function parseIcsEvents(ics: string, href: string, calendarName: string): CalDavEvent[] {
  return componentEvents(veventComponents(ics), href, calendarName);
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
    return {
      uid: event.uid, href, calendarName, summary: event.summary || "(untitled event)", start: date("dtstart") ?? "",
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

/** A bare address with nothing that could break out of a calendar or mail field: no spaces, brackets, quotes, commas, colons or line breaks. */
export function isPlainEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /[\s,<>":;\\]/.test(trimmed)) return false;
  try {
    const list = parseSafeRecipients(trimmed, "attendee", true);
    return list.length === 1 && !list[0].name && list[0].address === trimmed;
  } catch {
    return false;
  }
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
}): string {
  const allDay = Boolean(opts.allDay);
  const dtStart = parseUserDate(opts.start, allDay);
  const dtEnd = parseUserDate(opts.end, allDay);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Unswitch//iCloud CalDAV//EN",
    "BEGIN:VEVENT",
    `UID:${opts.uid}`,
    `DTSTAMP:${toCalDavUtcStamp(new Date())}`,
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

const editTargets = new Map<string, { chatId: string; event: CalDavEvent; audience: SchedulingAudience; etag: string; account: string; connectedAt: number }>();

async function queryCalendarEvents(
  chatId: string,
  secret: DirectAccountSecret,
  cal: CalDavCalendar,
  startIso: string,
  endIso: string,
  expand: boolean,
): Promise<CalDavEvent[]> {
  const startStamp = toCalDavUtcStamp(new Date(startIso));
  const endStamp = toCalDavUtcStamp(new Date(endIso));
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

  const res = await caldavFetch(secret, cal.url, {
    method: "REPORT",
    depth: "1",
    contentType: "application/xml; charset=utf-8",
    body,
  });
  if (!res.ok && res.status !== 207) throw explainCalDavStatus(res.status);
  const root = parseDavXml(res.body);
  const events: CalDavEvent[] = [];
  for (const responseNode of findAllTags(root, "response")) {
    const href = directChildTag(responseNode, "href")?.text.trim() ?? "";
    const calData = findFirstTag(responseNode, "calendar-data")?.text.trim() ?? "";
    if (!calData) continue;
    // An entry with no address of its own gets none. (The calendar's address used to stand in
    // for it, and a delete sent to that address would have removed the whole calendar.)
    const etag = findFirstTag(responseNode, "getetag")?.text.trim() ?? "";
    const safeEtag = isStrongEventTag(etag) ? etag : undefined;
    let safeHref = "";
    if (href) {
      try {
        safeHref = assertSafeICloudUrl(href, cal.url);
      } catch {
        continue;
      }
    }
    const components = veventComponents(calData);
    const audience = schedulingAudience(components, secret.email);
    for (const event of componentEvents(components, safeHref, cal.name)) {
      event.expanded = expand;
      if (event.href && event.uid && event.start && safeEtag && (!event.occurrence || expand)) {
        try {
          assertICloudEventUrl(event.href);
          event.editId = randomUUID();
          if (editTargets.size >= MAX_KNOWN_EVENTS) editTargets.delete(editTargets.keys().next().value!);
          editTargets.set(event.editId, { chatId, event, audience, etag: safeEtag, account: secret.id, connectedAt: secret.connectedAt });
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

function pickCalendar(calendars: CalDavCalendar[], requested?: string): CalDavCalendar {
  if (!calendars.length) throw new Error("No calendars were found in this iCloud account.");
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
  return calendars.find((c) => /^(home|personal|calendar)$/i.test(c.name)) ?? calendars[0];
}

function reviewedCalendar(identity: string | undefined, account: DirectAccountSecret): { name: string; url: string } {
  const cal = identity && JSON.parse(identity);
  if (!cal || cal.accountId !== account.id || !account.connectedAt || cal.connectedAt !== account.connectedAt ||
      typeof cal.name !== "string" || !cal.name || typeof cal.url !== "string" || !cal.url ||
      assertSafeICloudUrl(cal.url) !== cal.url || /[?#]/.test(cal.url)) {
    throw new Error("The calendar could not be verified. List the calendars and choose one again.");
  }
  return { name: cal.name, url: cal.url };
}

export function buildICloudCalendarTools(): ToolSpec[] {
  const app = "icloud-calendar" as const;
  const appName = "iCloud Calendar";
  const accountParam = opt(str({ description: "Optional iCloud account email or label when multiple iCloud Calendar accounts are connected." }));

  function editRequest(args: Record<string, unknown>, chatId: string) {
    const acct = resolveDirectAccounts(app, appName, args.account, { requireSingle: true })[0];
    const target = editTargets.get(String(args.edit_id));
    if (!target || target.chatId !== chatId || target.account !== acct.id || target.connectedAt !== acct.connectedAt) {
      throw new Error("List events in this account and choose the returned edit_id.");
    }
    const changes: CalendarEdit = {};
    for (const key of ["title", "location", "description", "start", "end"] as const) {
      if (typeof args[key] === "string") changes[key] = args[key] as string;
    }
    if (!Object.keys(changes).length) throw new Error("Specify what to change.");
    return { acct, target, changes };
  }

  return [
    {
      name: "icloud_calendar_list_calendars",
      label: "List iCloud calendars",
      app,
      live: true,
      description: "List all calendars available in connected iCloud Calendar account(s).",
      parameters: obj({ account: accountParam }),
      running: () => "Checking iCloud calendars",
      sources: (args) => directSources(app, args.account, "all"),
      accountReads: (args) => directAccountReads(app, "List calendars", args, "all"),
      review: (_args, ctx) => reviewDirectAction(ctx.userId, app, null),
      run: async (args, ctx) => {
        const accounts = resolveDirectAccounts(app, appName, args.account);
        const sections: string[] = [];
        const accountEvidence: { source: string; text: string }[] = [];
        for (const acct of accounts) {
          const cals = await discoverICloudCalendars(acct);
          const section = `${accounts.length > 1 ? `## ${secretDisplayLabel(acct)}\n` : ""}${cals.map((c) => `- ${c.name}`).join("\n") || "(no calendars)"}`;
          sections.push(section);
          accountEvidence.push({ source: sourceForAccount(app, acct.id), text: section });
        }
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("calendar", sections.join("\n\n"), "iCloud Calendar"),
          summary: "Listed iCloud calendars",
          ...(accounts.length > 1 ? { accountEvidence } : {}),
        };
      },
    },
    {
      name: "icloud_calendar_list_events",
      label: "List iCloud Calendar events",
      app,
      live: true,
      description: "List events from iCloud Calendar within a date/time range. For single occurrences set expand_recurring=true. For the entire series leave it false. Use the edit_id for the intended scope.",
      parameters: obj({
        expand_recurring: opt(bool()),
        start: opt(str({ description: "Start ISO date/time (default: start of today UTC)." })),
        end: opt(str({ description: "End ISO date/time (default: 14 days after start)." })),
        calendar: opt(str({ description: "Optional calendar name (e.g. Home, Work). Leave empty to check all calendars." })),
        account: accountParam,
      }),
      running: () => "Checking iCloud Calendar events",
      sources: (args) => directSources(app, args.account, "all"),
      accountReads: (args) => directAccountReads(app, "List events", args, "all"),
      review: (_args, ctx) => reviewDirectAction(ctx.userId, app, null),
      run: async (args, ctx) => {
        const accounts = resolveDirectAccounts(app, appName, args.account);
        const now = new Date();
        const startDate = typeof args.start === "string" && args.start.trim() ? new Date(args.start.trim()) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        if (Number.isNaN(startDate.getTime())) throw new Error("Invalid `start` date. Use ISO 8601 format (e.g. 2026-05-01T00:00:00Z).");
        const endDate =
          typeof args.end === "string" && args.end.trim()
            ? new Date(args.end.trim())
            : new Date(startDate.getTime() + 14 * 24 * 60 * 60 * 1000);
        if (Number.isNaN(endDate.getTime())) throw new Error("Invalid `end` date. Use ISO 8601 format.");

        const requestedCal = typeof args.calendar === "string" && args.calendar.trim() ? args.calendar.trim() : undefined;
        const citationKeys: string[] = [];
        const sections: string[] = [];
        const accountEvidence: { source: string; text: string }[] = [];
        let total = 0;

        for (const acct of accounts) {
          const allCals = await discoverICloudCalendars(acct);
          const targetCals = requestedCal ? [pickCalendar(allCals, requestedCal)] : allCals;
          const events: CalDavEvent[] = [];
          for (const cal of targetCals) {
            const items = await queryCalendarEvents(ctx.chatId, acct, cal, startDate.toISOString(), endDate.toISOString(), args.expand_recurring === true);
            events.push(...items);
          }
          events.sort((a, b) => a.start.localeCompare(b.start));
          for (const event of events) {
            citationKeys.push(JSON.stringify([event.href, event.uid, event.occurrence ?? (event.expanded ? event.start : null)]));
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
          text: wrapUntrusted("calendar", sections.join("\n\n"), "iCloud Calendar"),
          citationKeys,
          summary: total ? `Found ${total} ${total === 1 ? "event" : "events"}` : "No events found",
          ...(accounts.length > 1 ? { accountEvidence } : {}),
        };
      },
    },
    {
      name: "icloud_calendar_create_event",
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, "icloud_calendar_create_event", args),
      label: "Create iCloud Calendar event",
      app,
      live: true,
      description: "Create a new event in iCloud Calendar. Include attendees to send invitations.",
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
      running: (a) => `Creating event “${String(a.title ?? "event").slice(0, 40)}” in iCloud Calendar`,
      sources: (args) => directSources(app, args.account, "single"),
      targetReadsAccount: true,
      targetIdentity: async (args, ctx) => {
        const checked = checkedDirectConnection(ctx.userId, app, true);
        if (checked.outcome === "refuse") throw new Error(checked.reason);
        const acct = resolveDirectAccounts(app, appName, args.account, { requireSingle: true })[0];
        if (!acct.connectedAt) throw new Error("Reconnect the calendar account before creating an event.");
        const cal = pickCalendar(await discoverICloudCalendars(acct), typeof args.calendar === "string" ? args.calendar : undefined);
        return JSON.stringify({ accountId: acct.id, connectedAt: acct.connectedAt, url: cal.url, name: cal.name });
      },
      review: (args, ctx) => {
        const checked = checkedDirectConnection(ctx.userId, app, true);
        if (checked.outcome === "refuse") return checked;
        let acct: DirectAccountSecret, cal: { name: string; url: string };
        try {
          acct = resolveDirectAccounts(app, appName, args.account, { requireSingle: true })[0];
          cal = reviewedCalendar(ctx.reviewedTarget, acct);
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Choose a calendar before creating an event." };
        }
        const attendees = Array.isArray(args.attendees) ? args.attendees.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0) : [];
        if (attendees.some((a: string) => !isPlainEmail(a))) {
          return { outcome: "refuse", reason: "Attendees must be plain email addresses (name@example.com), one per entry." };
        }
        const kind = attendees.length > 0 ? "invite" : "write";
        return reviewDirectAction(ctx.userId, app, kind, () =>
          buildSingleActionCard({
            kind,
            app,
            targetName: appName,
            actionLabel: attendees.length > 0 ? "Create event and invite attendees" : "Create calendar event",
            account: secretDisplayLabel(acct),
            args: {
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
        const acct = resolveDirectAccounts(app, appName, args.account, { requireSingle: true })[0];
        const cal = reviewedCalendar(ctx.reviewedTarget, acct);
        const uid = `${randomUUID()}@unswitch`;
        const attendees = Array.isArray(args.attendees) ? args.attendees.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0) : [];
        const ics = buildVEventIcs({
          uid,
          title: String(args.title ?? "").trim() || "Untitled event",
          start: String(args.start ?? ""),
          end: String(args.end ?? ""),
          allDay: args.all_day === true,
          location: typeof args.location === "string" ? args.location.trim() || undefined : undefined,
          description: typeof args.description === "string" ? args.description.trim() || undefined : undefined,
          attendees,
          organizerEmail: acct.email,
        });
        const eventUrl = assertSafeICloudUrl(`${uid}.ics`, cal.url.endsWith("/") ? cal.url : `${cal.url}/`);
        const res = await caldavFetch(acct, eventUrl, {
          method: "PUT",
          contentType: "text/calendar; charset=utf-8",
          ifNoneMatch: "*",
          body: ics,
        });
        if (!res.ok && res.status !== 201 && res.status !== 204) throw explainCalDavStatus(res.status);
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("icloud-calendar", `Created event "${String(args.title)}" in ${secretDisplayLabel(acct)} → ${cal.name} (${String(args.start)} → ${String(args.end)}, uid: ${uid}, href: ${eventUrl}).`, "iCloud Calendar"),
          summary: `Created event "${String(args.title)}"`,
        };
      },
    },
    {
      name: "icloud_calendar_edit_event",
      disclosurePayload: (args, ctx) => {
        try {
          const { target, changes } = editRequest(args, ctx.chatId);
          return { event_href: target.event.href, changes };
        } catch {
          return Object.fromEntries(Object.entries(args ?? {}).filter(([field]) => field !== "account"));
        }
      },
      targetIdentity: (args, ctx) => {
        const { acct, target } = editRequest(args, ctx.chatId);
        return JSON.stringify([acct.id, acct.connectedAt, target.event.href, target.etag, target.event.occurrence ?? null]);
      },
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, "icloud_calendar_edit_event", args),
      label: "Edit iCloud Calendar event", app, live: true,
      description: "Edit a listed event, a whole series, or one listed occurrence using its edit_id. Omitted fields keep their values.",
      parameters: obj({ edit_id: str(), title: opt(str()), start: opt(str()), end: opt(str()), location: opt(str()), description: opt(str()), account: accountParam }),
      running: () => "Editing iCloud Calendar event",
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
        return reviewDirectAction(ctx.userId, app, kind, () => ({
          ...buildSingleActionCard({ app, kind, targetName: appName, actionLabel: event.expanded ? "Edit this occurrence" : event.recurrence ? "Edit the entire series" : "Edit event",
            account: secretDisplayLabel(acct), args: { event: event.summary, when: event.start, calendar: event.calendarName, attendees: event.attendees, ...notifications, changes, version: target.etag } }, locale),
        }), { ...ctx, sendsContent: true, sensitive: [{ effect: "calendarUpdate", target: event.href }], accountId: acct.id });
      },
      run: async (args, ctx) => {
        const { acct, target, changes } = editRequest(args, ctx.chatId);
        const { event, etag } = target;
        const before = await caldavFetch(acct, event.href, { method: "GET", etag });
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
        const after = await caldavFetch(acct, event.href, { method: "PUT", etag, body, contentType: "text/calendar; charset=utf-8" });
        if (!after.ok) throw new Error("The edit could not be saved. Refresh the event before retrying.");
        editTargets.delete(args.edit_id);
        knownEvents.delete(listedEventKey(ctx.chatId, event.href, acct));
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("icloud-calendar", `Updated ${event.summary} in ${event.calendarName}.`, "iCloud Calendar"),
          summary: "Updated calendar event",
        };
      },
    },
    {
      name: "icloud_calendar_delete_event",
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, "icloud_calendar_delete_event", args),
      label: "Delete iCloud Calendar event",
      app,
      live: true,
      description: "Delete an event from iCloud Calendar using its event href (returned by icloud_calendar_list_events).",
      parameters: obj({
        event_href: str({ description: "Full iCloud event URL (href) returned by icloud_calendar_list_events." }),
        title: opt(str({ description: "Event title shown for user confirmation." })),
        account: accountParam,
      }),
      running: () => "Deleting iCloud Calendar event",
      targetIdentity: (args, ctx) => JSON.stringify(listedEventAt(ctx.chatId, String(args.event_href ?? ""),
        resolveDirectAccounts(app, appName, args.account, { requireSingle: true })[0])),
      sources: (args) => directSources(app, args.account, "single"),
      review: (args, ctx) => {
        let acct: DirectAccountSecret;
        let event: ReturnType<typeof listedEventAt>;
        try {
          acct = resolveDirectAccounts(app, appName, args.account, { requireSingle: true })[0];
          event = listedEventAt(ctx.chatId, String(args.event_href ?? ""), acct);
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid iCloud Calendar event address." };
        }
        const locale = user(ctx.userId).settings.locale;
        if (event.audience.role === "unknown") return { outcome: "refuse", reason: unknownAudience(locale) };
        const notifications = notificationFields(event.audience, true, locale);
        return reviewDirectAction(ctx.userId, app, "delete", () => ({
          ...buildSingleActionCard({
            kind: "delete",
            app,
            targetName: appName,
            actionLabel: event.recurrence ? "Delete the entire recurring series" : "Delete calendar event",
            account: secretDisplayLabel(acct),
            // What the calendar itself said this event is, not what the request calls it.
            args: {
              event: event.summary || "(no title)",
              when: event.start,
              calendar: event.calendarName,
              event_href: event.href,
              version: event.etag,
              ...notifications,
              ...(event.recurrence ? { scope: "Entire recurring series", recurrence: event.recurrence } : {}),
            },
          }, locale),
        }), { ...ctx, sensitive: [{ effect: "calendarDelete", target: event.href }], accountId: acct.id });
      },
      run: async (args, ctx) => {
        const acct = resolveDirectAccounts(app, appName, args.account, { requireSingle: true })[0];
        const event = listedEventAt(ctx.chatId, String(args.event_href ?? ""), acct);
        if (JSON.stringify(event) !== ctx.reviewedTarget) throw new Error("The event changed. Review it again before deleting.");
        const res = await caldavFetch(acct, event.href, { method: "DELETE", etag: event.etag });
        if (res.status === 412) throw new Error("The event changed. List it again before deleting.");
        if (!res.ok && res.status !== 204 && res.status !== 404) throw explainCalDavStatus(res.status);
        knownEvents.delete(listedEventKey(ctx.chatId, event.href, acct));
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("icloud-calendar", `Deleted event "${event.summary || "(no title)"}" from ${secretDisplayLabel(acct)}.`, "iCloud Calendar"),
          summary: "Deleted iCloud Calendar event",
        };
      },
    },
  ];
}

export function readyICloudCalendarTools(userId: string): ToolSpec[] {
  const conn = user(userId).connections.find((c) => c.app === "icloud-calendar");
  return conn?.state === "ready" ? buildICloudCalendarTools() : [];
}
