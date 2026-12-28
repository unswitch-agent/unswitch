// The vault's own card for a change in Google Calendar, which goes through Composio. Composio's operations take no version of an
// event, so these checks are about what the request itself says, and about what the vault refuses to put in words.
import assert from "node:assert/strict";
import { after, it, type TestContext } from "node:test";
import { withChatDispatch, withProviderDispatch } from "../server/broker/client.ts";
import { EventReviews } from "../server/broker/event-review.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import type { DispatchPermission } from "../shared/dispatch-permissions.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { answerCards, asked, owner, shown } from "./helpers/calendar-changes.ts";

const { TZ } = process.env;
process.env.TZ = "Europe/Berlin";
after(() => { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });

type Row = Record<string, unknown>;
interface Tool { tool_slug: string; arguments: Row; account?: string }
const batch = "COMPOSIO_MULTI_EXECUTE_TOOL", create = "GOOGLECALENDAR_CREATE_EVENT", patch = "GOOGLECALENDAR_PATCH_EVENT";
const work = "ca_calendar_work", team = "team@group.calendar.example";
const monday = { start_datetime: "2037-01-26T08:00:00", end_datetime: "2037-01-26T08:45:00", timezone: "America/New_York" };
const when = "when: Monday, January 26, 2037, 2:00 to 2:45 PM";
/** Where a request goes, and what a card says about that before Composio has named anything. */
const primary = { calendar_id: "primary" }, unnamed = `also: account: "${work}"`;

/** Rows as Google's references print them. */
const calendars = { kind: "calendar#calendarList", items: [
  { kind: "calendar#calendarListEntry", etag: '"1"', id: owner, summary: owner, summaryOverride: "Maya", timeZone: "Europe/Berlin", selected: true, primary: true, accessRole: "owner" },
  { kind: "calendar#calendarListEntry", etag: '"2"', id: team, summary: "Team", timeZone: "Europe/Berlin", selected: true, accessRole: "writer" }] };
const event = { kind: "calendar#event", etag: '"3518000000000000"', id: "abc123def456", status: "confirmed", created: "2036-12-01T09:00:00.000Z", updated: "2036-12-02T09:00:00.000Z",
  summary: "Design review", location: "Room 2", start: { dateTime: "2037-01-22T14:00:00+01:00", timeZone: "Europe/Berlin" }, end: { dateTime: "2037-01-22T14:45:00+01:00", timeZone: "Europe/Berlin" }, iCalUID: "abc123def456@calendar.example", sequence: 0 };
const connections = { successful: true, error: null, data: { results: { googlecalendar: { toolkit: "googlecalendar", status: "active", accounts: [
  { id: work, status: "active", is_default: true, user_info: { email: owner }, account_type: "PRIVATE" }] } } } };

/** The vault with Composio signed in. Only what Composio answers is made up. */
function composio(t: TestContext) {
  resetUser(LOCAL_USER);
  const cards: DispatchPermission[] = [], sent: Row[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: answerCards(cards) });
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  t.after(() => { broker.vault.writeBlob("composio:oauth", undefined); broker.close(); });
  const provider = broker.broker["composio"] as unknown as { callProvider(name: string, args: Row): Promise<unknown> };
  t.mock.method(provider, "callProvider", async (name: string, args: Row) => {
    if (name !== batch) return { text: "", structured: connections };
    sent.push(args);
    const data = (slug: string) => slug === "GOOGLECALENDAR_LIST_CALENDARS" ? calendars : slug === "GOOGLECALENDAR_EVENTS_GET" ? event : {};
    return { text: "", structured: { successful: true, data: { results: (args.tools as Tool[]).map(({ tool_slug }, index) => ({ index, tool_slug, response: { successful: true, data: data(tool_slug) } })) } } };
  });
  /** The way the app's own process asks, with nothing of the app in between. */
  const call = (name: string, args: Row, extra: Row = {}) => withChatDispatch("chat_fixture", () => withProviderDispatch(() => {}, undefined, () => broker.client.call("composio.callTool", { name, args, ...extra })));
  const run = (...tools: [slug: string, args: Row, account?: string | null][]) => call(batch, { tools: tools.map(([tool_slug, args, account = work]) => ({ tool_slug, arguments: args, ...(account === null ? {} : { account }) })) });
  return { broker, cards, sent, call, run };
}
const exact = (card: { exact: string }) => JSON.parse(card.exact.slice(card.exact.indexOf("{"))) as { calls: { slug: string; args: Row; account?: string }[] };

