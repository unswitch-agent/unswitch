// The card for a calendar change: what the person reads, and that it is what the calendar is then sent.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { after, it, type TestContext } from "node:test";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { buildCalDavCalendarTools, clearCalDavCaches } from "../server/connectors/direct/caldav.ts";
import { occurrences } from "../server/connectors/direct/calendar-occurrences.ts";
import { buildMacCalendarTools, clearMacCalendarCaches } from "../server/connectors/direct/mac-calendar.ts";
import { upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { eventTime } from "../server/connectors/event-card.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { approvalPrompt } from "../src/features/voice/voiceApproval.ts";
import { translate, uiCatalog } from "../src/locales/index.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { mockMacCalendarEnrollment } from "./helpers/mac-calendar.ts";
import { waitsForApproval } from "./helpers/wait-for-approval.ts";

const { TZ } = process.env;
process.env.TZ = "Europe/Berlin";
after(() => { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });

const owner = "owner@example.test", base = "https://calendar.example.test/work/", conflict = new Response(null, { status: 412 });
/** Languages put a narrow space before PM. */
const plain = (text: string) => text.replace(/\s/g, " ");
const lines = (card: ApprovalPart) => card.fields.map(({ label, value }) => `${label}: ${plain(value)}`);
const chat = (id: string): Chat => ({ id, title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null, running: false, waiting: null,
  pinned: false, memoryPaused: true, preview: "", privateSources: [] });

/** Runs a tool up to its card, answers that, and gives both back. */
async function asked(tools: ToolSpec[], name: string, args: Record<string, unknown>, decision: "approve" | "deny" = "approve") {
  const session = new RunSession(LOCAL_USER, chat("event-chat"), { provider: "test", id: "test", name: "Test" }, tools);
  try {
    const work = session.callTool(name, name, args, AbortSignal.timeout(5_000));
    let card: ApprovalPart | undefined;
    while (await waitsForApproval(session, work)) {
      const pending = session.current.parts?.find((part): part is ApprovalPart => part.type === "approval" && part.status === "pending");
      assert.ok(pending);
      if (pending.kind !== "read") card = structuredClone(pending);
      session.decide({ partId: pending.id, decision: pending.kind === "read" ? "approve" : decision });
    }
    return { card, result: await work };
  } finally { session.stop(); }
}

/** The check on outgoing data is not what these cards are about. It has its own test below. */
const trust = (id: "caldav-calendar" | "mac-calendar") => { user(LOCAL_USER).connections.find(({ app }) => app === id)!.disclosurePolicy = "trust"; };

/** One event on a CalDAV server, and what is written over it. */
async function calendarWith(t: TestContext, ...properties: string[]) {
  resetUser(LOCAL_USER);
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", "BEGIN:VEVENT", "UID:fixture", "DTSTAMP:20360101T000000Z", ...properties, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const written: string[] = [];
  const answer = (href: string, props: string) => new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>' + href +
    "</d:href><d:propstat><d:prop>" + props + "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>", { status: 207 });
  const broker = startTestBroker({ providerFetch: async (_url, init) => {
    if (init?.method === "PROPFIND") return answer("/work/", "<d:resourcetype><c:calendar/></d:resourcetype><d:displayname>Team</d:displayname>");
    if (init?.method === "GET") return new Response(ics, { headers: { etag: '"v1"' } });
    if (init?.method === "PUT") { written.push(String(init.body)); return new Response(null, { status: 204 }); }
    if (init?.method !== "REPORT") return conflict;
    // A server that lists every occurrence leaves the rule out, and gives a length in place of an end.
    const listed = String(init.body).includes("<c:expand") ? ics.replace(/RRULE:.*\r\n/, "RECURRENCE-ID:20370122T130000Z\r\n") : ics;
    return answer("/work/fixture.ics", '<d:getetag>"v1"</d:getetag><c:calendar-data><![CDATA[' + listed + "]]></c:calendar-data>");
  } });
  t.after(() => { clearCalDavCaches(); broker.close(); });
  await upsertDirectSecretAsync(LOCAL_USER, { app: "caldav-calendar", email: owner, password: "fixture-secret", caldavUrl: base });
  trust("caldav-calendar");
  const tools = buildCalDavCalendarTools();
  const days = { start: "2037-01-01T00:00:00Z", end: "2037-02-28T00:00:00Z" };
  return { written, async change(name: "edit" | "delete" | "create", args: Record<string, unknown>, expand_recurring = false, decision?: "deny") {
    const { result } = await asked(tools, "caldav_calendar_list_events", { ...days, expand_recurring });
    const edit_id = /edit_id: ([\da-f-]+)/.exec(result.text)?.[1];
    assert.ok(edit_id, result.text);
    const which = { edit: { edit_id }, delete: { event_href: base + "fixture.ics" }, create: {} }[name];
    const answered = await asked(tools, `caldav_calendar_${name}_event`, { ...which, ...args }, decision);
    assert.ok(answered.card, answered.result.text);
    if (!decision && name !== "delete") assert.equal(answered.result.isError, false, answered.result.text);
    return answered.card;
  } };
}

