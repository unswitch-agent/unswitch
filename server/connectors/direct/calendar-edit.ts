import ICAL from "ical.js";
import { dayIn, type EventRepeat } from "../../../shared/repeat.ts";
import { endOfRule, ruleText } from "./calendar-repeat.ts";
import { zonedInstant } from "./zoned-time.ts";

export interface CalendarEdit {
  title?: string;
  location?: string;
  description?: string;
  start?: string;
  end?: string;
}

/** A clock time without a zone, or with one that the file names but doesn't define. Only its digits are known here. */
const zoneless = (time: ICAL.Time) => !time.isDate && time.zone === ICAL.Timezone.localTimezone;
const zoneName = (component: ICAL.Component) => component.getFirstProperty("dtstart")?.getParameter("tzid");

/** Update only the reviewed VEVENT. Preserve timezone definitions, alarms and unrelated overrides. */
export function editCalendarResource(ics: string, uid: string, occurrence: string | undefined, changes: CalendarEdit,
  listedStart?: string, stampFor?: (index: number) => ICAL.Time): string {
  const calendar = new ICAL.Component(ICAL.parse(ics));
  const items = calendar.getAllSubcomponents("vevent").filter(e => e.getFirstPropertyValue("uid") === uid);
  const component = items.find(e => !e.hasProperty("recurrence-id"));
  if (!component) throw new Error("The original event is unavailable.");
  const series = new ICAL.Event(component, { exceptions: items.filter(c => c.hasProperty("recurrence-id")), strictExceptions: true });
  let event = series;
  const instance = occurrence ?? (listedStart && series.isRecurring() ? listedStart : undefined);
  if (instance) {
    const [stamp, timezone] = instance.split(" (");
    if (!stamp) throw new Error("The selected occurrence has no start time.");
    if (timezone && timezone !== zoneName(component) + ")") throw new Error("The occurrence timezone changed. List the event again.");
    // Which of its clock times this moment is can't be told.
    if (stamp.endsWith("Z") && zoneless(series.startDate)) throw new Error("Change this event in its own calendar.");
    const original = ICAL.Time.fromString(stamp, timezone ? component.getFirstProperty("dtstart") : undefined).convertToZone(series.startDate.zone);
    const existing = items.find(c => c.hasProperty("recurrence-id") && new ICAL.Event(c).recurrenceId.compare(original) === 0);
    // Make an exception from the effective event at this time. An occurrence can
    // already inherit a moved start, alarm or attendee list from a range override.
    function copyOccurrence(at: ICAL.Time) {
      const detail = series.getOccurrenceDetails(at);
      const copy = new ICAL.Component(structuredClone(detail.item.component.toJSON()));
      for (const prop of ["rrule", "rdate", "exdate", "exrule", "recurrence-id"]) copy.removeAllProperties(prop);
      calendar.addSubcomponent(copy);
      const occurrence = new ICAL.Event(copy);
      occurrence.recurrenceId = at;
      occurrence.startDate = detail.startDate;
      occurrence.endDate = detail.endDate;
      // Setting a time drops the name of a zone that the file doesn't define.
      for (const [name, zone] of [["recurrence-id", zoneName(component!)], ["dtstart", zoneName(detail.item.component)], ["dtend", zoneName(detail.item.component)]] as const) {
        const property = copy.getFirstProperty(name), value = property?.getFirstValue();
        if (typeof zone === "string" && value instanceof ICAL.Time && zoneless(value)) property!.setParameter("tzid", zone);
      }
      return occurrence;
    }
    if (existing) {
      event = new ICAL.Event(existing);
      if (event.modifiesFuture()) {
        // Restore the old range at its next affected occurrence before changing this one.
        // Independent overrides between them keep their own values.
        const iter = series.iterator();
        let visited = 0;
        for (let next = iter.next(); next; next = iter.next()) {
          if (++visited > 20_000) throw new Error("This recurrence is too large to edit one occurrence safely.");
          if (next.compare(original) <= 0) continue;
          const effective = series.getOccurrenceDetails(next).item;
          if (effective.component === existing) {
            const continuation = copyOccurrence(next);
            continuation.component.getFirstProperty("recurrence-id")!.setParameter("range", "THISANDFUTURE");
            break;
          }
          if (effective.modifiesFuture()) break;
        }
        existing.getFirstProperty("recurrence-id")!.removeParameter("range");
      }
    } else {
      event = copyOccurrence(original);
    }
  }
  const duration = event.duration;
  let zone = event.startDate.zone;
  if ((changes.start || changes.end) && zoneless(event.startDate)) {
    // Every other one would have to move with the clock of a zone that isn't there.
    if (series.isRecurring()) throw new Error("Change the time of this event in its own calendar.");
    zone = ICAL.Timezone.utcTimezone;
    if (!changes.start) {
      const name = zoneName(event.component), start = typeof name === "string" && zonedInstant(event.startDate.toString(), name);
      if (!start) throw new Error("This event has no known time zone. Give both the start and the end.");
      event.startDate = ICAL.Time.fromString(start.slice(0, 19) + "Z", undefined);
    }
  }
  function time(text: string) {
    const valid = event.startDate.isDate ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
    if (!valid.test(text) || Number.isNaN(Date.parse(text))) throw new Error("Use YYYY-MM-DD for an all-day date or UTC YYYY-MM-DDTHH:mm:ssZ for a time.");
    return ICAL.Time.fromString(text, undefined).convertToZone(zone);
  }
  if (changes.start) {
    event.startDate = time(changes.start);
    event.duration = duration;
  }
  if (changes.end) event.endDate = time(changes.end);
  if ((changes.start || changes.end) && event.endDate.compare(event.startDate) <= 0) throw new Error("The end must follow the start.");
  const cleanLineBreaks = (value: string) => value.replace(/\r\n|\r/g, "\n");
  if (changes.title !== undefined) event.summary = cleanLineBreaks(changes.title);
  if (changes.location !== undefined) event.location = cleanLineBreaks(changes.location);
  if (changes.description !== undefined) event.description = cleanLineBreaks(changes.description);
  event.sequence = (event.sequence || 0) + 1;
  const stamp = stampFor?.(calendar.getAllSubcomponents("vevent").indexOf(event.component));
  event.component.updatePropertyWithValue("dtstamp", stamp ?? ICAL.Time.now().convertToZone(ICAL.Timezone.utcTimezone));
  return calendar.toString() + "\r\n";
}

