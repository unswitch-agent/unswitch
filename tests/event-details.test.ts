// The rest of an event is read when the person opens it on the Calendar page. These checks are about what they then see, and
// that nothing else in the app can ask for it or comes across it.
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { withChatDispatch, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import { fileDetails } from "../server/connectors/direct/calendar-details.ts";
import { macCalendarEffect, macDetails } from "../server/connectors/direct/mac-calendar-protocol.ts";
import { hostedCalendar, hostedDetails } from "../server/pages/hosted-calendar.ts";
import type { HostedRead } from "../server/pages/hosted.ts";
import { pageRoutes } from "../server/routes/pages.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { type CalendarPage, type EventDetails, pageAccount, type Pages } from "../shared/pages.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { mockMacCalendarEnrollment } from "./helpers/mac-calendar.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const day = (days: number, time = "T09:00:00.000Z") => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10) + time;
const key = (letter: string) => letter.repeat(64);
const row = (letter: string, over: object = {}) => ({ key: key(letter), version: key("f"), summary: "Meeting " + letter, start: day(1), end: day(1, "T10:00:00.000Z"), editable: true, change: true, ...over });

async function fixture(t: TestContext) {
  resetUser(LOCAL_USER);
  const broker = startTestBroker({ reviewPermissionForTest: async () => "once" });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  const enrolled = await mockMacCalendarEnrollment(t, broker.client)("Work");
  const asked: Record<string, unknown>[] = [];
  let answer: (input: Record<string, unknown>) => unknown = () => ({});
  t.mock.method(MacCalendar.prototype, "run", async (input: Record<string, unknown>) => { asked.push(input); return answer(input); });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes).route("/api", pageRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const send = async (path: string, body: object, method = "POST") => {
    const response = await browser.request("/api/pages/calendar/" + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() as unknown };
  };
  const conn = user(LOCAL_USER).connections.find(item => item.app === "mac-calendar")!, account = pageAccount(conn, conn.accounts!.find(item => item.id === enrolled.id)!)!;
  const show = async () => (await send("accounts", { accounts: [account], show: true }, "PUT")).json as CalendarPage;
  return { broker, asked, account, send, show, answers: (next: typeof answer) => { answer = next; } };
}

it("shows the rest of a Mac event to the person who opens it, and keeps none of it", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.answers(({ op }) => op === "list" ? { events: [row("a", { repeats: "series", series: key("d") }), row("b", { change: false, guests: 2 })], repeats: true } : { details: {
    notes: "Bring the plan.\r\nhttps://meet.google.com/abc-defg-hij", url: "https://plans.example.test/q4", organizer: { name: "Ana Sousa", address: "ana@example.test" },
    people: [{ name: "Tom", address: "tom@example.test", answer: "maybe" }, { address: "me@example.test", answer: "yes", you: true }, { name: "Ana Sousa", address: "Ana@example.test", answer: "yes" }],
    rules: ["FREQ=WEEKLY;INTERVAL=1;BYDAY=TU;UNTIL=20270302T215959Z"], since: "2026-10-06T07:00:00.000Z", zone: "Europe/Sofia" } });
  const page = await f.show(), [first, invited] = page.sources[0]!.events;
  assert.deepEqual(page.sources[0]!.can, ["create", "edit", "delete", "repeat"]);
  assert.equal(f.asked.some(({ op }) => op === "details"), false, "nothing is read before it is opened");
  const { status, json } = await f.send("details", { account: f.account, id: first!.id }), details = json as EventDetails;
  assert.equal(status, 200);
  assert.deepEqual({ ...details, repeat: { ...details.repeat, day: undefined } }, {
    notes: "Bring the plan.\nhttps://meet.google.com/abc-defg-hij", join: "https://meet.google.com/abc-defg-hij", url: "https://plans.example.test/q4",
    people: [{ name: "Ana Sousa", address: "Ana@example.test", answer: "yes", organizer: true }, { address: "me@example.test", answer: "yes", you: true }, { name: "Tom", address: "tom@example.test", answer: "maybe" }],
    repeat: { every: "week", by: 1, on: ["TU"], until: "2027-03-02", since: "2026-10-06", day: undefined },
  });
  assert.equal(details.repeat?.day, day(1, ""));
  const { id: _id, ...sent } = f.asked.at(-1)!;
  assert.deepEqual(sent, { op: "details", key: key("a"), version: key("f"), originalStart: first!.start }, "one event, as it was on screen");
  // Someone else set this up, so it can only be looked at. It still has more to show.
  assert.equal(invited!.ref, undefined);
  assert.equal((await f.send("details", { account: f.account, id: invited!.id })).status, 200);
  assert.doesNotMatch(JSON.stringify(user(LOCAL_USER).pages), /Bring the plan|example\.test|Ana Sousa/);
  assert.equal((await f.send("details", { account: f.account, id: "someone-else" })).status, 404);
  assert.equal((await f.send("details", { account: { ...f.account, accountId: "other" }, id: first!.id })).status, 404);
  f.answers(() => ({ error: "changed" }));
  assert.equal((await f.send("details", { account: f.account, id: first!.id })).status, 409);
  assert.equal(user(LOCAL_USER).pages?.calendar?.sources[0]?.problem, undefined, "the rest of the page is fine");
});

