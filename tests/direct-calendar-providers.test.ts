import assert from "node:assert/strict";
import { it } from "node:test";
import { googleCalendarUrl, inferCalendarProvider, isCalendarProvider, parseCalendarAddress, resolveCalendarUrl } from "../shared/calendar-providers.ts";
import { withProviderDispatch } from "../server/broker/client.ts";
import { serverSettings } from "../server/connectors/direct/server-settings.ts";
import { listDirectSecrets } from "../server/connectors/direct/store.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const app = "caldav-calendar";
const password = "calendar-fixture";
const fastmail = "https://caldav.fastmail.com/";
const yahoo = "https://caldav.calendar.yahoo.com/";
const cloud = "https://cloud.example.test/team/";
const dav = cloud + "remote.php/dav/";
const emailFor = (domain: string) => "fixture@" + domain;

it("recognizes supported calendar domains without synthesizing a server from a login address", () => {
  for (const [domain, provider] of [
    ["Gmail.com", "google"], ["googlemail.com", "google"], ["live.com", "outlook"], ["tenant.onmicrosoft.com", "outlook"],
    ["outlook.com", "outlook"], ["hotmail.com", "outlook"], ["outlook.com.example.test", "custom"], ["gmail.com.example.test", "custom"],
    ["icloud.com", "icloud"], ["me.com", "icloud"], ["mac.com", "icloud"], ["fastmail.fm", "fastmail"],
    ["fastmail.com", "fastmail"], ["ymail.com", "yahoo"], ["yahoo.com", "yahoo"], ["yahoo.co.uk", "yahoo"],
    ["yahoo.co.jp", "custom"], ["fastmail.com.example.test", "custom"], ["example.test", "custom"],
  ] as const) assert.equal(inferCalendarProvider(emailFor(domain)), provider);
  for (const p of ["google", "outlook", "fastmail", "yahoo", "icloud", "nextcloud", "custom"]) assert.ok(isCalendarProvider(p));
  assert.throws(() => resolveCalendarUrl("icloud", cloud));
  for (const invalid of [null, "", "toString", {}, "other", "YAHOO", "gmail", "microsoft"]) assert.equal(isCalendarProvider(invalid), false);
  assert.equal(resolveCalendarUrl("fastmail"), fastmail);
  assert.equal(resolveCalendarUrl("yahoo"), yahoo);
  assert.throws(() => resolveCalendarUrl("fastmail", yahoo));
  assert.throws(() => resolveCalendarUrl("yahoo", yahoo + "another-path"));
  assert.throws(() => resolveCalendarUrl("nextcloud"));
  assert.throws(() => resolveCalendarUrl("custom"));
});

it("prepares only the primary Google CalDAV URL and keeps password enrollment off Google", () => {
  const email = "Calendar+One@example.test";
  const endpoint = "https://apidata.googleusercontent.com/caldav/v2/calendar%2Bone%40example.test/events";
  assert.equal(googleCalendarUrl(" " + email + " "), endpoint);
  assert.equal(resolveCalendarUrl("google", undefined, email), endpoint);
  assert.equal(resolveCalendarUrl("google", endpoint, email), endpoint);
  assert.throws(() => resolveCalendarUrl("google", endpoint, "other@example.test"));
  assert.throws(() => resolveCalendarUrl("google", cloud, email));
  assert.throws(() => resolveCalendarUrl("google"));
  assert.throws(() => parseCalendarAddress(endpoint));
  assert.equal(parseCalendarAddress(endpoint, undefined, true).href, endpoint);
  for (const bad of ["calendar.google.com", "www.googleapis.com", "other.googleusercontent.com", "outlook.office.com"]) {
    assert.throws(() => parseCalendarAddress("https://" + bad + "/", undefined, true));
  }
  for (const calendarProvider of ["google", "custom", "outlook", undefined]) {
    for (const stored of [true, false]) assert.throws(() => serverSettings(app, { email, password, calendarProvider, caldavUrl: endpoint }, stored));
  }
});

