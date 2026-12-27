// What a change on the Calendar page does to the event's file. The app writes this file and the vault works it out again from
// the same click and the same original, so nothing else in it can be different.
import ICAL from "ical.js";
import type { EventChange, EventFields } from "../../../shared/page-changes.ts";
import { calendarEnd, isWholeDay } from "../../../shared/page-changes.ts";
import { type CalendarEdit, dropOccurrence, editCalendarResource, editCalendarSeries } from "./calendar-edit.ts";
import { schedulingAudience } from "./calendar-effect.ts";
import { type Occurrence, occurrences } from "./calendar-occurrences.ts";
import { startRepeating } from "./calendar-repeat.ts";

const moment = (value: string) => isWholeDay(value) ? value : new Date(value).toISOString().slice(0, 19) + "Z";
const DAY = 86_400_000;
const changed = () => new Error("This event changed. Look at it again.");

/** Start and end always go together, so moving one never moves the other behind the person's back. */
function edits({ event, only }: Extract<EventChange, { do: "edit" }>): CalendarEdit {
  const end = calendarEnd(event), times = only.includes("start") || only.includes("end");
  return {
    ...(only.includes("title") ? { title: event.title.trim() } : {}), ...(only.includes("place") ? { location: event.place ?? "" } : {}),
    ...(only.includes("notes") ? { description: event.notes ?? "" } : {}), ...(times ? { start: moment(event.start), ...(end ? { end: moment(end) } : {}) } : {}),
  };
}

/** Whether an event in a calendar file is what the person has on screen. */
export function sameEvent(found: Occurrence, event: EventFields): boolean {
  const at = (value?: string) => value && !isWholeDay(value) && value.endsWith("Z") ? Date.parse(value) : value;
  const plain = (value?: string) => (value ?? "").replace(/\s+/g, " ").trim();
  const same = (value: string | undefined, wanted: string | undefined) => plain(value) === plain(wanted);
  return same(found.title, event.title) && at(found.start) === at(event.start) && at(found.end) === at(calendarEnd(event)) &&
    same(found.place, event.place) && (event.notes === undefined || same(found.notes, event.notes));
}

const names = (list: readonly string[]) => list.map(name => name.toLowerCase()).sort().join("\n");

/** The file after the change, or nothing when the whole file goes. Refuses when it isn't the event the person had on screen. */
export function changedCalendar(before: string, change: Exclude<EventChange, { do: "create" }>, owner: string): string | undefined {
  const { ref, which, guests } = change;
  if (!("url" in ref)) throw changed();
  const components = new ICAL.Component(ICAL.parse(before)).getAllSubcomponents("vevent");
  const [uid, ...others] = new Set(components.map(item => item.getFirstPropertyValue("uid")));
  const audience = schedulingAudience(components, owner);
  if (others.length || typeof uid !== "string" || !uid || audience.role === "unknown" || audience.role === "attendee") throw changed();
  if (names(audience.recipients) !== names(guests?.who ?? [])) throw new Error("The guests of this event changed. Look at it again.");
  const repeats = components.length > 1 || components.some(item => ["rrule", "rdate", "recurrence-id"].some(name => item.hasProperty(name)));
  if (repeats !== !!ref.occurrence || repeats !== !!which) throw changed();
  if (change.do === "delete") return which === "one" && ref.occurrence ? dropOccurrence(before, uid, moment(ref.occurrence)) : undefined;
  const wanted = edits(change), repeat = change.only.includes("repeat") ? change.event.repeat : undefined;
  const edited = () => editCalendarResource(before, uid, ref.occurrence && moment(ref.occurrence), wanted);
  const after = which === "all" && ref.occurrence ? editCalendarSeries(before, uid, moment(ref.occurrence), wanted, repeat) : repeat ? startRepeating(edited(), change.event, repeat) : edited();
  const start = Date.parse(change.event.start);
  if (!occurrences(after, new Date(start - DAY), new Date(start + DAY)).some(found => sameEvent(found, change.event))) throw changed();
  return after;
}
