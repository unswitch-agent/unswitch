import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { withProviderDispatch } from "../server/broker/client.ts";
import { fetchCalDavCalendar } from "../server/broker/direct-caldav-transport.ts";
import { readyCalDavCalendarTools } from "../server/connectors/direct/caldav.ts";
import { assertCalDavBase, assertCalDavEventUrl, assertCalDavUrl, assertSafeICloudUrl } from "../server/connectors/direct/caldav-url.ts";
import { connectDirectAccount, removeDirectAccountAsync } from "../server/connectors/direct/index.ts";
import { listDirectSecrets } from "../server/connectors/direct/store.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const app = "caldav-calendar";
const base = "https://calendar.example.test/dav/";
const work = { caldavUrl: base, email: "work@example.test", alias: "Work", password: "work-fixture" };
const home = { caldavUrl: "https://second.example.test/dav/", email: "home@example.test", alias: "Home", password: "home-fixture" };
function auth(account: typeof work) {
  return "Basic " + Buffer.from(`${account.email}:${account.password}`).toString("base64");
}
const headers = { authorization: auth(work) };

it("limits custom CalDAV credentials to the reviewed public HTTPS origin and keeps iCloud separate", () => {
  assert.equal(assertCalDavBase("https://CALENDAR.example.test:443/dav/"), base);
  assert.equal(assertCalDavUrl(base, "/calendars/work/"), "https://calendar.example.test/calendars/work/");
  assert.equal(assertCalDavEventUrl(base, "event.ics"), base + "event.ics");
  for (const url of [
    "http://calendar.example.test/", "https://calendar.example.test:8443/",
    "https://localhost/", "https://node.local/", "https://intranet.internal/", "https://[::1]/",
    "https://127.1/", "https://10.1.1.1/", "https://0x7f000001/", "https://169.254.169.254/",
    "https://user:pass@calendar.example.test/", "https://@calendar.example.test/",
    base + "private?token", base + "#view", base + "%2E./", base + "/../", base + "%252e%252e/",
    base + "\\other.example.test/", base + "%5cother.example.test/", base + "%2fother.example.test/",
    "https://apidata.googleusercontent.com/caldav/v2/", "https://www.googleapis.com/calendar/",
    "https://outlook.office365.com/", "https://outlook.live.com/",
  ]) assert.throws(() => assertCalDavBase(url), url);
  for (const url of ["//other.example.test/path", home.caldavUrl, "https://calendar.example.test.other.example.test/", "../"])
    assert.throws(() => assertCalDavUrl(base, url), url);
  for (const path of ["/all/", "/folder.ics/", "item.ics?mode=all", "file.txt"])
    assert.throws(() => assertCalDavEventUrl(base, path), path);
  assert.throws(() => assertSafeICloudUrl(base));
});

it("rejects CalDAV redirects, oversized requests and reflected credentials", async () => {
  let calls = 0;
  const redirect: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(url, base);
    assert.equal(init?.redirect, "manual");
    return new Response(null, { status: 307, headers: { Location: home.caldavUrl } });
  };
  for (const input of [base, home.caldavUrl, "https://127.0.0.1/dav/"]) {
    await assert.rejects(fetchCalDavCalendar(base, input, "PROPFIND", headers, "", redirect));
  }
  await assert.rejects(fetchCalDavCalendar(base, base, "REPORT", headers, "a".repeat(2 ** 21 + 1), redirect));
  assert.equal(calls, 1);
  for (const text of [work.password, auth(work)]) {
    await assert.rejects(fetchCalDavCalendar(base, base, "REPORT", headers, "", async () => new Response(text, { status: 207 })), /Unexpected/);
  }
  const denied = await fetchCalDavCalendar(base, base, "PROPFIND", headers, "", async () => new Response(work.password, { status: 401 }));
  assert.deepEqual(denied, { ok: false, status: 401, body: "" });
});

const prop = (contents: string, status = "200 OK") =>
  `<d:propstat><d:prop>${contents}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>`;
const row = (path: string, properties: string) =>
  `<d:response><d:href>${path}</d:href>${properties}</d:response>`;
const multi = (...rows: string[]) => new Response(
  `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows.join("")}</d:multistatus>`,
  { status: 207, headers: { "content-type": "application/xml" } });