it("builds a DavMail calendar from a gateway and email, preserving its site and rejecting other accounts", () => {
  const email = "Work+Team@example.test";
  for (const site of ["https://exchange.example.test/", "https://exchange.example.test/dept/dav/"]) {
    const endpoint = site + "users/work%2Bteam@example.test/calendar/";
    for (const raw of [site, site.slice(0, -1), endpoint, endpoint.slice(0, -1), endpoint.replaceAll("@", "%40")]) {
      assert.equal(resolveCalendarUrl("outlook", raw, email), endpoint);
      const profile = serverSettings(app, { email, password, calendarProvider: "outlook", caldavUrl: raw });
      assert.ok("caldavUrl" in profile);
      assert.equal(profile.caldavUrl, endpoint);
      assert.deepEqual(serverSettings(app, profile, true), profile);
    }
    assert.throws(() => resolveCalendarUrl("outlook", endpoint, "other@example.test"));
    assert.throws(() => resolveCalendarUrl("outlook", site + "users/work%2Bteam%40%40example.test/calendar/", email));
    assert.throws(() => resolveCalendarUrl("outlook", site, "work+team@@example.test"));
    assert.throws(() => resolveCalendarUrl("outlook", site + "users/other@example.test/contacts", email));
    assert.throws(() => resolveCalendarUrl("outlook", site));
    assert.throws(() => resolveCalendarUrl("outlook", undefined, email));
  }
  for (const bad of ["", "a/b@example.test", "one%2ftwo@example.test", "a?b@example.test", "a#b@example.test", "a,b@example.test"]) {
    assert.throws(() => resolveCalendarUrl("outlook", cloud, bad));
    assert.throws(() => googleCalendarUrl(bad));
  }
});

it("recognizes Nextcloud site, calendar and DAV URLs while preserving the installation directory", () => {
  for (const site of [cloud, "https://cloud.example.test/"]) {
    for (const path of ["", "index.php", "index.php/apps/calendar/timeGridWeek/now", "apps/calendar/",
      "remote.php/dav", "remote.php/dav/", "remote.php/dav/calendars/user/main/"]) {
      assert.equal(resolveCalendarUrl("nextcloud", site + path), site + "remote.php/dav/");
    }
  }
  assert.equal(resolveCalendarUrl("nextcloud", cloud.slice(0, -1)), dav);
  assert.equal(resolveCalendarUrl("custom", cloud), cloud);
  const independent = "https://calendar.google.com.example.test/calendar/";
  assert.equal(resolveCalendarUrl("custom", independent), independent);
  for (const bad of [
    "http://cloud.example.test/", "//cloud.example.test/", "https://user@cloud.example.test/",
    "https://cloud.example.test:8443/", "https://10.0.0.1/", "https://[::1]/", "https://host.local/",
    "https://outlook.office365.com/", "https://apidata.googleusercontent.com/", cloud + "%2e%2e/other",
    "https://calendar.google.com/", "https://outlook.cloud.microsoft/", "https://graph.microsoft.com/",
    "https://calendar.google.co.uk/", "https://outlook.office365.us/", "https://outlook.de/",
    "https://p11-caldav.icloud.com/", "https://account.apple.com/", fastmail, yahoo,
    cloud + "index.php/apps/calendar/?token", cloud + "#fragment", cloud + "a%2fb", cloud + "a\\b",
  ]) {
    assert.throws(() => resolveCalendarUrl("nextcloud", bad), bad);
    assert.throws(() => resolveCalendarUrl("custom", bad), bad);
    assert.throws(() => resolveCalendarUrl("outlook", bad, "work@example.test"), bad);
  }
});

it("keeps verified legacy custom paths on domains now covered by a preset", () => {
  for (const provider of [fastmail, yahoo, "https://p11-caldav.icloud.com/"]) {
    for (const calendarProvider of [undefined, "custom"]) {
      const input = { email: "person@example.test", password, calendarProvider, caldavUrl: provider + "calendar/main/" };
      assert.throws(() => serverSettings(app, input));
      const existing = serverSettings(app, input, true);
      assert.ok("caldavUrl" in existing);
      assert.equal(existing.caldavUrl, input.caldavUrl);
    }
  }
});

