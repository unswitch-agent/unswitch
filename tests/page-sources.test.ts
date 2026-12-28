// With no network: repeats in a calendar file, a checklist in a note, and how often an account is looked at again.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { occurrences } from "../server/connectors/direct/calendar-occurrences.ts";
import { zonedInstant } from "../server/connectors/direct/zoned-time.ts";
import { lookEvery, Pace } from "../server/pages/pace.ts";
import { addTask, editTask, looseLines, markTask, noteTasks, readAsTasks, readRemovedTask, removeTask, restoreTask, tasksVersion } from "../server/pages/todo-note.ts";
import { linkedMail, mailLink } from "../shared/mail-link.ts";
import { isFreeToRead, SEEN_ON } from "../shared/pages.ts";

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

it("prepares each time zone once, however many times it is asked about", t => {
  const { DateTimeFormat } = Intl;
  const made = t.mock.method(Intl, "DateTimeFormat", function (...options: ConstructorParameters<typeof DateTimeFormat>) { return new DateTimeFormat(...options); });
  for (let day = 1; day <= 28; day++) {
    const date = `2026-02-${String(day).padStart(2, "0")}T12:00:00`;
    assert.equal(zonedInstant(date, "Asia/Kathmandu"), date.replace("12:00", "06:15") + ".000Z");
    assert.equal(zonedInstant(date, "Nepal Standard Time"), undefined);
  }
  assert.equal(made.mock.callCount(), 2, "one for each name, known or not");
  // A file can name any number of zones, so only so many are kept.
  for (let index = 0; index < 300; index++) assert.equal(zonedInstant("2026-02-01T12:00:00", `Fixture/Zone${index}`), undefined);
  assert.equal(zonedInstant("2026-02-01T12:00:00", "Asia/Kathmandu"), "2026-02-01T06:15:00.000Z");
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

it("puts a deleted task back exactly where it was, and nearby when the note changed", () => {
  const note = "# To-Do\r\n\r\n- [ ] Call Ana 📅 2026-12-28\r\n  her new number\r\n\r\n## Home\r\n\r\n- [x] Paint\r\n- [ ] Lamp\r\n";
  for (const { id, title } of noteTasks(note)) {
    const gone = removeTask(note, id)!;
    assert.ok(!noteTasks(gone.content).some(item => item.id === id));
    assert.equal(restoreTask(gone.content, readRemovedTask(structuredClone(gone.removed))!, tasksVersion(gone.content)), note, title);
  }
  const paint = noteTasks(note)[1]!;
  const { content, removed } = removeTask(note, paint.id)!, version = tasksVersion(content);
  assert.match(restoreTask(content.replace("  her new number\r\n", ""), removed, version), /## Home\r\n\r\n- \[x\] Paint\r\n- \[ \] Lamp/, "it never passes the task that was under it");
  assert.equal(restoreTask("Something else\n", removed, version), "Something else\n- [x] Paint\r\n", "nothing around it is left");
  assert.equal(restoreTask("", { line: "- [ ] Only", below: 4 }, version), "- [ ] Only\n");
  for (const bad of [{ line: "rm -rf", below: 1 }, { line: "- [ ] a\n- [ ] b", below: 1 }, { line: "- [ ] a", below: -1 }, { line: "- [ ] a", below: 1, last: "../x" }, null]) assert.equal(readRemovedTask(bad), undefined);
});

it("adds a task above the others", () => {
  assert.equal(addTask(note, { title: " Buy\n milk " }), note.replace("- [ ] Call Ana", "- [ ] Buy milk\r\n- [ ] Call Ana"));
  assert.equal(addTask("# To-Do\n", { title: "First" }), "# To-Do\n\n- [ ] First\n");
  assert.equal(addTask("", { title: "First" }), "- [ ] First\n");
});

it("keeps the link to the email a task came from, through every change", () => {
  const mail = "<msg_fixture_0001+a(b)@example.test>";
  const added = addTask(note, { title: "Pay Ana", due: "2026-12-29", mail });
  const line = "- [ ] Pay Ana [✉](message://%3Cmsg_fixture_0001%2Ba%28b%29%40example.test%3E) 📅 2026-12-29";
  assert.ok(added.includes(line), added);
  const [task] = noteTasks(added);
  assert.deepEqual([task?.title, task?.due, task?.mail], ["Pay Ana", "2026-12-29", mail]);
  assert.ok(markTask(added, task!.id, "done")?.includes(line.replace("[ ]", "[x]")));
  const later = editTask(added, task!.id, { title: "Pay Ana back", due: "2027-01-02" })!;
  const [changed] = noteTasks(later.content);
  assert.deepEqual([changed?.id, changed?.title, changed?.due, changed?.mail], [later.id, "Pay Ana back", "2027-01-02", mail]);
  assert.equal(noteTasks(editTask(added, task!.id, { due: null })!.content)[0]?.mail, mail);
  // Other links stay words, and a broken one is no email.
  assert.deepEqual(noteTasks("- [ ] See [x](https://example.com) [✉](message://%3Cbroken)\n").map(item => [item.title, item.mail]), [["See x", undefined]]);
});

it("keeps the ID of a task that gets another day, and never mixes up two with the same words", () => {
  const id = (content: string, index = 0) => noteTasks(content)[index]?.id;
  const plain = "- [ ] Call Ana\n", dated = editTask(plain, id(plain)!, { due: "2026-12-31" })!;
  assert.deepEqual([dated.content, dated.id], ["- [ ] Call Ana 📅 2026-12-31\n", id(plain)]);
  assert.equal(editTask(dated.content, dated.id, { due: null })!.content, plain);
  const twice = "- [ ] Water the plants 📅 2026-12-28\n- [ ] Water the plants 📅 2026-12-31\n", [first, second] = noteTasks(twice);
  assert.notEqual(first?.id, second?.id);
  const later = editTask(twice, second!.id, { due: "2027-01-02" })!;
  assert.equal(later.content, twice.replace("2026-12-31", "2027-01-02"));
  assert.equal(noteTasks(later.content)[0]?.id, first?.id, "the other one keeps its ID");
  assert.equal(editTask(later.content, second!.id, { due: null }), undefined, "an old page can't change the wrong one");
});

it("reads what the task-management skill teaches", () => {
  const skill = readFileSync(new URL("../skills/task-management/SKILL.md", import.meta.url), "utf8");
  const [list = "", link = ""] = [...skill.matchAll(/```markdown\n([\s\S]*?)```/g)].map(([, example]) => example);
  assert.deepEqual(noteTasks(list).map(({ title, status, due, group }) => [title, status, due, group]), [
    ["Send Ana the signed contract", "todo", "2026-12-29", undefined], ["Draft the budget for the first quarter", "doing", undefined, undefined], ["Book the train", "done", undefined, undefined],
    ["Rui: the final slides, asked 2026-12-21", "todo", "2026-12-30", "Waiting for"], ["Learn to sail", "todo", undefined, "Someday"]]);
  assert.deepEqual(noteTasks(link).map(({ title, due, mail }) => [title, due, mail]), [["Reply to Ana about the venue", "2026-12-29", "<abc123@mail.example.com>"]]);
});

it("still reads the dates the skill taught before, and counts what it can't read", () => {
  const old = "## Active\n- [ ] **Review** — for Ana, due 2026-12-24\n- Call the bank\n  - his number\n1. Pay rent\n```\n- code\n```\n";
  const [task] = noteTasks(old);
  assert.deepEqual([task?.title, task?.due], ["Review — for Ana", "2026-12-24"]);
  assert.match(editTask(old, task!.id, { due: "2026-12-31" })!.content, /for Ana, due 2026-12-31\n/, "the note keeps its own way to write a date");
  assert.equal(looseLines(old), 2);
  assert.match(readAsTasks(old), /reads this note: 1 task, 1 with a due date, and 2 list lines it leaves out/);
  assert.match(readAsTasks("- [ ] One\n- [x] Two\n"), /: 2 tasks, 0 with a due date\. /);
});

it("shows a task the way its words look in the note", () => {
  const seen = (text: string) => { const [task] = noteTasks(`- [ ] ${text}\n`); return [task?.title, task?.runs]; };
  assert.deepEqual(seen("**[Shop] Order** the chairs *(before `noon`)* 📅 2026-12-28"), ["[Shop] Order the chairs (before noon)",
    [{ text: "[Shop] Order", bold: true }, { text: " the chairs " }, { text: "(before ", italic: true }, { text: "noon", italic: true, code: true }, { text: ")", italic: true }]]);
  assert.deepEqual(seen("<u>Call</u> <span style=\"background-color: #eee; color: #C00\">Ana</span> <font color=\"green\">**now**</font> ==or later== ~~today~~"), ["Call Ana now or later today",
    [{ text: "Call", underline: true }, { text: " " }, { text: "Ana", color: "#C00" }, { text: " " }, { text: "now", color: "green", bold: true }, { text: " " }, { text: "or later", mark: true }, { text: " " }, { text: "today", strike: true }]]);
  assert.deepEqual(seen("*Pay* the rent **due: 2026-12-28** ✅ 2026-12-27"), ["Pay the rent", [{ text: "Pay", italic: true }, { text: " the rent" }]]);
  // What only looks like a mark is part of the words.
  for (const words of ["1. Buy 2 * 3 boxes", "# 4", "> 5 people", "[Shop] order", "snake_case_name", "Write to <Ana>", "a == b == c", "---x", "[^1]: note"]) assert.deepEqual(seen(words), [words, undefined], words);
  assert.deepEqual(seen("Fish &amp; chips \\*fresh\\* from [the *new* place](https://example.com) ![map](map.png)"), ["Fish & chips *fresh* from the new place map", [{ text: "Fish & chips *fresh* from the " }, { text: "new", italic: true }, { text: " place map" }]]);
  // Only a color is taken from a style, and nothing that could load or hide something.
  for (const style of ["color: url(https://example.com/x)", "color: var(--x)", "background: red", "color: red}*{display:none"]) assert.equal(seen(`<span style="${style}">Call</span>`)[1], undefined, style);
  assert.deepEqual(seen(`**${"long ".repeat(100).trim()}**`), ["long ".repeat(60).trim(), [{ text: "long ".repeat(60).trim(), bold: true }]]);
});

it("keeps the look, the links and the email of a task that gets other words", () => {
  const to = (line: string, title: string, due?: string | null) => { const note = `- [ ] ${line}\n`; return editTask(note, noteTasks(note)[0]!.id, { title, ...(due === undefined ? {} : { due }) })!.content; };
  const line = "**[Shop] Order** [chairs](https://example.com) *(two)* [✉](message://%3Ca@example.test%3E) 📅 2026-12-28";
  assert.equal(to(line, "[Shop] Order chairs (three)"), `- [ ] ${line.replace("two", "three")}\n`);
  assert.equal(to(line, "[Shop] Order red chairs (two)", null), `- [ ] ${line.replace("Order** ", "Order** red ").replace(" 📅 2026-12-28", "")}\n`);
  assert.equal(to("Order chairs, due 2026-12-28", "Order chairs today"), "- [ ] Order chairs today, due 2026-12-28\n");
  // Words across several looks, or with marks of their own, are written as they were typed.
  assert.equal(to(line, "Buy a sofa"), "- [ ] Buy a sofa [✉](message://%3Ca@example.test%3E) 📅 2026-12-28\n");
  assert.equal(to("**Order** chairs", "Order *red* chairs"), "- [ ] Order *red* chairs\n");
  assert.equal(to("Order chairs 📅 2026-12-28", "Order chairs due 2026-12-30"), "- [ ] Order chairs due 2026-12-30 📅 2026-12-28\n", "a day in the new words counts first");
});

it("reads the link to an email only when it names one", () => {
  assert.equal(linkedMail(`From: Ana\n${mailLink("<a@example.test>")}\nmore`), "<a@example.test>");
  assert.equal(linkedMail("message:%3Ca@example.test%3E"), "<a@example.test>", "as Mail writes it");
  for (const text of [undefined, "", "message://a@example.test", "message://%3Ca%20b%3E", "message://%3C%ZZ%3E", "https://example.com/%3Ca@example.test%3E"]) assert.equal(linkedMail(text), undefined, text);
});

const MINUTE = 60_000, start = Date.parse("2026-12-24T08:00:00Z");
/** Minutes at which a window that asks once a minute gets a look. */
const looks = (every: number, minutes: number, works: (minute: number) => boolean = () => true) => {
  const pace = new Pace(), at: number[] = [];
  for (let minute = 0; minute < minutes; minute++) {
    // A window is a little early or late each time.
    const now = start + minute * MINUTE + (minute % 3 - 1) * 900;
    if (!pace.due("one", every, now, at.length ? start : undefined)) continue;
    at.push(minute);
    pace.began("one", now);
    pace.ended("one", works(minute));
  }
  return at;
};

it("looks each minute where that is free, and seldom where it counts against a limit", () => {
  assert.deepEqual(SEEN_ON.map(seen => [seen, lookEvery(seen, isFreeToRead("imap-mail")), lookEvery(seen, isFreeToRead("mac-calendar"))]), [["page", MINUTE, MINUTE], ["start", MINUTE, MINUTE], ["elsewhere", MINUTE, MINUTE]]);
  for (const app of ["gmail", "outlook", "google-calendar"] as const) assert.deepEqual(SEEN_ON.map(seen => lookEvery(seen, isFreeToRead(app))), [5 * MINUTE, 15 * MINUTE, Infinity], app);
  assert.equal(looks(lookEvery("page", true), 60).length, 60);
  assert.deepEqual(looks(lookEvery("page", false), 21), [0, 5, 10, 15, 20]);
  assert.deepEqual(looks(lookEvery("start", false), 46), [0, 15, 30, 45]);
  assert.deepEqual(looks(lookEvery("elsewhere", false), 60), []);
});

it("asks one that keeps failing less and less often, and as before once it works", () => {
  assert.deepEqual(looks(MINUTE, 80, () => false), [0, 1, 3, 7, 15, 30, 45, 60, 75]);
  assert.deepEqual(looks(MINUTE, 22, minute => minute >= 15), [0, 1, 3, 7, 15, 16, 17, 18, 19, 20, 21]);
  assert.deepEqual(looks(5 * MINUTE, 60, () => false), [0, 5, 10, 15, 23, 38, 53], "never sooner than one that works");
  const pace = new Pace();
  pace.began("one", start);
  pace.ended("one", true);
  assert.equal(pace.due("one", MINUTE, start + 30_000, start), false);
  assert.equal(pace.due("one", MINUTE, start - MINUTE, start), true, "a clock that was set back keeps nothing waiting");
  assert.equal(pace.due("one", MINUTE, start + 1_000), true, "something changed since it was read");
});
