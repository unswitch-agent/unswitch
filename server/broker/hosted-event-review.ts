// What the broker's card says about a change in Google Calendar, which goes through Composio. Composio's operations name an event
// by its id alone and take no version, so nothing ties an earlier answer to the event as it is when the change arrives. Every
// line therefore comes from the request. Earlier answers only give two names: whose account it is, and what a calendar is called.
import type { EventLine, ReviewedEvent } from "../../shared/event-review.ts";
import { asRecord, isRecord } from "../../shared/record.ts";
import type { PlannedCall } from "../connectors/access.ts";
import { batchResults } from "../connectors/composio/batch-result.ts";
import { plannedCalls } from "../connectors/composio/dispatch.ts";
import { catalogEffect } from "../connectors/composio/operations.ts";
import { hostedTimes } from "../connectors/event-card.ts";
import { showInvisible } from "../connectors/review-card.ts";
import { digest } from "./read-scopes.ts";

type Row = Record<string, unknown>;

/** How much a person can be asked to read the way it is sent, in characters. */
export const READ_CHARS = 3000;
const MAX_NAMES = 1000;

const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(isRecord) : [];
const given = (value: unknown) => value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && !value.length);
const say = (name: Extract<EventLine, { text: string }>["name"], text: string): EventLine => ({ name, text });

/** Arguments as they are sent, one on each line. Nothing in a name or a value can start a line of its own. */
const asSent = (args: Row, covered: ReadonlySet<string> = new Set()): EventLine[] => Object.entries(args).filter(([key]) => !covered.has(key))
  .map(([key, value]) => say("also", `${/^\w+$/.test(key) ? key : JSON.stringify(key)}: ${JSON.stringify(value)}`));

/** The names Composio gave for accounts and calendars while this process ran. They stay in memory. */
export class HostedNames {
  private names = new Map<string, string>();

  clear() { this.names.clear(); }

  private keep(ids: unknown[], name: unknown) {
    if (typeof name !== "string" || !name.trim() || name.length > 500) return;
    const key = digest(ids);
    this.names.delete(key);
    this.names.set(key, name);
    for (const old of this.names.keys()) {
      if (this.names.size <= MAX_NAMES) break;
      this.names.delete(old);
    }
  }

  get(...ids: (string | undefined)[]) { return this.names.get(digest(ids)); }

  /**
   * Called with each answer from Composio. Its own list of connections says whose account each one is, and Google's list of
   * calendars says what they are called. Anything else that comes back can hold text from anyone, so it names nothing.
   */
  seen(signIn: string | undefined, tool: string, args: Row, answer: unknown) {
    if (!signIn) return;
    if (tool !== "COMPOSIO_MULTI_EXECUTE_TOOL") {
      const root = asRecord(answer), data = asRecord(root?.data) ?? root;
      const lists = [asRecord(data?.results)?.googlecalendar, ...rows(data?.toolkit_connection_statuses).filter(({ toolkit }) => toolkit === "googlecalendar")];
      for (const { id, user_info: person } of lists.flatMap(list => rows(asRecord(list)?.accounts))) this.owner(signIn, id, asRecord(person)?.email);
      return;
    }
    const calls = plannedCalls(args), steps = batchResults(calls, answer);
    for (const [i, { slug, account }] of calls.entries()) {
      const data = steps[i]?.data;
      if (slug !== "GOOGLECALENDAR_LIST_CALENDARS" || !account || !data) continue;
      for (const { id, primary, summary, summaryOverride } of rows(data.items ?? data.calendars)) {
        const name = given(summaryOverride) ? summaryOverride : summary;
        this.keep([signIn, account, id], name);
        if (primary !== true) continue;
        this.keep([signIn, account, "primary"], name);
        // The id of someone's main calendar is the address of their Google account.
        this.owner(signIn, account, id);
      }
    }
  }

  private owner(signIn: string, account: unknown, email: unknown) {
    if (typeof account === "string" && typeof email === "string" && /^[^\s@]+@[^\s@]+$/.test(email)) this.keep([signIn, account], email);
  }
}

