// Two readers with no network: repeats in a calendar file, and a checklist in a note.
import assert from "node:assert/strict";
import { it } from "node:test";
import { occurrences } from "../server/connectors/direct/calendar-occurrences.ts";
import { zonedInstant } from "../server/connectors/direct/zoned-time.ts";
import { addTask, markTask, noteTasks } from "../server/pages/todo-note.ts";

const file = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", ...lines, "END:VCALENDAR", ""].join("\r\n");
const event = (...lines: string[]) => ["BEGIN:VEVENT", "UID:series", "DTSTAMP:20261201T000000Z", ...lines, "END:VEVENT"];
const range = [new Date("2026-12-20T00:00:00Z"), new Date("2027-01-10T00:00:00Z")] as const;
const times = (ics: string) => occurrences(ics, ...range).map(({ title, start }) => [title, start]);

it("works out repeats, a moved one, a skipped one and a cancelled one", () => {
  const ics = file(
    ...event("SUMMARY:Standup", "DTSTART;TZID=America/Sao_Paulo:20200106T090000", "DTEND;TZID=America/Sao_Paulo:20200106T091500", "RRULE:FREQ=WEEKLY", "EXDATE;TZID=America/Sao_Paulo:20261228T090000"),
    ...event("RECURRENCE-ID;TZID=America/Sao_Paulo:20261221T090000", "SUMMARY:Standup, later", "DTSTART;TZID=America/Sao_Paulo:20261221T150000", "DTEND;TZID=America/Sao_Paulo:20261221T151500"),
  );
  assert.deepEqual(times(ics), [["Standup, later", "2026-12-21T18:00:00.000Z"], ["Standup", "2027-01-04T12:00:00.000Z"]]);
  assert.deepEqual(times(file(...event("SUMMARY:Gone", "STATUS:CANCELLED", "DTSTART:20261222T090000Z"))), []);
});

it("keeps whole days as days, and a moved occurrence that arrives alone", () => {
  assert.deepEqual(times(file(...event("SUMMARY:Birthday", "DTSTART;VALUE=DATE:19900101", "DTEND;VALUE=DATE:19900102", "RRULE:FREQ=YEARLY"))), [["Birthday", "2027-01-01"]]);
  assert.deepEqual(times(file(...event("RECURRENCE-ID:20261221T090000Z", "SUMMARY:Moved", "DTSTART:20261223T090000Z"))), [["Moved", "2026-12-23T09:00:00.000Z"]]);
});

it("uses the zone a file defines, across the clock change", () => {
  const zone = ["BEGIN:VTIMEZONE", "TZID:Office", "BEGIN:STANDARD", "DTSTART:19701025T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
    "BEGIN:DAYLIGHT", "DTSTART:19700329T020000", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT", "END:VTIMEZONE"];
  assert.deepEqual(times(file(...zone, ...event("SUMMARY:Lunch", "DTSTART;TZID=Office:20260706T120000", "RRULE:FREQ=MONTHLY;BYMONTHDAY=6"))), [["Lunch", "2027-01-06T11:00:00.000Z"]]);
  assert.equal(zonedInstant("2026-07-06T12:00:00", "Europe/Sofia"), "2026-07-06T09:00:00.000Z");
  assert.equal(zonedInstant("2026-12-06T12:00:00", "Europe/Sofia"), "2026-12-06T10:00:00.000Z");
  assert.equal(zonedInstant("2026-12-06T12:00:00", "FLE Standard Time"), undefined);
});

it("stops on a rule that never ends", () => {
  const started = Date.now();
  assert.deepEqual(times(file(...event("SUMMARY:Tick", "DTSTART:20200101T000000Z", "RRULE:FREQ=SECONDLY"))), []);
  assert.ok(Date.now() - started < 5_000);
});

const note = "# To-Do\r\n\r\n- [ ] Call Ana 📅 2026-12-28\r\n* [x] **Pay** the [rent](https://bank.example)\r\n\r\n## Work\r\n1. [/] Write the report\r\n- [ ] Same\r\n- [ ] Same\r\n- [-] Dropped\r\n\r\n```\r\n- [ ] Only an example\r\n```\r\n";

it("reads the checklist in a note", () => {
  assert.deepEqual(noteTasks(note).map(({ title, status, due, group }) => [title, status, due, group]), [
    ["Call Ana", "todo", "2026-12-28", undefined], ["Pay the rent", "done", undefined, undefined], ["Write the report", "doing", undefined, "Work"],
    ["Same", "todo", undefined, "Work"], ["Same", "todo", undefined, "Work"]]);
  assert.equal(new Set(noteTasks(note).map(item => item.id)).size, 5);
});

it("changes one box and leaves every other character alone", () => {
  const [ana, , report, , second] = noteTasks(note);
  assert.equal(markTask(note, ana!.id, "done"), note.replace("- [ ] Call Ana", "- [x] Call Ana"));
  assert.equal(markTask(note, report!.id, "todo"), note.replace("1. [/]", "1. [ ]"));
  assert.equal(markTask(note, second!.id, "doing"), note.replace("- [ ] Same\r\n- [ ] Same", "- [ ] Same\r\n- [/] Same"));
  const moved = "A new line\r\n" + note;
  assert.equal(noteTasks(moved)[0]?.id, ana!.id, "a task keeps its ID when lines move");
  assert.equal(markTask(note, "0".repeat(24), "done"), undefined);
});

it("adds a task above the others", () => {
  assert.equal(addTask(note, " Buy\n milk "), note.replace("- [ ] Call Ana", "- [ ] Buy milk\r\n- [ ] Call Ana"));
  assert.equal(addTask("# To-Do\n", "First"), "# To-Do\n\n- [ ] First\n");
  assert.equal(addTask("", "First"), "- [ ] First\n");
});
