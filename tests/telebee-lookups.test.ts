// What a caller may be told during a live Telebee lookup, from the calendar or note to the text the assistant gets.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { TelebeeInboundMonitor } from "../plugins/telebee/inbound-chat.ts";
import { telebeeInboundToolsFor } from "../plugins/telebee/inbound-tools.ts";
import { verifyConnection } from "../plugins/telebee/settings.ts";
import { _setBrokerClientForTest, type BrokerClient, withChatDispatch } from "../server/broker/client.ts";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { dropClient } from "../server/connectors/composio/client.ts";
import { probeSandbox, resetFileHelper, sandboxAllowsFiles } from "../server/files/sandbox/index.ts";
import { defaultNotesRoot } from "../server/notes/store.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { normalizeTelebeeInboundSettings } from "../shared/telebee.ts";
import type { TelebeeInboundCalendarAccount } from "../shared/telebee.ts";
import type { Connection } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { mockMacCalendarEnrollment } from "./helpers/mac-calendar.ts";

const ctx: ToolContext = { userId: LOCAL_USER, chatId: "chat_fixture", chatTitle: "Telebee Lookup", projectId: null, memoryAllowed: false };
const soon = (days: number, time: string) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10) + (time && `T${time}Z`);
const when = { start: soon(1, "00:00:00.000"), end: soon(4, "00:00:00.000") };

function lookup(name: string, over: { accounts?: TelebeeInboundCalendarAccount[]; paths?: string[] }) {
  const settings = normalizeTelebeeInboundSettings({
    mode: "live-lookups",
    calendarAvailability: { enabled: true, accounts: over.accounts ?? [], horizonDays: 7 },
    notes: { enabled: true, allowedPaths: over.paths ?? [] },
  }, true);
  const tool = telebeeInboundToolsFor(LOCAL_USER, settings).find(item => item.name === "telebee_inbound_" + name);
  assert.ok(tool);
  return tool;
}
type Busy = { busy: { start: string; end: string }[] };
const busy = async (accounts: TelebeeInboundCalendarAccount[]) => JSON.parse((await lookup("calendar_availability", { accounts }).run(when, ctx)).text) as Busy;

/** An account connected through Composio, and what the provider answers to each operation. */
function hosted(t: TestContext, app: "google-calendar" | "outlook", answer: (slug: string, args: Record<string, unknown>) => object) {
  const state = resetUser(LOCAL_USER);
  const accountId = "ca_calendar_primary";
  const conn = state.connections.find((item: Connection) => item.app === app);
  assert.ok(conn);
  Object.assign(conn, { state: "ready", accounts: [{ id: accountId, composioId: accountId, label: "Work", status: "active", connectedAt: 10 }] });
  const previous = _setBrokerClientForTest({
    call: async (method: string, params: { name: string; args: { tools: { tool_slug: string; account: string; arguments: Record<string, unknown> }[] } }) => {
      if (method === "composio.listTools") return [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object", properties: {
        tools: { type: "array", items: { type: "object", properties: { tool_slug: { type: "string" }, account: { type: "string" }, arguments: { type: "object" } } } } } } }];
      assert.equal(method, "composio.callTool");
      const { tools } = params.args;
      assert.ok(tools.every(tool => tool.account === accountId));
      const responses = tools.map(tool => answer(tool.tool_slug, tool.arguments));
      const failed = responses.filter(response => "error" in response).length;
      return { text: "", structured: { successful: true, data: { success_count: tools.length - failed, error_count: failed,
        results: tools.map((tool, index) => ({ index, tool_slug: tool.tool_slug, response: responses[index] })) } } };
    },
  } as unknown as BrokerClient);
  void dropClient();
  t.after(() => { _setBrokerClientForTest(previous); void dropClient(); resetUser(LOCAL_USER); });
  return [{ app, accountId, connectedAt: 10 }];
}
const ok = (data: object) => ({ successful: true, data });

it("tells when Google calendars are busy, and nothing else about them", async t => {
  const asked: Record<string, unknown>[] = [];
  const accounts = hosted(t, "google-calendar", (slug, args) => {
    if (slug === "GOOGLECALENDAR_LIST_CALENDARS") return ok({ items: [
      { id: "me@example.test", primary: true, selected: true, accessRole: "owner" }, { id: "family@group.calendar.example", selected: true, accessRole: "owner" },
      { id: "colleague@example.test", selected: true, accessRole: "reader" }] });
    asked.push(args);
    return ok({ items: args.calendarId === "primary" ? [
      { status: "confirmed", summary: "Private dentist", start: { dateTime: soon(1, "13:00:00").replace("Z", "+00:00") }, end: { dateTime: soon(1, "14:00:00").replace("Z", "+00:00") } },
      { status: "confirmed", transparency: "transparent", start: { dateTime: soon(1, "16:00:00") }, end: { dateTime: soon(1, "17:00:00") } },
      { status: "cancelled", start: { dateTime: soon(1, "18:00:00") }, end: { dateTime: soon(1, "19:00:00") } },
    ] : [{ status: "confirmed", start: { dateTime: soon(2, "09:00:00") }, end: { dateTime: soon(2, "10:00:00") } }] });
  });
  const answer = await busy(accounts);
  assert.deepEqual(answer.busy, [{ start: soon(1, "13:00:00.000"), end: soon(1, "14:00:00.000") }, { start: soon(2, "09:00:00.000"), end: soon(2, "10:00:00.000") }]);
  assert.doesNotMatch(JSON.stringify(answer), /dentist/i);
  assert.deepEqual(asked.map(args => args.calendarId), ["primary", "family@group.calendar.example"]);
  assert.ok(asked.every(args => !/summary|description|location|attendees/.test(String(args.fields))), "it doesn't even ask for what a caller may not know");
});