const calendar = (label: string, type = "VEVENT") => `<d:displayname>${label}</d:displayname>
  <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
  <c:supported-calendar-component-set><c:comp name="${type}"/></c:supported-calendar-component-set>`;
const principal = (url: string) => `<d:current-user-principal><d:href>${url}</d:href></d:current-user-principal>`;
const homeSet = "<c:calendar-home-set><d:href>/calendars/</d:href></c:calendar-home-set>";
const event = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:fixture-event", "SUMMARY:Design review",
  "DTSTAMP:20261201T090000Z", "DTSTART:20261222T090000Z", "DTEND:20261222T100000Z", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");
const path = "/calendars/main/fixture-event.ics";
const listing = (href = path) => multi(row(href, prop(`<d:getetag>"v1"</d:getetag><c:calendar-data><![CDATA[${event}]]></c:calendar-data>`)));

it("refuses incomplete, ambiguous or off-origin CalDAV discovery before vault enrollment", async t => {
  resetUser(LOCAL_USER);
  const harness = startTestBroker();
  t.after(() => harness.close());
  for (const response of [
    multi(row("/dav/", prop(principal(home.caldavUrl)))),
    multi(row("/dav/", prop(principal("/me/"), "403 Forbidden"))),
    multi(row("/dav/", prop(calendar("Tasks", "VTODO")))),
    multi(row("/dav/", prop(calendar("Main")) + prop(calendar("Unrelated")))),
    multi(row("/different/", prop(calendar("Main")))),
    new Response("OK"),
    new Response("bad password", { status: 401 }),
  ]) {
    const sent: string[] = [];
    harness.setProviderFetch(async url => { sent.push(String(url)); return response; });
    await assert.rejects(connectDirectAccount(LOCAL_USER, app, work));
    assert.deepEqual(sent, [base]);
    assert.deepEqual(listDirectSecrets(app), []);
  }
  harness.setProviderFetch(async () => multi(row("/dav/", prop(calendar("Single")))));
  await connectDirectAccount(LOCAL_USER, app, work);
  assert.equal(listDirectSecrets(app).length, 1);
});

function newSession() {
  return new RunSession(LOCAL_USER, {
    id: "calendar-chat", title: "Agenda", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
    memoryPaused: false, privateSources: ["memory", "notes"], running: false, waiting: null, preview: "",
  }, { provider: "test", id: "test", name: "Test" }, readyCalDavCalendarTools(LOCAL_USER));
}

async function decide(session: RunSession, kind: string, via: "voice" | "click" = "click", decision: "approve" | "deny" = "approve") {
  await setImmediate();
  const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
  assert.ok(card && card.type === "approval", "Expected a pending " + kind + " review");
  assert.equal(card.kind, kind);
  assert.ok(session.decide({ partId: card.id, decision, via }));
  return card;
}

