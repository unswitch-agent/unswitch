// Works out when the events in one calendar file take place, repeats and moved occurrences included.
import ICAL from "ical.js";
import type { EventTimes } from "../../../shared/event-time.ts";
import { zonedInstant } from "./zoned-time.ts";

export interface Occurrence {
  uid: string;
  title: string;
  /** An instant ending in Z, a day such as 2026-12-24, or a time without a zone when the event has none. */
  start: string;
  /** Exclusive for a day, as calendar files have it. */
  end?: string;
  place?: string;
  notes?: string;
  repeats?: true;
  /** When this one was due by the rule of its series, which is its name there. Nothing when the file doesn't define its time zone. */
  occurrence?: string;
  /** It was changed by itself, so it no longer follows its series. */
  alone?: true;
}

/** A rule can repeat every second for ever. A daily one since 1990 needs about 13,000 steps. */
const MAX_STEPS = 20_000;
const pad = (value: number) => String(value).padStart(2, "0");

/** A time from a calendar file, the way an occurrence has it. */
export function written(time: ICAL.Time, tzid: unknown): string {
  const day = `${String(time.year).padStart(4, "0")}-${pad(time.month)}-${pad(time.day)}`;
  if (time.isDate) return day;
  const { zone } = time;
  if (zone && zone !== ICAL.Timezone.localTimezone) return new Date(time.toUnixTime() * 1000).toISOString();
  const local = `${day}T${pad(time.hour)}:${pad(time.minute)}:${pad(time.second)}`;
  // Some servers name a zone without defining it.
  return (typeof tzid === "string" && zonedInstant(local, tzid)) || local;
}

/** When one event of a file is. The end is there even if the file only has a length. */
export function eventTimes(component: ICAL.Component): EventTimes {
  const { startDate, endDate } = new ICAL.Event(component);
  if (!(startDate instanceof ICAL.Time)) return { start: "" };
  const zone = component.getFirstProperty("dtstart")?.getParameter("tzid"), endZone = component.getFirstProperty("dtend")?.getParameter("tzid") ?? zone;
  return { start: written(startDate, zone), end: written(endDate, endZone), ...(typeof zone === "string" ? { zone } : {}) };
}

const instant = (value: string) => Date.parse(value.length === 10 ? value + "T00:00:00Z" : value.endsWith("Z") ? value : value + "Z");

export function occurrences(ics: string, from: Date, to: Date): Occurrence[] {
  const components = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
  const found: Occurrence[] = [];
  // A day, or a time without a zone, can fall on either side of midnight here. Keep a day extra at both ends.
  const first = from.getTime() - 86_400_000, last = to.getTime() + 86_400_000;
  const add = (event: ICAL.Event, startDate: ICAL.Time, endDate: ICAL.Time | null, series: Pick<Occurrence, "repeats" | "occurrence" | "alone">) => {
    if (String(event.component.getFirstPropertyValue("status") ?? "").toUpperCase() === "CANCELLED") return;
    const start = written(startDate, event.component.getFirstProperty("dtstart")?.getParameter("tzid"));
    const end = endDate ? written(endDate, (event.component.getFirstProperty("dtend") ?? event.component.getFirstProperty("dtstart"))?.getParameter("tzid")) : undefined;
    if (instant(start) >= last || instant(end ?? start) < first) return;
    found.push({ uid: event.uid ?? "", title: event.summary ?? "", start, ...(end && end !== start ? { end } : {}), ...(event.location ? { place: event.location } : {}),
      ...(event.description ? { notes: event.description } : {}), ...series });
  };
  const masters = new Set(components.filter(item => !item.hasProperty("recurrence-id")).map(item => String(item.getFirstPropertyValue("uid"))));
  for (const component of components) {
    const moved = component.hasProperty("recurrence-id");
    // A moved occurrence is found through its series, unless the server sent it alone.
    if (moved && masters.has(String(component.getFirstPropertyValue("uid")))) continue;
    if (!component.hasProperty("dtstart")) continue;
    const event = new ICAL.Event(component);
    if (moved || !event.isRecurring()) {
      add(event, event.startDate, event.endDate, moved ? { repeats: true } : {});
      continue;
    }
    // One that was due after these days can have been moved into them. The rule is followed that far, for those alone.
    const early = new Set<ICAL.Event>();
    let until = last;
    for (const one of Object.values(event.exceptions)) {
      const at = (name: string, time: ICAL.Time) => instant(written(time, one.component.getFirstProperty(name)?.getParameter("tzid")));
      const due = at("recurrence-id", one.recurrenceId);
      if (one.uid !== event.uid || one.modifiesFuture() || due < last || at("dtstart", one.startDate) >= last) continue;
      early.add(one);
      until = Math.max(until, due + 1);
    }
    const series = event.iterator();
    for (let step = 0, next = series.next(); next && step < MAX_STEPS; step++, next = series.next()) {
      const due = written(next, component.getFirstProperty("dtstart")?.getParameter("tzid"));
      if (instant(due) >= until) break;
      const { item, startDate, endDate } = event.getOccurrenceDetails(next);
      if (instant(due) >= last && !early.has(item)) continue;
      add(item, startDate, endDate, { repeats: true, ...(next.isDate || next.zone && next.zone !== ICAL.Timezone.localTimezone ? { occurrence: due } : {}), ...(item.component === component ? {} : { alone: true }) });
    }
  }
  return found;
}