it("answers an event's notes and guests to nothing but the Calendar page", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.answers(({ op }) => op === "list" ? { events: [row("a")], repeats: true } : op === "details" ? { details: { notes: "Private" } } : { ok: true });
  await f.show();
  const ask = (mac: object) => withProviderDispatch(() => {}, undefined, () => f.broker.client.call("direct.macCalendarOp", { ...f.account, mac }), () => "read");
  const one = { op: "details", key: key("a"), version: key("f"), originalStart: day(1) }, before = f.asked.length;
  const page = (name: keyof Pages) => `page-${name}.` + "a".repeat(64);
  // Even with a person who says yes to everything.
  await assert.rejects(withChatDispatch("chat_fixture", () => ask(one)));
  await assert.rejects(withScheduledDispatch("task_fixture", true, () => ask(one)));
  await assert.rejects(withScheduledDispatch(page("inbox"), true, () => ask(one)));
  await assert.rejects(ask(one));
  // How an event repeats is for a click on the page alone.
  const added = { op: "create", title: "New", start: day(1), end: day(1, "T10:00:00.000Z") }, repeat = { every: "day", by: 1, zone: "UTC" };
  const change = (mac: object) => withChatDispatch("chat_fixture", () => withProviderDispatch(() => {}, undefined, () => f.broker.client.call("direct.macCalendarOp", { ...f.account, mac }), () => "write"));
  await assert.rejects(change({ ...added, repeat }));
  await assert.rejects(change({ op: "edit", key: key("a"), version: key("f"), originalStart: day(1), changes: { repeat } }));
  assert.equal(f.asked.length, before, "the calendar was never asked");
  await change(added);
  await withScheduledDispatch(page("calendar"), true, () => ask(one));
  assert.deepEqual(f.asked.slice(before).map(({ op }) => op), ["create", "details"]);
});

it("sets how a Mac event repeats with one click", { timeout: 20_000 }, async t => {
  const f = await fixture(t), series = key("d");
  f.answers(({ op }) => op === "list" ? { events: [row("a"), row("b", { repeats: "series", series })], repeats: true } : { ok: true });
  const [single, weekly] = (await f.show()).sources[0]!.events;
  const today = day(1, ""), event = { title: "Meeting a", start: day(1), end: day(1, "T10:00:00.000Z") }, repeat = { every: "day", by: 2, times: 5, zone: "UTC" };
  const click = async (change: object) => { const { status } = await f.send("changes", { account: f.account, ...change }); return [status, f.asked.findLast(({ op }) => op !== "list")]; };
  const [created, create] = await click({ do: "create", event: { ...event, repeat } });
  assert.deepEqual([created, (create as { repeat: object }).repeat], [200, repeat]);
  const [edited, edit] = await click({ do: "edit", ref: single!.ref, event: { ...event, repeat }, only: ["repeat"] });
  assert.deepEqual([edited, (edit as { changes: object }).changes], [200, { repeat }]);
  const [changed, all] = await click({ do: "edit", ref: weekly!.ref, event: { ...event, title: "Meeting b", repeat: { ...repeat, first: today } }, only: ["repeat"], which: "all" });
  assert.deepEqual([changed, (all as { changes: object; span: string }).changes, (all as { span: string }).span], [200, { repeat: { ...repeat, first: today } }, "all"]);
  const [stopped, stop] = await click({ do: "edit", ref: weekly!.ref, event: { ...event, title: "Meeting b", repeat: null }, only: ["repeat"], which: "all" });
  assert.deepEqual([stopped, (stop as { changes: object }).changes], [200, { repeat: null }]);
  assert.equal((await click({ do: "edit", ref: weekly!.ref, event: { ...event, title: "Meeting b", repeat: null }, only: ["repeat"], which: "one" }))[0], 400);
});