function connect(input: Record<string, unknown>) {
  return connectionRoutes.request("/connections/caldav-calendar/connect", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
}

it("rejects provider substitution at the route, broker verification and vault enrollment", async t => {
  resetUser(LOCAL_USER);
  const calls: string[] = [];
  const harness = startTestBroker({ providerFetch: async url => { calls.push(String(url)); return new Response(null, { status: 403 }); } });
  t.after(() => harness.close());
  for (const fields of [
    { calendarProvider: "unknown" }, { calendarProvider: null }, { calendarProvider: "google" },
    { calendarProvider: "google", caldavUrl: googleCalendarUrl("person@example.test") }, { calendarProvider: "icloud" },
    { calendarProvider: "outlook", caldavUrl: "https://outlook.office365.com/" },
    { calendarProvider: "outlook", caldavUrl: "https://graph.microsoft.com/v1.0/me/calendars" },
    { calendarProvider: "outlook", caldavUrl: cloud + "users/different@example.test/calendar/" },
    { calendarProvider: "outlook", caldavUrl: undefined }, { calendarProvider: "outlook", calendarUsername: "other" },
    { calendarProvider: "fastmail", caldavUrl: yahoo }, { calendarProvider: "yahoo", caldavUrl: fastmail },
    { calendarProvider: "yahoo", caldavUrl: yahoo, email: emailFor("fastmail.com") },
    { calendarProvider: "fastmail", caldavUrl: fastmail, email: emailFor("gmail.com") },
    { calendarProvider: "custom", caldavUrl: yahoo, email: emailFor("icloud.com") },
    { calendarProvider: "custom", caldavUrl: "https://calendar.google.com/", email: emailFor("gmail.com") },
    { calendarProvider: "custom", caldavUrl: "https://outlook.office.com/", email: emailFor("outlook.com") },
    { calendarProvider: "custom", calendarUsername: "other" },
    { calendarProvider: "nextcloud", calendarUsername: "other:secret" },
    { calendarProvider: "nextcloud", calendarUsername: "bad\nname" },
    { calendarProvider: "nextcloud", calendarUsername: 42 },
    { calendarProvider: "nextcloud", caldavUrl: false },
  ]) {
    const input = { app, email: "person@example.test", password, caldavUrl: cloud, ...fields };
    assert.equal((await connect(input)).status, 400);
    await assert.rejects(harness.client.call("direct.caldavOp", { app, method: "PROPFIND", verifyCredentials: input, url: cloud }));
    await assert.rejects(harness.client.call("direct.upsertAccount", input));
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await harness.client.call("direct.listAccounts", { app }), []);
});

it("uses pinned provider origins and keeps Nextcloud's separate login inside the broker after setup", async t => {
  resetUser(LOCAL_USER);
  const calls: { url: string; login: string }[] = [];
  const harness = startTestBroker({ providerFetch: async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization");
    assert.ok(auth && auth.startsWith("Basic "));
    const login = Buffer.from(auth.slice(6), "base64").toString("utf8");
    calls.push({ url: url.href, login });
    assert.equal(init?.method, "PROPFIND");
    const properties = url.pathname.endsWith("/calendars/")
      ? "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Main</d:displayname>"
      : "<c:calendar-home-set><d:href>/calendars/</d:href></c:calendar-home-set>";
    const href = url.pathname.endsWith("/calendars/") ? "/calendars/main/" : url.pathname;
    return new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
      <d:response><d:href>${href}</d:href><d:propstat><d:prop>${properties}</d:prop>
      <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, { status: 207 });
  } });
  t.after(() => harness.close());
  const login = "private-fixture";
  const setup = [
    { email: "work@example.test", calendarProvider: "fastmail", endpoint: fastmail },
    { email: emailFor("yahoo.com"), calendarProvider: "yahoo", caldavUrl: yahoo, endpoint: yahoo },
    { email: emailFor("gmail.com"), calendarProvider: "nextcloud", calendarUsername: login, caldavUrl: cloud + "index.php/apps/calendar", endpoint: dav },
    { email: "other@example.test", calendarProvider: "nextcloud", caldavUrl: dav, endpoint: dav },
    { email: "legacy@example.test", caldavUrl: cloud, endpoint: cloud },
    ...["hotmail.com", "icloud.com", "fastmail.com", "ymail.com"].map(domain => ({
      email: emailFor(domain), calendarProvider: "custom", caldavUrl: cloud, endpoint: cloud, calendarUsername: undefined,
    })),
  ];
  for (const { endpoint, ...profile } of setup) {
    calls.length = 0;
    const response = await connect({ ...profile, password });
    assert.equal(response.status, 200, await response.text());
    const row = listDirectSecrets(app).find(account => account.email === profile.email);
    assert.ok(row);
    assert.equal(row.caldavUrl, endpoint);
    assert.ok(!row.password && !row.calendarUsername);
    const discover = (url: string, overrides: Record<string, string> = {}) =>
      withProviderDispatch(() => {}, undefined, () => harness.client.call("direct.caldavOp", {
        app, accountId: row.id, connectedAt: row.connectedAt, method: "PROPFIND", url, ...overrides,
      }), () => "read");
    await discover(endpoint, { calendarUsername: "attempted-override", calendarProvider: "custom" });
    await assert.rejects(discover("https://other.example.test/"), /outside the connected server/);
    assert.deepEqual(calls.map(c => c.url), [endpoint, new URL("/calendars/", endpoint).href, endpoint]);
    for (const call of calls) assert.equal(call.login, `${profile.calendarUsername ?? profile.email}:${password}`);
  }
  const metadata = await harness.client.call("direct.listAccounts", { app });
  const connection = user(LOCAL_USER).connections.find(conn => conn.app === app);
  assert.equal(connection?.accounts?.length, setup.length);
  assert.doesNotMatch(JSON.stringify([metadata, connection]), /calendarUsername|private-fixture|calendar-fixture/);
});

