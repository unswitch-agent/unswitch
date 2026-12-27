// How events begin to repeat, change how they do, and stop. The page signs a rule in a few plain fields. The app and the vault
// both turn it into what the calendar gets, so these checks are also about what the vault lets through.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import ICAL from "ical.js";
import { hostedEventCall, macRequestFor, PageChanges } from "../server/broker/page-changes.ts";
import { changedCalendar } from "../server/connectors/direct/calendar-change.ts";
import { occurrences } from "../server/connectors/direct/calendar-occurrences.ts";
import { beforeRepeating, seenRepeat, startRepeating } from "../server/connectors/direct/calendar-repeat.ts";
import { zoneDefinition } from "../server/connectors/direct/calendar-zone.ts";
import { zonedClock } from "../server/connectors/direct/zoned-time.ts";
import { type EventChange, type EventFields, readEventChange } from "../shared/page-changes.ts";
import type { PageAccount } from "../shared/pages.ts";
import { type EventRepeat, firstOf, placeIn, type Repeat, runsThrough, settable } from "../shared/repeat.ts";

const account: PageAccount = { app: "caldav-calendar", accountId: "one", connectedAt: 1 };
const calendar = "https://calendar.example.test/main/", url = calendar + "one.ics", owner = "me@example.test", sofia = "Europe/Sofia";
type Edit = Extract<EventChange, { do: "edit" }>;
const seen = (ics: string, from: string, to: string) => occurrences(ics, new Date(from + "T00:00:00Z"), new Date(to + "T00:00:00Z")).map(({ start, end }) => [start.slice(0, 16), end?.slice(0, 16)]);
const starts = (ics: string, from = "2026-01-01", to = "2028-01-01") => seen(ics, from, to).map(([start]) => start);
const vevent = (...lines: string[]) => ["BEGIN:VEVENT", "UID:one", "DTSTAMP:20261001T090000Z", "SUMMARY:Review", ...lines, "END:VEVENT"];
const file = (...parts: string[][]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", ...parts.flat(), "END:VCALENDAR", ""].join("\r\n");
/** The definition of the zone that most calendars write, which this app keeps when it is there. */
const zone = zoneDefinition(sofia, 2026).toString().split("\r\n");

describe("a rule", () => {
  it("is read only when it says one clear thing", () => {
    const read = (repeat: unknown, over: Partial<EventFields> = {}) => {
      const change = readEventChange({ account, do: "create", calendar, event: { title: "Review", start: "2026-10-20T07:00:00.000Z", end: "2026-10-20T08:00:00.000Z", ...over, repeat } });
      return change?.do === "create" ? change.event.repeat : undefined;
    };
    const weekly = { every: "week", by: 1, on: ["TU"], zone: sofia };
    assert.deepEqual(read(weekly), weekly);
    assert.deepEqual(read({ ...weekly, on: ["TH", "TU"], until: "2026-12-31" }), { ...weekly, on: ["TU", "TH"], until: "2026-12-31" });
    assert.deepEqual(read({ every: "day", by: 3, times: 5 }, { start: "2026-10-20", end: "2026-10-20" }), { every: "day", by: 3, times: 5 });
    for (const wrong of [null, "FREQ=DAILY", { ...weekly, rule: "FREQ=DAILY" }, { ...weekly, every: "hour" }, { ...weekly, by: 0 }, { ...weekly, by: 1.5 }, { ...weekly, by: 100 }, { ...weekly, on: undefined }, { ...weekly, on: [] },
      { ...weekly, on: ["TU", "TU"] }, { ...weekly, on: ["TU", "1FR"] }, { ...weekly, every: "day" }, { ...weekly, until: "2026-12-31", times: 3 }, { ...weekly, until: "2026-02-30" }, { ...weekly, until: "20261231" },
      { ...weekly, times: 1 }, { ...weekly, times: 1000 }, { ...weekly, zone: "Mars/Base\r\nX:1" }, { ...weekly, zone: "Mars/Base" }]) assert.equal(read(wrong), undefined, JSON.stringify(wrong));
    // It has to fit the event it is for.
    for (const wrong of [{ ...weekly, on: ["WE"] }, { ...weekly, until: "2026-10-19" }, { ...weekly, zone: undefined }, { ...weekly, first: "2026-10-20" }]) assert.equal(read(wrong), undefined, JSON.stringify(wrong));
    assert.equal(read(weekly, { start: "2026-10-20", end: "2026-10-20" }), undefined, "a whole day has no clock");
    // In Sofia this is already Wednesday.
    assert.equal(read(weekly, { start: "2026-10-20T22:30:00.000Z", end: "2026-10-20T23:00:00.000Z" }), undefined);
    assert.ok(read({ ...weekly, on: ["WE"] }, { start: "2026-10-20T22:30:00.000Z", end: "2026-10-20T23:00:00.000Z" }));
  });

  it("changes only with all of a series, and says so", () => {
    const event = { title: "Review", start: "2026-10-20T07:00:00.000Z" }, repeat = { every: "week", by: 2, on: ["TU"], zone: sofia, first: "2026-10-06" };
    const change = (event_: object, only: string[], which?: string) => readEventChange({ account, do: "edit", ref: { url, version: `"1"`, ...(which ? { occurrence: event.start } : {}) }, event: { ...event, ...event_ }, only, ...(which ? { which } : {}) });
    assert.ok(change({ repeat }, ["repeat"], "all"));
    assert.ok(change({ repeat: null }, ["repeat"], "all"));
    assert.ok(change({ repeat: { ...repeat, first: undefined } }, ["repeat"]));
    for (const [wrong, only, which] of [[{ repeat }, ["repeat"], "one"], [{ repeat: null }, ["repeat"], "one"], [{ repeat: null }, ["repeat"]], [{ repeat }, ["title"], "all"], [{}, ["repeat"], "all"], [{ repeat }, ["repeat"]],
      [{ repeat: { ...repeat, first: undefined } }, ["repeat"], "all"], [{ repeat: { ...repeat, first: "2026-10-13" } }, ["repeat"], "all"], [{ repeat: { ...repeat, first: "2026-11-03" } }, ["repeat"], "all"], [{ repeat: { ...repeat, times: 2, first: "2026-09-08" } }, ["repeat"], "all"]] as const)
      assert.equal(change(wrong, [...only], which), undefined, JSON.stringify([wrong, only, which]));
  });

  it("knows its days", () => {
    const every = (every: Repeat["every"], by = 1, on?: Repeat["on"]): Repeat => ({ every, by, ...(on ? { on } : {}) });
    assert.equal(firstOf(every("week", 2, ["MO", "WE"]), "2026-01-21", "2026-01-02"), "2026-01-05");
    assert.equal(firstOf(every("day", 3), "2026-03-10", "2026-02-27"), "2026-03-01");
    assert.equal(firstOf(every("month"), "2026-05-31", "2026-02-01"), "2026-03-31", "a month without that day is left out");
    assert.equal(firstOf(every("year"), "2028-02-29", "2021-03-01"), "2024-02-29");
    assert.equal(firstOf(every("day"), "2026-03-10"), "2026-03-10");
    assert.equal(placeIn(every("month"), "2026-05-31", "2026-01-31"), 3);
    assert.equal(runsThrough({ ...every("week", 1, ["TU"]), times: 2 }, "2026-01-20", "2026-01-06"), false);
  });

  it("is told apart from what the page can't set", () => {
    const rule = (text: string, start = "2026-10-20T10:00:00", odd = false) => seenRepeat(text.split("|").map(one => ICAL.Recur.fromString(one)), start, time => zonedClock(time.toString(), sofia) ?? "", odd);
    const plain = (text: string, start?: string) => settable(rule(text, start));
    assert.deepEqual(rule("FREQ=WEEKLY"), { every: "week", by: 1, on: ["TU"], since: "2026-10-20" });
    assert.deepEqual(plain("FREQ=WEEKLY;INTERVAL=2;BYDAY=TH,TU;WKST=MO"), { every: "week", by: 2, on: ["TU", "TH"] });
    assert.deepEqual(plain("FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR"), { every: "week", by: 1, on: ["MO", "TU", "WE", "TH", "FR"] });
    assert.deepEqual(plain("FREQ=MONTHLY;BYMONTHDAY=20;COUNT=4"), { every: "month", by: 1, times: 4 });
    assert.deepEqual(plain("FREQ=YEARLY;BYMONTH=10;BYMONTHDAY=20"), { every: "year", by: 1 });
    // A last moment stands for a day where the event is, and only for one that still has it.
    assert.equal(rule("FREQ=DAILY;UNTIL=20261231T215959Z").until, "2026-12-31");
    assert.equal(rule("FREQ=DAILY;UNTIL=20261231T080000Z").until, "2026-12-31");
    assert.equal(rule("FREQ=DAILY;UNTIL=20261231T075959Z").until, "2026-12-30");
    assert.equal(rule("FREQ=DAILY;UNTIL=20261231", "2026-10-20").until, "2026-12-31");
    assert.deepEqual(rule("FREQ=MONTHLY;BYDAY=-1FR"), { every: "month", by: 1, nth: -1, on: ["FR"], since: "2026-10-20" });
    assert.deepEqual(rule("FREQ=MONTHLY;BYDAY=TU;BYSETPOS=3").nth, 3);
    assert.deepEqual(rule("FREQ=HOURLY"), { more: true, since: "2026-10-20" });
    for (const odd of ["FREQ=MONTHLY;BYDAY=3TU", "FREQ=MONTHLY;BYMONTHDAY=1,15", "FREQ=MONTHLY;BYMONTHDAY=5", "FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=1", "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,TU;WKST=SU", "FREQ=WEEKLY;BYMONTH=6", "FREQ=YEARLY;BYDAY=20MO", "FREQ=YEARLY;BYMONTHDAY=20",
      "FREQ=DAILY;BYHOUR=9,10", "FREQ=DAILY;INTERVAL=2;BYDAY=MO", "FREQ=DAILY;COUNT=5000", "FREQ=DAILY;INTERVAL=400", "FREQ=WEEKLY|FREQ=MONTHLY"]) assert.equal(plain(odd), undefined, odd);
    assert.equal(settable(rule("FREQ=WEEKLY", undefined, true)), undefined);
  });
});

describe("a time zone in a calendar file", () => {
  it("has the clock changes of its zone, and nothing for one that has none", () => {
    for (const name of [sofia, "America/New_York", "Australia/Sydney", "Asia/Kolkata", "America/Sao_Paulo", "Africa/Casablanca"]) {
      const there = new ICAL.Timezone({ component: zoneDefinition(name, 2026), tzid: name });
      for (let day = Date.UTC(2026, 0, 2, 12); day < Date.UTC(2032, 0, 1); day += 9 * 86_400_000) {
        const moment = new Date(day).toISOString();
        assert.equal(ICAL.Time.fromString(moment.slice(0, 19) + "Z", undefined).convertToZone(there).toString().slice(0, 19), zonedClock(moment, name), name + " " + moment);
      }
    }
    assert.equal(zoneDefinition("Asia/Kolkata", 2026).getAllSubcomponents().length, 1);
    assert.throws(() => zoneDefinition("Mars/Base", 2026));
  });
});

const click = (change: EventChange) => { const changes = new PageChanges(); changes.authorize("POST", "/api/pages/calendar/changes", change, () => true)?.(); return changes; };

describe("an event that begins to repeat", () => {
  const event = { title: "Review", start: "2026-10-20T07:00:00.000Z", end: "2026-10-20T08:00:00.000Z" };
  const single = file(vevent("DTSTART:20261020T070000Z", "DTEND:20261020T080000Z"));
  const repeat: EventRepeat = { every: "week", by: 1, on: ["TU"], until: "2026-11-03", zone: sofia };

  it("keeps its hour when the clocks change, and ends after its last day", () => {
    const after = startRepeating(single, event, repeat);
    // The clocks in Sofia go back on 25 October.
    assert.deepEqual(seen(after, "2026-10-01", "2027-02-01"), [["2026-10-20T07:00", "2026-10-20T08:00"], ["2026-10-27T08:00", "2026-10-27T09:00"], ["2026-11-03T08:00", "2026-11-03T09:00"]]);
    assert.match(after, /DTSTART;TZID=Europe\/Sofia:20261020T100000/);
    assert.match(after, /RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261103T215959Z/);
    assert.ok(after.indexOf("BEGIN:VTIMEZONE") < after.indexOf("BEGIN:VEVENT"));
    assert.equal(startRepeating(beforeRepeating(after), event, repeat), after);
  });

  it("works for whole days, the 31st and February 29", () => {
    const days = (start: string, rule: EventRepeat) => starts(startRepeating(file(vevent(`DTSTART;VALUE=DATE:${start.replaceAll("-", "")}`)), { title: "Review", start }, rule), "2026-01-01", "2034-01-01");
    assert.deepEqual(days("2026-08-31", { every: "month", by: 1, times: 4 }), ["2026-08-31", "2026-10-31", "2026-12-31", "2027-01-31"]);
    assert.deepEqual(days("2026-10-30", { every: "day", by: 1, until: "2026-11-01" }), ["2026-10-30", "2026-10-31", "2026-11-01"]);
    assert.deepEqual(days("2028-02-29", { every: "year", by: 1, times: 2 }), ["2028-02-29", "2032-02-29"]);
  });

  it("goes out only as the click says", () => {
    const change = { account, do: "create" as const, calendar, event: { ...event, repeat } }, body = startRepeating(single, event, repeat);
    const put = (body_: string) => ({ ...account, url, method: "PUT", headers: { "If-None-Match": "*" }, body: body_ });
    assert.ok(click(change).direct("write", put(body)));
    for (const [why, other] of [["never ends", body.replace(";UNTIL=20261103T215959Z", "")], ["ends later", body.replace("UNTIL=20261103", "UNTIL=20261110")], ["more days", body.replace("BYDAY=TU", "BYDAY=TU,WE")], ["two rules", body.replace("RRULE:FREQ=WEEKLY", "RRULE:FREQ=DAILY\r\n$&")],
      ["more dates", body.replace("RRULE:FREQ=WEEKLY", "RDATE:20261022T070000Z\r\n$&")], ["another zone", body.replaceAll(sofia, "Europe/Athens")], ["other clock changes", body.replace("BYMONTH=10", "BYMONTH=9")], ["once", single]] as const)
      assert.equal(click(change).direct("write", put(other)), undefined, why);
    // And a click for one event never makes a series, however far its next one is.
    const once = { account, do: "create" as const, calendar, event };
    assert.ok(click(once).direct("write", put(single)));
    assert.equal(click(once).direct("write", put(single.replace("SUMMARY", "RRULE:FREQ=YEARLY;INTERVAL=5\r\nSUMMARY"))), undefined);
  });

  it("can already be there, with a new time or without one", () => {
    const edit = (over: Partial<Edit>, only: Edit["only"], ics = single) => changedCalendar(ics, { account, do: "edit", ref: { url, version: `"1"` }, event: { ...event, repeat }, only, ...over }, owner) ?? "";
    assert.deepEqual(starts(edit({}, ["repeat"])), ["2026-10-20T07:00", "2026-10-27T08:00", "2026-11-03T08:00"]);
    const later = { title: "Plan", start: "2026-10-21T09:00:00.000Z", end: "2026-10-21T09:30:00.000Z", repeat: { ...repeat, on: ["WE" as const] } };
    assert.deepEqual(seen(edit({ event: later }, ["title", "start", "end", "repeat"]), "2026-10-01", "2027-01-01"), [["2026-10-21T09:00", "2026-10-21T09:30"], ["2026-10-28T10:00", "2026-10-28T10:30"]]);
    // Its calendar already defines the zone, so that stays as it is.
    const own = file(zone.map(line => line.replace("20250330", "19970330")), vevent("DTSTART;TZID=Europe/Sofia:20261020T100000", "DTEND;TZID=Europe/Sofia:20261020T110000")), after = edit({}, ["repeat"], own);
    assert.deepEqual(starts(after), ["2026-10-20T07:00", "2026-10-27T08:00", "2026-11-03T08:00"]);
    assert.equal(after.match(/BEGIN:VTIMEZONE/g)?.length, 1);
    assert.match(after, /19970330/);
  });

  it("is asked of the Mac and of Google in the same fields", () => {
    const { mac } = macRequestFor({ account: { ...account, app: "mac-calendar" }, do: "create", event: { ...event, repeat } });
    assert.deepEqual(mac, { op: "create", ...event, repeat });
    const google = (over: Partial<EventFields>) => hostedEventCall({ account: { app: "google-calendar", accountId: "ca_gcal_primary" }, do: "create", event: { ...event, repeat, ...over } }).args;
    const { start_datetime, end_datetime, timezone, recurrence } = google({});
    assert.deepEqual([start_datetime, end_datetime, timezone, recurrence], ["2026-10-20T10:00:00", "2026-10-20T11:00:00", sofia, ["RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261103T215959Z"]]);
    const day = google({ start: "2026-10-20", end: "2026-10-20", repeat: { every: "month", by: 2, until: "2027-10-20" } });
    assert.deepEqual([day.start_date, day.recurrence], ["2026-10-20", ["RRULE:FREQ=MONTHLY;INTERVAL=2;UNTIL=20271020"]]);
    assert.deepEqual([google({ repeat: undefined }).timezone, google({ repeat: undefined }).recurrence], ["UTC", undefined]);
  });
});

describe("a series", () => {
  // Tuesdays at ten in Sofia since 6 October. The one on the 13th was deleted, and the one on the 27th moved to the afternoon.
  const master = vevent("DTSTART;TZID=Europe/Sofia:20261006T100000", "DTEND;TZID=Europe/Sofia:20261006T110000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=6", "EXDATE;TZID=Europe/Sofia:20261013T100000");
  const moved = vevent("RECURRENCE-ID;TZID=Europe/Sofia:20261027T100000", "DTSTART;TZID=Europe/Sofia:20261027T150000", "DTEND;TZID=Europe/Sofia:20261027T160000");
  const weekly = file(zone, master, moved);
  const shown = { title: "Review", start: "2026-10-20T07:00:00.000Z", end: "2026-10-20T08:00:00.000Z" };
  const edit = (event: Partial<EventFields>, only: Edit["only"], ics = weekly) => {
    const change: Edit = { account, do: "edit", ref: { url, version: `"1"`, occurrence: "2026-10-20T07:00:00.000Z" }, event: { ...shown, ...event }, only, which: "all" };
    assert.ok(readEventChange(change), "it can be clicked");
    return changedCalendar(ics, change, owner) ?? "";
  };
  const rule = (over: Partial<EventRepeat>): EventRepeat => ({ every: "week", by: 1, on: ["TU"], zone: sofia, first: "2026-10-06", ...over });

  it("ends another day and keeps what was changed or deleted by itself", () => {
    assert.deepEqual(starts(weekly), ["2026-10-06T07:00", "2026-10-20T07:00", "2026-10-27T13:00", "2026-11-03T08:00", "2026-11-10T08:00"]);
    assert.deepEqual(starts(edit({ repeat: rule({ until: "2026-11-03" }) }, ["repeat"])), ["2026-10-06T07:00", "2026-10-20T07:00", "2026-10-27T13:00", "2026-11-03T08:00"]);
  });

  it("goes on from the event on screen when it comes less often", () => {
    const after = edit({ repeat: rule({ by: 2, times: 4 }) }, ["repeat"]);
    assert.deepEqual(starts(after), ["2026-10-06T07:00", "2026-10-20T07:00", "2026-11-03T08:00", "2026-11-17T08:00"]);
    assert.doesNotMatch(after, /EXDATE|RECURRENCE-ID/, "nothing is left of days it no longer has");
  });

  it("moves to another weekday, with the hour the person gave it", () => {
    const after = edit({ start: "2026-10-21T08:00:00.000Z", end: "2026-10-21T08:30:00.000Z", repeat: rule({ on: ["WE"], times: 3, first: "2026-10-07" }) }, ["start", "end", "repeat"]);
    assert.deepEqual(seen(after, "2026-10-01", "2027-01-01"), [["2026-10-07T08:00", "2026-10-07T08:30"], ["2026-10-14T08:00", "2026-10-14T08:30"], ["2026-10-21T08:00", "2026-10-21T08:30"]]);
  });

  it("gets a longer rule and another title at once", () => {
    const after = edit({ title: "Plan", repeat: rule({ on: ["TU", "TH"], times: 5 }) }, ["title", "repeat"]);
    assert.deepEqual(occurrences(after, new Date("2026-10-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z")).map(({ title, start }) => [title, start.slice(5, 10)]),
      [["Plan", "10-06"], ["Plan", "10-08"], ["Plan", "10-15"], ["Plan", "10-20"]], "the 13th stays deleted");
  });

  it("stops, and only the event on screen is left", () => {
    const after = edit({ repeat: null }, ["repeat"]);
    assert.deepEqual(seen(after, "2026-01-01", "2028-01-01"), [["2026-10-20T07:00", "2026-10-20T08:00"]]);
    assert.doesNotMatch(after, /RRULE:FREQ=WEEKLY|EXDATE|RECURRENCE-ID/);
    assert.deepEqual(starts(edit({ start: "2026-10-22T07:00:00.000Z", end: "2026-10-22T08:00:00.000Z", repeat: null }, ["start", "end", "repeat"])), ["2026-10-22T07:00"]);
  });

  it("works for whole days", () => {
    const days = file(vevent("DTSTART;VALUE=DATE:20261006", "DTEND;VALUE=DATE:20261007", "RRULE:FREQ=WEEKLY", "EXDATE;VALUE=DATE:20261020"));
    const change = (event: Partial<EventFields>, only: Edit["only"]) => changedCalendar(days, { account, do: "edit", ref: { url, version: `"1"`, occurrence: "2026-10-13" }, event: { title: "Review", start: "2026-10-13", ...event }, only, which: "all" }, owner) ?? "";
    assert.deepEqual(seen(change({ start: "2026-10-14", end: "2026-10-15", repeat: { every: "week", by: 1, on: ["WE"], until: "2026-10-28", first: "2026-10-07" } }, ["start", "end", "repeat"]), "2026-10-01", "2027-01-01"),
      [["2026-10-07", "2026-10-09"], ["2026-10-14", "2026-10-16"], ["2026-10-21", "2026-10-23"], ["2026-10-28", "2026-10-30"]]);
    assert.deepEqual(starts(change({ repeat: { every: "week", by: 1, on: ["TU"], until: "2026-10-27", first: "2026-10-06" } }, ["repeat"])), ["2026-10-06", "2026-10-13", "2026-10-27"], "the deleted day stays away");
  });

  it("keeps a rule that this app doesn't fully know", () => {
    for (const ics of [weekly.replace("RRULE:FREQ=WEEKLY", "RDATE;TZID=Europe/Sofia:20261008T100000\r\n$&"), weekly.replace("RRULE:FREQ=WEEKLY", "RRULE:FREQ=MONTHLY\r\n$&"), weekly.replace("RECURRENCE-ID;", "RECURRENCE-ID;RANGE=THISANDFUTURE;")])
      assert.throws(() => edit({ repeat: rule({}) }, ["repeat"], ics), /in its own calendar/);
    assert.match(edit({ title: "Plan" }, ["title"], weekly.replace("BYDAY=TU;COUNT=6", "BYDAY=1TU,3TU;WKST=SU;COUNT=6").replace("WEEKLY", "MONTHLY")), /RRULE:FREQ=MONTHLY;(?:COUNT=6;)?BYDAY=1TU,3TU/);
  });

  it("stays as it is when it is another day on its own clock", () => {
    assert.throws(() => edit({ repeat: rule({ on: ["MO"], zone: "Pacific/Honolulu", first: "2026-10-05" }) }, ["repeat"]), /in its own calendar/);
    assert.throws(() => edit({ start: "2026-10-20T21:30:00.000Z", end: "2026-10-20T22:30:00.000Z", repeat: rule({ zone: "America/New_York" }) }, ["start", "end", "repeat"]), /in its own calendar/);
    assert.equal(starts(edit({ repeat: rule({ zone: "America/New_York", times: 3 }) }, ["repeat"])).length, 2, "the same day in both is clear");
  });

  it("goes out only with the clicked rule", () => {
    const change: Edit = { account, do: "edit", ref: { url, version: `"1"`, occurrence: "2026-10-20T07:00:00.000Z" }, event: { ...shown, repeat: rule({ by: 2, times: 4 }) }, only: ["repeat"], which: "all" };
    const get = { ...account, url, method: "GET", headers: { "If-Match": `"1"` } }, after = changedCalendar(weekly, change, owner)!;
    const answer = (body: string) => { const changes = click(change); changes.seen(get, { ok: true, status: 200, body: weekly }); return changes.direct("write", { ...get, method: "PUT", body }, owner); };
    assert.ok(answer(after));
    for (const other of [after.replace("COUNT=4", "COUNT=5"), after.replace("INTERVAL=2;", ""), after.replace("20261006T100000", "20261020T100000"), weekly]) assert.equal(answer(other), undefined);
  });
});
