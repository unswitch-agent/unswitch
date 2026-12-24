import ICAL from "ical.js";

export interface CalendarEdit {
  title?: string;
  location?: string;
  description?: string;
  start?: string;
  end?: string;
}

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
    if (timezone && timezone !== series.startDate.zone.tzid + ")") throw new Error("The occurrence timezone changed. List the event again.");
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
  function time(text: string) {
    const valid = event.startDate.isDate ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
    if (!valid.test(text) || Number.isNaN(Date.parse(text))) throw new Error("Use YYYY-MM-DD for an all-day date or UTC YYYY-MM-DDTHH:mm:ssZ for a time.");
    return ICAL.Time.fromString(text, undefined).convertToZone(event.startDate.zone);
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

/** The ID of the event in a file that holds a single one. */
export function soleEventId(ics: string): string {
  const [event, ...others] = new ICAL.Component(ICAL.parse(ics)).getAllSubcomponents("vevent");
  const uid = event?.getFirstPropertyValue("uid");
  if (others.length || typeof uid !== "string" || !uid) throw new Error("This event changed. Look at it again.");
  return uid;
}
