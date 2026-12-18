import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { withProviderDispatch } from "../server/broker/client.ts";
import { buildCalDavCalendarTools, buildVEventIcs, calendarAuthorization, clearCalDavCaches } from "../server/connectors/direct/caldav.ts";
import { calendarDiscovery } from "../server/connectors/direct/caldav-discovery.ts";
import { editCalendarResource } from "../server/connectors/direct/calendar-edit.ts";
import { listDirectSecrets, upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const app = "caldav-calendar", rpc = "direct.caldavOp", base = "https://calendar.example.test/work/";
const owner = "owner@example.test", guest = "guest@example.test";
const ctx = { userId: LOCAL_USER, chatId: "calendar-fixture", chatTitle: "", projectId: null, memoryAllowed: false };
const args = { title: "Planning", start: "2026-12-14T09:00:00Z", end: "2026-12-14T10:00:00Z", attendees: [guest] };
const content = { "Content-Type": "text/calendar; charset=utf-8" };
const version = { "If-Match": '"v1"' };
const ics = buildVEventIcs({ ...args, uid: "meeting", organizerEmail: owner });
const multi = (href: string, props: string) =>
  '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>' + href +
  "</d:href><d:propstat><d:prop>" + props + "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
const discovery = multi("/work/", "<d:resourcetype><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname>");

async function setup(t: TestContext) {
  resetUser(LOCAL_USER);
  const harness = startTestBroker({ providerFetch: async (_url, init) => {
    assert.ok(["REPORT", "PROPFIND"].includes(String(init?.method)));
    const report = multi("/work/meeting.ics", '<d:getetag>"v1"</d:getetag><c:calendar-data><![CDATA[' + ics + "]]></c:calendar-data>");
    return new Response(init?.method === "REPORT" ? report : discovery, { status: 207 });
  } });
  t.after(() => { clearCalDavCaches(); harness.close(); });
  await upsertDirectSecretAsync(LOCAL_USER, { app, email: owner, password: "fixture-secret", caldavUrl: base });
  const [account] = listDirectSecrets(app);
  assert.ok(account);
  return { account, envelope: { app, accountId: account.id, connectedAt: account.connectedAt } };
}

it("restricts calendar lookup to the selected enrollment and server-derived discovery requests", async t => {
  const { account } = await setup(t);
  const first = calendarDiscovery(account).next();
  assert.ok(!first.done);
  const request = first.value;
  for (const lookup of [true, false]) {
    const plan = calendarAuthorization(app, lookup ? "caldav_calendar_create_event" : "caldav_calendar_list_calendars", {}, undefined, lookup, ctx.chatId);
    for (const change of [
      { url: base + "other/" }, { accountId: "another" }, { connectedAt: account.connectedAt + 1 },
      { method: "REPORT" }, { method: "DELETE" }, { body: "<unreviewed/>" },
    ]) assert.throws(() => plan(rpc, { ...request, ...change }));
    assert.equal(plan(rpc, request), "read");
    assert.throws(() => plan(rpc, request));
    plan.observe?.(rpc, request, { status: 207, ok: true, body: discovery });
    assert.throws(() => plan(rpc, request));
  }
});

it("permits one creation in the reviewed calendar with the exact content and attendees", async t => {
  const { envelope } = await setup(t);
  const target = JSON.stringify({ ...envelope, url: base, name: "Work" });
  const plan = calendarAuthorization(app, "caldav_calendar_create_event", args, target, false, ctx.chatId);
  const uid = "12345678-1234-4123-8123-123456789abc@unswitch";
  const body = buildVEventIcs({ ...args, uid, organizerEmail: owner });
  const request = { ...envelope, method: "PUT", url: base + uid + ".ics", headers: { ...content, "If-None-Match": "*" }, body };
  for (const change of [
    { url: base + "other/" + uid + ".ics" }, { headers: { ...content, ...version } },
    { body: body.replace(guest, "another@example.test") }, { body: body.replace("Planning", "Different") },
  ]) assert.throws(() => plan(rpc, { ...request, ...change }));
  assert.equal(plan(rpc, request), "invite");
  plan.observe?.(rpc, request, { status: 201, ok: true, body: "" });
  assert.throws(() => plan(rpc, request));
});

it("binds edits to the reviewed GET, version and audience and limits deletion to the listed resource", async t => {
  const { envelope } = await setup(t);
  const tools = buildCalDavCalendarTools();
  const list = tools.find(tool => tool.name === "caldav_calendar_list_events")!;
  const edit = tools.find(tool => tool.name === "caldav_calendar_edit_event")!;
  const del = tools.find(tool => tool.name === "caldav_calendar_delete_event")!;
  const listed = await withProviderDispatch(() => {}, undefined, () => list.run(args, ctx),
    calendarAuthorization(app, list.name, args, undefined, false, ctx.chatId));
  const edit_id = /edit_id: ([a-f0-9-]+)/.exec(listed.text)?.[1];
  assert.ok(edit_id);
  const changes = { title: "Revised" }, selection = { ...changes, edit_id };
  const target = await edit.targetIdentity!(selection, ctx);
  const allow = () => calendarAuthorization(app, edit.name, selection, target, false, ctx.chatId);
  const get = { ...envelope, url: base + "meeting.ics", method: "GET", headers: version, body: undefined };
  const put = (before: string) => ({ ...get, method: "PUT", headers: { ...version, ...content },
    body: editCalendarResource(before, "meeting", undefined, changes) });
  const wrongUrl = base + "other.ics", wrongTag = { "If-Match": '"v2"' };
  const plan = allow();
  assert.throws(() => plan(rpc, put(ics)));
  assert.throws(() => plan(rpc, { ...get, url: wrongUrl }));
  assert.throws(() => plan(rpc, { ...get, headers: wrongTag }));
  assert.equal(plan(rpc, get), "read");
  assert.throws(() => plan(rpc, put(ics)));
  plan.observe?.(rpc, get, { ok: true, status: 200, body: ics });
  const request = put(ics);
  assert.throws(() => plan(rpc, { ...request, headers: { ...content, ...wrongTag } }));
  assert.throws(() => plan(rpc, { ...request, body: request.body.replace("Revised", "Other") }));
  assert.throws(() => plan(rpc, put(ics.replace(guest, "another@example.test"))));
  assert.equal(plan(rpc, request), "invite");
  plan.observe?.(rpc, request, { ok: true, status: 204, body: "" });
  assert.throws(() => plan(rpc, request));

  const changed = ics.replace(guest, "another@example.test");
  const stale = allow();
  stale(rpc, get);
  stale.observe?.(rpc, get, { ok: true, status: 200, body: changed });
  assert.throws(() => stale(rpc, put(changed)));
  const failed = allow();
  failed(rpc, get);
  failed.observe?.(rpc, get, { ok: false, status: 412, body: "" });
  assert.throws(() => failed(rpc, request));

  const remove = { event_href: get.url };
  const deletion = calendarAuthorization(app, del.name, remove, await del.targetIdentity!(remove, ctx), false, ctx.chatId);
  const erase = { ...get, method: "DELETE" };
  assert.throws(() => deletion(rpc, { ...erase, url: wrongUrl }));
  assert.throws(() => deletion(rpc, { ...erase, headers: wrongTag }));
  assert.equal(deletion(rpc, erase), "delete");
  assert.throws(() => deletion(rpc, erase));
});
