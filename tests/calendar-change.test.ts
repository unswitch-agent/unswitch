// What a change on the Calendar page does to an event that repeats or has guests. The vault runs the same code, so these
// checks are also about what it lets through.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PageChanges } from "../server/broker/page-changes.ts";
import { changedCalendar } from "../server/connectors/direct/calendar-change.ts";
import { occurrences } from "../server/connectors/direct/calendar-occurrences.ts";
import { type EventChange, readEventChange } from "../shared/page-changes.ts";
import type { PageAccount } from "../shared/pages.ts";

const account: PageAccount = { app: "caldav-calendar", accountId: "one", connectedAt: 1 };
const url = "https://calendar.example.test/main/weekly.ics", owner = "me@example.test";
const zone = ["BEGIN:VTIMEZONE", "TZID:Europe/Lisbon", "BEGIN:STANDARD", "DTSTART:19701025T020000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0000", "TZNAME:WET", "END:STANDARD",
  "BEGIN:DAYLIGHT", "DTSTART:19700329T010000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "TZOFFSETFROM:+0000", "TZOFFSETTO:+0100", "TZNAME:WEST", "END:DAYLIGHT", "END:VTIMEZONE"];
const vevent = (...lines: string[]) => ["BEGIN:VEVENT", "UID:weekly", "DTSTAMP:20261001T090000Z", ...lines, "END:VEVENT"];
const file = (...events: string[][]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", ...zone, ...events.flat(), "END:VCALENDAR", ""].join("\r\n");
/** Mondays at ten in Lisbon, from 12 October to 9 November 2026. The clocks change on 25 October. */
const master = vevent("SUMMARY:Standup", "LOCATION:Room 1", "DTSTART;TZID=Europe/Lisbon:20261012T100000", "DTEND;TZID=Europe/Lisbon:20261012T103000", "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261109T100000Z",
  "EXDATE;TZID=Europe/Lisbon:20261019T100000", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", "END:VALARM");
/** The one on 2 November was moved to the afternoon and has a name of its own. */
const moved = vevent("SUMMARY:Standup with Ana", "LOCATION:Room 1", "RECURRENCE-ID;TZID=Europe/Lisbon:20261102T100000", "DTSTART;TZID=Europe/Lisbon:20261102T150000", "DTEND;TZID=Europe/Lisbon:20261102T160000");
const weekly = file(master, moved);

const seen = (ics: string) => occurrences(ics, new Date("2026-10-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z")).map(({ title, start, end, place }) => [title, start.slice(5, 16), end?.slice(11, 16), place]);
const before = [["Standup", "10-12T09:00", "09:30", "Room 1"], ["Standup", "10-26T10:00", "10:30", "Room 1"], ["Standup with Ana", "11-02T15:00", "16:00", "Room 1"], ["Standup", "11-09T10:00", "10:30", "Room 1"]];
const ref = { url, version: `"1"`, occurrence: "2026-10-26T10:00:00.000Z" };
const shown = { title: "Standup", start: "2026-10-26T10:00:00.000Z", end: "2026-10-26T10:30:00.000Z", place: "Room 1" };
type Edit = Extract<EventChange, { do: "edit" }>;
const edit = (event: Partial<Edit["event"]>, only: Edit["only"], more: Partial<Edit> = {}): Edit => ({ account, do: "edit", ref, event: { ...shown, ...event }, only, which: "one", ...more });
const made = (change: Exclude<EventChange, { do: "create" }>, ics = weekly) => changedCalendar(ics, change, owner) ?? "";

describe("an event that repeats", () => {
  it("is found with the name each one has in its series", () => {
    assert.deepEqual(seen(weekly), before);
    assert.deepEqual(occurrences(weekly, new Date("2026-10-20T00:00:00Z"), new Date("2026-11-05T00:00:00Z")).map(({ occurrence, alone }) => [occurrence, alone]),
      [["2026-10-26T10:00:00.000Z", undefined], ["2026-11-02T10:00:00.000Z", true]]);
  });

  it("changes only the one on screen", () => {
    const after = made(edit({ title: "Planning", start: "2026-10-27T14:00:00.000Z", end: "2026-10-27T15:00:00.000Z" }, ["title", "start", "end"]));
    assert.deepEqual(seen(after), [before[0], ["Planning", "10-27T14:00", "15:00", "Room 1"], before[2], before[3]]);
    assert.equal(after.match(/TRIGGER:-PT10M/g)?.length, 2, "the reminder comes along");
  });

  it("moves one to an earlier day, also by several days", () => {
    const after = made(edit({ start: "2026-10-23T09:00:00.000Z", end: "2026-10-23T09:30:00.000Z" }, ["start", "end"]));
    const early = ["Standup", "10-23T09:00", "09:30", "Room 1"];
    assert.deepEqual(seen(after), [before[0], early, before[2], before[3]]);
    // These days end before the one it was due on.
    assert.deepEqual(occurrences(after, new Date("2026-10-21T00:00:00Z"), new Date("2026-10-24T00:00:00Z")).map(({ start, occurrence, alone, repeats }) => ({ start, occurrence, alone, repeats })),
      [{ start: "2026-10-23T09:00:00.000Z", occurrence: ref.occurrence, alone: true, repeats: true }]);
  });

  it("brings nothing forward that the series no longer has", () => {
    const window = (ics: string) => occurrences(ics, new Date("2026-10-14T06:00:00Z"), new Date("2026-10-14T20:00:00Z")).map(({ start }) => start);
    const early = (id: string) => vevent("SUMMARY:Early", `RECURRENCE-ID${id}:20261102T100000`, "DTSTART;TZID=Europe/Lisbon:20261014T100000", "DTEND;TZID=Europe/Lisbon:20261014T103000");
    const lisbon = ";TZID=Europe/Lisbon";
    assert.deepEqual(window(file(master, early(lisbon))), ["2026-10-14T09:00:00.000Z"]);
    assert.deepEqual(window(file(master.map(line => line.replace("20261019T100000", "20261102T100000")), early(lisbon))), [], "it was deleted");
    assert.deepEqual(window(file(master.map(line => line.replace("UNTIL=20261109", "UNTIL=20261026")), early(lisbon))), [], "the series ends before it");
    assert.deepEqual(seen(file(master, early(";RANGE=THISANDFUTURE" + lisbon))).map(([, start]) => start), ["10-12T09:00", "10-26T10:00", "10-14T09:00", "10-21T09:00"], "each one is there once");
  });

  it("moves a whole series by the clock, on both sides of a clock change", () => {
    const after = made(edit({ start: "2026-10-26T11:30:00.000Z", end: "2026-10-26T12:15:00.000Z" }, ["start", "end"], { which: "all" }));
    assert.deepEqual(seen(after), [["Standup", "10-12T10:30", "11:15", "Room 1"], ["Standup", "10-26T11:30", "12:15", "Room 1"], before[2], ["Standup", "11-09T11:30", "12:15", "Room 1"]],
      "the deleted one stays away, the one with a time of its own keeps it, and the last one is still there");
  });

  it("renames a whole series, except what had a name of its own", () => {
    const after = made(edit({ title: "Daily", place: "Room 2" }, ["title", "place"], { which: "all" }));
    assert.deepEqual(seen(after), before.map(([title, start, end]) => [title === "Standup" ? "Daily" : title, start, end, "Room 2"]));
  });

  it("deletes one, one that was moved, or all", () => {
    const drop = (occurrence: string, which: "one" | "all") => changedCalendar(weekly, { account, do: "delete", ref: { ...ref, occurrence }, which }, owner);
    assert.deepEqual(seen(drop(ref.occurrence, "one")!), [before[0], before[2], before[3]]);
    assert.deepEqual(seen(drop("2026-11-02T10:00:00.000Z", "one")!), [before[0], before[1], before[3]]);
    assert.equal(drop(ref.occurrence, "all"), undefined, "the file goes");
  });

  it("does the same for whole days", () => {
    const days = file(vevent("SUMMARY:Cleaning", "DTSTART;VALUE=DATE:20261012", "DTEND;VALUE=DATE:20261013", "RRULE:FREQ=WEEKLY;COUNT=3"));
    const day = { ...ref, occurrence: "2026-10-19" }, event = { title: "Cleaning", start: "2026-10-19", end: "2026-10-19" };
    assert.deepEqual(seen(made({ account, do: "delete", ref: day, which: "one" }, days)).map(([, start]) => start), ["10-12", "10-26"]);
    assert.deepEqual(seen(made(edit({ ...event, start: "2026-10-20", end: "2026-10-20", place: "" }, ["start", "end"], { ref: day }), days)).map(([, start]) => start), ["10-12", "10-20", "10-26"]);
    assert.throws(() => made(edit({ ...event, start: "2026-10-20", end: "2026-10-20" }, ["start", "end"], { ref: day, which: "all" }), days), /another day/);
  });

  it("refuses what it can't do for all of them", () => {
    const times = (day: string, from = "11", to = "12"): Partial<Edit["event"]> => ({ start: `2026-${day}T${from}:00:00.000Z`, end: `2026-${day}T${to}:00:00.000Z` });
    const all = (ics: string, change = edit(times("10-26"), ["start", "end"], { which: "all" })) => () => made(change, ics);
    assert.throws(all(weekly, edit(times("10-27"), ["start", "end"], { which: "all" })), /another day/);
    assert.throws(all(weekly, edit(times("11-02"), ["start", "end"], { which: "all", ref: { ...ref, occurrence: "2026-11-02T10:00:00.000Z" } })), /in its own calendar/, "it no longer follows the series");
    assert.throws(all(weekly.replace("BYDAY=MO;", "BYDAY=MO;BYHOUR=10;")), /in its own calendar/);
    assert.throws(all(weekly.replace("RECURRENCE-ID;TZID", "RECURRENCE-ID;RANGE=THISANDFUTURE;TZID")), /in its own calendar/);
    assert.throws(all(weekly, edit({}, ["title"], { which: undefined })), /changed/, "it has to say which ones");
    assert.throws(all(file(vevent("SUMMARY:Standup", "DTSTART:20261026T100000Z", "DTEND:20261026T103000Z"))), /changed/, "it stopped repeating");
    assert.throws(all(weekly.replace("SUMMARY:Standup\r", "SUMMARY:Standup, new room\r"), edit({ place: "Room 2" }, ["place"])), /changed/, "it isn't what was on screen");
  });
});

describe("an event with guests", () => {
  const people = (...names: string[]) => [`ORGANIZER:mailto:${owner}`, ...names.map(name => `ATTENDEE:mailto:${name}@example.test`)];
  const meeting = (...lines: string[]) => file(vevent("SUMMARY:Review", "DTSTART:20261026T100000Z", "DTEND:20261026T103000Z", ...lines));
  const change = (who: string[], more: Partial<Edit> = {}): Edit => ({ account, do: "edit", ref: { url, version: `"1"` }, event: { title: "Review, part two", start: shown.start, end: shown.end }, only: ["title"], guests: { count: who.length, who }, ...more });

  it("changes when the person saw exactly who may be told", () => {
    const after = made(change(["ana@example.test"]), meeting(...people("ana")));
    assert.match(after, /SUMMARY:Review\\, part two/);
    assert.match(after, /SEQUENCE:1/, "guests' calendars see that it is newer");
    for (const ics of [meeting(...people("ana", "tom")), meeting()]) assert.throws(() => made(change(["ana@example.test"]), ics), /guests/);
    assert.throws(() => made({ account, do: "delete", ref: { url, version: `"1"` } }, meeting(...people("ana"))), /guests/, "deleting tells them too");
  });

  it("stays as it is when someone else invited the person", () => {
    assert.throws(() => made(change(["boss@example.test"]), meeting("ORGANIZER:mailto:boss@example.test", `ATTENDEE:mailto:${owner}`)), /changed/);
  });
});

describe("the vault", () => {
  const params = { ...account, url }, get = { ...params, method: "GET", headers: { "If-Match": `"1"` } };
  const put = (body: string) => ({ ...params, method: "PUT", headers: { "If-Match": `"1"`, "Content-Type": "text/calendar" }, body });
  const clicked = (change: EventChange, original = weekly) => {
    const changes = new PageChanges();
    changes.authorize("POST", "/api/pages/calendar/changes", JSON.parse(JSON.stringify(change)), () => true)?.();
    changes.seen(get, { ok: true, status: 200, body: original });
    return changes;
  };
  const wanted = edit({ title: "Planning" }, ["title"]);

  it("lets exactly the clicked change through, once", () => {
    const changes = clicked(wanted), body = made(wanted).replaceAll(/DTSTAMP:\d{8}T\d{6}Z/g, "DTSTAMP:20261224T100000Z");
    assert.equal(changes.direct("invite", put(body), owner), undefined);
    assert.ok(changes.direct("write", put(body), owner));
    assert.equal(changes.direct("write", put(body), owner), undefined);
  });

  it("refuses a file in which anything else is different", () => {
    const body = made(wanted);
    for (const other of [made({ ...wanted, which: "all" }), body.replace("Standup with Ana", "Standup with Tom"), body.replace("TRIGGER:-PT10M", "TRIGGER:-PT99M"), body.replace("UNTIL=20261109", "UNTIL=20271109"), weekly])
      assert.equal(clicked(wanted).direct("write", put(other), owner), undefined);
    const unseen = new PageChanges();
    unseen.authorize("POST", "/api/pages/calendar/changes", JSON.parse(JSON.stringify(wanted)), () => true)?.();
    assert.equal(unseen.direct("write", put(body), owner), undefined, "it has to know the original");
    unseen.seen({ ...get, headers: { "If-Match": `"2"` } }, { ok: true, status: 200, body: weekly });
    unseen.seen(get, { ok: false, status: 412, body: weekly });
    assert.equal(unseen.direct("write", put(body), owner), undefined, "of that version");
  });

  it("deletes a series only when the click was for all of it", () => {
    const remove = { ...params, method: "DELETE", headers: { "If-Match": `"1"` } }, one: EventChange = { account, do: "delete", ref, which: "one" };
    assert.equal(clicked(one).direct("delete", remove, owner), undefined);
    assert.ok(clicked(one).direct("write", put(made(one)), owner));
    assert.ok(clicked({ ...one, which: "all" }).direct("delete", remove, owner));
  });

  it("reads no click that leaves something open", () => {
    const click = (over: object) => readEventChange({ ...wanted, ...over });
    assert.ok(click({}));
    assert.ok(click({ guests: { count: 1, who: ["ana@example.test"] } }));
    for (const over of [{ which: undefined }, { which: "some" }, { ref: { url, version: `"1"` } }, { guests: { count: 2, who: ["ana@example.test"] } }, { guests: { count: 1 } }, { guests: { count: 0, who: [] } }, { guests: [] }]) assert.equal(click(over), undefined);
    const mac = { account: { ...account, app: "mac-calendar" }, do: "delete", ref: { key: "k", version: "v", start: shown.start, series: "s" }, which: "all", guests: { count: 3 } };
    assert.deepEqual(readEventChange(mac), mac);
    assert.equal(readEventChange({ ...mac, guests: { count: 1, who: ["ana@example.test"] } }), undefined, "the Mac doesn't say who they are");
  });
});
