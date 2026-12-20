import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Hono } from "hono";
import { withProviderDispatch } from "../server/broker/client.ts";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import { directAuthorization } from "../server/connectors/direct/authorization.ts";
import { buildMacCalendarTools, clearMacCalendarCaches, readyMacCalendarTools } from "../server/connectors/direct/mac-calendar.ts";
import { macCalendarEffect } from "../server/connectors/direct/mac-calendar-protocol.ts";
import { listDirectSecrets } from "../server/connectors/direct/store.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import type { Connection, MacCalendarChoice } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser, type PairedTestBrowser } from "./helpers/signed-request.ts";

const app = "mac-calendar", path = "/api/connections/" + app;
const ctx = { userId: LOCAL_USER, chatId: "calendar-chat", chatTitle: "", projectId: null, memoryAllowed: false };
const dates = { start: "2026-09-03T10:00:00Z", end: "2026-09-03T11:00:00Z" };
const event = { ...dates, key: "b".repeat(64), version: "a".repeat(64), summary: "Planning", editable: true };
const calendars = [
  { id: "1".repeat(64), title: "Work", source: "Fixture A", writable: true },
  { id: "2".repeat(64), title: "Home", source: "Fixture B", writable: true },
  { id: "3".repeat(64), title: "Holidays", source: "Fixture C", writable: false },
];
const post = (browser: PairedTestBrowser, route: string, input: object = {}) =>
  browser.request(path + route, { method: "POST", body: JSON.stringify(input), headers: { "content-type": "application/json" } });

async function setup(t: TestContext) {
  resetUser(LOCAL_USER);
  const harness = startTestBroker();
  t.after(() => { clearMacCalendarCaches(); harness.close(); });
  const calls: Record<string, unknown>[] = [];
  const errors = new Map<unknown, string>();
  t.mock.method(MacCalendar.prototype, "available", () => true);
  t.mock.method(MacCalendar.prototype, "run", async (request: Record<string, unknown>) => {
    calls.push(request);
    if (errors.has(request.op)) return { error: errors.get(request.op) };
    if (request.op === "calendars") return { calendars };
    assert.ok(calendars.some(row => row.writable && row.id === request.id));
    if (request.op === "list") return { events: [event, { ...event, key: "d".repeat(64), watchID: "e".repeat(64), editable: false, summary: "Meeting" }] };
    return { ok: true };
  });
  const api = new Hono();
  api.use("/api/*", sameOriginOnly);
  api.use("/api/*", sessionOnly);
  api.route("/api", sessionRoutes);
  api.route("/api", connectionRoutes);
  const pair = () => pairTestBrowser(api, "http://localhost:" + PORT, harness.broker.mintPairingToken());
  const owner = await pair();
  async function choices() {
    const response = await post(owner, "/calendars");
    assert.equal(response.status, 200);
    const body: { calendars: MacCalendarChoice[] } = await response.json();
    assert.equal(body.calendars.length, 3);
    for (const row of calendars) assert.ok(!JSON.stringify(body).includes(row.id));
    return body.calendars;
  }
  async function connect(index = 0) {
    const choice = (await choices())[index]!;
    const response = await post(owner, "/connect", { id: choice.id, alias: choice.title });
    assert.equal(response.status, 200, await response.clone().text());
    const result: { connection: Connection; accountId: string } = await response.json();
    assert.equal(result.connection.app, app);
    assert.equal(result.connection.state, "ready");
    assert.equal(result.connection.readPolicy, "chat");
    assert.ok(!JSON.stringify(result).includes(calendars[index]!.id));
    return result;
  }
  return { ...harness, owner, pair, choices, connect, calls, errors };
}

test("Mac Calendar requires host selection, same browser and native confirmation independently of CalDAV", async t => {
  const { owner, pair, choices, connect, calls, errors, client } = await setup(t);
  const other = await pair();
  const outside = await connectionRoutes.request("/connections/mac-calendar/calendars", {
    method: "POST", headers: { host: "remote.example.test", "content-type": "application/json" }, body: "{}",
  });
  assert.equal(outside.status, 403);
  assert.deepEqual(await (await owner.request(path + "/status")).json(), { available: true });
  assert.deepEqual(calls, []);
  assert.deepEqual(readyMacCalendarTools(LOCAL_USER), []);
  errors.set("calendars", "denied");
  assert.equal((await post(owner, "/calendars")).status, 403);
  errors.clear();
  const options = await choices();
  const selected = { id: options[0]!.id };
  for (const input of [{ id: calendars[0]!.id }, { id: options[2]!.id }, { ...selected, password: "fixture" }]) {
    assert.equal((await post(owner, "/connect", input)).status, 400);
  }
  assert.equal((await post(other, "/connect", selected)).status, 400);
  errors.set("verify", "denied");
  assert.equal((await post(owner, "/connect", selected)).status, 409);
  errors.clear();
  assert.equal((await post(owner, "/connect", selected)).status, 400);
  await assert.rejects(client.call("direct.upsertAccount", { app, macCalendarId: calendars[0]!.id, email: "user@example.test" }));
  await assert.rejects(client.call("direct.macCalendarActivate", { token: selected.id }));
  assert.deepEqual(await client.call("direct.listAccounts", { app }), []);
  const first = await connect();
  const second = await connect(1);
  assert.notEqual(first.accountId, second.accountId);
  assert.equal(second.connection.accounts?.length, 2);
  assert.equal(readyMacCalendarTools(LOCAL_USER).length, 5);
  assert.deepEqual(await client.call("direct.listAccounts", { app: "caldav-calendar" }), []);
  assert.equal((await post(owner, "/disconnect")).status, 200);
  assert.deepEqual(readyMacCalendarTools(LOCAL_USER), []);
  assert.deepEqual(await client.call("direct.listAccounts", { app }), []);
});