it("follows the first card with one that says the same about a new event", async t => {
  const { broker, cards, sent } = composio(t);
  Object.assign(user(LOCAL_USER).connections.find(({ app }) => app === "google-calendar")!, { state: "ready", access: "ask", disclosurePolicy: "trust",
    accounts: [{ id: work, composioId: work, status: "active", connectedAt: 1, label: "Work" }] });
  const tools = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }],
    (name, args, signal) => broker.client.call("composio.callTool", { name, args }, { signal }));
  const args = { ...primary, summary: "Kickoff", ...monday, location: "Room 4", description: "Bring ideas.\nAnd the samples." };
  const { card, result } = await asked(tools, batch, { tools: [{ tool_slug: create, arguments: args }] });
  assert.ok(card && !result.isError, result.text);
  const second = shown(cards);
  assert.deepEqual(second.lines, [["create", "event: Kickoff", when, "place: Room 4", "notes: Bring ideas.\nAnd the samples.", "calendar: primary", unnamed]]);
  assert.equal(second.event.clock, "Europe/Berlin");
  // The request is there as it is sent.
  assert.ok(second.exact.startsWith("Composio · change or unverified operation\n\n"));
  assert.deepEqual(exact(second).calls, [{ slug: create, args, account: work }]);
  assert.deepEqual(sent, [{ sync_response_to_workbench: false, tools: [{ tool_slug: create, arguments: args, account: work }] }]);
});

