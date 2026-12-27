// How an event repeats: the rules a person can set on the Calendar page, and what a calendar says about one that is there.
import { isRecord } from "./record.ts";

export const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export const REPEAT_EVERY = ["day", "week", "month", "year"] as const;
export type RepeatEvery = (typeof REPEAT_EVERY)[number];
export const WORKDAYS: Weekday[] = ["MO", "TU", "WE", "TH", "FR"];

/** `by`: every how many of them. `on`: the days of a week. It ends on a last day, after a number of times, or never. */
export interface Repeat { every: RepeatEvery; by: number; on?: Weekday[]; until?: string; times?: number }
/** A rule as a click names it. `zone`: whose clock and days it follows, for an event with a time. `first`: when a whole series changes, its first day. */
export interface EventRepeat extends Repeat { zone?: string; first?: string }
/**
 * A rule as a calendar has it. `nth`: which one of its weekday in the month, or -1 for the last. `more`: there is something
 * in it that this doesn't say, or nothing that this can say at all when `every` is missing.
 */
export interface SeenRepeat extends Partial<Repeat> { nth?: number; more?: true; /** The day the series began, and the day of the event that was opened, both on the clock of the series. */ since?: string; day?: string }

export const MAX_BY = 99, MAX_TIMES = 999;
const DAY = 86_400_000, DATE = /^\d{4}-\d\d-\d\d$/;
const count = (value: unknown, from: number, to: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= from && value <= to;
const isDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && new Date(value + "T00:00:00Z").toJSON()?.startsWith(value) === true;

/** The day it is somewhere. Nothing for a zone this computer doesn't know. */
export function dayIn(zone: string, moment: string): string | undefined {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(moment)).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch { return; }
}

/** Reads a rule from a click. Nothing when any of it is not one of the few things it can say. */
export function readRepeat(value: unknown): EventRepeat | undefined {
  if (!isRecord(value) || Object.keys(value).some(key => !["every", "by", "on", "until", "times", "zone", "first"].includes(key))) return;
  const { by, on, until, times, zone, first } = value, every = REPEAT_EVERY.find(name => name === value.every);
  if (!every || !count(by, 1, MAX_BY) || until !== undefined && (!isDate(until) || times !== undefined) || times !== undefined && !count(times, 2, MAX_TIMES)) return;
  const days = Array.isArray(on) ? WEEKDAYS.filter(day => on.includes(day)) : [];
  if ((every === "week") !== !!days.length || on !== undefined && (!Array.isArray(on) || on.length !== days.length)) return;
  if (zone !== undefined && (typeof zone !== "string" || !/^[A-Za-z]\w*(?:[/+-]\w+)*$/.test(zone) || zone.length > 60 || !dayIn(zone, "2026-01-01T00:00:00Z")) || first !== undefined && !isDate(first)) return;
  return { every, by, ...(days.length ? { on: days } : {}), ...(until === undefined ? {} : { until }), ...(times === undefined ? {} : { times }), ...(zone === undefined ? {} : { zone }), ...(first === undefined ? {} : { first }) };
}

const number = (day: string) => Date.parse(day + "T00:00:00Z") / DAY;
const dayAt = (at: number) => new Date(at * DAY).toISOString().slice(0, 10);
/** 1970 began on a Thursday. */
const weekdayAt = (at: number) => ((at + 3) % 7 + 7) % 7;
export const weekdayOf = (day: string): Weekday => WEEKDAYS[weekdayAt(number(day))] ?? "MO";

/** The days from one day to another that a rule has, when it has `day`. Where it begins and ends doesn't count here. */
function days({ every, by, on = [] }: Repeat, day: string, from: string, to: string): string[] {
  const a = number(day), found: string[] = [];
  if (every === "day" || every === "week") {
    for (let at = number(from); at <= number(to); at++) {
      if (every === "day" ? (at - a) % by === 0 : on.includes(WEEKDAYS[weekdayAt(at)] ?? "MO") && (at - weekdayAt(at) - a + weekdayAt(a)) / 7 % by === 0) found.push(dayAt(at));
    }
    return found;
  }
  // A month without that day is left out, as calendars do.
  const monthOf = (value: string) => Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7)) - 1, step = every === "year" ? 12 * by : by;
  for (let month = monthOf(from); month <= monthOf(to); month++) {
    const other = `${String(Math.floor(month / 12)).padStart(4, "0")}-${String(month % 12 + 1).padStart(2, "0")}-${day.slice(8)}`;
    if ((month - monthOf(day)) % step === 0 && isDate(other) && other >= from && other <= to) found.push(other);
  }
  return found;
}

/** Where a series begins that has `day` in it, no earlier than it did before. */
export const firstOf = (repeat: Repeat, day: string, since = day) => days(repeat, day, since, day)[0] ?? day;
/** Which one of its series an event is. */
export const placeIn = (repeat: Repeat, day: string, first: string) => days(repeat, day, first, day).length;
/** Whether an event on this day belongs to a series that begins on `first`. */
export const runsThrough = (repeat: Repeat, day: string, first = day) => first <= day && (!repeat.on || repeat.on.includes(weekdayOf(day))) && days(repeat, day, first, first).length > 0 &&
  (repeat.until === undefined || repeat.until >= day) && (repeat.times === undefined || repeat.times >= placeIn(repeat, day, first));

/** The rule, if the page can set one like it. Anything else stays the way it is. */
export function settable({ nth, more, since: _since, day: _day, ...rule }: SeenRepeat): Repeat | undefined {
  return nth || more ? undefined : readRepeat(rule);
}
export const sameRepeat = (a?: Repeat | null, b?: Repeat | null) => a === b || !!a && !!b && a.every === b.every && a.by === b.by && a.until === b.until && a.times === b.times && String(a.on) === String(b.on);