const tool = (name: string) => buildMacCalendarTools().find(spec => spec.name === "mac_calendar_" + name)!;
async function prepare(name: string, args: Record<string, unknown>) {
  const spec = tool(name);
  const context = { ...ctx, reviewedTarget: await spec.targetIdentity?.(args, ctx) };
  const review = await spec.review!(args, context);
  assert.notEqual(review.outcome, "refuse");
  const authorization = directAuthorization(spec, args, context, false, review.directEffect);
  assert.ok(authorization);
  return { review, authorization, run: () => withProviderDispatch(() => {}, undefined, async () => spec.run(args, context), authorization) };
}

test("Mac Calendar reads only enrolled accounts, binds changes to a reviewed calendar and rechecks event versions", async t => {
  const { connect, calls, errors } = await setup(t);
  const { accountId } = await connect();
  await connect(1);
  assert.equal(tool("list_events").accountReads?.({}, ctx).length, 2);
  assert.equal(tool("list_events").accountReads?.({ account: accountId }, ctx)[0]?.accountId, accountId);
  assert.match((await (await prepare("list_calendars", {})).run()).text, /Fixture A.*Fixture B/s);
  const listing = await (await prepare("list_events", { account: accountId, ...dates })).run();
  assert.equal(listing.text.match(/event_id:/g)?.length, 1);
  assert.match(listing.text, /Meeting.*watch_id: e{64}.*view only/);
  assert.equal(listing.observations?.length, 1);
  assert.equal(listing.observations?.[0]?.target, "e".repeat(64));
  assert.equal(listing.observations?.[0]?.accountId, accountId);
  assert.throws(() => tool("delete_event").targetIdentity?.({account:accountId,event_id:"e".repeat(64)}, ctx));
  assert.equal(calls.at(-1)?.id, calendars[0]!.id);
  const event_id = /event_id: ([\da-f-]+)/.exec(listing.text)?.[1];
  assert.ok(event_id);
  const selection = { account: accountId, event_id };
  assert.throws(() => tool("delete_event").targetIdentity?.(selection, { ...ctx, chatId: "another" }));
  assert.throws(() => tool("delete_event").targetIdentity?.({ ...selection, account: "Home" }, ctx));
  await assert.rejects(prepare("create_event", { ...dates, title: "Unspecified" }), /Multiple/);
  await assert.rejects(prepare("create_event", { account: "Work", ...dates, title: "Invite", attendees: ["guest@example.test"] }));
  const create = await prepare("create_event", { ...dates, title: "New event", account: accountId });
  assert.equal(create.review.outcome, "ask");
  await create.run();
  assert.deepEqual(calls.at(-1), { id: calendars[0]!.id, op: "create", title: "New event",
    start: "2026-09-03T10:00:00.000Z", end: "2026-09-03T11:00:00.000Z" });
  const update = { ...selection, title: "Revised" };
  const edit = await prepare("edit_event", update);
  assert.equal(edit.review.outcome, "ask");
  const envelope = { app, accountId, connectedAt: listDirectSecrets(app)[0]!.connectedAt };
  const mac = { op: "edit", key: event.key, version: event.version, originalStart: event.start, changes: { title: "Revised" } };
  for (const change of [{ version: "e".repeat(64) }, { changes: { title: "Unapproved" } }, { id: "other" }, { op: "delete" }]) {
    assert.throws(() => edit.authorization("direct.macCalendarOp", { ...envelope, mac: { ...mac, ...change } }));
  }
  assert.throws(() => edit.authorization("direct.caldavOp", { ...envelope, mac }));
  await edit.run();
  assert.deepEqual(calls.at(-1), { ...mac, id: calendars[0]!.id });
  assert.throws(() => edit.authorization("direct.macCalendarOp", { ...envelope, mac }));
  await assert.rejects(prepare("delete_event", selection));
  const fresh = await (await prepare("list_events", { account: "Work", ...dates })).run();
  const deletion = { account: "Work", event_id: /event_id: ([\da-f-]+)/.exec(fresh.text)?.[1] };
  const stale = await prepare("delete_event", deletion);
  errors.set("delete", "changed");
  await assert.rejects(stale.run(), /changed/);
  errors.clear();
  const remove = await prepare("delete_event", deletion);
  assert.equal(remove.review.outcome, "ask");
  await remove.run();
  assert.equal(calls.at(-1)?.op, "delete");
  assert.equal(calls.at(-1)?.version, event.version);
  const pending = await prepare("list_events", { account: "Work", ...dates });
  await connect();
  await assert.rejects(pending.run(), /reviewed/);
  const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
  conn.access = "read";
  assert.equal(directAuthorization(tool("create_event"), {}, ctx, false, "write"), undefined);
});

test("Mac Calendar rejects picker calls, hidden participants, invalid windows and credential or calendar overrides in an action", () => {
  for (const mac of [
    { op: "calendars" }, { op: "verify" }, { op: "list", start: dates.end, end: dates.start },
    { op: "create", title: "Event", ...dates, attendees: ["guest@example.test"] }, { op: "list", ...dates, id: "other" },
    { op: "edit", key: event.key, version: event.version, originalStart: event.start, changes: { invite: true } },
  ]) assert.throws(() => macCalendarEffect({ app, mac }));
  assert.throws(() => macCalendarEffect({ app, mac: { op: "list", ...dates }, verifyCredentials: {} }));
});