const thursday = ["SUMMARY:Design review", "DTSTART:20370122T130000Z", "DTEND:20370122T134500Z"];
const monday = { start: "2037-01-26T13:00:00Z", end: "2037-01-26T13:45:00Z" };
const without = (rows: string[]) => rows.filter(row => !/^(?:Action|Account|Calendar|Sensitive change|Privacy check): /.test(row));

it("writes times the way people do, in their language and time zone", () => {
  const now = Date.parse("2026-12-28T10:00:00Z"), say = (start: string, end?: string, locale = "en", zone?: string) => plain(eventTime({ start, end, zone }, locale, now));
  assert.equal(say("2027-01-21T14:00:00+01:00", "2027-01-21T14:45:00+01:00"), "Thursday, January 21, 2:00 to 2:45 PM");
  assert.equal(say("2027-01-21T13:00:00.000Z", "2027-01-21T13:45:00.000Z", "pt-BR"), "quinta-feira, 21 de janeiro, das 14:00 às 14:45");
  assert.equal(say("2027-01-21T13:00:00Z", "2027-01-21T13:45:00Z", "bg"), "четвъртък, 21 януари, от 14:00 до 14:45 ч.");
  assert.equal(say("2027-01-21T10:30:00Z", "2027-01-21T11:15:00Z"), "Thursday, January 21, 11:30 AM to 12:15 PM");
  assert.equal(say("2027-01-21T21:00:00Z", "2027-01-22T00:30:00Z"), "Thursday, January 21, 10:00 PM to Friday, January 22, 1:30 AM");
  assert.equal(say("2027-01-21T13:00:00Z", "2027-01-21T13:00:00Z"), "Thursday, January 21, 2:00 PM");
  assert.equal(say("2027-01-21T13:00:30Z", "2027-01-21T13:45:00Z"), "Thursday, January 21, 2:00:30 PM to 2:45:00 PM", "nothing of a time is left out");
  // Whole days end on the day before the end that calendars save.
  assert.equal(say("2027-01-21", "2027-01-22"), "Thursday, January 21, all day");
  assert.equal(say("2027-01-21", "2027-01-24"), "Thursday, January 21 to Saturday, January 23, all day");
  assert.equal(say("2027-01-21", "2027-01-24", "pt-BR"), "quinta-feira, 21 de janeiro até sábado, 23 de janeiro, o dia inteiro");
  // Another year is never left to guess.
  assert.equal(say("2028-01-21T13:00:00Z", "2028-01-21T13:45:00Z"), "Friday, January 21, 2028, 2:00 to 2:45 PM");
  assert.equal(say("2026-01-21", "2026-01-22"), "Wednesday, January 21, 2026, all day");
  // Without a zone, or with one that isn't known, the clock time stays as the event has it.
  assert.equal(say("2027-01-21T14:00:00", "2027-01-21T14:45:00"), "Thursday, January 21, 2:00 to 2:45 PM");
  assert.equal(say("2027-01-21T14:00:00", "2027-01-21T14:45:00", "en", "Fixture Time"), "Thursday, January 21, 2:00 to 2:45 PM (Fixture Time)");
  for (const odd of ["next Monday", "2027-02-31", ""]) assert.equal(say(odd, "later"), [odd, "later"].filter(Boolean).join(" → "), "an unreadable time stays as it was written");
});