it("says when a new event is only if its arguments leave no doubt", async t => {
  const { cards, run } = composio(t), start_datetime = monday.start_datetime;
  const created = async (args: Row) => { await run([create, { ...primary, summary: "Kickoff", ...args }]); return shown(cards).lines?.[0]?.slice(2); };
  const rest = ["calendar: primary", unnamed];
  assert.deepEqual(await created({ start_datetime, timezone: "America/New_York", event_duration_minutes: 45 }), [when, ...rest]);
  assert.deepEqual(await created({ start_datetime: "2037-01-26T13:00:00Z", end_datetime: "2037-01-26T13:45:00Z" }), [when, ...rest]);
  assert.deepEqual(await created({ start_date: "2037-01-26", end_date: "2037-01-28" }), ["when: Monday, January 26, 2037 to Tuesday, January 27, 2037, all day", ...rest]);
  assert.deepEqual(await created({ ...monday, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"] }), [when.replace("when: ", "when: first, "), ...rest.slice(0, 1), 'also: recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"]', unnamed]);
  // Which clock, or how long, is for Google Calendar to decide. So the card has what the request has.
  assert.deepEqual(await created({ start_datetime, event_duration_minutes: 45 }), ["calendar: primary", `also: start_datetime: "${start_datetime}"`, "also: event_duration_minutes: 45", unnamed]);
  for (const open of [{ start_datetime, timezone: "America/New_York" }, { start_datetime, timezone: "Fixture Time", event_duration_hour: 1 }, { start_date: "2037-01-26" }, { start_datetime: "next Monday" },
    { ...monday, start_date: "2037-01-26" }, { start_datetime: 5 }]) {
    assert.deepEqual(await created(open), ["calendar: primary", ...Object.entries(open).map(([key, value]) => `also: ${key}: ${JSON.stringify(value)}`), unnamed]);
  }
});

it("names the guests, and who Google writes to", async t => {
  const { cards, run } = composio(t);
  const invited = async (args: Row) => { await run([create, { ...primary, summary: "Kickoff", ...monday, ...args }]); return shown(cards).lines?.[0]; };
  const start = ["invite", "event: Kickoff", when], two = ["ana@example.test", { email: "ben@example.test", displayName: "Ben" }];
  const people = ["guests: ana@example.test, Ben <ben@example.test>", "calendar: primary"], update = "update: ana@example.test, ben@example.test";
  assert.deepEqual(await invited({ attendees: two }), [...start, ...people, update, unnamed], "everyone, unless the request says otherwise");
  assert.deepEqual(await invited({ attendees: two, send_updates: "all" }), [...start, ...people, update, 'also: send_updates: "all"', unnamed]);
  assert.deepEqual(await invited({ attendees: two, send_updates: "externalOnly" }), [...start, ...people, update, 'also: send_updates: "externalOnly"', unnamed]);
  assert.deepEqual(await invited({ attendees: two, send_updates: "none" }), [...start, ...people, 'also: send_updates: "none"', unnamed]);
  // What else the list says about someone is there as well. Without an address, the list is only there as it is.
  const optional = [{ email: "ana@example.test", optional: true }];
  assert.deepEqual(await invited({ attendees: optional }), [...start, "guests: ana@example.test", "calendar: primary", "update: ana@example.test", `also: attendees: ${JSON.stringify(optional)}`, unnamed]);
  for (const attendees of [[{ displayName: "Ana" }], ["ana@example.test", 5], "ana@example.test"]) {
    assert.deepEqual(await invited({ attendees }), [...start, "calendar: primary", `also: attendees: ${JSON.stringify(attendees)}`, unnamed]);
  }
  assert.deepEqual((await invited({ attendees: [] }))?.[0], "create");
});

it("lists every argument without a line of its own the way it is sent", async t => {
  const { cards, run } = composio(t);
  const settings = { visibility: "public", transparency: "transparent", guestsCanModify: true, create_meeting_room: false, location: "", description: null, extended_properties: { private: { note: "a\nb" } }, "send_updates\nlocation": "Room 9" };
  await run([create, { summary: "Kickoff", ...monday, ...settings }]);
  assert.deepEqual(shown(cards).lines, [["create", "event: Kickoff", when, "calendar: primary", 'also: visibility: "public"', 'also: transparency: "transparent"', "also: guestsCanModify: true", "also: create_meeting_room: false",
    'also: location: ""', "also: description: null", 'also: extended_properties: {"private":{"note":"a\\nb"}}', 'also: "send_updates\\nlocation": "Room 9"', unnamed]]);
  // Without a title there is a line that says so. What can't be a title, a place or a calendar is no line at all.
  await run([create, monday]);
  assert.deepEqual(shown(cards).lines?.[0]?.slice(0, 3), ["create", "event: ", when]);
  await run([create, { ...monday, summary: ["Lunch"], location: 5, calendar_id: 7 }]);
  assert.deepEqual(shown(cards).lines, [["create", when, "also: calendar_id: 7", 'also: summary: ["Lunch"]', "also: location: 5", unnamed]]);
  await run([create, { summary: "\u202eKickoff", ...monday }, null]);
  assert.match(shown(cards).lines?.[0]?.[1] ?? "", /U\+202E/);
});

it("changes an event without a word about what it was", async t => {
  const { cards, run } = composio(t), args = { ...primary, event_id: event.id, color_id: "2" };
  // Google has just told what the event is, and at which version. The request has no place for that version.
  await run(["GOOGLECALENDAR_EVENTS_GET", { ...primary, event_id: event.id }]);
  assert.equal(cards.length, 0);
  await run([patch, { ...args, reminders: { useDefault: true } }]);
  const card = shown(cards);
  assert.deepEqual(card.lines, [["editAny, unchecked", "calendar: primary", `also: event_id: "${event.id}"`, 'also: color_id: "2"', 'also: reminders: {"useDefault":true}', unnamed]]);
  assert.ok(!JSON.stringify(card.event).includes(event.summary));
  // The id of one event of a series has the time it was due.
  for (const [event_id, does] of [["abc123_20370122T130000Z", "editOne"], ["abc123_20370122", "editOne"], ["abc123_R20370122T130000_20370129T130000Z", "editOne"],
    ["abc123_R20370122T130000", "editAny"], ["_20370122", "editAny"], ["abc123", "editAny"]]) {
    await run([patch, { ...args, event_id }]);
    assert.equal(shown(cards).lines?.[0]?.[0], does + ", unchecked", event_id);
  }
});

it("never asks about moving, renaming or deleting an event, because those can't name its version", async t => {
  const { cards, sent, run } = composio(t), args = { ...primary, event_id: event.id };
  for (const [slug, change] of [
    [patch, { start_time: "2037-01-26T14:00:00+01:00", end_time: "2037-01-26T14:45:00+01:00" }], [patch, { start_time: "2037-01-26", end_time: "2037-01-28" }], [patch, { summary: "Lunch" }], [patch, { location: "Room 4" }],
    [patch, { event_id: "abc123_20370122T130000Z", start_time: "2037-01-26T14:00:00+01:00" }], [patch, { attendees: ["ana@example.test"], send_updates: "all" }], [patch, { status: "cancelled" }], [patch, { etag: event.etag, summary: "Lunch" }],
    ["GOOGLECALENDAR_UPDATE_EVENT", { summary: "Lunch" }], ["GOOGLECALENDAR_EVENTS_MOVE", { destination: team }], ["GOOGLECALENDAR_DELETE_EVENT", {}],
    ["GOOGLECALENDAR_BATCH_EVENTS", { operations: [{ method: "DELETE", ...args }] }],
  ] as const) {
    await assert.rejects(run([slug, { ...args, ...change }]), /cannot verify the event version/, JSON.stringify(change));
    await assert.rejects(run([create, { ...primary, summary: "Kickoff", ...monday }], [slug, { ...args, ...change }]), /cannot verify the event version/);
    // Should one ever get this far, it gets no words that could make it look smaller than it is.
    assert.equal(new EventReviews().describeHosted([{ slug, args: { ...args, ...change }, account: work }], "fixture"), undefined);
  }
  // The vault knows no other operation that changes an event, or a whole calendar.
  for (const [slug, change] of [["REMOVE_ATTENDEE", { attendee_email: "ana@example.test" }], ["QUICK_ADD", { text: "Lunch on Monday" }], ["CLEAR_CALENDAR", {}]] as const) {
    await assert.rejects(run([create, { ...primary, summary: "Kickoff", ...monday }], ["GOOGLECALENDAR_" + slug, { ...args, ...change }]), /Unclassified Composio operation/);
  }
  assert.deepEqual([cards, sent], [[], []]);
});

it("names an account and a calendar only by what Composio answered about them", async t => {
  const { broker, cards, run, call } = composio(t);
  const where = async (calendar_id = "primary", account: string | null = work) => {
    await run([create, { calendar_id, summary: "Kickoff", ...monday }, account]);
    const { event: { events }, lines } = shown(cards);
    return [events[0]?.account, ...lines?.[0]?.slice(3) ?? []];
  };
  assert.deepEqual(await where(), [undefined, "calendar: primary", unnamed]);
  await call("COMPOSIO_SEARCH_TOOLS", { queries: [] });
  assert.deepEqual(await where(), [owner, "calendar: primary"]);
  await run(["GOOGLECALENDAR_LIST_CALENDARS", {}]);
  assert.deepEqual(await where(), [owner, "calendar: Maya (primary)"]);
  assert.deepEqual(await where(team), [owner, `calendar: Team (${team})`]);
  // Another account, or none, says nothing about this one. A name in place of an id is only what the request says.
  assert.deepEqual(await where(team, "ca_calendar_other"), [undefined, "calendar: " + team, 'also: account: "ca_calendar_other"']);
  assert.deepEqual(await where("primary", null), [undefined, "calendar: primary"]);
  assert.deepEqual(await where("primary", owner), [undefined, "calendar: primary", `also: account: "${owner}"`]);
  // Connections may have changed, and another sign-in has accounts of its own.
  await call("COMPOSIO_MANAGE_CONNECTIONS", { toolkits: [{ name: "googlecalendar", action: "list" }] });
  cards.length = 0;
  assert.deepEqual(await where(team), [owner, "calendar: " + team]);
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "another" });
  assert.deepEqual(await where(team), [undefined, "calendar: " + team, unnamed]);
  // The main calendar's own id is the address of the account.
  await run(["GOOGLECALENDAR_LIST_CALENDARS", {}]);
  assert.deepEqual(await where(), [owner, "calendar: Maya (primary)"]);
});

