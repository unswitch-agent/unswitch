// Describes a time zone the way calendar files need it. An event that repeats has to name its zone, because in UTC it would
// move by an hour when the clocks change, and a server may only know a zone that the same file defines.
import ICAL from "ical.js";
import { zoneOffset } from "./zoned-time.ts";

const DAY = 86_400_000, MINUTE = 60_000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
/** Years looked at to find out how a zone changes its clocks. */
const YEARS = 12;

interface Change { at: number; from: number; to: number }
/** The clock changes of one year, to the minute. No zone changes its clocks twice in one week. */
function changes(year: number, zone: string): Change[] {
  const offset = (at: number) => zoneOffset(at, zone) ?? 0, found: Change[] = [], end = Date.UTC(year + 1, 0, 1);
  for (let week = Date.UTC(year, 0, 1), from = offset(week); week < end; week += 7 * DAY) {
    let before = week, after = Math.min(week + 7 * DAY, end);
    const to = offset(after);
    if (from !== to) {
      while (after - before > MINUTE) {
        const middle = before + Math.floor((after - before) / 2 / MINUTE) * MINUTE;
        if (offset(middle) === from) before = middle; else after = middle;
      }
      found.push({ at: after, from, to });
    }
    from = to;
  }
  return found;
}

const two = (value: number) => String(Math.floor(value)).padStart(2, "0");
const written = (offset: number) => `${offset < 0 ? "-" : "+"}${two(Math.abs(offset) / 3_600_000)}${two(Math.abs(offset) / MINUTE % 60)}`;
/** What the clock showed right before it changed. */
const clock = ({ at, from }: Change) => new Date(at + from);
const stamp = (date: Date) => date.toISOString().slice(0, 19).replace(/[-:]/g, "");

/** The rule the same change follows every year, such as the last Sunday of March. */
function yearly(same: readonly Change[]): string | undefined {
  const dates = same.map(clock), [first] = dates;
  if (!first || dates.some(date => date.getUTCMonth() !== first.getUTCMonth() || date.getUTCDay() !== first.getUTCDay() || stamp(date).slice(8) !== stamp(first).slice(8))) return;
  const day = `BYMONTH=${first.getUTCMonth() + 1};BYDAY=`, weekday = WEEKDAYS[first.getUTCDay()];
  if (dates.every(date => new Date(+date + 7 * DAY).getUTCMonth() !== date.getUTCMonth())) return `FREQ=YEARLY;${day}-1${weekday}`;
  const week = Math.ceil(first.getUTCDate() / 7);
  return dates.every(date => Math.ceil(date.getUTCDate() / 7) === week) ? `FREQ=YEARLY;${day}${week}${weekday}` : undefined;
}

/** `year`: when the events of the file begin. */
export function zoneDefinition(zone: string, year: number): ICAL.Component {
  const start = zoneOffset(Date.UTC(year - 1, 0, 1), zone);
  if (start === undefined) throw new Error("This time zone is not known here.");
  const years = Array.from({ length: YEARS }, (_, index) => changes(year - 1 + index, zone));
  const kinds = [0, 1].map(kind => years.flatMap(all => all[kind] ?? []));
  const rules = years.every(({ length }) => length === 2) ? kinds.map(yearly) : [];
  const part = ({ from, to, at }: Change, rule?: string) => [`BEGIN:${to > from ? "DAYLIGHT" : "STANDARD"}`, `DTSTART:${stamp(clock({ from, to, at }))}`,
    `TZOFFSETFROM:${written(from)}`, `TZOFFSETTO:${written(to)}`, ...(rule ? [`RRULE:${rule}`] : []), `END:${to > from ? "DAYLIGHT" : "STANDARD"}`];
  // A zone without a rule of its own gets every change by itself, as far as they are known.
  const parts = rules.every(rule => rule) && rules.length ? kinds.flatMap((same, kind) => same[0] ? part(same[0], rules[kind]) : []) : years.flat().flatMap(change => part(change));
  const always = part({ from: start, to: start, at: Date.UTC(1970, 0, 1) - start });
  return new ICAL.Component(ICAL.parse(["BEGIN:VTIMEZONE", `TZID:${zone}`, ...always, ...parts, "END:VTIMEZONE"].join("\r\n")));
}