const revised = (component: ICAL.Component) => {
  const event = new ICAL.Event(component);
  event.sequence = (event.sequence || 0) + 1;
  component.updatePropertyWithValue("dtstamp", ICAL.Time.now().convertToZone(ICAL.Timezone.utcTimezone));
};

function seriesOf(ics: string, uid: string, occurrence: string) {
  const calendar = new ICAL.Component(ICAL.parse(ics));
  const items = calendar.getAllSubcomponents("vevent").filter(item => item.getFirstPropertyValue("uid") === uid);
  const component = items.find(item => !item.hasProperty("recurrence-id"));
  const exceptions = items.filter(item => item.hasProperty("recurrence-id"));
  if (!component) throw new Error("The original event is unavailable.");
  const series = new ICAL.Event(component, { exceptions, strictExceptions: true });
  if (!series.isRecurring()) throw new Error("This event changed. Look at it again.");
  return { calendar, component, exceptions, series, original: ICAL.Time.fromString(occurrence, undefined).convertToZone(series.startDate.zone) };
}

/** How many events of a rule are gone through to find out whether some are still in it. */
const MAX_STEPS = 20_000;

/**
 * Gives a series another rule, or leaves only the event on `day`. What was deleted or changed by itself stays that way if
 * the new rule has an event at that time, and is forgotten otherwise.
 */
function changeRule({ calendar, component, exceptions, series }: ReturnType<typeof seriesOf>, repeat: EventRepeat | null, day: string) {
  if (component.getAllProperties("rrule").length !== 1 || component.hasProperty("rdate") || component.hasProperty("exrule") || exceptions.some(one => new ICAL.Event(one).modifiesFuture())) {
    throw new Error("Change how this event repeats in its own calendar.");
  }
  const { duration, startDate } = series, start = ICAL.Time.fromString(day + (startDate.isDate ? "" : startDate.toString().slice(10, 19)), undefined);
  if (!startDate.isDate) start.zone = startDate.zone;
  const end = start.clone();
  end.addDuration(duration);
  series.startDate = start;
  series.endDate = end;
  component.removeAllProperties("rrule");
  const due = new Set<number>();
  if (repeat) {
    const rule = ICAL.Recur.fromString(ruleText(repeat, day, endOfRule(repeat, start.isDate ? undefined : start.zone)));
    component.addPropertyWithValue("rrule", rule);
    const named = [...exceptions.map(one => new ICAL.Event(one).recurrenceId), ...component.getAllProperties("exdate").flatMap(property => property.getValues() as ICAL.Time[])];
    const last = Math.max(0, ...named.map(time => time.toUnixTime())), times = rule.iterator(start);
    for (let step = 0, time = times.next(); time && time.toUnixTime() <= last; step++, time = times.next()) {
      if (step > MAX_STEPS) throw new Error("Change how this event repeats in its own calendar.");
      due.add(time.toUnixTime());
    }
  }
  for (const one of exceptions) if (!due.has(new ICAL.Event(one).recurrenceId.toUnixTime())) calendar.removeSubcomponent(one);
  for (const property of component.getAllProperties("exdate")) {
    const kept = (property.getValues() as ICAL.Time[]).filter(time => due.has(time.toUnixTime()));
    if (kept.length) property.setValues(kept); else component.removeProperty(property);
  }
}

/**
 * Changes every event of a series. `occurrence` is the one the new times are for, and the others move by as much. The day
 * stays, because the rule names it, unless `repeat` is a new rule. What was changed by itself keeps what it was given then.
 */