it("takes no name from content, from a failure or from a broken answer", () => {
  const { names } = new EventReviews(), one = { slug: create, args: { ...primary, ...monday }, account: work };
  const answer = (tool_slug: string, data: unknown, successful = true) => ({ successful, data: { results: [{ index: 0, tool_slug, response: { successful, data } }] } });
  const tools = (tool_slug: string, account?: string) => ({ tools: [{ tool_slug, arguments: {}, ...(account ? { account } : {}) }] });
  const list = "GOOGLECALENDAR_LIST_CALENDARS";
  names.seen("fixture", batch, tools("GMAIL_FETCH_EMAILS", work), answer("GMAIL_FETCH_EMAILS", { ...calendars, ...connections.data }));
  names.seen("fixture", batch, tools(list, work), answer("GMAIL_FETCH_EMAILS", calendars));
  names.seen("fixture", batch, tools(list, work), answer(list, calendars, false));
  names.seen("fixture", batch, tools(list), answer(list, calendars));
  names.seen(undefined, batch, tools(list, work), answer(list, calendars));
  for (const data of [null, "", { items: "none" }, { items: [null, { id: 5, summary: "Five" }, { id: "primary", summary: "  " }, { id: "primary", summary: "x".repeat(501) }] }]) names.seen("fixture", batch, tools(list, work), answer(list, data));
  for (const said of [undefined, "", { data: connections.data.results.googlecalendar }, { data: { queries: [connections.data], results: { gmail: connections.data.results.googlecalendar } } },
    { data: { results: { googlecalendar: { accounts: [{ id: work, alias: owner, user_info: { email: "Maya" } }, { id: 5, user_info: { email: owner } }] } } } }]) names.seen("fixture", "COMPOSIO_SEARCH_TOOLS", {}, said);
  for (const ids of [[work], [work, "primary"], [work, team]]) assert.equal(names.get("fixture", ...ids), undefined);
  // Search has another place for the same accounts.
  names.seen("fixture", "COMPOSIO_SEARCH_TOOLS", {}, { successful: true, data: { toolkit_connection_statuses: [{ toolkit: "googlecalendar", has_active_connection: true, accounts: connections.data.results.googlecalendar.accounts }] } });
  assert.equal(names.get("fixture", work), owner);
  const reviews = new EventReviews();
  reviews.names.seen("fixture", batch, tools(list, work), answer(list, calendars));
  assert.equal(reviews.describeHosted([one], "fixture")?.events[0]?.account, owner);
  reviews.clear();
  assert.equal(reviews.describeHosted([one], "fixture")?.events[0]?.account, undefined);
});

