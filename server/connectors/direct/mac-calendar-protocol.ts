import { isRecord } from "../../../shared/record.ts";
import { readRepeat } from "../../../shared/repeat.ts";
import type { Person } from "../../../shared/pages.ts";
import type { DirectAccountSecret } from "./store.ts";

export interface MacEvent {
  watchID?: string;
  key: string; version: string; summary: string; start: string; end: string; location?: string; editable: boolean;
  /** What the Calendar page may do with more care than a chat: change a series, or an event with guests. */
  change?: boolean; repeats?: "series" | "alone"; series?: string; guests?: number;
}

const digest = /^[0-9a-f]{64}$/;
const date = /^\d{4}-\d\d-\d\d$/;
const instant = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
const invalid = () => new Error("Check the selected Mac calendar, event and dates.");
const fields = ["title", "location", "description", "start", "end"];

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 10_000;

function validDate(value: unknown): value is string {
  return typeof value === "string" && (date.test(value) || instant.test(value)) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value.slice(0, 10));
}

function validFields(input: Record<string, unknown>) {
  for (const key of fields) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.includes("\0")) throw invalid();
    if ((key === "start" || key === "end") && !validDate(value)) throw invalid();
    const limit = key === "description" ? 32768 : key === "location" ? 4096 : 1024;
    if (Buffer.byteLength(value) > limit || (key === "title" && !value.trim())) throw invalid();
  }
  const { start, end } = input;
  if (typeof start === "string" && typeof end === "string" &&
      (date.test(start) !== date.test(end) || Date.parse(start) >= Date.parse(end))) throw invalid();
}

/** Another rule, or null for none. Only a whole series says where the new one begins, and only that can stop repeating. */
function validRepeat(value: unknown, series: boolean) {
  const repeat = value === null || value === undefined ? value : readRepeat(value);
  if (repeat === null ? !series : value !== undefined && (!repeat || !!repeat.first !== series)) throw invalid();
}

/** What the vault lets through for the Calendar page and nothing else: the rest of an event, and how one repeats. */
export const isForPage = ({ op, repeat, changes }: Record<string, unknown>) => op === "details" || repeat !== undefined || isRecord(changes) && changes.repeat !== undefined;

/** Reject unknown operations and extra fields before dispatch. The native calendar identifier
 * is always supplied by the broker from its enrollment, never by the tool. */
export function macCalendarEffect(params: Record<string, unknown>): "read" | "write" | "invite" | "delete" {
  const { mac } = params;
  if (params.app !== "mac-calendar" || !isRecord(mac) ||
      Object.keys(params).some(k => !["app", "accountId", "connectedAt", "mac"].includes(k))) throw invalid();
  const only = (...keys: string[]) => {
    if (Object.keys(mac).some(k => k !== "op" && !keys.includes(k))) throw invalid();
  };
  if (mac.op === "list") {
    only("start", "end");
    if (!validDate(mac.start) || !validDate(mac.end) || !instant.test(mac.start) || !instant.test(mac.end)) throw invalid();
    const span = Date.parse(mac.end) - Date.parse(mac.start);
    if (!(span > 0 && span <= 366 * 86400000)) throw new Error("Choose a Mac calendar range of up to 366 days.");
    return "read";
  }
  if (mac.op === "create") {
    only(...fields, "repeat");
    validFields(mac);
    if (mac.repeat === null) throw invalid();
    validRepeat(mac.repeat, false);
    if (!mac.title || !mac.start || !mac.end) throw invalid();
    return "write";
  }
  if (typeof mac.key !== "string" || !digest.test(mac.key) || typeof mac.version !== "string" ||
      !digest.test(mac.version) || !validDate(mac.originalStart)) throw invalid();
  if (mac.op === "details") {
    only("key", "version", "originalStart");
    return "read";
  }
  const { span, guests } = mac;
  if (span !== undefined && span !== "one" && span !== "all" || guests !== undefined && !isCount(guests)) throw invalid();
  if (mac.op === "delete") {
    only("key", "version", "originalStart", "span", "guests");
    return "delete";
  }
  if (mac.op !== "edit") throw invalid();
  only("key", "version", "originalStart", "changes", "span", "guests");
  if (!isRecord(mac.changes) || !Object.keys(mac.changes).length || Object.keys(mac.changes).some(k => k !== "repeat" && !fields.includes(k)) || span === "one" && mac.changes.repeat !== undefined) throw invalid();
  validFields(mac.changes);
  validRepeat(mac.changes.repeat, span === "all");
  return guests === undefined ? "write" : "invite";
}

export function macRequest(account: DirectAccountSecret, mac: Record<string, unknown>) {
  if (!account.macCalendar) throw invalid();
  const request = { app: account.app, accountId: account.id, connectedAt: account.connectedAt, mac };
  macCalendarEffect(request);
  return request;
}
export type MacRequest = ReturnType<typeof macRequest>;