it("works as before with a Mac app from before this existed", { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  f.answers(({ op }) => op === "list" ? { events: [row("a")] } : { error: "invalid" });
  const [source] = (await f.show()).sources;
  assert.deepEqual(source!.can, ["create", "edit", "delete"]);
  assert.deepEqual(await f.send("details", { account: f.account, id: source!.events[0]!.id }), { status: 200, json: { outdated: true } });
  assert.ok(f.asked.every(({ op }) => op === "list"), "it is not asked what it can't answer");
});

it("takes only what the helper is known to say", () => {
  const ask = (mac: object) => macCalendarEffect({ app: "mac-calendar", accountId: "one", connectedAt: 1, mac }), named = { key: key("a"), version: key("b"), originalStart: day(1) };
  assert.equal(ask({ op: "details", ...named }), "read");
  const rule = { every: "week", by: 1, on: ["MO"], zone: "UTC" }, times = { title: "x", start: day(1), end: day(2) };
  assert.equal(ask({ op: "create", ...times, repeat: rule }), "write");
  assert.equal(ask({ op: "edit", ...named, span: "all", changes: { repeat: null } }), "write");
  for (const wrong of [{ op: "details", ...named, version: "x" }, { op: "details", ...named, changes: {} }, { op: "details", ...named, span: "one" }, { op: "create", ...times, repeat: null }, { op: "create", ...times, repeat: { ...rule, first: "2026-10-05" } }, { op: "create", ...times, repeat: "FREQ=DAILY" },
    { op: "edit", ...named, changes: { repeat: null } }, { op: "edit", ...named, span: "one", changes: { repeat: rule } }, { op: "edit", ...named, span: "all", changes: { repeat: rule } }]) assert.throws(() => ask(wrong), JSON.stringify(wrong));
  assert.deepEqual(macDetails({ notes: "x", extra: 1, people: [{ name: "Ana", you: false, id: "secret" }] }), { notes: "x", people: [{ name: "Ana" }] });
  for (const wrong of [undefined, { notes: 1 }, { notes: "x".repeat(40_001) }, { people: [{ answer: "sure" }] }, { people: ["Ana"] }, { people: Array(101).fill({}) }, { rules: [1] }, { since: "soon" }, { others: -1 }]) assert.throws(() => macDetails(wrong), JSON.stringify(wrong)?.slice(0, 60));
});

const file = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR", ""].join("\r\n");
const vevent = (...lines: string[]) => ["BEGIN:VEVENT", "UID:one", "SUMMARY:Review", ...lines, "END:VEVENT"];

it("finds the same in a calendar file, also for one that was changed by itself", () => {
  const people = ["ORGANIZER;CN=Ana Sousa:mailto:ana@example.test", "ATTENDEE;CN=Me;PARTSTAT=ACCEPTED:mailto:ME@example.test", "ATTENDEE;CUTYPE=ROOM;CN=Room 1:mailto:room@example.test", "ATTENDEE;PARTSTAT=TENTATIVE:mailto:tom@example.test"];
  const series = file(...vevent("DTSTART:20261006T070000Z", "DTEND:20261006T080000Z", "RRULE:FREQ=MONTHLY;BYDAY=1TU", "DESCRIPTION:All of them", ...people),
    ...vevent("RECURRENCE-ID:20261103T070000Z", "DTSTART:20261104T070000Z", "DTEND:20261104T080000Z", "DESCRIPTION:This one", "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij", "ATTENDEE;PARTSTAT=DECLINED:mailto:tom@example.test"));
  const usual = fileDetails(series, "2026-12-01T07:00:00.000Z", "me@example.test"), alone = fileDetails(series, "2026-11-03T07:00:00.000Z", "me@example.test");
  const repeat = { every: "month", by: 1, nth: 1, on: ["TU"], since: "2026-10-06" };
  assert.deepEqual(usual, { notes: "All of them", organizer: { name: "Ana Sousa", address: "ana@example.test" }, people: [{ name: "Me", address: "ME@example.test", answer: "yes", you: true }, { address: "tom@example.test", answer: "maybe" }], repeat: { ...repeat, day: "2026-12-01" } });
  assert.deepEqual(alone, { notes: "This one", join: "https://meet.google.com/abc-defg-hij", people: [{ address: "tom@example.test", answer: "no" }], repeat: { ...repeat, day: "2026-11-04" } });
  assert.deepEqual(fileDetails(file(...vevent("DTSTART;VALUE=DATE:20261006", "RRULE:FREQ=DAILY;UNTIL=20261009")), "2026-10-08", "").repeat, { every: "day", by: 1, until: "2026-10-09", since: "2026-10-06", day: "2026-10-08" });
  assert.deepEqual(fileDetails(file(...vevent("DTSTART:20261006T070000Z", "RDATE:20261009T070000Z")), "2026-10-09T07:00:00.000Z", "").repeat, { more: true, since: "2026-10-06", day: "2026-10-09" });
  assert.deepEqual(fileDetails(file(...vevent("DTSTART:20261006T070000Z")), undefined, ""), { people: [] });
});