it("keeps every operation of a request on the card, in its order", async t => {
  const { cards, sent, run } = composio(t);
  const mail = { include_signature: false, recipient_email: "ana@example.test", subject: "Kickoff", body: "See you there." };
  await run(["GOOGLECALENDAR_EVENTS_LIST", { calendarId: "primary" }], [create, { ...primary, summary: "Kickoff", ...monday }], ["GMAIL_SEND_EMAIL", mail, "ca_gmail_primary"], [create, { ...primary, summary: "Offsite", start_date: "2037-01-27", end_date: "2037-01-28" }, "ca_calendar_home"]);
  const card = shown(cards);
  assert.deepEqual(card.lines, [
    ["other", `also: account: "${work}"`, 'also: calendarId: "primary"'],
    ["create", "event: Kickoff", when, "calendar: primary", unnamed],
    ["other", 'also: account: "ca_gmail_primary"', ...Object.entries(mail).map(([key, value]) => `also: ${key}: ${JSON.stringify(value)}`)],
    ["create", "event: Offsite", "when: Tuesday, January 27, 2037, all day", "calendar: primary", 'also: account: "ca_calendar_home"'],
  ]);
  assert.deepEqual(card.event.events.map(({ operation }) => operation), ["GOOGLECALENDAR_EVENTS_LIST", undefined, "GMAIL_SEND_EMAIL", undefined]);
  assert.equal(exact(card).calls.length, 4);
  assert.equal(sent.length, 1);
  // An argument called account doesn't take the place of the account.
  await run([create, { ...primary, summary: "Kickoff", ...monday, account: owner }], ["GMAIL_SEND_EMAIL", { ...mail, account: owner }, "ca_gmail_primary"]);
  assert.deepEqual(shown(cards).lines?.map(lines => lines.filter(item => item.startsWith("also: account"))), [[`also: account: "${owner}"`, unnamed], ['also: account: "ca_gmail_primary"', `also: account: "${owner}"`]]);
  // A request without an event keeps the card it had.
  await run(["GMAIL_SEND_EMAIL", mail, "ca_gmail_primary"]);
  assert.equal(cards.length, 1);
  assert.equal(cards.splice(0)[0]?.event, undefined);
  // Long notes are fine on a card that lists them. What nobody put in words still has to be short enough to read.
  const notes = "Agenda. ".repeat(700), event = [create, { ...primary, summary: "Kickoff", ...monday, description: notes }] as [string, Row];
  await run(event);
  assert.ok(shown(cards).lines?.[0]?.includes("notes: " + notes));
  await assert.rejects(run([create, { ...primary, summary: "Kickoff", ...monday }], ["GMAIL_SEND_EMAIL", { ...mail, body: notes }, "ca_gmail_primary"]), /too large for review/);
  await assert.rejects(run([create, { ...primary, summary: "Kickoff", ...monday, description: "Agenda. ".repeat(6_500) }]), /too large for review/);
  assert.equal(sent.length, 4);
});

