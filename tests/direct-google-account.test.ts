import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { withProviderDispatch } from "../server/broker/client.ts";
import { GoogleCalendar, type GoogleCalendarTokens } from "../server/broker/google-calendar.ts";
import { DIRECT_VAULT_KEY } from "../server/store/credentials.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const app = "caldav-calendar";
const email = "team@example.test";
const base = "https://apidata.googleusercontent.com/caldav/v2/team%40example.test/events";
const response = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response>
  <d:href>/caldav/v2/team@example.test/events/</d:href><d:propstat><d:prop>
  <d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Team</d:displayname>
  </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
const body = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//EN", "BEGIN:VEVENT", "UID:fixture",
  "DTSTAMP:20261201T090000Z", "DTSTART:20261214T090000Z", "SUMMARY:Planning", "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");
type PublicRow = { id: string; connectedAt: number; email: string; alias?: string; caldavUrl: string };
type VaultRow = PublicRow & { google: GoogleCalendarTokens; calendarProvider: string };
function tokens(version: string) {
  return { clientId: "123-fixture.apps.googleusercontent.com", expiresAt: Date.now() + 3600_000,
    accessToken: "access-" + version, refreshToken: "refresh-" + version };
}

function setup(t: TestContext) {
  const calls: Array<{ method?: string; url: string; authorization: string | null }> = [];
  const harness = startTestBroker({ providerFetch: async (url, init) => {
    calls.push({ url: String(url), method: init?.method, authorization: new Headers(init?.headers).get("authorization") });
    return new Response(response, { status: 207 });
  } });
  const { vault, client } = harness;
  t.after(async () => {
    try { await client.call("direct.clearAll"); }
    finally { harness.close(); }
  });
  // Only the output of the separately tested, verified OAuth exchange can activate an account.
  t.mock.method(GoogleCalendar.prototype, "take", (id: string) => ({ email, alias: "Team", google: tokens(id) }));
  const activate = (id: string) => client.call<PublicRow>("direct.googleCalendarActivate", { id });
  const list = () => client.call<PublicRow[]>("direct.listAccounts", { app });
  const read = () => vault.readBlob<VaultRow[]>(DIRECT_VAULT_KEY) ?? [];
  const expire = () => {
    const accounts = read();
    accounts[0]!.google.expiresAt = Date.now();
    vault.writeBlob(DIRECT_VAULT_KEY, accounts);
  };
  const send = (row: PublicRow, args: Record<string, unknown> = {}, effect: "read" | "write" = "read") =>
    withProviderDispatch(() => {}, undefined, () => client.call("direct.caldavOp", {
      app, accountId: row.id, connectedAt: row.connectedAt, method: "PROPFIND", url: row.caldavUrl, ...args,
    }), () => effect);
  return { harness, client, calls, activate, send, list, read, expire };
}

test("Google Calendar enrolls its primary collection, protects web access and renews once across concurrent reads", async t => {
  const { activate, send, calls, read, expire, list, client } = setup(t);
  await client.call("web.initialize", { apps: [] });
  const row = await activate("initial");
  assert.equal(row.caldavUrl, base);
  assert.equal(row.email, email);
  assert.equal(read()[0]?.calendarProvider, "google");
  assert.equal(read()[0]?.google.refreshToken, "refresh-initial");
  assert.deepEqual(await list(), [row]);
  assert.doesNotMatch(JSON.stringify(row), /access-initial|refresh-initial|accessToken|refreshToken|clientId/);
  for (const url of [base, "https://calendar.google.com/"]) {
    await assert.rejects(client.call("web.stage", { operation: "web_fetch", chat: "private", request: { url } }), /connector for this destination/);
  }
  const result = await send(row, { headers: { Authorization: "Basic unrelated" } });
  assert.deepEqual(result, { ok: true, status: 207, body: response });
  assert.deepEqual(calls, [{ url: base, method: "PROPFIND", authorization: "Bearer access-initial" }]);
  expire();
  const refresh = t.mock.method(GoogleCalendar.prototype, "refresh", async (old: GoogleCalendarTokens) => {
    assert.equal(old.refreshToken, "refresh-initial");
    return tokens("renewed");
  });
  await Promise.all([send(row), send(row)]);
  assert.equal(refresh.mock.callCount(), 1);
  assert.deepEqual(calls.slice(1).map(call => call.authorization), ["Bearer access-renewed", "Bearer access-renewed"]);
  assert.equal(read()[0]?.google.refreshToken, "refresh-renewed");
  assert.deepEqual(await list(), [row]);
});

test("Google Calendar blocks other collections, off-origin requests, passwords, unsupported creates and token reflection", async t => {
  const { activate, client, send, calls, harness, expire } = setup(t);
  const row = await activate("initial");
  expire();
  const refresh = t.mock.method(GoogleCalendar.prototype, "refresh", async () => tokens("renewed"));
  for (const url of [
    base.replace("team", "another"), "https://dav.example.test/calendar/", base + "/../another",
    base + "?query", base.replace("/events", "/user"), base.replace("https:", "http:"),
  ]) await assert.rejects(send(row, { url }));
  const verifyCredentials = { email, password: "fixture", caldavUrl: base };
  for (const calendarProvider of ["google", "custom"]) {
    await assert.rejects(client.call("direct.upsertAccount", { ...verifyCredentials, app, calendarProvider }));
    await assert.rejects(client.call("direct.caldavOp", { app, method: "PROPFIND", url: base,
      verifyCredentials: { ...verifyCredentials, calendarProvider } }));
  }
  await assert.rejects(send(row, { url: base + "/fixture.ics", method: "PUT", body, headers: { "If-None-Match": "*" } }, "write"),
    /Google CalDAV does not support safe event creation/);
  assert.deepEqual(calls, []);
  assert.equal(refresh.mock.callCount(), 0);
  harness.setProviderFetch(async () => new Response("Bearer access-renewed", { status: 207 }));
  await assert.rejects(send(row), /Unexpected CalDAV response/);
  harness.setProviderFetch(async () => Response.redirect("https://dav.example.test/", 307));
  await assert.rejects(send(row), /redirect/);
});

for (const operation of ["disconnect", "replace"]) {
  test("Google renewal cannot restore credentials after " + operation, { timeout: 10_000 }, async t => {
    const { client, activate, read, expire, send, list, calls } = setup(t);
    const row = await activate("initial");
    expire();
    let enter!: () => void;
    const started = new Promise<void>(resolve => { enter = resolve; });
    let finish!: () => void;
    const resume = new Promise<void>(resolve => { finish = resolve; });
    t.mock.method(GoogleCalendar.prototype, "refresh", async () => {
      enter();
      await resume;
      return tokens("discarded");
    });
    const inFlight = assert.rejects(send(row), /changed/);
    await started;
    if (operation === "disconnect") {
      await client.call("direct.removeAccount", { app, accountId: row.id });
    } else {
      const replacement = await activate("replacement");
      assert.equal(replacement.id, row.id);
      assert.ok(replacement.connectedAt > row.connectedAt);
    }
    finish();
    await inFlight;
    await assert.rejects(send(row), /changed/);
    assert.equal(calls.length, 0);
    if (operation === "disconnect") {
      assert.deepEqual(read(), []);
      assert.deepEqual(await list(), []);
    } else {
      assert.equal(read()[0]?.google.refreshToken, "refresh-replacement");
      await send((await list())[0]!);
      assert.equal(calls[0]?.authorization, "Bearer access-replacement");
    }
  });
}
