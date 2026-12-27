// How events repeat in calendar files: what a file says turned into words the page has, and what the person chose turned into
// a rule. The app and the vault both use this, so they arrive at the same file.
import ICAL from "ical.js";
import { calendarEnd, type EventFields, isWholeDay } from "../../../shared/page-changes.ts";
import { type EventRepeat, type RepeatEvery, type SeenRepeat, type Weekday, WEEKDAYS, weekdayOf } from "../../../shared/repeat.ts";
import { zoneDefinition } from "./calendar-zone.ts";
import { zonedClock } from "./zoned-time.ts";

const EVERY: Partial<Record<string, RepeatEvery>> = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" };
const FREQ = { day: "DAILY", week: "WEEKLY", month: "MONTHLY", year: "YEARLY" } as const;
const isWeekday = (value: string): value is Weekday => WEEKDAYS.some(day => day === value);
const previousDay = (day: string) => new Date(Date.parse(day + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);

/**
 * A rule in calendar notation. `day`: one it is on. `end`: when its last day ends, as the calendar needs it. For an event
 * with a time that is a moment in UTC, because the rule would otherwise end a day early or late somewhere else.
 */
export function ruleText({ every, by, on, times }: EventRepeat, day: string, end?: string): string {
  return [`FREQ=${FREQ[every]}`, ...(by > 1 ? [`INTERVAL=${by}`] : []), ...(on ? [`BYDAY=${on.join(",")}`] : []),
    // Without this, some calendars put it on March 1 in the years between.
    ...(every === "year" && day.endsWith("-02-29") ? ["BYMONTH=2", "BYMONTHDAY=29"] : []),
    ...(end ? [`UNTIL=${end.replace(/[-:]|\.\d+/g, "")}`] : []), ...(times ? [`COUNT=${times}`] : [])].join(";");
}

/**
 * What a rule says. `start`: when its first event is, on the clock of its own zone, or the day alone. `local`: a moment on
 * that clock. `odd`: the calendar has more about this than one rule.
 */
export function seenRepeat([rule, ...others]: readonly ICAL.Recur[], start: string, local: (moment: ICAL.Time) => string, odd = false): SeenRepeat {
  const since = start.slice(0, 10), every = rule && EVERY[rule.freq];
  if (!rule || !every) return { more: true, since };
  const { BYDAY: days = [], BYMONTHDAY: dates = [], BYMONTH: months = [], BYSETPOS: places = [], ...rest } = rule.parts as Record<string, (string | number)[] | undefined>;
  const by = rule.interval, plain = days.map(String).filter(isWeekday), all = (values: readonly (string | number)[], value: number) => values.every(item => Number(item) === value);
  const seen: SeenRepeat = { every, by };
  let more = odd || others.length > 0 || Object.keys(rest).length > 0;
  if (every === "week" || every === "day" && by === 1 && plain.length) {
    seen.every = "week";
    seen.on = plain.length ? WEEKDAYS.filter(day => plain.includes(day)) : [weekdayOf(since)];
    // Which days share a week depends on the day it begins with. Here that is Monday.
    more ||= plain.length < days.length || dates.length + months.length + places.length > 0 || by > 1 && seen.on.length > 1 && rule.wkst !== ICAL.Time.MONDAY;
  } else if (every === "month" && days.length === 1) {
    const [, nth, day = ""] = /^(-?\d)?([A-Z]{2})$/.exec(String(days[0])) ?? [], which = Number(nth ?? places[0]);
    if (isWeekday(day) && (which === -1 || which >= 1 && which <= 5) && places.length === (nth ? 0 : 1)) { seen.nth = which; seen.on = [day]; } else more = true;
    more ||= dates.length + months.length > 0;
  } else {
    more ||= days.length + places.length > 0 || !all(dates, Number(since.slice(8))) || !all(months, Number(since.slice(5, 7))) ||
      every !== "year" && months.length > 0 || every === "day" && dates.length > 0 || every === "year" && dates.length > 0 && !months.length;
  }
  if (rule.count) seen.times = rule.count;
  if (rule.until) {
    const last = rule.until.isDate ? rule.until.toString() : local(rule.until), day = last.slice(0, 10);
    // It ends before that day's event would begin.
    seen.until = last.length > 10 && start.length > 10 && last.slice(11) < start.slice(11) ? previousDay(day) : day;
  }
  return { ...seen, since, ...(more ? { more: true } : {}) };
}

/** The same for a calendar that gives its rules as text. `since` and `shown`: when the series began, and the event that is open. */
export function ruleDetails(lines: readonly string[], since: string | undefined, zone: string | undefined, shown: string): SeenRepeat {
  const clock = (value: string) => value.endsWith("Z") ? zonedClock(value, zone ?? "UTC") : value, start = since && clock(since), day = clock(shown)?.slice(0, 10);
  try {
    const rules = lines.filter(line => !/^(?:EXDATE|RDATE|EXRULE)/i.test(line)).map(line => ICAL.Recur.fromString(line.replace(/^RRULE:/i, "")));
    return start ? { ...seenRepeat(rules, start, time => clock(time.toString()) ?? "", lines.some(line => /^(?:RDATE|EXRULE)/i.test(line))), ...(day ? { day } : {}) } : { more: true };
  } catch { return { more: true }; }
}

const moment = (value: string) => ICAL.Time.fromString(isWholeDay(value) ? value : new Date(value).toISOString().slice(0, 19) + "Z", undefined);

/** The end of the last day of a rule, on the clock of the series. */
export function endOfRule({ until }: EventRepeat, zone: ICAL.Timezone | undefined): string | undefined {
  if (!until || !zone) return until;
  const last = ICAL.Time.fromString(until + "T23:59:59", undefined);
  last.zone = zone;
  return last.convertToZone(ICAL.Timezone.utcTimezone).toString();
}

/** Makes the one event of a file repeat, at its own time or the new one the person gave it. */
export function startRepeating(ics: string, event: EventFields, repeat: EventRepeat): string {
  const calendar = new ICAL.Component(ICAL.parse(ics)), [component, ...others] = calendar.getAllSubcomponents("vevent");
  if (!component || others.length || ["rrule", "rdate", "recurrence-id"].some(name => component.hasProperty(name))) throw new Error("This event changed. Look at it again.");
  const single = new ICAL.Event(component), { zone: name } = repeat;
  let zone: ICAL.Timezone | undefined, added: ICAL.Component | undefined;
  if (name) {
    const known = calendar.getAllSubcomponents("vtimezone").find(item => item.getFirstPropertyValue("tzid") === name);
    if (!known && name !== "UTC") added = zoneDefinition(name, Number(event.start.slice(0, 4)));
    zone = known || added ? new ICAL.Timezone({ component: known ?? added, tzid: name }) : ICAL.Timezone.utcTimezone;
    single.startDate = moment(event.start).convertToZone(zone);
    if (component.hasProperty("dtend")) single.endDate = moment(calendarEnd(event) ?? event.start).convertToZone(zone);
  }
  component.addPropertyWithValue("rrule", ICAL.Recur.fromString(ruleText(repeat, single.startDate.toString().slice(0, 10), endOfRule(repeat, zone))));
  if (!added) return calendar.toString() + "\r\n";
  // Some calendars only know a zone that comes before the event.
  const [kind, properties, parts] = calendar.toJSON() as [string, unknown[], unknown[]];
  return new ICAL.Component([kind, properties, [added.toJSON(), ...parts]]).toString() + "\r\n";
}

/** The same file as it was before its event began to repeat. Only for a file that this app wrote. */
export function beforeRepeating(ics: string): string {
  const calendar = new ICAL.Component(ICAL.parse(ics));
  for (const component of calendar.getAllSubcomponents("vevent")) {
    const event = new ICAL.Event(component);
    if (!event.startDate.isDate) {
      const { startDate, endDate } = event;
      event.startDate = startDate.convertToZone(ICAL.Timezone.utcTimezone);
      event.endDate = endDate.convertToZone(ICAL.Timezone.utcTimezone);
    }
    component.removeAllProperties("rrule");
  }
  calendar.removeAllSubcomponents("vtimezone");
  return calendar.toString() + "\r\n";
}
