// What a paired phone may not start: steps that need a person, or a returning sign-in, at the computer.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { mountPluginRoutes, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { configureLanHttpsProxy, PORT } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const tailscale = { httpsPort: 8443, proxySecret: "ab".repeat(32), hostname: "my-mac.tail1234.ts.net" };
const phoneHost = tailscale.hostname + ":" + tailscale.httpsPort;
/** The broker's Tailscale listener adds these to every request it forwards. */
const fromPhone = { host: phoneHost, "x-unswitch-proxy-auth": tailscale.proxySecret, "x-unswitch-https-host": phoneHost };
const onHost = { host: "localhost:" + PORT };

registerBuiltInPlugins();
const app = new Hono();
app.route("/api", sessionRoutes);
mountPluginRoutes(app);

async function setup(t: TestContext) {
  resetUser(LOCAL_USER);
  const requests: string[] = [];
  const harness = startTestBroker({ lanProxyConfig: () => tailscale, providerFetch: async url => {
    requests.push(String(url));
    return Response.json({}, { status: 503 });
  } });
  configureLanHttpsProxy(tailscale);
  t.after(() => { configureLanHttpsProxy(null); harness.close(); });
  for (const id of ["oura", "openbudget", "telebee", "fastforward"]) await setExtensionEnabledAsync(LOCAL_USER, id, true);
  const post = (headers: Record<string, string>, path: string, body: object = {}) => app.request("/api" + path, {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { ...harness, post, requests };
}

test("a phone is told to sign in to Oura, OpenBudget and Telebee on the computer, and nothing starts", async t => {
  const { client, post, requests } = await setup(t);
  const call = t.mock.method(client, "call");
  for (const [id, name] of [["oura", "Oura"], ["openbudget", "OpenBudget"], ["telebee", "Telebee"]]) {
    const refused = await post(fromPhone, `/plugins/${id}/oauth/start`, { clientId: "fixture-client", clientSecret: "fixture-secret" });
    assert.equal(refused.status, 403, id);
    assert.deepEqual(await refused.json(), { error: `Sign in to ${name} on the computer running Unswitch.` });
  }
  assert.equal(call.mock.callCount(), 0, "the broker never hears of a refused sign-in");
  assert.deepEqual(requests, []);
  // The same request from this computer goes on to the plugin.
  const started = await post(onHost, "/plugins/oura/oauth/start", { clientId: "fixture-client", clientSecret: "fixture-secret" });
  assert.equal(started.status, 200);
  assert.match((await started.json() as { authorizeUrl: string }).authorizeUrl, /^https:\/\/cloud\.ouraring\.com\//);
});

test("a phone can still see each plugin and enter a Telebee API key", async t => {
  const { post } = await setup(t);
  for (const id of ["oura", "openbudget", "telebee"]) {
    assert.equal((await app.request(`/api/plugins/${id}/status`, { headers: fromPhone })).status, 200, id);
  }
  const key = await post(fromPhone, "/plugins/telebee/api-key", { apiKey: "" });
  assert.notEqual(key.status, 403);
  assert.notEqual(key.status, 404);
});

test("a phone cannot open windows or wait for a key on the computer", async t => {
  const { client, post } = await setup(t);
  const call = t.mock.method(client, "call");
  for (const path of ["open-permission", "reveal-app", "test-hotkey"]) {
    const refused = await post(fromPhone, "/plugins/fastforward/" + path, { kind: "accessibility" });
    assert.equal(refused.status, 403, path);
    assert.deepEqual(await refused.json(), { error: "Do this on the computer that Computer Use controls." });
  }
  assert.equal(call.mock.callCount(), 0);
});

test("the list of paired browsers names phones and their browsers", async t => {
  const { broker, client } = await setup(t);
  const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
  const android = "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
  const cases = [
    [iphone + " Version/19.0 Mobile/15E148 Safari/604.1", "Safari on iPhone"],
    [iphone + " CriOS/140.0.0.0 Mobile/15E148 Safari/604.1", "Chrome on iPhone"],
    [iphone + " FxiOS/143.0 Mobile/15E148 Safari/605.1.15", "Firefox on iPhone"],
    [iphone + " EdgiOS/140.0.0.0 Version/19.0 Mobile/15E148 Safari/604.1", "Edge on iPhone"],
    ["Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", "Safari on iPad"],
    [android, "Chrome on Android"],
    [android + " EdgA/140.0.0.0", "Edge on Android"],
    ["Mozilla/5.0 (Android 16; Mobile; rv:143.0) Gecko/143.0 Firefox/143.0", "Firefox on Android"],
    [mac, "Chrome on macOS"],
    [mac + " Edg/140.0.0.0", "Edge on macOS"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0", "Firefox on Linux"],
  ];
  const call = t.mock.method(client, "call");
  for (const [agent, label] of cases) {
    const paired = await app.request(`https://${phoneHost}/api/session`, {
      method: "POST", headers: { ...fromPhone, origin: "https://" + phoneHost, "user-agent": agent, "content-type": "application/json" },
      body: JSON.stringify({ k: broker.mintPairingToken() }),
    });
    assert.equal(paired.status, 200);
    const saved = call.mock.calls.findLast(({ arguments: [operation] }) => operation === "sessions.exchangePairingToken");
    assert.deepEqual(saved?.arguments[1], { ...saved?.arguments[1] as object, label }, agent);
  }
});
