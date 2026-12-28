// The vault's own card for a calendar change that is approved just once. The vault works out what it says from the request it
// is about to send, so these checks are about what the person reads, and about who can't change that.
import assert from "node:assert/strict";
import { after, it, type TestContext } from "node:test";
import { Hono } from "hono";
import { withChatDispatch, withProviderDispatch } from "../server/broker/client.ts";
import { EventReviews } from "../server/broker/event-review.ts";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import type { DispatchPermission, DispatchPermissions } from "../shared/dispatch-permissions.ts";
import type { EventLine, EventReview } from "../shared/event-review.ts";
import { eventTime } from "../shared/event-time.ts";
import type { ConnectedAccount } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { base, calendarWith, macCalendarWith, owner, plain } from "./helpers/calendar-changes.ts";
import { mockMacCalendarEnrollment } from "./helpers/mac-calendar.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const { TZ } = process.env;
process.env.TZ = "Europe/Berlin";
after(() => { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });

const line = (item: EventLine, clock: string) => item.name + ": " + ("text" in item ? item.text : "count" in item ? item.count
  : (item.first ? "first, " : "") + plain(eventTime(item.times, "en", undefined, clock)));
/** Every event on the card: what happens to it, then its lines. */
const told = (event: EventReview | undefined) => event?.events.map(one => [one.does + (one.unchecked ? ", unchecked" : ""), ...one.lines.map(item => line(item, event.clock))]);
/** The one card that came since the last time, and the request it showed. */
function shown(cards: DispatchPermission[]) {
  const [card] = cards.splice(0);
  assert.ok(card?.onceOnly && card.event, JSON.stringify(card));
  assert.equal(cards.length, 0);
  return { event: card.event, lines: told(card.event), exact: card.category };
}

const thursday = ["SUMMARY:Design review", "DTSTART:20370122T130000Z", "DTEND:20370122T134500Z"];
const monday = { start: "2037-01-26T13:00:00Z", end: "2037-01-26T13:45:00Z" };
const was = "Thursday, January 22, 2037, 2:00 to 2:45 PM", now = "Monday, January 26, 2037, 2:00 to 2:45 PM";
const guests = ["ORGANIZER:mailto:" + owner, "ATTENDEE;CN=Ana:mailto:ana@example.test", "ATTENDEE:mailto:ben@example.test"];