it("shows a moved event with its old and its new time, and keeps the exact request", async t => {
  const { change, written } = await calendarWith(t, ...thursday);
  const card = await change("edit", monday);
  assert.equal(card.title, "Make this change with CalDAV Calendar?");
  assert.deepEqual(lines(card).slice(0, 6), [
    "Event: Design review", "Old time: Thursday, January 22, 2037, 2:00 to 2:45 PM", "New time: Monday, January 26, 2037, 2:00 to 2:45 PM",
    "Action: Change this event", "Account: " + owner, "Calendar: Team",
  ]);
  assert.ok(card.fields.every(({ value }) => !/[{}]|T\d\d:/.test(value)), JSON.stringify(card.fields));
  assert.deepEqual(JSON.parse(card.details!), { event: "Design review", when: "2037-01-22T13:00:00Z", calendar: "Team", attendees: [], changes: monday, version: '"v1"' });
  assert.equal(card.partial, undefined);
  assert.match(written[0]!, /DTSTART:20370126T130000Z/);
});

it("shows the end an event gets when only its start or its end changes", async t => {
  const lisbon = ["SUMMARY:Night shift", "DTSTART;TZID=Europe/Lisbon:20370321T200000", "DTEND;TZID=Europe/Lisbon:20370322T040000"];
  const { change, written } = await calendarWith(t, ...lisbon);
  // The clocks change that night.
  for (const changes of [{ start: "2037-03-28T20:00:00Z" }, { end: "2037-03-22T05:00:00Z" }]) {
    const card = await change("edit", changes);
    const [now] = occurrences(written.at(-1)!, new Date("2037-03-01"), new Date("2037-04-30"));
    assert.ok(now);
    assert.equal(card.fields.find(({ label }) => label === "New time")?.value, eventTime(now, "en"));
  }
});

it("gives a new title, place and notes their own lines, whole", async t => {
  const { change } = await calendarWith(t, ...thursday, "LOCATION:Room 2");
  const place = "Room 4, " + "second floor, ".repeat(60) + "by the stairs";
  const card = await change("edit", { title: "Design review with Ana", location: place, description: "Bring the drawings.\nAnd the samples." });
  assert.deepEqual(without(card.fields.map(({ label, value }) => `${label}: ${value.replace(/\u202f/g, " ")}`)), [
    "Event: Design review", "When: Thursday, January 22, 2037, 2:00 to 2:45 PM", "New title: Design review with Ana",
    "Old place: Room 2", "New place: " + place, "New notes: Bring the drawings.\nAnd the samples.",
  ]);
  // Clearing something is a change too.
  assert.ok(lines(await change("edit", { location: "", description: "" })).join("\n").includes("Old place: Room 2\nNew place: Left empty\nNew notes: Left empty"));
  // Long notes scroll in their own box. Only then can anything be cut, and the card says so.
  const notes = "Agenda. ".repeat(200), long = await change("edit", { description: notes });
  assert.ok(lines(long).includes("New notes: Shown in full below"));
  assert.equal(long.body, notes);
  assert.equal(long.partial, undefined);
  const huge = await change("edit", { description: "Agenda. ".repeat(2_600) }, false, "deny");
  assert.equal(huge.partial, true);
  assert.match(huge.body!, /800 more/);
  assert.equal(JSON.parse(huge.details!).changes.description.length, 20_800);
});

