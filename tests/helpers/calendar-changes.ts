// Runs the real calendar tools up to the calendar itself, which is made up, and keeps every card that comes on the way.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { MacCalendar } from "../../server/broker/mac-calendar.ts";
import { buildCalDavCalendarTools, clearCalDavCaches } from "../../server/connectors/direct/caldav.ts";
import type { MacEvent } from "../../server/connectors/direct/mac-calendar-protocol.ts";
import { buildMacCalendarTools, clearMacCalendarCaches } from "../../server/connectors/direct/mac-calendar.ts";
import { upsertDirectSecretAsync } from "../../server/connectors/direct/store.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { RunSession } from "../../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../../server/store/db.ts";
import type { DispatchPermission } from "../../shared/dispatch-permissions.ts";
import type { EventLine, EventReview } from "../../shared/event-review.ts";
import { eventTime } from "../../shared/event-time.ts";
import type { ApprovalPart, Chat } from "../../shared/types.ts";
import { startTestBroker } from "./broker-harness.ts";
import { mockMacCalendarEnrollment } from "./mac-calendar.ts";
import { waitsForApproval } from "./wait-for-approval.ts";

export const owner = "owner@example.test", base = "https://calendar.example.test/work/";
const conflict = new Response(null, { status: 412 });
/** Languages put a narrow space before PM. */
export const plain = (text: string) => text.replace(/\s/g, " ");
const line = (item: EventLine, clock: string) => item.name + ": " + ("text" in item ? item.text : "count" in item ? item.count
  : (item.first ? "first, " : "") + plain(eventTime(item.times, "en", undefined, clock)));
/** Every event on the card: what happens to it, then its lines. */
export const told = (event: EventReview | undefined) => event?.events.map(one => [one.does + (one.unchecked ? ", unchecked" : ""), ...one.lines.map(item => line(item, event.clock))]);
/** The one card that came since the last time, and the request it showed. */
export function shown(cards: DispatchPermission[]) {
  const [card] = cards.splice(0);
  assert.ok(card?.onceOnly && card.event, JSON.stringify(card));
  assert.equal(cards.length, 0);
  return { event: card.event, lines: told(card.event), exact: card.category };
}

/** Says yes to the vault's own cards. A change is approved just once. */
export const answerCards = (cards: DispatchPermission[]) => async (card: DispatchPermission) => {
  if (!card.onceOnly) return "always" as const;
  cards.push(structuredClone(card));
  return "once" as const;
};
const chat = (id: string): Chat => ({ id, title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null, running: false, waiting: null,
  pinned: false, memoryPaused: true, preview: "", privateSources: [] });

/** Runs a tool up to its card, answers that, and gives both back. */
export async function asked(tools: ToolSpec[], name: string, args: Record<string, unknown>, decision: "approve" | "deny" = "approve") {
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

/** The check on outgoing data is not what these cards are about. It has its own test in event-card.test.ts. */
const trust = (id: "caldav-calendar" | "mac-calendar") => { user(LOCAL_USER).connections.find(({ app }) => app === id)!.disclosurePolicy = "trust"; };

/** One event on a CalDAV server, and what is written over it. */
export async function calendarWith(t: TestContext, ...properties: string[]) {
  resetUser(LOCAL_USER);
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", "BEGIN:VEVENT", "UID:fixture", "DTSTAMP:20360101T000000Z", ...properties, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const written: string[] = [];
  const answer = (href: string, props: string) => new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>' + href +
    "</d:href><d:propstat><d:prop>" + props + "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>", { status: 207 });
  const cards: DispatchPermission[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: answerCards(cards), providerFetch: async (_url, init) => {
    if (init?.method === "PROPFIND") return answer("/work/", "<d:resourcetype><c:calendar/></d:resourcetype><d:displayname>Team</d:displayname>");
    if (init?.method === "GET") return new Response(ics, { headers: { etag: '"v1"' } });
    if (init?.method === "PUT") { written.push(String(init.body)); return new Response(null, { status: new Headers(init.headers).has("if-none-match") ? 201 : 204 }); }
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
  return { broker, cards, written, async change(name: "edit" | "delete" | "create", args: Record<string, unknown>, expand_recurring = false, decision?: "deny") {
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

/** One event in a Mac's calendar, and what the Mac is asked to do with it. */
export async function macCalendarWith(t: TestContext, facts: Partial<MacEvent> = {}, trusted = true) {
  resetUser(LOCAL_USER);
  const cards: DispatchPermission[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: answerCards(cards) });
  t.after(() => { clearMacCalendarCaches(); broker.close(); });
  t.mock.method(MacCalendar.prototype, "available", () => true);
  const enroll = mockMacCalendarEnrollment(t, broker.client);
  await enroll("Work");
  if (trusted) trust("mac-calendar");
  const event = { key: "b".repeat(64), version: "a".repeat(64), summary: "Design review", start: "2037-01-22T13:00:00Z", end: "2037-01-22T13:45:00Z", location: "Room 2", editable: true, ...facts };
  const sent: Record<string, unknown>[] = [];
  t.mock.method(MacCalendar.prototype, "run", async (request: Record<string, unknown>) => request.op === "list" ? { events: [event] } : (sent.push(request), { ok: true }));
  const tools = buildMacCalendarTools();
  const change = async (name: "edit" | "delete" | "create", args: Record<string, unknown>) => {
    const { result } = await asked(tools, "mac_calendar_list_events", { start: "2037-01-01T00:00:00Z", end: "2037-02-28T00:00:00Z" });
    const event_id = /event_id: ([\da-f-]+)/.exec(result.text)?.[1];
    const { card, result: { isError, text } } = await asked(tools, `mac_calendar_${name}_event`, name === "create" ? args : { event_id, ...args });
    assert.ok(card && !isError, text);
    return { ...card, event_id };
  };
  return { broker, cards, sent, event, tools, change };
}