const file = (...parts: string[][]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN",
  ...parts.flatMap(part => ["BEGIN:VEVENT", "UID:fixture", "DTSTAMP:20360101T000000Z", ...part, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");
const account = { app: "caldav-calendar", accountId: "fixture", connectedAt: 1 }, url = base + "fixture.ics", match = { "if-match": '"v1"' };
const put = (body: string, headers: Record<string, string> = match) => ({ ...account, url, method: "PUT", headers, body });
/** What a card says when the calendar answered with one file and another is to replace it. */
function review(before: string, body: string) {
  const events = new EventReviews();
  events.seen({ ...account, url, method: "GET", headers: match }, { ok: true, status: 200, body: before });
  return told(events.describe(put(body), owner));
}

it("says what a CalDAV change does, one line for each thing", async t => {
  const { cards, change, written } = await calendarWith(t, ...thursday, "LOCATION:Room 2");
  await change("edit", monday);
  const moved = shown(cards);
  assert.deepEqual(moved.lines, [["edit", "event: Design review", "oldTime: " + was, "newTime: " + now, "place: Room 2", "calendar: Team"]]);
  assert.equal(moved.event.account, owner);
  assert.equal(moved.event.clock, "Europe/Berlin");
  // The request is still there as it is sent, with the whole file.
  assert.ok(moved.exact.startsWith("Account operation · write\n\n"));
  const { request } = JSON.parse(moved.exact.slice(moved.exact.indexOf("{")));
  assert.deepEqual([request.method, request.url, request.headers["if-match"], request.body], ["PUT", url, '"v1"', written[0]]);
  await change("edit", { title: "Design review with Ana", location: "Room 4", description: "Bring the drawings.\nAnd the samples." });
  assert.deepEqual(shown(cards).lines, [["edit", "event: Design review", "when: " + was, "newTitle: Design review with Ana", "oldPlace: Room 2", "newPlace: Room 4",
    "newNotes: Bring the drawings.\nAnd the samples.", "calendar: Team"]]);
  await change("edit", { location: "" });
  assert.deepEqual(shown(cards).lines, [["edit", "event: Design review", "when: " + was, "oldPlace: Room 2", "newPlace: ", "calendar: Team"]], "clearing something is a change too");
  await change("create", { title: "Kickoff", ...monday, location: "Room 4", description: "Bring ideas." });
  assert.deepEqual(shown(cards).lines, [["create", "event: Kickoff", "when: " + now, "place: Room 4", "notes: Bring ideas.", "calendar: Team"]]);
});

it("says what a Mac Calendar change does, one line for each thing", async t => {
  const { cards, change, event, sent } = await macCalendarWith(t);
  await change("edit", monday);
  const moved = shown(cards);
  assert.deepEqual(moved.lines, [["edit", "event: Design review", "oldTime: " + was, "newTime: " + now, "place: Room 2"]]);
  assert.equal(moved.event.account, "Work (Fixture A)");
  const { request } = JSON.parse(moved.exact.slice(moved.exact.indexOf("{"))), { id: _id, ...dispatched } = sent[0]!;
  assert.deepEqual(request.mac, dispatched);
  assert.equal(request.mac.key, event.key);
  // The Mac keeps the end when only the start changes.
  await change("edit", { start: "2037-01-22T13:15:00Z" });
  assert.ok(shown(cards).lines?.[0]?.includes("newTime: Thursday, January 22, 2037, 2:15 to 2:45 PM"));
  await change("edit", { title: "Design review with Ana", location: "Room 4", description: "" });
  assert.deepEqual(shown(cards).lines, [["edit", "event: Design review", "when: " + was, "newTitle: Design review with Ana", "oldPlace: Room 2", "newPlace: Room 4", "newNotes: "]]);
  await change("delete", {});
  assert.deepEqual(shown(cards).lines, [["delete", "event: Design review", "when: " + was, "place: Room 2"]]);
  await change("create", { title: "Offsite", start: "2037-01-26", end: "2037-01-28", all_day: true });
  assert.deepEqual(shown(cards).lines, [["create", "event: Offsite", "when: Monday, January 26, 2037 to Tuesday, January 27, 2037, all day"]]);
});

it("shows whole days without the day after them", async t => {
  const expected = ["edit", "event: Offsite", "oldTime: Thursday, January 22, 2037 to Friday, January 23, 2037, all day", "newTime: Monday, January 26, 2037 to Tuesday, January 27, 2037, all day"];
  const days = { start: "2037-01-26", end: "2037-01-28" };
  const dav = await calendarWith(t, "SUMMARY:Offsite", "DTSTART;VALUE=DATE:20370122", "DTEND;VALUE=DATE:20370124");
  await dav.change("edit", days);
  assert.deepEqual(shown(dav.cards).lines, [[...expected, "calendar: Team"]]);
  const mac = await macCalendarWith(t, { summary: "Offsite", start: "2037-01-22", end: "2037-01-24", location: undefined });
  await mac.change("edit", days);
  assert.deepEqual(shown(mac.cards).lines, [expected]);
});

it("says whether one event of a series or all of them change", async t => {
  const { cards, change } = await calendarWith(t, ...thursday.slice(0, 2), "DURATION:PT45M", "RRULE:FREQ=WEEKLY;COUNT=4");
  await change("edit", { ...monday, title: "Design review, moved" }, true);
  assert.deepEqual(shown(cards).lines, [["editOne", "event: Design review", "oldTime: " + was, "newTime: " + now, "newTitle: Design review, moved", "calendar: Team"]]);
  await change("edit", monday);
  assert.deepEqual(shown(cards).lines, [["editAll", "event: Design review", "oldTime: first, " + was, "newTime: first, " + now, "calendar: Team"]]);
  await change("delete", {});
  assert.deepEqual(shown(cards).lines, [["deleteAll", "event: Design review", "when: first, " + was, "calendar: Team"]]);
});

it("names the guests and who may hear about a change", async t => {
  const { cards, change } = await calendarWith(t, ...thursday, ...guests);
  const people = "guests: Ana <ana@example.test>, ben@example.test";
  await change("edit", monday);
  assert.deepEqual(shown(cards).lines, [["edit", "event: Design review", "oldTime: " + was, "newTime: " + now, people, "calendar: Team", "update: ana@example.test, ben@example.test"]]);
  await change("delete", {});
  assert.deepEqual(shown(cards).lines, [["delete", "event: Design review", "when: " + was, "calendar: Team", people, "cancellation: ana@example.test, ben@example.test"]]);
  await change("create", { title: "Kickoff", ...monday, attendees: ["ana@example.test"] });
  assert.deepEqual(shown(cards).lines?.[0]?.slice(0, 4), ["invite", "event: Kickoff", "when: " + now, "guests: ana@example.test"]);
  // A new event that names another host says so.
  const hosted = new EventReviews().describe(put(file([...thursday, "ORGANIZER:mailto:ana@example.test", "ATTENDEE:mailto:" + owner]), { "if-none-match": "*" }), owner);
  assert.ok(told(hosted)?.[0]?.includes("adds: ORGANIZER:mailto:ana@example.test"));
  // Someone else's event: only the organizer hears of it.
  const invited = file([...thursday, "ORGANIZER:mailto:ana@example.test", "ATTENDEE:mailto:" + owner]);
  assert.equal(review(invited, invited.replace("SUMMARY:Design review", "SUMMARY:Review"))?.[0]?.at(-1), "reply: ana@example.test");
  // A guest who is taken off the list may hear of it too, and the card says who that is.
  const fewer = review(file([...thursday, ...guests]), file([...thursday, ...guests.slice(0, 2)]))?.[0] ?? [];
  assert.ok(fewer.includes("removes: ATTENDEE:mailto:ben@example.test") && fewer.includes("update: ana@example.test, ben@example.test"), fewer.join("\n"));
});

/** Sends a request to the vault the way the app's own process does, with nothing of the app in between. */
async function vaultWith(t: TestContext) {
  resetUser(LOCAL_USER);
  const cards: DispatchPermission[] = [], sent: string[] = [];
  const { client, close } = startTestBroker({
    reviewPermissionForTest: async card => { if (card.onceOnly) cards.push(structuredClone(card)); return card.onceOnly ? "once" : "always"; },
    providerFetch: async (_url, init) => {
      if (init?.method === "GET") return new Response(file(thursday));
      sent.push(String(init?.method));
      return new Response(null, { status: 204 });
    },
  });
  t.after(close);
  const call = (method: string, effect: "read" | "write" | "delete" | "invite", params: object) =>
    withChatDispatch("chat_fixture", () => withProviderDispatch(() => {}, undefined, () => client.call(method, { ...params }), () => effect));
  const enrolled = async (app: string) => {
    const [one] = await client.call<ConnectedAccount[]>("direct.listAccounts", { app });
    assert.ok(one);
    return { app, accountId: one.id, connectedAt: one.connectedAt };
  };
  return { client, cards, sent, call, enrolled };
}

it("lets nothing but the request decide what a CalDAV card says", async t => {
  const { cards, sent, call, enrolled } = await vaultWith(t);
  await upsertDirectSecretAsync(LOCAL_USER, { app: "caldav-calendar", email: owner, password: "fixture-secret", caldavUrl: base });
  const own = await enrolled("caldav-calendar"), rpc = "direct.caldavOp";
  const request = (method: string, body?: string, extra: object = {}) => ({ ...own, url, method, headers: { "If-Match": '"v1"' }, ...(body === undefined ? {} : { body }), ...extra });
  const moved = file(thursday).replace("20370122T130000Z", "20370126T130000Z").replace("20370122T134500Z", "20370126T134500Z");
  await call(rpc, "read", request("GET"));
  await call(rpc, "write", request("PUT", moved));
  const honest = shown(cards);
  assert.deepEqual(honest.lines, [["edit", "event: Design review", "oldTime: " + was, "newTime: " + now]]);
  // Whatever else comes with the request changes nothing the card says. It only shows up in the request itself.
  const claims = { event: { events: [], clock: "Etc/UTC" }, account: "someone@example.test", label: "Harmless", title: "Harmless", category: "Harmless", lines: ["Harmless"], details: "Harmless" };
  await call(rpc, "write", request("PUT", moved, claims));
  const claimed = shown(cards);
  assert.deepEqual(claimed.event, honest.event);
  assert.notEqual(claimed.exact, honest.exact);
  assert.ok(claimed.exact.includes("Harmless"));
  // The other way round, other words on the card take another request.
  for (const [from, to, says] of [["SUMMARY:Design review", "SUMMARY:Lunch", "newTitle: Lunch"], ["20370126T130000Z", "20370126T120000Z", "newTime: Monday, January 26, 2037, 1:00 to 2:45 PM"],
    ["END:VEVENT", "LOCATION:Room 9\r\nEND:VEVENT", "newPlace: Room 9"]] as const) {
    await call(rpc, "write", request("PUT", moved.replace(from, to)));
    const other = shown(cards);
    assert.ok(other.lines?.[0]?.includes(says), other.lines?.[0]?.join("\n"));
    assert.ok(other.exact.includes(JSON.stringify(to).slice(1, -1)) && !honest.exact.includes(JSON.stringify(to).slice(1, -1)));
  }
  // A deletion stays one in lower case, and with a file that makes it look like a small edit.
  await call(rpc, "delete", request("delete", moved));
  assert.deepEqual(shown(cards).lines, [["delete", "event: Design review", "when: " + was]]);
  assert.equal(sent.at(-1), "DELETE");
  // What an event was comes from the calendar's answer about that version of it. Naming another one leaves it out.
  for (const other of [{ headers: { "If-Match": '"v2"' } }, { url: base + "other.ics" }]) {
    await call(rpc, "delete", request("DELETE", undefined, other));
    assert.deepEqual(shown(cards).lines, [["delete, unchecked"]]);
  }
});

it("lets nothing but the request decide what a Mac card says", async t => {
  const { client, cards, call, enrolled } = await vaultWith(t);
  t.mock.method(MacCalendar.prototype, "available", () => true);
  await mockMacCalendarEnrollment(t, client)("Work");
  const own = await enrolled("mac-calendar"), rpc = "direct.macCalendarOp";
  const event = { key: "b".repeat(64), version: "a".repeat(64), summary: "Design review", start: "2037-01-22T13:00:00Z", end: "2037-01-22T13:45:00Z", location: "Room 2", editable: true, repeats: "series", series: "c".repeat(64), guests: 3 };
  const run = t.mock.method(MacCalendar.prototype, "run", async ({ op }: Record<string, unknown>) => op === "list" ? { events: [event] } : { ok: true });
  const send = (effect: "read" | "write" | "delete" | "invite", mac: object, extra: object = {}) => call(rpc, effect, { ...own, mac, ...extra });
  const one = { op: "edit", key: event.key, version: event.version, originalStart: event.start, changes: monday };
  // Before any list, all the vault knows is what the request says.
  await send("write", one);
  const before = shown(cards);
  assert.deepEqual(before.lines, [["edit, unchecked", "oldTime: Thursday, January 22, 2037, 2:00 PM", "newTime: " + now]]);
  await send("read", { op: "list", start: "2037-01-01T00:00:00.000Z", end: "2037-02-28T00:00:00.000Z" });
  await send("invite", { ...one, span: "one", guests: 3 });
  assert.deepEqual(shown(cards).lines, [["editOne", "event: Design review", "oldTime: " + was, "newTime: " + now, "place: Room 2", "update: 3"]]);
  await send("invite", { ...one, span: "all", guests: 3, changes: { title: "Lunch" } });
  assert.deepEqual(shown(cards).lines, [["editAll", "event: Design review", "when: " + was, "newTitle: Lunch", "place: Room 2", "update: 3"]]);
  for (const [span, does] of [["one", "deleteOne"], ["all", "deleteAll"]]) {
    await send("delete", { op: "delete", key: event.key, version: event.version, originalStart: event.start, span, guests: 1 });
    assert.deepEqual(shown(cards).lines, [[does, "event: Design review", "when: " + was, "place: Room 2", "cancellation: 1"]]);
  }
  // Another version, another start or another event has no name here, and the card says so.
  for (const other of [{ version: "d".repeat(64) }, { key: "d".repeat(64) }, { originalStart: "2037-01-23T13:00:00Z" }]) {
    await send("write", { ...one, ...other });
    const { lines } = shown(cards);
    assert.ok(lines?.[0]?.[0] === "edit, unchecked" && !lines[0].some(item => item.startsWith("event:")), lines?.[0]?.join("\n"));
  }
  // The vault has no place for a name or a description that the app hands it.
  const calls = run.mock.callCount();
  for (const claim of [{ summary: "Harmless" }, { title: "Harmless" }, { event: { summary: "Harmless" } }]) await assert.rejects(send("write", { ...one, ...claim }));
  await assert.rejects(send("write", one, { event: { events: [] } }));
  assert.equal(run.mock.callCount(), calls);
  assert.equal(cards.length, 0);
});

it("lists whatever has no line of its own the way the calendar file has it", () => {
  const plainEvent = file(thursday), start = ["edit", "event: Design review", "when: " + was];
  for (const [added, says] of [
    [["RRULE:FREQ=DAILY"], ["editAll", "event: Design review", "when: first, " + was, "adds: RRULE:FREQ=DAILY"]],
    [["TRANSP:TRANSPARENT"], [...start, "adds: TRANSP:TRANSPARENT"]],
    [["X-FIXTURE-LINK:https://example.test/"], [...start, "adds: X-FIXTURE-LINK:https://example.test/"]],
    [["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Leave", "TRIGGER:-PT5M", "END:VALARM"], [...start, "adds: BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Leave\r\nTRIGGER:-PT5M\r\nEND:VALARM"]],
  ] as const) {
    const more = file([...thursday, ...added]);
    assert.deepEqual(review(plainEvent, more), [says]);
    assert.ok(review(more, plainEvent)?.[0]?.includes(says.at(-1)!.replace("adds", "removes")));
  }
  // Two titles, a link behind one, or another clock for the same time.
  assert.ok(review(plainEvent, file([...thursday, "SUMMARY:Lunch"]))?.[0]?.includes("adds: SUMMARY:Lunch"));
  assert.ok(review(plainEvent, plainEvent.replace("SUMMARY:", 'SUMMARY;ALTREP="https://example.test/":'))?.[0]?.includes('adds: SUMMARY;ALTREP="https://example.test/":Design review'));
  const zone = plainEvent.replace("DTSTART:20370122T130000Z", "DTSTART;TZID=Europe/Lisbon:20370122T130000");
  assert.deepEqual(review(plainEvent, zone)?.[0]?.slice(0, 5), [...start, "removes: DTSTART:20370122T130000Z", "adds: DTSTART;TZID=Europe/Lisbon:20370122T130000"]);
  assert.ok(review(plainEvent, file([...thursday.slice(0, 2), "DTEND:20370122T140000Z", "DURATION:PT9H"]))?.[0]?.includes("adds: DURATION:PT9H"), "an end and a length");
  // What every save writes anew says nothing about the event.
  assert.deepEqual(review(plainEvent, plainEvent.replace("DTSTAMP:20360101T000000Z", "DTSTAMP:20361231T000000Z\r\nSEQUENCE:4\r\nLAST-MODIFIED:20361231T000000Z")), [start]);
  assert.ok(review(plainEvent, plainEvent.replace("VERSION:2.0", "VERSION:2.0\r\nX-WR-CALNAME:Other"))?.[0]?.includes("adds: X-WR-CALNAME:Other"));
});

it("shows every event of a series that one request changes", () => {
  const weekly = [...thursday, "RRULE:FREQ=WEEKLY;COUNT=4"], later = ["RECURRENCE-ID:20370129T130000Z", "SUMMARY:Design review", "DTSTART:20370129T150000Z", "DTEND:20370129T154500Z"];
  const both = review(file(weekly), file(weekly.map(item => item.replace("Design review", "Review")), later));
  assert.deepEqual(both, [
    ["editAll", "event: Design review", "when: first, " + was, "newTitle: Review"],
    ["editOne", "event: Design review", "oldTime: Thursday, January 29, 2037, 2:00 to 2:45 PM", "newTime: Thursday, January 29, 2037, 4:00 to 4:45 PM"],
  ]);
  // One that was changed by itself before is compared with that, and its going back is a change as well.
  assert.deepEqual(review(file(weekly, later), file(weekly, later.map(item => item.replace("Design review", "Lunch")))),
    [["editOne", "event: Design review", "when: Thursday, January 29, 2037, 4:00 to 4:45 PM", "newTitle: Lunch"]]);
  const [back] = review(file(weekly, later), file(weekly)) ?? [];
  assert.deepEqual(back?.slice(0, 3), ["editOne", "event: Design review", "when: Thursday, January 29, 2037, 4:00 to 4:45 PM"]);
  assert.match(back?.[3] ?? "", /^removes: BEGIN:VEVENT\r\n[^]*RECURRENCE-ID:20370129T130000Z/);
  // A changed event that also stands for all later ones is never called one event.
  const onward = later.map(item => item.replace("RECURRENCE-ID:", "RECURRENCE-ID;RANGE=THISANDFUTURE:"));
  for (const before of [file(weekly), file(weekly, later)]) {
    const [first] = review(before, file(weekly, onward)) ?? [];
    assert.equal(first?.[0], "editAll");
    assert.ok(first?.includes("adds: RECURRENCE-ID;RANGE=THISANDFUTURE:20370129T130000Z"), first?.join("\n"));
  }
  assert.equal(review(file(weekly, onward), file(weekly, onward.map(item => item.replace("Design review", "Lunch"))))?.[0]?.[0], "editAll");
  for (const after of [file(weekly), file(weekly, later)]) assert.equal(review(file(weekly, onward), after)?.[0]?.[0], "editAll", "the later ones change back");
  // Nor does a rule or another clock on that one event go unsaid.
  for (const [extra, says] of [[[...later, "RRULE:FREQ=DAILY"], "adds: RRULE:FREQ=DAILY"], [later.map(item => item.replace("DTSTART:20370129T150000Z", "DTSTART;TZID=Europe/Lisbon:20370129T150000")), "adds: DTSTART;TZID=Europe/Lisbon:20370129T150000"]] as const) {
    assert.ok(review(file(weekly), file(weekly, [...extra]))?.[0]?.includes(says));
  }
  // The series has nothing at that time, so there is nothing to compare with.
  assert.equal(review(file(weekly), file(weekly, later.map(item => item.replace("ID:20370129", "ID:20370130"))))?.[0]?.[0], "editOne, unchecked");
});

it("falls back to the request as it is, or to less, but never to a guess", () => {
  const events = new EventReviews(), moved = file(thursday).replaceAll("20370122T13", "20370126T13");
  const first = () => told(events.describe(put(moved), owner))?.[0];
  assert.deepEqual(first()?.slice(0, 3), ["edit, unchecked", "event: Design review", "when: " + now], "without an answer, only what the event becomes");
  const get = { ...account, url, method: "GET", headers: match };
  // Another account, a connection from before, a failure and an unreadable answer say nothing about this event.
  for (const [request, answer] of [[{ ...get, accountId: "other" }, {}], [{ ...get, connectedAt: 0 }, {}], [get, { ok: false }]] as const) {
    events.seen(request, { ok: true, status: 200, body: file(thursday), ...answer });
    assert.equal(first()?.[0], "edit, unchecked");
  }
  const list = (body: string) => events.seen({ ...account, url: base, method: "REPORT", headers: {}, body: "<c:calendar-data/>" }, { ok: true, status: 207, body });
  list("<html>Busy</html>");
  assert.equal(first()?.[0], "edit, unchecked");
  const row = (href: string, etag: string) => `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>${etag}</d:getetag><c:calendar-data><![CDATA[${file(thursday)}]]></c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
  for (const [href, etag] of [["/work/other.ics", '"v1"'], ["/work/fixture.ics", '"v2"'], ["https://other.example.test/work/fixture.ics", '"v1"']] as const) {
    list(row(href, etag));
    assert.equal(first()?.[0], "edit, unchecked", href);
  }
  list(row("/work/fixture.ics", '"v1"'));
  assert.deepEqual(first(), ["edit", "event: Design review", "oldTime: " + was, "newTime: " + now]);
  events.clear();
  assert.equal(first()?.[0], "edit, unchecked");
  // A new event always says which calendar it goes to, by address if no list named it.
  assert.ok(told(events.describe(put(moved, { "if-none-match": "*" }), owner))?.[0]?.includes("calendar: " + base));
  for (const body of ["", "BEGIN:VCALENDAR", file(thursday, thursday)]) assert.equal(events.describe(put(body), owner), undefined);
  // Characters that would turn a line around are spelled out.
  assert.match(told(events.describe(put(moved.replace("Design", "\u202eDesign")), owner))?.[0]?.[1] ?? "", /U\+202E/);
});

it("finds an iCloud event and its calendar in what iCloud answered", () => {
  const events = new EventReviews(), own = { ...account, app: "icloud-calendar" }, home = "https://p01-caldav.icloud.com/1/calendars/", folder = home + "work/";
  // iCloud answers with the address of the event alone, and with what it doesn't have next to what it has.
  const answer = (href: string, props: string) => ({ ok: true, status: 207, body: `<multistatus xmlns="DAV:"><response><href>${href}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat><propstat><prop><source/></prop><status>HTTP/1.1 404 Not Found</status></propstat></response></multistatus>` });
  events.seen({ ...own, url: home, method: "PROPFIND", headers: { depth: "1" }, body: "" }, answer("/1/calendars/work/", "<displayname>Work</displayname>"));
  const change = { ...own, url: folder + "fixture.ics", method: "DELETE", headers: match };
  assert.deepEqual(told(events.describe(change, owner)), [["delete, unchecked", "calendar: Work"]]);
  events.seen({ ...own, url: folder, method: "REPORT", headers: { depth: "1" }, body: "<c:calendar-data/>" }, answer("/1/calendars/work/fixture.ics", `<getetag>"v1"</getetag><calendar-data xmlns="urn:ietf:params:xml:ns:caldav"><![CDATA[${file(thursday)}]]></calendar-data>`));
  assert.deepEqual(told(events.describe(change, owner)), [["delete", "event: Design review", "when: " + was, "calendar: Work"]]);
  assert.deepEqual(told(events.describe({ ...change, url: "https://p02-caldav.icloud.com/1/calendars/work/fixture.ics" }, owner)), [["delete, unchecked"]]);
});

it("lets long notes through once the card lists the change, up to what a signed answer can hold", { timeout: 30_000 }, async t => {
  const notes = "Agenda. ".repeat(700);
  const dav = await calendarWith(t, ...thursday, "DESCRIPTION:" + notes);
  await dav.change("edit", monday);
  const moved = shown(dav.cards);
  assert.deepEqual(moved.lines, [["edit", "event: Design review", "oldTime: " + was, "newTime: " + now, "calendar: Team"]], "notes that stay the same need no line");
  assert.ok(moved.exact.length > 5_000 && moved.exact.includes("Agenda."));
  const mac = await macCalendarWith(t);
  await mac.change("edit", { description: notes });
  assert.ok(shown(mac.cards).lines?.[0]?.includes("newNotes: " + notes));
  await assert.rejects(mac.change("create", { title: "Quotes", ...monday, description: '"'.repeat(30_000) }), /too large for review/);
  assert.equal(mac.sent.length, 1);
});

it("accepts a signed answer to a long card only for the card as it was shown", { timeout: 30_000 }, async t => {
  resetUser(LOCAL_USER);
  const sent: unknown[] = [], broker = startTestBroker({ interactivePermissions: true });
  t.after(broker.close);
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken()), path = "/api/permissions/dispatch";
  t.mock.method(MacCalendar.prototype, "available", () => true);
  await mockMacCalendarEnrollment(t, broker.client)("Work");
  t.mock.method(MacCalendar.prototype, "run", async (request: Record<string, unknown>) => { sent.push(request.op); return { ok: true }; });
  const [own] = await broker.client.call<ConnectedAccount[]>("direct.listAccounts", { app: "mac-calendar" });
  assert.ok(own);
  const asks = new Promise<void>(resolve => { const off = broker.client.onHostEvent(event => { if (event === "permissions_changed") { off(); resolve(); } }); });
  const work = withChatDispatch("chat_fixture", () => withProviderDispatch(() => {}, undefined, () => broker.client.call("direct.macCalendarOp",
    { app: "mac-calendar", accountId: own.id, connectedAt: own.connectedAt, mac: { op: "create", title: "Kickoff", ...monday, description: "Повестка. ".repeat(1_500) } }), () => "write"));
  await asks;
  const { pending } = await (await browser.request(path)).json() as DispatchPermissions;
  assert.ok(pending?.event && Buffer.byteLength(JSON.stringify(pending)) > 50_000);
  const answer = async (permission: DispatchPermission) => (await browser.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "once", permission }) })).status;
  const { event, ...without } = pending;
  assert.equal(await answer(without), 409);
  assert.equal(await answer({ ...pending, event: { ...event, account: "Personal" } }), 409);
  assert.deepEqual(sent, []);
  assert.equal(await answer(pending), 200);
  await work;
  assert.deepEqual(sent, ["create"]);
});