it("shows whole days without the day after them", async t => {
  const { change, written } = await calendarWith(t, "SUMMARY:Offsite", "DTSTART;VALUE=DATE:20370122", "DTEND;VALUE=DATE:20370124");
  const expected = ["Event: Offsite", "Old time: Thursday, January 22, 2037 to Friday, January 23, 2037, all day", "New time: Monday, January 26, 2037 to Tuesday, January 27, 2037, all day"];
  assert.deepEqual(without(lines(await change("edit", { start: "2037-01-26", end: "2037-01-28" }))), expected);
  // It keeps its two days.
  assert.deepEqual(without(lines(await change("edit", { start: "2037-01-26" }))), expected);
  const [now] = occurrences(written.at(-1)!, new Date("2037-01-01"), new Date("2037-02-28"));
  assert.deepEqual([now?.start, now?.end], ["2037-01-26", "2037-01-28"]);
});

it("says whether one event of a series or all of them change", async t => {
  const { change, written } = await calendarWith(t, ...thursday.slice(0, 2), "DURATION:PT45M", "RRULE:FREQ=WEEKLY;COUNT=4");
  const one = lines(await change("edit", monday, true));
  assert.deepEqual(one.slice(0, 4), ["Event: Design review", "Old time: Thursday, January 22, 2037, 2:00 to 2:45 PM",
    "New time: Monday, January 26, 2037, 2:00 to 2:45 PM", "Action: Change only this event, not a whole series"]);
  assert.match(written[0]!, /RECURRENCE-ID:20370122T130000Z/);
  const later = { start: "2037-01-22T14:00:00Z", end: "2037-01-22T14:45:00Z" };
  assert.deepEqual(lines(await change("edit", later)).slice(0, 4), ["Event: Design review", "Old time: Thursday, January 22, 2037, 2:00 to 2:45 PM (first of the series)",
    "New time: Thursday, January 22, 2037, 3:00 to 3:45 PM (first of the series)", "Action: Change the entire series"]);
  const gone = await change("delete", {}, false, "deny");
  assert.deepEqual(lines(gone).slice(0, 3), ["Event: Design review", "When: Thursday, January 22, 2037, 2:00 to 2:45 PM (first of the series)", "Action: Delete the entire series"]);
  assert.equal(JSON.parse(gone.details!).recurrence, "FREQ=WEEKLY;COUNT=4");
});

it("names the guests and who may hear about a change", async t => {
  const { change } = await calendarWith(t, ...thursday, "ORGANIZER:mailto:" + owner, "ATTENDEE;CN=Ana:mailto:ana@example.test", "ATTENDEE:mailto:ben@example.test");
  const people = ["Guests: Ana <ana@example.test>, ben@example.test", "May receive an update: ana@example.test, ben@example.test"];
  const card = await change("edit", monday);
  assert.equal(card.kind, "invite");
  assert.deepEqual(without(lines(card)).slice(3), people);
  const gone = await change("delete", {}, false, "deny");
  assert.ok(lines(gone).includes("May receive a cancellation: ana@example.test, ben@example.test"));
  const invite = await change("create", { title: "Kickoff", ...monday, location: "Room 4", description: "Bring ideas.", attendees: ["ana@example.test"] }, false, "deny");
  assert.deepEqual(without(lines(invite)), ["Event: Kickoff", "When: Monday, January 26, 2037, 2:00 to 2:45 PM", "Place: Room 4", "Notes: Bring ideas.", "Guests: ana@example.test"]);
  const whole = await change("create", { title: "Offsite", start: "2037-01-26", end: "2037-01-27", all_day: true }, false, "deny");
  assert.deepEqual(without(lines(whole)), ["Event: Offsite", "When: Monday, January 26, 2037, all day"]);
  // Voice asks its own question. What the card says stays on screen.
  for (const { code } of SUPPORTED_LOCALES) {
    const { speech } = approvalPrompt({ ...card, body: "private notes" }, (key, vars) => translate(code, key, vars), code);
    assert.ok(uiCatalog(code)["common.yes"] && speech.length < 200, speech);
    assert.doesNotMatch(speech, /Design|Ana|2037|14:00|2:00|private|example/);
  }
});