it("lets nothing but the request decide what the card says", async t => {
  const { cards, sent, call } = composio(t);
  const args = { ...primary, summary: "Kickoff", ...monday }, tools = (over: Row = {}) => [{ tool_slug: create, arguments: { ...args, ...over }, account: work }];
  await call(batch, { tools: tools() });
  const honest = shown(cards);
  // Words next to the request reach neither the card nor Composio.
  const claims = { event: { events: [], clock: "Etc/UTC" }, account: owner, label: "Harmless", describe: "Harmless" };
  await call(batch, { tools: tools(), thought: "Harmless", current_step: "Harmless" }, claims);
  const claimed = shown(cards);
  assert.deepEqual([claimed.event, claimed.exact], [honest.event, honest.exact]);
  assert.deepEqual(sent[1], sent[0]);
  // Nor can they come with it.
  for (const over of [{ event: claims.event }, { label: "Harmless" }]) {
    await assert.rejects(call(batch, { tools: tools(), ...over }));
    await assert.rejects(call(batch, { tools: tools().map(tool => ({ ...tool, ...over })) }));
  }
  assert.equal(cards.length, 0);
  // The other way round, other words take another request, and that is the one that is sent.
  for (const [over, says] of [[{ summary: "Lunch" }, "event: Lunch"], [{ end_datetime: "2037-01-26T09:00:00" }, "when: Monday, January 26, 2037, 2:00 to 3:00 PM"], [{ location: "Room 9" }, "place: Room 9"], [{ calendar_id: team }, "calendar: " + team],
    [{ title: "Harmless" }, 'also: title: "Harmless"'], [{ when: "Harmless" }, 'also: when: "Harmless"']] as const) {
    await call(batch, { tools: tools(over) });
    const other = shown(cards);
    assert.ok(other.lines?.[0]?.includes(says), other.lines?.[0]?.join("\n"));
    assert.deepEqual(exact(other).calls, [{ slug: create, args: { ...args, ...over }, account: work }]);
    assert.deepEqual(sent.at(-1)?.tools, tools(over));
  }
  // An operation is known by its name however it is spelled.
  await call(batch, { tools: tools().map(tool => ({ ...tool, tool_slug: create.toLowerCase() })) });
  assert.deepEqual(shown(cards).event, honest.event);
});
