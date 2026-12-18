import assert from "node:assert/strict";
import { it } from "node:test";
import { withProviderDispatch } from "../server/broker/client.ts";
import { discoverCalDavService } from "../server/broker/direct-caldav-transport.ts";
import { listDirectSecrets, removeDirectAccountAsync } from "../server/connectors/direct/store.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const app = "caldav-calendar";
const base = "https://dav.example.test/";
const wellKnown = base + ".well-known/caldav";
const service = base + "service/";
const email = "fixture@" + "gmail.com";
const password = "fixture-password";

function connect(caldavUrl: string) {
  return connectionRoutes.request("/connections/caldav-calendar/connect", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ caldavUrl, calendarProvider: "custom", email, password }),
  });
}

function assertAnonymous(init?: RequestInit) {
  assert.equal(init?.credentials, "omit");
  assert.equal(init?.redirect, "manual");
  assert.equal(init?.body, undefined);
  assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), init?.method === "GET" ? {} : { depth: "0" });
}

const redirect = (location: string, status = 301) => new Response(null, { status, headers: { location } });
const challenge = (scheme: string) => new Response(null, { status: 401, headers: { "WWW-Authenticate": scheme + ' realm="CalDAV"' } });

it("probes each redirect anonymously and enrolls only the verified same-origin service URL", async t => {
  resetUser(LOCAL_USER);
  const requests: string[] = [];
  const harness = startTestBroker({ providerFetch: async (input, init) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    requests.push([init?.method, url, auth ? "authorized" : "anonymous"].join(" "));
    if (!auth) {
      assertAnonymous(init);
      if (url === wellKnown) return redirect("/service");
      if (url === base + "service") return redirect("service/", 307);
      assert.equal(url, service);
      return challenge("Basic");
    }
    assert.equal(url, service);
    assert.equal(auth, "Basic " + Buffer.from(email + ":" + password).toString("base64"));
    return new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
      <d:response><d:href>/service/</d:href><d:propstat><d:prop>
      <d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Main</d:displayname>
      </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, { status: 207 });
  } });
  t.after(() => harness.close());
  const response = await connect(base);
  assert.equal(response.status, 200, await response.text());
  assert.deepEqual(requests, [
    "GET " + wellKnown + " anonymous", "PROPFIND " + base + "service anonymous",
    "PROPFIND " + service + " anonymous", "PROPFIND " + service + " authorized",
  ]);
  const account = listDirectSecrets(app).find(row => row.email === email);
  assert.ok(account);
  assert.equal(account.caldavUrl, service);
  assert.ok(!account.password);
  requests.length = 0;
  await withProviderDispatch(() => {}, undefined, () => harness.client.call("direct.caldavOp", {
    app, accountId: account.id, connectedAt: account.connectedAt, method: "PROPFIND",
  }), () => "read");
  assert.deepEqual(requests, ["PROPFIND " + service + " authorized"]);
  await removeDirectAccountAsync(LOCAL_USER, app, account.id);
});

it("refuses credential-bearing probes, unknown origins, and off-origin service redirects before authentication", async t => {
  resetUser(LOCAL_USER);
  const calls: string[] = [];
  const harness = startTestBroker({ providerFetch: async (input, init) => {
    calls.push(String(input));
    assertAnonymous(init);
    return redirect(input === wellKnown ? "/service/" : "https://other.example.test/dav/", 308);
  } });
  t.after(() => harness.close());
  for (const params of [
    { url: base, email, password }, { url: service }, { url: "https://127.0.0.1/" }, { url: "https://outlook.office.com/" },
    { url: "https://caldav.fastmail.com/" }, { url: "https://calendar.google.com/" },
  ]) await assert.rejects(harness.client.call("direct.discoverCalDav", params));
  assert.equal(calls.length, 0);
  const response = await connect(wellKnown);
  assert.equal(response.status, 400);
  assert.deepEqual(calls, [wellKnown, service]);
  assert.deepEqual(await harness.client.call("direct.listAccounts", { app }), []);
});

it("allows a root service when the discovery endpoint is missing", async () => {
  const calls: string[] = [];
  assert.equal(await discoverCalDavService(base, "unused", async (url, init) => {
    calls.push(String(url));
    assertAnonymous(init);
    return new Response(null, { status: url === wellKnown ? 404 : 207 });
  }), base);
  assert.deepEqual(calls, [wellKnown, base]);
});

it("stops unsafe, oversized or unsupported discovery replies and never forwards credentials", async () => {
  for (const first of [
    ...["https://other.example.test/", "https://dav.example.test:444/", "//dav.example.test/",
      "http://dav.example.test/", "https://name@dav.example.test/", "/service/?key", "/service/../path",
      "/service/%2e%2e/path", "/first, /second", wellKnown].map(url => redirect(url)),
    new Response(null, { status: 302 }), new Response(null, { status: 207 }), challenge("Basic"),
    new Response(null, { status: 308, headers: { location: "/service/", "content-length": "65537" } }),
  ]) {
    let count = 0;
    await assert.rejects(discoverCalDavService(base, "unused", async (_url, init) => {
      count++;
      assertAnonymous(init);
      return first;
    }));
    assert.equal(count, 1);
  }
  for (const final of [challenge("Bearer"), new Response(null, { status: 200 }), new Response(null, { status: 403 })]) {
    await assert.rejects(discoverCalDavService(base, "unused", async url => url === wellKnown ? redirect(service, 303) : final));
  }
});

it("bounds anonymous probes and honors cancellation", async () => {
  let count = 0;
  const step: typeof fetch = async (_url, init) => {
    assertAnonymous(init);
    return redirect("/step/" + ++count);
  };
  await assert.rejects(discoverCalDavService(base, "unused", step));
  assert.equal(count, 5);
  await assert.rejects(discoverCalDavService(base, "unused", step, AbortSignal.abort()));
  assert.equal(count, 5);
});
