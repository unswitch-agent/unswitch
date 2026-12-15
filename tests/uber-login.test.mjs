import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { uberRuntime } from "../server/broker/uber-login.ts";
import { _setProviderPolicyForTest } from "../server/egress/dispatch.ts";

const trips = "https://riders.uber.com/trips";
const auth = "https://auth.uber.com/v2/";
const rides = "https://m.uber.com/go/home";

// Reproduce the browser's navigation events without a browser installation,
// user credentials, external traffic or a real account.
function windowFixture(t, navigate, policy = () => {}) {
  const previous = _setProviderPolicyForTest(policy);
  t.after(() => { _setProviderPolicyForTest(previous); });
  const events = new EventEmitter();
  const context = new EventEmitter();
  let current = "about:blank";
  let handler;
  let closed = false;
  const frame = { url: () => current, parentFrame: () => null };
  const page = Object.assign(events, {
    mainFrame: () => frame,
    url: frame.url,
    isClosed: () => closed,
    waitForLoadState: async () => {},
    goto: async url => navigate(url, visit, browser),
  });
  async function visit(url, status = 200, popup = false) {
    const request = {
      isNavigationRequest: () => true,
      frame() {
        if (popup) throw new Error("Frame is not ready");
        return frame;
      },
      url: () => url,
      headers: () => ({ "user-agent": "fixture" }),
      method: () => "GET",
    };
    let allowed = false;
    await handler({
      request: () => request,
      abort: async () => {},
      continue: async ({ headers }) => { allowed = headers["user-agent"].includes("-Agent/"); },
    });
    if (!allowed) throw new Error("net::ERR_ABORTED");
    context.emit("response", { request: () => request, url: () => url, status: () => status, ok: () => status === 200 });
    current = url;
    events.emit("framenavigated", frame);
  }
  Object.assign(context, {
    pages: () => closed ? [] : [page],
    async route(_, handle) { handler = handle; },
    async newPage() { context.emit("page", page); return page; },
    cookies: async () => [{ domain: ".uber.com", name: "fixture", value: "synthetic", expires: -1 }],
  });
  const browser = {
    newContext: async () => context,
    isConnected: () => !closed,
    close: async () => { closed = true; },
  };
  t.mock.method(chromium, "launch", async () => browser);
  return browser;
}

test("a challenge, a second login and a temporary rider callback never end sign-in early", async t => {
  const destinations = [];
  const browser = windowFixture(t, async (url, visit) => {
    destinations.push(url);
    if (url === trips) {
      await visit(auth, 403);
      await visit(auth);
      await visit("https://riders.uber.com/callback");
      await visit(auth);
      await visit("https://accounts.google.com/signin", 200, true);
      await visit(auth);
      await visit(trips);
      throw new Error("net::ERR_ABORTED");
    }
    await visit(auth);
    await visit(rides);
  });
  const connection = { accountId: "fixture_rider", enrollment: "fixture_enrollment" };
  const result = await uberRuntime.login("fixture", AbortSignal.timeout(15000), async session => {
    assert.equal(browser.isConnected(), true);
    assert.doesNotMatch(session.session, /synthetic/);
    return connection;
  });
  assert.equal(result, connection);
  assert.equal(browser.isConnected(), false);
  assert.deepEqual(destinations, [trips, "https://m.uber.com/go/login-redirect?previousPathname=%2Fgo%2Fhome"]);
});

for (const [code, navigate] of [
  ["provider", async (_, visit) => { await visit(auth); await visit("https://accounts.google.com.example.test/", 200, true); }],
  ["policy", async (_, visit) => visit(auth)],
  ["closed", async (_, _visit, browser) => browser.close()],
  ["login-page", async () => { throw new Error("private diagnostic fixture"); }],
]) {
  test("sign-in reports " + code + " without sending browser details or attempting enrollment", async t => {
    const browser = windowFixture(t, navigate, () => {
      if (code === "policy") throw new Error("private rule fixture");
    });
    await assert.rejects(uberRuntime.login("fixture", AbortSignal.timeout(5000), async () => assert.fail("unexpected account check")),
      { code, message: "Uber: " + code });
    assert.equal(browser.isConnected(), false);
  });
}

test("account verification fails closed and discards private provider diagnostics", async t => {
  const browser = windowFixture(t, async (url, visit) => {
    if (url === trips) await visit(auth);
    await visit(url === trips ? trips : rides);
  });
  let checks = 0;
  await assert.rejects(uberRuntime.login("fixture", AbortSignal.timeout(15000), async () => {
    checks++;
    throw new Error("private fixture from the account endpoint");
  }), { code: "verify", message: "Uber: verify" });
  assert.equal(checks, 1);
  assert.equal(browser.isConnected(), false);
});

test("a pending verification challenge is distinguished from a generic timeout", async t => {
  const deadline = new AbortController();
  const browser = windowFixture(t, async (_, visit) => {
    await visit(auth, 403);
    deadline.abort();
  });
  await assert.rejects(uberRuntime.login("fixture", deadline.signal, async () => assert.fail("unexpected account check")),
    { code: "challenge", message: "Uber: challenge" });
  assert.equal(browser.isConnected(), false);
});