it("discovers two CalDAV accounts, checks consent per account and binds reviewed changes to one listed version", async t => {
  resetUser(LOCAL_USER);
  const harness = startTestBroker();
  t.after(() => harness.close());
  const requests: string[] = [];
  const writes: string[] = [];
  let report = listing;
  harness.setProviderFetch(async (url, init) => {
    const { hostname, pathname } = new URL(String(url));
    const acct = hostname === "calendar.example.test" ? work : home;
    const headers = new Headers(init?.headers);
    assert.equal(hostname, new URL(acct.caldavUrl).hostname);
    assert.equal(headers.get("authorization"), auth(acct));
    requests.push(`${acct.alias} ${init?.method} ${pathname}`);
    if (init?.method === "PROPFIND") {
      assert.equal(headers.get("depth"), pathname === "/calendars/" ? "1" : "0");
      if (pathname === "/dav/") return multi(row(pathname, prop(principal("/me/")) + prop(homeSet, "404 Not Found")));
      if (pathname === "/me/") return multi(row(pathname, prop(homeSet)));
      assert.equal(pathname, "/calendars/");
      return multi(
        row("/calendars/", prop("<d:resourcetype><d:collection/></d:resourcetype>")),
        row("/calendars/tasks/", prop(calendar("Tasks", "VTODO"))),
        row("/calendars/main/", prop(calendar(acct.alias + " calendar"))),
      );
    }
    if (init?.method === "REPORT") {
      assert.equal(pathname, "/calendars/main/");
      assert.match(String(init.body), /calendar-query/);
      return report();
    }
    assert.equal(acct, work);
    if (headers.has("if-none-match")) {
      assert.equal(headers.get("if-none-match"), "*");
      assert.equal(init?.method, "PUT");
      assert.match(pathname, /^\/calendars\/main\/[^/]+\.ics$/);
      writes.push(String(init.body));
      return new Response(null, { status: 201 });
    }
    assert.equal(pathname, path);
    assert.equal(headers.get("if-match"), '"v1"');
    if (init?.method === "GET") return new Response(event);
    if (init?.method === "DELETE") return new Response(null, { status: 412 });
    assert.equal(init?.method, "PUT");
    writes.push(String(init.body));
    return new Response(null, { status: 204 });
  });
  const first = await connectDirectAccount(LOCAL_USER, app, work);
  const second = await connectDirectAccount(LOCAL_USER, app, home);
  assert.notEqual(first.accountId, second.accountId);
  const accounts = listDirectSecrets(app);
  assert.equal(accounts.length, 2);
  assert.ok(accounts.every(a => !a.password));
  const acct = accounts.find(a => a.id === first.accountId)!;
  requests.length = 0;
  await assert.rejects(withProviderDispatch(() => {}, undefined, () => harness.client.call("direct.caldavOp", {
    app, accountId: acct.id, connectedAt: acct.connectedAt, method: "PROPFIND", url: home.caldavUrl, caldavUrl: home.caldavUrl,
  }), () => "read"), /outside the connected server/);
  assert.equal(requests.length, 0);
  const connection = user(LOCAL_USER).connections.find(c => c.app === app)!;
  connection.readPolicy = "chat";
  const session = newSession();
  const all = session.callTool("all", "caldav_calendar_list_calendars", {});
  const a = await decide(session, "read", "voice");
  const b = await decide(session, "read");
  assert.notEqual(a.id, b.id);
  const summary = await all;
  assert.equal(summary.isError, false, summary.text);
  assert.match(summary.text, /Work calendar/);
  assert.match(summary.text, /Home calendar/);
  assert.doesNotMatch(summary.text, /Tasks/);
  requests.length = 0;
  const list = (id: string) => session.callTool(id, "caldav_calendar_list_events", { account: "Work" });
  const events = await list("agenda");
  assert.equal(events.isError, false, events.text);
  assert.ok(requests.every(req => req.startsWith("Work ")));
  const edit_id = /edit_id: ([a-f0-9-]+)/.exec(events.text)?.[1];
  assert.ok(edit_id, events.text);
  const change = { edit_id, title: "Revised" };
  assert.ok((await session.callTool("unscoped", "caldav_calendar_edit_event", change)).isError);
  assert.ok((await session.callTool("wrong-account", "caldav_calendar_edit_event", { ...change, account: "Home" })).isError);
  assert.equal(writes.length, 0);
  const edit = session.callTool("edit", "caldav_calendar_edit_event", { ...change, account: "Work" });
  const review = await decide(session, "write");
  assert.match(review.details!, /Design review/);
  assert.match(review.details!, /Revised/);
  assert.equal((await edit).isError, false);
  assert.match(writes[0], /SUMMARY:Revised/);
  const create = session.callTool("create", "caldav_calendar_create_event", {
    account: "Work", title: "Planning", start: "2026-12-22T10:00:00Z", end: "2026-12-22T11:00:00Z",
  });
  await decide(session, "write");
  assert.equal((await create).isError, false);
  assert.match(writes[1], /SUMMARY:Planning/);
  const next = await list("fresh");
  assert.equal(next.isError, false);
  const del = session.callTool("delete", "caldav_calendar_delete_event", { account: "Work", event_href: new URL(path, base).href });
  assert.match((await decide(session, "delete")).details!, /Design review/);
  assert.match((await del).text, /changed/);
  report = () => listing("/other/fixture-event.ics");
  assert.ok((await list("off-calendar")).isError);
  report = () => multi(row(path, prop("<c:calendar-data/>", "403 Forbidden")));
  assert.ok((await list("incomplete")).isError);
  await removeDirectAccountAsync(LOCAL_USER, app, first.accountId);
  assert.ok((await list("revoked")).isError);
  await connectDirectAccount(LOCAL_USER, app, work);
  const replacement = list("new-account");
  await decide(session, "read", "click", "deny");
  assert.ok((await replacement).isError);
});