/** Who is invited, unless someone on the list has no address to show. `more`: the list also says something else about them. */
function guestList(attendees: unknown): { names: string[]; addresses: string[]; more: boolean } | undefined {
  if (!Array.isArray(attendees) || !attendees.length) return;
  const names: string[] = [], addresses: string[] = [];
  let more = false;
  for (const guest of attendees) {
    const { email, displayName, ...rest }: Row = isRecord(guest) ? guest : { email: guest };
    if (typeof email !== "string" || !email.trim()) return;
    const named = typeof displayName === "string" && displayName.trim() !== "";
    addresses.push(email);
    names.push(named ? `${displayName} <${email}>` : email);
    more ||= Object.keys(rest).length > 0 || displayName !== undefined && !named;
  }
  return { names, addresses, more };
}

function created(args: Row, calendar: EventLine[], covered: Set<string>): ReviewedEvent {
  const line = (name: "event" | "place" | "notes", key: string) => {
    const value = args[key];
    if (typeof value !== "string" || !value) return [];
    covered.add(key);
    return [say(name, value)];
  };
  const title = line("event", "summary"), found = hostedTimes(args), guests = guestList(args.attendees);
  if (!title.length && !given(args.summary)) title.push(say("event", ""));
  for (const key of found?.from ?? []) covered.add(key);
  if (guests && !guests.more) covered.add("attendees");
  return { does: given(args.attendees) ? "invite" : "create", lines: [
    ...title, ...(found ? [{ name: "when" as const, times: found.times, ...(given(args.recurrence) ? { first: true as const } : {}) }] : []),
    ...line("place", "location"), ...line("notes", "description"), ...(guests ? [say("guests", guests.names.join(", "))] : []), ...calendar,
    // Google writes to the guests unless it is told not to. With "externalOnly", only Google knows which of them it writes to.
    ...(guests && args.send_updates !== "none" ? [say("update", guests.addresses.join(", "))] : []), ...asSent(args, covered),
  ] };
}

const CREATE = "GOOGLECALENDAR_CREATE_EVENT", PATCH = "GOOGLECALENDAR_PATCH_EVENT";
/** One event of a series has the id of the series, then the time it was due. */
const OCCURRENCE = /.+_\d{8}(?:T\d{6}Z)?$/;

/** Every operation of a request, in its order. Nothing when none of them changes an event, or when words could hide something. */
export function hostedEvents(calls: readonly PlannedCall[], nameOf: (...ids: string[]) => string | undefined): ReviewedEvent[] | undefined {
  const changes = calls.filter(({ slug }) => slug === CREATE || slug === PATCH);
  // The vault only lets through edits to the person's own color, reminders and private properties. Any other must not read like one.
  if (!changes.length || changes.some(({ slug, args }) => slug === PATCH && catalogEffect(slug, args) !== "write")) return;
  let unread = 0;
  const events = calls.map(({ slug, args, account }): ReviewedEvent => {
    const sentTo = account === undefined ? [] : asSent({ account });
    if (slug !== CREATE && slug !== PATCH) {
      const lines = [...sentTo, ...asSent(args)];
      unread += lines.reduce((sum, line) => sum + ("text" in line ? showInvisible(line.text).length : 0), 0);
      return { does: "other", operation: slug, lines };
    }
    const { calendar_id: id } = args, name = typeof id === "string" && account !== undefined ? nameOf(account, id) : undefined;
    const covered = new Set(typeof id === "string" && id ? ["calendar_id"] : []), calendar = covered.size ? [say("calendar", name === undefined ? String(id) : `${name} (${String(id)})`)] : [];
    const event: ReviewedEvent = slug === CREATE ? created(args, calendar, covered)
      : { does: OCCURRENCE.test(String(args.event_id)) ? "editOne" : "editAny", unchecked: true, lines: [...calendar, ...asSent(args, covered)] };
    // An account that Composio hasn't named could be called anything, so it stays part of the request.
    const owner = account === undefined ? undefined : nameOf(account);
    return owner === undefined ? { ...event, lines: [...event.lines, ...sentTo] } : { ...event, account: owner };
  });
  return unread <= READ_CHARS ? events : undefined;
}