it("reads the rest of a Google or Outlook event, and the rule from its series", async () => {
  const asked: unknown[] = [], events: Record<string, object> = {
    "one_20261020": { id: "one_20261020", recurringEventId: "one", description: "Bring <b>the plan</b>", hangoutLink: "https://meet.google.com/old", conferenceData: { entryPoints: [{ entryPointType: "phone", uri: "tel:+1" }, { entryPointType: "video", uri: "https://zoom.example.test/j/1" }] },
      organizer: { email: "ana@example.test", displayName: "Ana" }, attendees: [{ email: "ana@example.test", responseStatus: "accepted", organizer: true }, { email: "me@example.test", self: true, responseStatus: "needsAction" }, { email: "room@example.test", resource: true }] },
    one: { id: "one", start: { dateTime: "2026-10-06T10:00:00+03:00", timeZone: "Europe/Sofia" }, recurrence: ["EXDATE;TZID=Europe/Sofia:20261013T100000", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=6"] },
    exchange: { id: "exchange", seriesMasterId: "master", isOrganizer: false, body: { contentType: "html", content: "<p>Bring the plan</p>" }, organizer: { emailAddress: { name: "Ana", address: "ana@example.test" } }, onlineMeeting: { joinUrl: "https://teams.example.test/1" },
      attendees: [{ type: "required", status: { response: "tentativelyAccepted" }, emailAddress: { name: "Tom", address: "tom@example.test" } }, { type: "resource", emailAddress: { name: "Room 1" } }] },
    master: { id: "master", recurrence: { pattern: { type: "relativeMonthly", interval: 2, daysOfWeek: ["friday"], index: "last", firstDayOfWeek: "sunday" }, range: { type: "endDate", startDate: "2026-10-30", endDate: "2027-03-31" } } },
  };
  const read: HostedRead = async calls => calls.map(({ slug, args }) => { asked.push([slug, args]); return { ...events[String(args.event_id)] }; });
  const google = await hostedDetails("google-calendar", read, { id: "one_20261020", calendar: "team@example.test" }, "2026-10-20T07:00:00.000Z");
  assert.deepEqual([google.notes, google.join, google.repeat], ["Bring the plan", "https://zoom.example.test/j/1", { every: "week", by: 1, on: ["TU"], times: 6, since: "2026-10-06", day: "2026-10-20" }]);
  assert.deepEqual(google.people?.map(({ address, answer, you }) => [address, answer, you]), [["ana@example.test", "yes", undefined], ["me@example.test", "none", true]]);
  const outlook = await hostedDetails("outlook", read, { id: "exchange" }, "2026-10-30T07:00:00.000Z");
  assert.deepEqual([outlook.notes?.trim(), outlook.join, outlook.people, outlook.organizer], ["Bring the plan", "https://teams.example.test/1", [{ name: "Tom", address: "tom@example.test", answer: "maybe" }], { name: "Ana", address: "ana@example.test" }]);
  assert.deepEqual(outlook.repeat, { every: "month", by: 2, nth: -1, on: ["FR"], until: "2027-03-31", since: "2026-10-30", day: "2026-10-30" });
  assert.deepEqual(asked, [["GOOGLECALENDAR_EVENTS_GET", { calendar_id: "team@example.test", event_id: "one_20261020", max_attendees: 200 }], ["GOOGLECALENDAR_EVENTS_GET", { calendar_id: "team@example.test", event_id: "one", max_attendees: 200 }],
    ["OUTLOOK_GET_USER_CALENDAR_EVENT", { user_id: "me", event_id: "exchange" }], ["OUTLOOK_GET_USER_CALENDAR_EVENT", { user_id: "me", event_id: "master" }]]);
  // The list says where each event is, so that it can be asked for later.
  const list: HostedRead = async calls => calls.map(({ slug }) => slug === "GOOGLECALENDAR_LIST_CALENDARS" ? { items: [{ id: "team@example.test", selected: true }] } : { items: [{ id: "one", start: { date: "2026-10-20" } }] });
  assert.deepEqual((await hostedCalendar("google-calendar", list, new Date(), new Date())).rows[0]?.kept, { id: "one", calendar: "team@example.test" });
});