/** One event in a calendar on the Mac, and what the Mac is asked to change. */
async function macCalendarWith(t: TestContext, title = "Design review") {
  resetUser(LOCAL_USER);
  const broker = startTestBroker();
  t.after(() => { clearMacCalendarCaches(); broker.close(); });
  t.mock.method(MacCalendar.prototype, "available", () => true);
  await mockMacCalendarEnrollment(t, broker.client)("Work");
  const event = { key: "b".repeat(64), version: "a".repeat(64), summary: title, start: "2037-01-22T13:00:00Z", end: "2037-01-22T13:45:00Z", location: "Room 2", editable: true };
  const sent: Record<string, unknown>[] = [];
  t.mock.method(MacCalendar.prototype, "run", async (request: Record<string, unknown>) => request.op === "list" ? { events: [event] } : (sent.push(request), { ok: true }));
  const tools = buildMacCalendarTools();
  return { event, sent, tools, async change(name: string, args: Record<string, unknown>) {
    const { result } = await asked(tools, "mac_calendar_list_events", { start: "2037-01-01T00:00:00Z", end: "2037-02-28T00:00:00Z" });
    const event_id = /event_id: ([\da-f-]+)/.exec(result.text)?.[1];
    const { card, result: { isError, text } } = await asked(tools, `mac_calendar_${name}_event`, name === "create" ? args : { event_id, ...args });
    assert.ok(card && !isError, text);
    return { ...card, event_id };
  } };
}

it("shows Mac Calendar changes as the Mac saves them, in every language", async t => {
  const { event, sent, change } = await macCalendarWith(t);
  trust("mac-calendar");
  const local = { start: "2037-01-26T14:00:00+01:00", end: "2037-01-26T14:45:00+01:00" };
  const card = await change("edit", local);
  assert.deepEqual(without(lines(card)), ["Event: Design review", "Old time: Thursday, January 22, 2037, 2:00 to 2:45 PM", "New time: Monday, January 26, 2037, 2:00 to 2:45 PM", "Place: Room 2"]);
  // The Mac's own name for the event is a fingerprint: out of the lines, and kept in the full request.
  assert.deepEqual(JSON.parse(card.details!), { event: "Design review", when: event.start, end: event.end, location: "Room 2", changes: local, key: event.key, version: event.version });
  assert.ok(!lines(card).some(line => line.includes(event.key)));
  assert.ok(lines(card).some(line => line.startsWith("Sensitive change: ") && line.endsWith(" · only this event")));
  assert.equal(card.actionScopes?.[0]?.target, event.key);
  assert.deepEqual(sent[0]?.changes, { start: "2037-01-26T13:00:00.000Z", end: "2037-01-26T13:45:00.000Z" });
  // The Mac keeps the end when only the start changes.
  assert.ok(lines(await change("edit", { start: "2037-01-22T13:15:00Z" })).includes("New time: Thursday, January 22, 2037, 2:15 to 2:45 PM"));
  assert.deepEqual(without(lines(await change("delete", {}))), ["Event: Design review", "When: Thursday, January 22, 2037, 2:00 to 2:45 PM", "Place: Room 2"]);
  assert.deepEqual(without(lines(await change("create", { title: "Offsite", start: "2037-01-26", end: "2037-01-28", all_day: true }))),
    ["Event: Offsite", "When: Monday, January 26, 2037 to Tuesday, January 27, 2037, all day"]);
  for (const [locale, was, now] of [["pt-BR", "Horário atual", "Novo horário: segunda-feira, 26 de janeiro de 2037, das 14:00 às 14:45"], ["bg", "Досегашна дата и час", "Нова дата и час: понеделник, 26 януари 2037 г., от 14:00 до 14:45 ч."]] as const) {
    user(LOCAL_USER).settings.locale = locale;
    const rows = lines(await change("edit", local));
    assert.ok(rows[1]?.startsWith(was), rows[1]);
    assert.equal(rows[2], now);
  }
});

