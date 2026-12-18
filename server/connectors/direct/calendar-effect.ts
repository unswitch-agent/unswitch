import ICAL from "ical.js";
import { parseSafeRecipients } from "../../../shared/mail-address.ts";
import { MAX_STANDARD_BODY_BYTES } from "../../security/http-gateway.ts";

/** A bare address with nothing that could break out of a calendar or mail field: no spaces, brackets, quotes, commas, colons or line breaks. */
export function isPlainEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /[\s,<>":;\\]/.test(trimmed)) return false;
  try {
    const list = parseSafeRecipients(trimmed, "attendee", true);
    return list.length === 1 && !list[0]?.name && list[0]?.address === trimmed;
  } catch {
    return false;
  }
}

export type SchedulingAudience = { role: "personal" | "organizer" | "attendee"; recipients: string[] } | { role: "unknown" };

/** The server can notify attendees of overridden instances as well as those on the master. */
export function schedulingAudience(components: ICAL.Component[], account?: string): SchedulingAudience {
  const organizers = new Set<string>(), guests = new Set<string>();
  const serverGuests = new Set<string>(), serverOrganizers = new Set<string>();
  const owner = account?.toLowerCase();
  const ids = new Set(components.map(c => String(c.getFirstPropertyValue("uid") ?? "")));
  if (!components.length || ids.size !== 1 || ids.has("")) return { role: "unknown" };
  for (const c of components) {
    if (c.getAllProperties("uid").length !== 1 || c.getAllProperties("organizer").length > 1) return { role: "unknown" };
    for (const name of ["organizer", "attendee"]) {
      for (const p of c.getAllProperties(name)) {
        const addr = String(p.getFirstValue()).replace(/^mailto:/i, "");
        if (p.type !== "cal-address" || !isPlainEmail(addr) || p.getParameter("member") || p.getParameter("delegated-to") || p.getParameter("delegated-from") ||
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

export function isCalendarReadMethod(method: string): boolean {
  return ["PROPFIND", "REPORT", "GET"].includes(method.toUpperCase());
}

const children = new Map([
  ["", ["VCALENDAR"]], ["VCALENDAR", ["VTIMEZONE", "VEVENT"]],
  ["VTIMEZONE", ["STANDARD", "DAYLIGHT"]], ["VEVENT", ["VALARM"]],
]);

/** ical.js tolerates mismatched END labels and drops duplicate parameter values.
 * Reject ambiguous structure and delivery outside the VEVENTs we review. */
function supportedResource(body: string): boolean {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(body)) return false;
  const stack: string[] = [];
  for (const line of body.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (!line) continue;
    const name = /^([a-z0-9-]+)[:;]/i.exec(line)?.[1]?.toUpperCase();
    const parent = stack.at(-1) ?? "";
    if (!name || name === "METHOD") return false;
    if (name === "BEGIN" || name === "END") {
      if (line[name.length] !== ":") return false;
      const component = line.slice(name.length + 1).toUpperCase();
      if (name === "END") {
        if (stack.pop() !== component) return false;
      } else {
        if (!children.get(parent)?.includes(component)) return false;
        stack.push(component);
      }
    } else if (name === "ORGANIZER" || name === "ATTENDEE") {
      if (parent !== "VEVENT" || (line.match(/;schedule-agent=/gi)?.length ?? 0) > 1) return false;
    } else if (!parent || (name === "ACTION" && !/^ACTION:(DISPLAY|AUDIO)$/i.test(line))) return false;
  }
  return !stack.length;
}

/** Classify the submitted resource with the enrolled email, independent of any claimed action. */
export function calendarEffect(params: Record<string, unknown>, owner: string): "read" | "write" | "invite" | "delete" {
  const method = typeof params.method === "string" ? params.method.toUpperCase() : "";
  if (isCalendarReadMethod(method)) return "read";
  if (method === "DELETE") return "delete";
  if (method !== "PUT") throw new Error("Broker refused disallowed CalDAV method.");
  const { body, headers } = params;
  if (typeof body !== "string" || !body) throw new Error("Calendar changes require an event.");
  if (Buffer.byteLength(body) > MAX_STANDARD_BODY_BYTES) throw new Error("Calendar body exceeds 2 MiB.");
  const invalid = new Error("Could not verify the calendar event and notification recipients.");
  if (!supportedResource(body)) throw invalid;
  try {
    const calendar = ICAL.Component.fromString(body);
    if (calendar.name !== "vcalendar") throw invalid;
    const events = calendar.getAllSubcomponents("vevent");
    if (events.filter(event => !event.hasProperty("recurrence-id")).length !== 1) throw invalid;
    const audience = schedulingAudience(events, owner);
    if (audience.role === "unknown") throw invalid;
    // Creation reviews every requested attendee. Updates review actual server delivery,
    // including replies to the organizer and recipients on individual occurrences.
    const create = headers && typeof headers === "object" &&
      Object.entries(headers).some(([key, value]) => key.toLowerCase() === "if-none-match" && value === "*");
    return audience.recipients.length || (create && events.some(event => event.hasProperty("attendee"))) ? "invite" : "write";
  } catch {
    // Parser diagnostics can quote private event contents.
    throw invalid;
  }
}