export function editCalendarSeries(ics: string, uid: string, occurrence: string, changes: CalendarEdit, repeat?: EventRepeat | null): string {
  const found = seriesOf(ics, uid, occurrence), { calendar, component, exceptions, series, original } = found;
  const chosen = series.getOccurrenceDetails(original);
  let day = chosen.startDate.toString().slice(0, 10);
  for (const [name, value] of [["summary", changes.title], ["location", changes.location], ["description", changes.description]] as const) {
    if (value === undefined) continue;
    const was = component.getFirstPropertyValue(name) ?? "", now = value.replace(/\r\n|\r/g, "\n");
    for (const item of [component, ...exceptions]) if ((item.getFirstPropertyValue(name) ?? "") === was) item.updatePropertyWithValue(name, now);
  }
  if (changes.start) {
    const { zone } = series.startDate, { startDate: from, item } = chosen;
    if (zoneless(from) || item.component !== component || exceptions.some(one => new ICAL.Event(one).modifiesFuture())) throw new Error("Change the time of this series in its own calendar.");
    const rules = component.getAllProperties("rrule");
    const moment = (text: string) => ICAL.Time.fromString(text, undefined).convertToZone(zone);
    const to = moment(changes.start), sameDay = to.toString().slice(0, 10) === day;
    if (from.isDate !== to.isDate || repeat === undefined && (from.isDate || !sameDay)) throw new Error("Only one event of a series can move to another day.");
    day = to.toString().slice(0, 10);
    const seconds = (to.hour - from.hour) * 3600 + (to.minute - from.minute) * 60 + to.second - from.second;
    const moved = (time: ICAL.Time) => {
      const { zone: own } = time, there = time.convertToZone(zone);
      there.adjust(0, 0, 0, seconds);
      return there.convertToZone(own);
    };
    // The rule itself can hold times, and there it says more than the first event does.
    if (seconds && rules.some(rule => { const recur = rule.getFirstValue(); return !(recur instanceof ICAL.Recur) || /HOURLY|MINUTELY|SECONDLY/.test(recur.freq) || ["BYHOUR", "BYMINUTE", "BYSECOND"].some(part => part in recur.parts); })) throw new Error("Change the time of this series in its own calendar.");
    const was = series.duration.toSeconds(), length = changes.end ? moment(changes.end).subtractDateTz(to) : series.duration;
    if (length.toSeconds() <= 0) throw new Error("The end must follow the start.");
    const start = moved(series.startDate);
    for (const item of exceptions) {
      const own = new ICAL.Event(item), due = own.recurrenceId, follows = own.startDate.compare(due) === 0, sameLength = own.duration.toSeconds() === was, ownLength = own.duration;
      const next = follows ? moved(own.startDate) : own.startDate;
      own.recurrenceId = moved(due);
      own.startDate = next;
      const end = next.clone();
      end.addDuration(sameLength ? length : ownLength);
      own.endDate = end;
    }
    for (const property of ["exdate", "rdate"].flatMap(name => component.getAllProperties(name))) {
      const times = property.getValues();
      if (times.some(time => !(time instanceof ICAL.Time))) throw new Error("Change the time of this series in its own calendar.");
      property.setValues(times.map(time => time instanceof ICAL.Time && !time.isDate ? moved(time) : time));
    }
    for (const rule of rules) {
      const recur = rule.getFirstValue();
      // The last event is due no later than this, so it moves along.
      if (recur instanceof ICAL.Recur && recur.until && !recur.until.isDate) { recur.until = moved(recur.until); rule.setValue(recur); }
    }
    const end = start.clone();
    end.addDuration(length);
    series.startDate = start;
    series.endDate = end;
  }
  if (repeat !== undefined) {
    if (chosen.item.component !== component) throw new Error("This event changed. Look at it again.");
    // The days in the click are the person's own. The series can be on another clock, where it is a day earlier or later.
    if (repeat?.zone && dayIn(repeat.zone, changes.start ?? new Date(chosen.startDate.toUnixTime() * 1000).toISOString()) !== day) throw new Error("Change how this event repeats in its own calendar.");
    changeRule(found, repeat, repeat ? repeat.first ?? day : day);
  }
  [component, ...exceptions].forEach(revised);
  return calendar.toString() + "\r\n";
}

/** Takes one event out of its series. The others stay as they are. */
export function dropOccurrence(ics: string, uid: string, occurrence: string): string {
  const { calendar, component, exceptions, original } = seriesOf(ics, uid, occurrence);
  const own = exceptions.find(item => new ICAL.Event(item).recurrenceId.compare(original) === 0);
  if (own) {
    // This one also says how the later ones are, so leaving it out would change those.
    if (new ICAL.Event(own).modifiesFuture()) throw new Error("Delete this event in its own calendar.");
    calendar.removeSubcomponent(own);
  }
  const out = new ICAL.Property("exdate"), zone = component.getFirstProperty("dtstart")?.getParameter("tzid");
  if (original.isDate) out.resetType("date");
  else if (typeof zone === "string") out.setParameter("tzid", zone);
  out.setValue(original);
  component.addProperty(out);
  revised(component);
  return calendar.toString() + "\r\n";
}
