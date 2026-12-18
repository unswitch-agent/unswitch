import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Hono } from "hono";
import { GoogleCalendar } from "../server/broker/google-calendar.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import type { Connection } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser, type PairedTestBrowser } from "./helpers/signed-request.ts";

const base = "/api/connections/caldav-calendar";
const google = base + "/google";
const account = { email: "fixture@example.test", alias: "Work" };
const davPath = "/caldav/v2/fixture%40example.test/events";
const server = "https://apidata.googleusercontent.com" + davPath;

async function setup(t: TestContext) {
  for (const [key, value] of Object.entries({
    UNSWITCH_GOOGLE_CALENDAR_CLIENT_ID: "123-fixture.apps.googleusercontent.com",
    UNSWITCH_GOOGLE_CALENDAR_CLIENT_SECRET: "fixture-secret",
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  resetUser(LOCAL_USER);
  const calls: string[] = [];
  const harness = startTestBroker({ providerFetch: async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({
      token_type: "Bearer", access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600,
      scope: "openid email https://www.googleapis.com/auth/calendar",
    });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-access");
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      return Response.json({ sub: "fixture-id", email: account.email, email_verified: true });
    }
    assert.equal(url, server);
    assert.equal(init?.method, "PROPFIND");
    assert.equal(new Headers(init?.headers).get("depth"), "0");
    return new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
      <d:response><d:href>${davPath}</d:href><d:propstat><d:prop>
      <d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname>
      </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, { status: 207 });
  } });
  t.after(() => harness.close());
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", connectionRoutes);
  const pair = () => pairTestBrowser(app, "http://localhost:" + PORT, harness.broker.mintPairingToken());
  return { ...harness, calls, pair, owner: await pair() };
}

const post = (browser: PairedTestBrowser, path: string, body: object) =>
  browser.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function open(browser: PairedTestBrowser) {
  const result = await post(browser, google, account);
  assert.equal(result.status, 200);
  const { id, url } = await result.json();
  const auth = new URL(url);
  assert.equal(auth.origin, "https://accounts.google.com");
  assert.doesNotMatch(url, /fixture-secret|example\.test/);
  const callback = new URL(auth.searchParams.get("redirect_uri")!);
  assert.equal(callback.hostname, "127.0.0.1");
  callback.searchParams.set("state", auth.searchParams.get("state")!);
  callback.searchParams.set("code", "fixture-code");
  return { attempt: google + "/" + id, complete: async () => {
    const response = await fetch(callback, { signal: AbortSignal.timeout(5000), redirect: "error" });
    assert.equal(response.status, 200);
    await response.text();
  } };
}

async function enrolled(t: TestContext, owner: PairedTestBrowser, attempt: string) {
  for (;;) {
    const result: { status: string; connection?: Connection } = await (await owner.request(attempt)).json();
    if (result.status === "waiting") { await pause(10, undefined, { signal: t.signal }); continue; }
    assert.equal(result.status, "done");
    assert.equal(result.connection?.app, "caldav-calendar");
    assert.equal(result.connection.accounts?.[0]?.alias, "Work");
    assert.equal(result.connection.accounts?.[0]?.label, account.email);
    assert.doesNotMatch(JSON.stringify(result), /fixture-(access|refresh|secret)|password|client_secret/);
    return result.connection;
  }
}

test("direct Google sign-in verifies the primary CalDAV endpoint and binds activation to the initiating browser", { timeout: 15000 }, async t => {
  const { client, owner, pair, calls } = await setup(t);
  const other = await pair();
  assert.deepEqual(await (await owner.request(google)).json(), { available: true });
  const { attempt, complete } = await open(owner);
  assert.deepEqual(await (await other.request(attempt)).json(), { status: "error" });
  assert.equal((await other.request(attempt, { method: "DELETE" })).status, 200);
  assert.deepEqual(await (await owner.request(attempt)).json(), { status: "waiting" });
  assert.deepEqual(await client.call("direct.listAccounts"), []);
  await complete();
  assert.equal((await enrolled(t, owner, attempt)).state, "ready");
  assert.deepEqual(calls, ["https://oauth2.googleapis.com/token", "https://openidconnect.googleapis.com/v1/userinfo", server]);
  const accounts = await client.call<{ app: string; caldavUrl: string }[]>("direct.listAccounts");
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]?.caldavUrl, server);
  assert.doesNotMatch(JSON.stringify(accounts), /fixture-(access|refresh|secret)|password|client_secret/);
  const another = await open(owner);
  assert.equal((await post(owner, base + "/enabled", { enabled: false })).status, 200);
  assert.deepEqual(await (await owner.request(another.attempt)).json(), { status: "error" });
  assert.equal((await post(owner, google, account)).status, 409);
  assert.equal((await post(owner, base + "/disconnect", {})).status, 200);
  assert.deepEqual(await client.call("direct.listAccounts"), []);
  const reconnect = await open(owner);
  await reconnect.complete();
  assert.equal((await enrolled(t, owner, reconnect.attempt)).state, "disabled");
  assert.equal((await post(owner, base + "/disconnect", {})).status, 200);
});

test("direct Google setup rejects remote starts and overrides, cancels on disconnect and requires a registered client", async t => {
  const { owner, client, calls } = await setup(t);
  const outside = await connectionRoutes.request("/connections/caldav-calendar/google", {
    method: "POST", headers: { host: "remote.example.test", "content-type": "application/json" }, body: JSON.stringify(account),
  });
  assert.equal(outside.status, 403);
  for (const invalid of [{ email: "bad" }, { alias: 3 }, { password: "fixture" }, { caldavUrl: server }, { google: {} }, { mailProvider: "gmail" }]) {
    assert.equal((await post(owner, google, { ...account, ...invalid })).status, 400);
  }
  const first = await open(owner);
  assert.equal((await owner.request(first.attempt, { method: "DELETE" })).status, 200);
  assert.deepEqual(await (await owner.request(first.attempt)).json(), { status: "error" });
  const second = await open(owner);
  assert.equal((await post(owner, base + "/disconnect", {})).status, 200);
  assert.deepEqual(await (await owner.request(second.attempt)).json(), { status: "error" });
  delete process.env.UNSWITCH_GOOGLE_CALENDAR_CLIENT_SECRET;
  assert.deepEqual(await (await owner.request(google)).json(), { available: false });
  assert.equal((await post(owner, google, account)).status, 400);
  assert.deepEqual(calls, []);
  assert.deepEqual(await client.call("direct.listAccounts"), []);
});

test("revoking the paired session during OAuth discards the staged Google calendar", { timeout: 15000 }, async t => {
  const { owner, client, calls } = await setup(t);
  const { complete } = await open(owner);
  const cancel = t.mock.method(GoogleCalendar.prototype, "cancel");
  const cookieToken = owner.cookie.split("=")[1];
  await client.call("sessions.revokeCurrent", { cookieToken });
  await complete();
  while (!cancel.mock.callCount()) await pause(10, undefined, { signal: t.signal });
  assert.equal(calls.at(-1), server);
  assert.deepEqual(await client.call("direct.listAccounts"), []);
});