it("tells when Outlook is busy, whole days included", async t => {
  const accounts = hosted(t, "outlook", () => ok({ value: [
    { isAllDay: false, showAs: "busy", start: { dateTime: soon(1, "13:00:00").replace("Z", ".0000000"), timeZone: "UTC" }, end: { dateTime: soon(1, "13:30:00").replace("Z", ".0000000"), timeZone: "UTC" } },
    { isAllDay: false, showAs: "free", start: { dateTime: soon(1, "15:00:00").replace("Z", ".0000000"), timeZone: "UTC" }, end: { dateTime: soon(1, "16:00:00").replace("Z", ".0000000"), timeZone: "UTC" } },
    { isAllDay: true, showAs: "oof", start: { dateTime: soon(2, "00:00:00").replace("Z", ".0000000"), timeZone: "UTC" }, end: { dateTime: soon(3, "00:00:00").replace("Z", ".0000000"), timeZone: "UTC" } },
  ] }));
  // A whole day is the day where this computer is.
  const midnight = (days: number) => new Date(soon(days, "") + "T00:00:00").toISOString();
  assert.deepEqual((await busy(accounts)).busy, [{ start: soon(1, "13:00:00.000"), end: soon(1, "13:30:00.000") }, { start: midnight(2), end: midnight(3) }]);
});

it("never calls a time free when a calendar was not read completely", async t => {
  const event = { status: "confirmed", start: { dateTime: soon(1, "13:00:00") }, end: { dateTime: soon(1, "14:00:00") } };
  let events: object = {};
  const accounts = hosted(t, "google-calendar", slug => slug === "GOOGLECALENDAR_LIST_CALENDARS" ? ok({ items: [] }) : events);
  for (const answer of [{ successful: false, error: "Rate limit" }, ok({ message: "stored elsewhere" }), ok({ items: [event], nextPageToken: "more" }), ok({ items: [{ status: "confirmed" }] })]) {
    events = answer;
    await assert.rejects(busy(accounts), /cannot be confirmed/, JSON.stringify(answer));
  }
  events = ok({ items: [event] });
  assert.equal((await busy(accounts)).busy.length, 1);
  await assert.rejects(busy([...accounts, { app: "outlook", accountId: "ca_outlook_gone" }]), /cannot be confirmed/, "one of two calendars says too little");
});

it("counts an event in a Mac calendar whatever its title says", { timeout: 20_000 }, async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker({ reviewPermissionForTest: async () => "once" });
  const previous = _setBrokerClientForTest(broker.client);
  t.after(() => { _setBrokerClientForTest(previous); broker.close(); resetUser(LOCAL_USER); });
  const { id } = await mockMacCalendarEnrollment(t, broker.client)("Work");
  t.mock.method(MacCalendar.prototype, "run", async () => ({ events: [
    { key: "1".repeat(64), version: "f".repeat(64), summary: "Free trial review", start: soon(1, "09:00:00.000"), end: soon(1, "10:00:00.000"), editable: true },
  ] }));
  const answer = await withChatDispatch(ctx.chatId, () => busy([{ app: "mac-calendar", accountId: id }]));
  assert.deepEqual(answer.busy, [{ start: soon(1, "09:00:00.000"), end: soon(1, "10:00:00.000") }]);
});

it("reads the approved note", async t => {
  const broker = startTestBroker();
  const previous = _setBrokerClientForTest(broker.client);
  t.after(() => { resetFileHelper(); _setBrokerClientForTest(previous); broker.close(); });
  await probeSandbox();
  if (!sandboxAllowsFiles()) return t.skip("no file sandbox here");
  mkdirSync(defaultNotesRoot(), { recursive: true });
  writeFileSync(join(defaultNotesRoot(), "Hours.md"), "# Hours\nOpen from 9 to 17.\n");
  const { text } = await lookup("read_note", { paths: ["Hours.md"] }).run({ path: "Hours.md" }, ctx);
  assert.match(text, /Open from 9 to 17\./);
});

it("looks up each question once, and counts them for the whole call", { timeout: 20_000 }, async t => {
  registerBuiltInPlugins();
  const state = resetUser(LOCAL_USER);
  state.enabledExtensions.telebee = true;
  state.pluginSettings.telebee = { enrollment: "enroll_fixture", readSince: 1, inbound: { mode: "live-lookups", limits: { maxLookupsPerCall: 2 } } };
  const ask = (requestId: string) => ({ event: "request", callId: "call_fixture_0001", requestId, prompt: "Question " + requestId, ticket: "tbt_" + requestId });
  // Telebee hands out a question until it has an answer, and an answer replaces the wait for the next one.
  let events: object[] = [];
  const previous = _setBrokerClientForTest({
    call: async (method: string) => {
      if (method === "telebee.status") return { signedIn: true, enrollment: "enroll_fixture", authMode: "oauth", inboundCapable: true };
      assert.equal(method, "telebee.trackInbound");
      return events.shift() ?? { event: "ended" };
    },
  } as unknown as BrokerClient);
  const monitor = new TelebeeInboundMonitor(LOCAL_USER), running = new AbortController();
  t.after(() => { monitor.stop(); _setBrokerClientForTest(previous); resetUser(LOCAL_USER); });
  assert.equal(await verifyConnection(), "enroll_fixture");
  monitor["controller"] = running;
  for (events of [[ask("one"), ask("one"), { event: "superseded" }], [ask("one"), ask("two"), ask("three")]]) {
    await monitor["trackOneCall"](running, "enroll_fixture", "call_fixture_0001");
    assert.equal(events.length, 0);
  }
  await monitor["serialize"](async () => {});
  assert.deepEqual(user(LOCAL_USER).chats.map(chat => chat.preview).sort(), ["Question one", "Question two"]);
});