function eventFields(input: Record<string, unknown>, allDay?: boolean) {
  const result: Record<string, string> = {};
  for (const name of fields) {
    const value = input[name];
    if (value === undefined) continue;
    if (typeof value !== "string") throw invalid();
    if (name === "start" || name === "end") {
      const raw = value.trim();
      if (date.test(raw) && allDay !== false && validDate(raw)) result[name] = raw;
      else if (!allDay && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(raw) && Number.isFinite(Date.parse(raw)) && validDate(raw.slice(0, 10))) {
        result[name] = new Date(raw).toISOString();
      } else throw new Error("Use a date for an all-day event or include the time zone for a timed event.");
    } else result[name] = value;
  }
  return result;
}

export function macCreate(account: DirectAccountSecret, args: Record<string, unknown>) {
  if (args.attendees !== undefined && (!Array.isArray(args.attendees) || args.attendees.length)) {
    throw new Error("Use the Calendar app to send invitations. Mac Calendar only creates personal events.");
  }
  return macRequest(account, { op: "create", ...eventFields(args, args.all_day === true) });
}

export function macChange(account: DirectAccountSecret, event: MacEvent, changes?: Record<string, unknown>) {
  return macRequest(account, {
    op: changes ? "edit" : "delete", key: event.key, originalStart: event.start, version: event.version,
    ...(changes ? { changes: eventFields(changes) } : {}),
  });
}

export function macEvents(raw: unknown): MacEvent[] {
  if (!Array.isArray(raw) || raw.length > 1000) throw invalid();
  const seen = new Set<string>();
  return raw.map((item: unknown) => {
    if (!isRecord(item)) throw invalid();
    const { key, version, summary, start, end, location, editable, watchID, change, repeats, series, guests } = item;
    if (change !== undefined && typeof change !== "boolean" || repeats !== undefined && repeats !== "series" && repeats !== "alone" || guests !== undefined && !isCount(guests) ||
        (repeats === undefined) !== (series === undefined) || series !== undefined && (typeof series !== "string" || !digest.test(series))) throw invalid();
    if (watchID !== undefined && (typeof watchID !== "string" || !digest.test(watchID))) throw invalid();
    if (typeof key !== "string" || !digest.test(key) || typeof version !== "string" || !digest.test(version) ||
        typeof summary !== "string" || !validDate(start) || !validDate(end) || typeof editable !== "boolean" ||
        (location !== undefined && typeof location !== "string") || seen.has(key)) throw invalid();
    seen.add(key);
    return { ...(watchID ? { watchID } : {}), key, version, summary, start, end, ...(location ? { location } : {}), editable,
      ...(change === undefined ? {} : { change }), ...(repeats && series ? { repeats, series } : {}), ...(guests ? { guests } : {}) };
  });
}

const ANSWERS = ["yes", "no", "maybe", "none"] as const;
/** The rest of one event as the Mac tells it. `since`: when its series began, and `zone` whose clock that follows. */
export interface MacDetails { notes?: string; cut?: true; url?: string; people?: Person[]; organizer?: Person; others?: number; rules?: string[]; since?: string; zone?: string }
export function macDetails(raw: unknown): MacDetails {
  if (!isRecord(raw)) throw invalid();
  const { notes, cut, url, people = [], organizer, others, rules, since, zone } = raw;
  const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
  const person = (value: unknown): Person => {
    if (!isRecord(value)) throw invalid();
    const { name, address, you } = value, answer = ANSWERS.find(item => item === value.answer);
    if (name !== undefined && !text(name, 1_000) || address !== undefined && !text(address, 1_000) || value.answer !== undefined && !answer) throw invalid();
    return { ...(name ? { name } : {}), ...(address ? { address } : {}), ...(answer ? { answer } : {}), ...(you === true ? { you } : {}) };
  };
  if (notes !== undefined && !text(notes, 40_000) || url !== undefined && !text(url, 4_000) || !Array.isArray(people) || people.length > 100 || others !== undefined && !isCount(others) ||
      rules !== undefined && (!Array.isArray(rules) || rules.length > 10 || !rules.every(rule => text(rule, 1_000))) || since !== undefined && !validDate(since) || zone !== undefined && !text(zone, 100)) throw invalid();
  return { ...(notes ? { notes } : {}), ...(cut === true ? { cut } : {}), ...(url ? { url } : {}), ...(people.length ? { people: people.map(person) } : {}), ...(organizer === undefined ? {} : { organizer: person(organizer) }),
    ...(others ? { others } : {}), ...(rules ? { rules } : {}), ...(since ? { since } : {}), ...(zone ? { zone } : {}) };
}