it("connects Outlook to the entered DavMail site and uses the generated primary calendar path for later requests", async t => {
  resetUser(LOCAL_USER);
  const site = "https://dav.example.test/org";
  const email = "team+sales@example.test";
  const endpoint = site + "/users/team%2Bsales@example.test/calendar/";
  const calls: string[] = [];
  const harness = startTestBroker({ providerFetch: async (input, init) => {
    calls.push(String(input));
    assert.equal(String(input), endpoint);
    assert.equal(init?.method, "PROPFIND");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Basic " + Buffer.from(email + ":" + password).toString("base64"));
    return new Response(`<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
      <D:response><D:href>/org/users/team%2Bsales@example.test/calendar/</D:href><D:propstat><D:prop>
        <D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Sales</D:displayname>
      </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
    </D:multistatus>`, { status: 207 });
  } });
  t.after(() => harness.close());
  const response = await connect({ email, password, calendarProvider: "outlook", caldavUrl: site });
  assert.equal(response.status, 200, await response.text());
  const row = listDirectSecrets(app).find(account => account.email === email);
  assert.ok(row && !row.password);
  assert.equal(row.caldavUrl, endpoint);
  const read = (url: string) => withProviderDispatch(() => {}, undefined, () => harness.client.call("direct.caldavOp", {
    app, accountId: row.id, connectedAt: row.connectedAt, method: "PROPFIND", url,
  }), () => "read");
  await read(endpoint);
  await assert.rejects(read("https://another.example.test/"));
  assert.equal(row.calendarProvider, "outlook");
  await assert.rejects(withProviderDispatch(() => {}, undefined, () => harness.client.call("direct.caldavOp", {
    app, accountId: row.id, connectedAt: row.connectedAt, method: "DELETE", url: endpoint + "appointment.ics",
    headers: { "If-Match": '"version1"' },
  }), () => "delete"), /DavMail cannot verify/);
  assert.deepEqual(calls, [endpoint, endpoint]);
});