it("does not take the random id of an event for a private number", async t => {
  const { randomUUID } = crypto;
  const { mock } = t.mock.method(crypto, "randomUUID", () => "41738105" + randomUUID().slice(8));
  syncBuiltinESMExports();
  t.after(() => { mock.restore(); syncBuiltinESMExports(); });
  const { event, tools, change } = await macCalendarWith(t, "Call 55501234");
  const checked = (card: ApprovalPart) => card.fields.find(({ label }) => label === "Privacy check")?.value ?? "";
  const moved = await change("edit", monday);
  assert.match(moved.event_id!, /^41738105-/);
  assert.match(checked(moved), /^Unverified/);
  assert.equal(moved.actionScopes?.[0]?.target, event.key);
  assert.equal(checked(await change("delete", {})), "");
  // What the change itself says is still checked, and so is an id that belongs to no event.
  assert.match(checked(await change("edit", { location: "Room 55501234" })), /^Sensitive data/);
  const edit = tools.find(({ name }) => name === "mac_calendar_edit_event")!;
  assert.deepEqual(edit.disclosurePayload?.({ event_id: "55501234", ...monday }, { userId: LOCAL_USER, chatId: "event-chat", chatTitle: "Fixture", projectId: null, memoryAllowed: false }), { event_id: "55501234", ...monday });
});

it("shows when an event for Google Calendar through Composio is, unless its arguments leave that open", async () => {
  resetUser(LOCAL_USER);
  Object.assign(user(LOCAL_USER).connections.find(({ app }) => app === "google-calendar")!, { state: "ready", access: "ask", disclosurePolicy: "trust",
    accounts: [{ id: "fixture", composioId: "ca_fixture", status: "active", connectedAt: 1, label: "Fixture" }] });
  const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const tools = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }], async () => ({ text: "{}", structured: {} }));
  const create = async (...events: Record<string, unknown>[]) => {
    const { card, result } = await asked(tools, batch, { tools: events.map(event => ({ tool_slug: "GOOGLECALENDAR_CREATE_EVENT", arguments: { calendar_id: "primary", summary: "Kickoff", ...event } })) }, "deny");
    assert.ok(card, result.text);
    return card;
  };
  const start_datetime = "2037-01-26T08:00:00", timezone = "America/New_York", expected = ["Event: Kickoff", "When: Monday, January 26, 2037, 2:00 to 2:45 PM"];
  for (const time of [{ start_datetime, timezone, event_duration_minutes: 45 }, { start_datetime, timezone, end_datetime: "2037-01-26T08:45:00" },
    { start_datetime: monday.start, end_datetime: monday.end }]) {
    const card = await create(time);
    assert.deepEqual(lines(card).slice(0, 2), expected);
    assert.ok(!lines(card).some(row => /T\d\d:|New_York/.test(row)), JSON.stringify(card.fields));
    assert.ok(card.details!.includes(time.start_datetime));
  }
  assert.equal(lines(await create({ start_date: "2037-01-26", end_date: "2037-01-27" }))[1], "When: Monday, January 26, 2037, all day");
  // Which clock, or how long, is for Google Calendar to decide here, so the card shows what it is given.
  for (const open of [{ start_datetime, event_duration_minutes: 45 }, { start_datetime, timezone }, { start_datetime: monday.start, end_datetime: monday.end, timezone }]) {
    assert.ok(lines(await create(open)).includes("Start datetime: " + open.start_datetime));
  }
  const two = lines(await create({ start_datetime, timezone, event_duration_hour: 1 }, { start_date: "2037-01-27", end_date: "2037-01-28", summary: "Offsite" }));
  assert.ok(two.includes("Step 1: When: Monday, January 26, 2037, 2:00 to 3:00 PM") && two.includes("Step 2: Event: Offsite"), two.join("\n"));
});
