// The rest of one event in a calendar file: its notes, who takes part, how it repeats and where to join.
import ICAL from "ical.js";
import type { EventDetails, Person } from "../../../shared/pages.ts";
import { seenRepeat } from "./calendar-repeat.ts";

/** An event as its account tells it, before it is made ready for the page. */
export interface Told extends Pick<EventDetails, "notes" | "cut" | "url" | "others" | "repeat"> { join?: string; people?: Person[]; organizer?: Person }

const ANSWERS: Partial<Record<string, Person["answer"]>> = { ACCEPTED: "yes", DECLINED: "no", TENTATIVE: "maybe", "NEEDS-ACTION": "none", DELEGATED: "none" };
const words = (value: unknown) => typeof value === "string" ? value : undefined;

function person(property: ICAL.Property, owner: string): Person {
  const address = String(property.getFirstValue()).replace(/^mailto:/i, ""), name = words(property.getParameter("cn"));
  const answer = property.name === "attendee" ? ANSWERS[String(property.getParameter("partstat") ?? "NEEDS-ACTION").toUpperCase()] ?? "none" : undefined;
  return { ...(name ? { name } : {}), ...(address.includes("@") ? { address } : {}), ...(answer ? { answer } : {}), ...(address.toLowerCase() === owner.toLowerCase() ? { you: true } : {}) };
}
/** Rooms and projectors are invited too. */
const isPerson = (property: ICAL.Property) => !["ROOM", "RESOURCE"].includes(String(property.getParameter("cutype") ?? "").toUpperCase());

/** `occurrence`: which one of a series, by the time it was due. */
export function fileDetails(ics: string, occurrence: string | undefined, owner: string): Told {
  const components = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
  const master = components.find(item => !item.hasProperty("recurrence-id")), first = master ?? components[0];
  if (!first) throw new Error("This event changed. Look at it again.");
  const series = new ICAL.Event(first), { startDate } = series, whole = startDate.isDate;
  const local = (time: ICAL.Time) => time.convertToZone(startDate.zone).toString().slice(0, 19);
  const due = occurrence === undefined ? undefined : ICAL.Time.fromString(whole ? occurrence : occurrence.slice(0, 19) + "Z", undefined).convertToZone(startDate.zone);
  const { item, startDate: start } = due && series.isRecurring() ? series.getOccurrenceDetails(due) : { item: series, startDate };
  const { component, description } = item, organizer = component.getFirstProperty("organizer");
  const rules = first.getAllProperties("rrule").flatMap(rule => { const recur = rule.getFirstValue(); return recur instanceof ICAL.Recur ? [recur] : []; });
  const url = words(component.getFirstPropertyValue("url")), join = ["conference", "x-google-conference", "x-microsoft-skypeteamsmeetingurl"].map(name => words(component.getFirstPropertyValue(name))).find(value => value);
  return {
    ...(description ? { notes: description } : {}), ...(url ? { url } : {}), ...(join ? { join } : {}),
    people: component.getAllProperties("attendee").filter(isPerson).map((property: ICAL.Property) => person(property, owner)), ...(organizer ? { organizer: person(organizer, owner) } : {}),
    ...(series.isRecurring() ? { repeat: { ...seenRepeat(rules, local(startDate), local, first.hasProperty("rdate") || first.hasProperty("exrule")), day: local(start).slice(0, 10) } } : {}),
  };
}
