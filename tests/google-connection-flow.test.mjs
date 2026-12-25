import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import { JSDOM } from "jsdom";
import { act } from "react";
import { dropClient } from "../server/connectors/composio/client.ts";
import { syncComposioStatusFromBroker } from "../server/connectors/composio/oauth.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import { changeAllowedWithoutReview, standingGrant } from "../shared/standing-grants.ts";
import { en } from "../src/locales/en.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const apps = [
  { app: "google-calendar", toolkit: "googlecalendar", name: "Google Calendar", scope: "calendar.events" },
  { app: "google-meet", toolkit: "googlemeet", name: "Google Meet", scope: "meetings.space.created" },
];

const search = "COMPOSIO_SEARCH_TOOLS";
const manage = "COMPOSIO_MANAGE_CONNECTIONS";
const origin = "https://connect.composio.dev";
const link = toolkit => origin + "/link/ln_fixture_" + toolkit;
const auth = scope => "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
  client_id: "fixture", response_type: "code", redirect_uri: "https://backend.composio.dev/api/v3/toolkits/auth/callback",
  scope: "openid https://www.googleapis.com/auth/" + scope,
});
const pending = (toolkit, redirect_url) => ({ toolkit, status: "initiated", redirect_url });
const personal = {
  id: "googlecalendar_fixture_personal", status: "active", is_default: false,
  user_info: { email: "personal@example.test" }, account_type: "PRIVATE",
};

// Composio Connect advertises an object per toolkit. An omitted action adds
// an account, so a status poll must explicitly send the read-only list action.
const listAddSchema = {
  toolkits: { type: "array", items: {
    type: "object", required: ["name"], additionalProperties: false,
    properties: {
      name: { type: "string" }, action: { type: "string", enum: ["add", "rename", "list", "remove"], default: "add" },
      alias: { type: "string" }, account_id: { type: "string" },
    },
  } },
  session_id: { type: "string" },
};
// Also exercise the string-toolkit variant documented at
// https://docs.composio.dev/toolkits/meta-tools/manage_connections and
// https://docs.composio.dev/toolkits/meta-tools/search_tools.
const searchSchema = {
  toolkits: { type: "array", items: { type: "string" } }, session_id: { type: "string" }, reinitiate_all: { type: "boolean" },
};

async function fixture(t, { app, name, scope, toolkit }, { legacy = false, disabled = false } = {}) {
  resetUser(LOCAL_USER);
  if (disabled) {
    const local = user().connections.find(c => c.app === app);
    assert.equal(local.state, "needs-setup");
    local.userDisabled = true;
  }
  const broker = startTestBroker();
  t.after(async () => { await dropClient(); broker.close(); });
  broker.vault.writeBlob("composio:oauth", {
    serverUrl: origin + "/mcp", tokens: { access_token: "fixture", token_type: "Bearer" },
    tokensExpireAt: Date.now() + 3_600_000,
  });
  await syncComposioStatusFromBroker();
  const routes = new Hono().route("/api", connectionRoutes);
  const calls = [];
  const polls = [];
  const accountId = legacy ? "ca_" + toolkit + "_fixture" : toolkit + "_fixture_work";
  const email = toolkit + "@example.test";
  const url = legacy ? auth(scope) : link(toolkit);
  const retryUrl = link(toolkit + "_retry");
  let session;
  const adds = [];
  let phase = "missing";
  const unrelated = {
    toolkit: "gmail", description: "Mail", has_active_connection: true, status_message: "Active",
    connection_details: { connected_account_id: "ca_gmail_sibling" }, current_user_info: { email: "other@example.test" },
  };
  const status = () => phase === "active" ? {
    toolkit, description: name, has_active_connection: true, status_message: "Active",
    connection_details: { connected_account_id: accountId, auth_config_id: "ac_fixture" },
    current_user_info: { email, sub: "fixture_" + toolkit }, account_type: "PRIVATE",
  } : {
    toolkit, description: name, has_active_connection: false, connection_details: {}, status_message: "No active connection",
  };

  // Only the provider boundary is stubbed. The app uses real JSON-RPC, IPC, a
  // temporary encrypted vault, connection discovery, reconciliation and HTTP routes.
  t.mock.method(broker.broker.composio, "send", async (input, init) => {
    const req = new Request(input, init);
    assert.equal(req.url, origin + "/mcp");
    const { method, id, params } = await req.json();
    const reply = result => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Fixture", version: "1" },
    });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list") return reply({ tools: [
      { name: search, inputSchema: { type: "object", properties: { queries: { type: "array" }, session: { type: "object" } } } },
      { name: manage, inputSchema: { type: "object", properties: legacy ? searchSchema : listAddSchema } },
    ] });
    assert.equal(method, "tools/call");
    calls.push(params);
    const result = data => reply({ content: [{ type: "text", text: JSON.stringify({ successful: true, data, error: null }) }] });
    if (params.name === search) {
      const { use_case } = params.arguments.queries[0];
      session = { id: "fixture_session_" + toolkit + "_" + calls.length, generate_id: true, instructions: "Reuse this session." };
      return result({
        results: [{ index: 1, use_case, primary_tool_slugs: [], related_tool_slugs: [], toolkits: [toolkit],
          reasoning: "Fixture", task_difficulty: "easy" }],
        tool_schemas: {}, next_steps_guidance: [], session,
        time_info: { current_time_utc: "2026-01-01T00:00:00Z", current_time_utc_epoch_seconds: 1767225600, message: "UTC" },
        toolkit_connection_statuses: !legacy || phase === "partial" ? [unrelated] : [unrelated, status()],
      });
    }
    assert.equal(params.name, manage);
    if (!legacy) {
      const action = params.arguments.toolkits[0]?.action;
      if (action === "list") {
        const accounts = [];
        const active = phase === "active" || phase === "paired";
        if (active) accounts.push({
          id: accountId, status: "active", is_default: true, user_info: { email }, account_type: "PRIVATE",
        });
        if (phase === "paired") accounts.push(personal);
        if (phase === "abandoned" || phase === "pending") accounts.push({ id: toolkit + "_fixture_prior", status: "initiated" });
        const requested = { toolkit, status: active ? "active" : "initiated", accounts };
        const other = { toolkit: "gmail", status: "active", accounts: [{ id: "gmail_fixture_other", status: "active" }] };
        const results = phase === "partial" ? { gmail: other } : { [toolkit]: requested };
        return result({ message: "Connections", results, summary: {} });
      }
      assert.equal(action, "add");
    }
    adds.push(legacy ? { toolkits: [toolkit], session_id: session.id } : { toolkits: [{ name: toolkit, action: "add" }] });
    return result({ results: {
      yahoo: pending("yahoo", link("yahoo")), linkedin: pending("linkedin", link("linkedin")),
      [toolkit]: pending(toolkit, phase === "abandoned" ? retryUrl : url),
    }, session });
  });
  return {
    url, retryUrl, email, accountId, polls,
    seed: { settings: user().settings, plugins: [], connections: structuredClone(user().connections),
      otherApps: [], runtime: { composioConnected: true } },
    phase: value => { phase = value; },
    request: async (path, init) => {
      const response = await routes.request(path, init);
      if (path.endsWith("/sync")) polls.push({ ...JSON.parse(init.body), status: response.status });
      return response;
    },
    verify: (attempts = 1, ids = [accountId]) => {
      const row = user().connections.find(c => c.app === app);
      assert.equal(row.state, "ready");
      assert.deepEqual(row.accounts.map(a => [a.composioId, a.status]).sort(), ids.map(id => [id, "active"]).sort());
      assert.equal(user().connections.find(c => c.app === "gmail").state, "needs-setup");
      assert.equal(adds.length, attempts);
      if (legacy) {
        assert.deepEqual(calls.filter(c => c.name === manage).map(c => c.arguments), adds);
      } else {
        const operation = action => ({ name: manage, args: { toolkits: [{ name: toolkit, action }] } });
        assert.deepEqual(calls.map(c => ({ name: c.name, args: c.arguments })), [
          ...(attempts ? Array.from({ length: attempts }, () => [operation("list"), operation("add")]).flat() : [operation("list")]),
          ...polls.map(() => operation("list")),
        ], "Each action targets the selected app. Status checks must never start another authorization.");
      }
    },
  };
}

async function mount(t, flow) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement",
    "HTMLInputElement", "HTMLSelectElement", "KeyboardEvent", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
    "localStorage", "sessionStorage",
  ]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { renderConnections } = await import("./helpers/google-sign-in-app.mjs");
  t.mock.method(globalThis, "fetch", flow.request);
  const open = t.mock.method(window, "open", () => null);
  const intervals = new Map();
  t.mock.method(window, "setInterval", (fn, ms) => { intervals.set(ms, fn); return ms; });
  t.mock.method(window, "clearInterval", ms => intervals.delete(ms));
  let view;
  await act(async () => { view = renderConnections(flow.seed); });
  const { root, useApp, deliver } = view;
  t.after(subscribe(LOCAL_USER, event => {
    if (event.type === "connections") deliver(structuredClone(event));
  }));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const dialog = () => document.querySelector("[role=dialog]");
  const click = async button => act(async () => { assert.ok(button, document.body.textContent); button.click(); });
  const button = text => [...dialog().querySelectorAll("button")].find(b => b.textContent.trim() === text);
  const start = async app => {
    await click(document.querySelector('button[aria-label="Connect ' + app.name + '"]'));
    await click(button("Continue to Google"));
  };
  return { open, dialog, click, intervals, useApp, button, start };
}

for (const app of apps) {
  test(app.name + " sign-in survives partial discovery, waits for confirmation and enrolls the right account", async t => {
    const flow = await fixture(t, app);
    const { open, dialog, click, intervals, useApp, button, start } = await mount(t, flow);
    await start(app);
    assert.deepEqual(open.mock.calls.map(c => c.arguments), [[flow.url, "_blank", "noopener,noreferrer"]], dialog().textContent);
    const pendingLink = () => assert.equal(dialog().querySelector("a")?.href, flow.url, dialog().textContent);
    pendingLink();
    const poll = async phase => {
      flow.phase(phase);
      await act(async () => intervals.get(3000)());
    };
    await poll("partial");
    assert.ok(dialog().textContent.includes(en["connectDialog.stillWaitingError"]), dialog().textContent);
    pendingLink();
    await poll("pending");
    assert.ok(!dialog().textContent.includes(en["connectDialog.stillWaitingError"]), dialog().textContent);
    pendingLink();
    flow.phase("active");
    if (app.app === "google-calendar") await act(async () => intervals.get(3000)());
    else await click(button(en["connectDialog.finished"]));
    assert.equal(dialog().querySelector("h2").textContent, app.name + " is ready", JSON.stringify(flow.polls) + dialog().textContent);
    assert.ok(dialog().textContent.includes(flow.email));
    assert.equal(dialog().querySelector("a"), null);
    assert.equal(intervals.has(3000), false);
    assert.deepEqual(flow.polls, [502, 200, 200].map(status => ({ force: true, app: app.app, status })));
    assert.equal(open.mock.callCount(), 1);
    assert.equal(useApp.getState().connections.find(c => c.app === app.app).accounts[0].composioId, flow.accountId);
    flow.verify();
  });

  test(app.name + " adopts an existing sign-in from the target list without starting another authorization", async t => {
    const flow = await fixture(t, app);
    flow.phase("active");
    const { open, dialog, start } = await mount(t, flow);
    await start(app);
    assert.equal(dialog().querySelector("h2").textContent, app.name + " is ready", dialog().textContent);
    assert.ok(dialog().textContent.includes(flow.email));
    assert.equal(open.mock.callCount(), 0);
    flow.verify(0);
  });

  for (const existing of [false, true]) {
    test(app.name + " on a migrated profile asks before enabling a " + (existing ? "discovered" : "new") + " account", async t => {
      const flow = await fixture(t, app, { disabled: true });
      if (existing) flow.phase("active");
      const { open, dialog, click, intervals, button, start, useApp } = await mount(t, flow);
      await start(app);
      if (!existing) {
        assert.equal(open.mock.calls[0]?.arguments[0], flow.url, dialog().textContent);
        flow.phase("active");
        await act(async () => intervals.get(3000)());
      }
      const current = () => user().connections.find(c => c.app === app.app);
      assert.equal(current().state, "disabled");
      assert.equal(current().userDisabled, true);
      assert.equal(current().accounts[0].composioId, flow.accountId);
      assert.equal(dialog().querySelector("h2").textContent,
        en["connectDialog.turnBackOnTitle"].replace("{name}", app.name), dialog().textContent);
      assert.equal(intervals.has(3000), false);
      assert.ok(button(en["connectDialog.keepOff"]));
      await click(button(en["common.turnOn"]));
      assert.equal(dialog(), null);
      assert.equal(current().userDisabled, false);
      assert.equal(useApp.getState().connections.find(c => c.app === app.app).state, "ready");
      assert.equal(open.mock.callCount(), existing ? 0 : 1);
      flow.verify(existing ? 0 : 1);
    });
  }

  test(app.name + " uses the Search session and connection_details for string-toolkit MCP servers", async t => {
    const flow = await fixture(t, app, { legacy: true });
    const { open, dialog, click, button, start } = await mount(t, flow);
    await start(app);
    assert.equal(open.mock.calls[0]?.arguments[0], flow.url, dialog().textContent);
    flow.phase("active");
    await click(button(en["connectDialog.finished"]));
    assert.equal(dialog().querySelector("h2").textContent, app.name + " is ready", dialog().textContent);
    flow.verify();
  });

  test(app.name + " retry after an abandoned authorization opens a fresh app-specific link", async t => {
    const flow = await fixture(t, app);
    const { open, dialog, click, intervals, button, start } = await mount(t, flow);
    await start(app);
    assert.equal(dialog().querySelector("a")?.href, flow.url);
    await click(button(en["common.cancel"]));
    assert.equal(intervals.has(3000), false);
    flow.phase("abandoned");
    await start(app);
    assert.equal(dialog().querySelector("a")?.href, flow.retryUrl, dialog().textContent);
    assert.deepEqual(open.mock.calls.map(c => c.arguments[0]), [flow.url, flow.retryUrl]);
    flow.phase("active");
    await click(button(en["connectDialog.finished"]));
    assert.equal(dialog().querySelector("h2").textContent, app.name + " is ready");
    flow.verify(2);
  });
}

test("Google Calendar Add account keeps the original grant scoped to the original account", async t => {
  const calendar = apps[0];
  const flow = await fixture(t, calendar);
  flow.phase("active");
  const { open, dialog, start, click, button, intervals } = await mount(t, flow);
  await start(calendar);
  await click(button(en["common.done"]));
  const current = () => user().connections.find(c => c.app === calendar.app);
  const grant = standingGrant(current(), "write", flow.accountId);
  const { api } = await import("../src/lib/api.ts");
  await act(async () => { await api.setStanding(calendar.app, grant, true); });
  assert.deepEqual(current().standing, [grant]);

  const detailsLabel = en["connections.detailsAria"].replace("{name}", calendar.name);
  await click([...document.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === detailsLabel));
  await click(button(en["connections.addAnotherAccount"]));
  await click(button("Continue to Google"));
  assert.equal(open.mock.calls[0]?.arguments[0], flow.url, dialog().textContent);
  await act(async () => intervals.get(3000)());
  assert.equal(dialog().querySelector("a")?.href, flow.url, "The original active account cannot complete Add account");
  flow.phase("paired");
  await click(button(en["connectDialog.finished"]));
  assert.equal(dialog().querySelector("h2").textContent, "Google Calendar is ready", dialog().textContent);
  for (const email of [flow.email, personal.user_info.email]) assert.ok(dialog().textContent.includes(email), dialog().textContent);
  flow.verify(1, [flow.accountId, personal.id]);
  assert.deepEqual(current().standing, [grant]);
  assert.equal(changeAllowedWithoutReview(current(), "write", flow.accountId), true);
  assert.equal(changeAllowedWithoutReview(current(), "write", personal.id), false);
});

// A browser is optional on supported test hosts. Run with UNSWITCH_TEST_CHROME=1
// to additionally check popup policies, navigation and the real polling clock.
// Every request, including provider navigation, stays inside this fixture.
if (process.env.UNSWITCH_TEST_CHROME === "1") {
  test("Google OAuth in Chrome reaches Ready after a popup or a blocked-popup fallback", { timeout: 120_000 }, async t => {
    const { build } = await import("esbuild");
    const { chromium } = await import("playwright-core");
    const { outputFiles } = await build({
      stdin: { contents: 'import { renderConnections } from "./tests/helpers/google-sign-in-app.mjs"; window.deliver = renderConnections(window.seed).deliver;',
        resolveDir: process.cwd() },
      bundle: true, format: "esm", write: false, minify: true, jsx: "automatic",
    });
    const browser = await chromium.launch({
      channel: "chrome", headless: true, ignoreDefaultArgs: ["--disable-popup-blocking"],
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    t.after(() => browser.close());
    const cases = apps.flatMap(app => [false, true].map(disabled => ({ ...app, disabled })));
    for (const app of cases) await t.test(app.name + (app.disabled ? " after migration" : ""), async sub => {
      const flow = await fixture(sub, app, { disabled: app.disabled });
      const narrow = app.app === "google-meet";
      const delayed = narrow && !app.disabled;
      const context = await browser.newContext({ viewport: narrow ? { width: 360, height: 620 } : { width: 1280, height: 800 } });
      sub.after(() => context.close());
      const local = "https://app.example.test";
      const callback = "https://backend.composio.dev/api/v3/toolkits/auth/callback?code=fixture";
      const unexpected = [];
      const updates = [];
      // Deliver real account events through the browser reducer while sync requests are in flight.
      sub.after(subscribe(LOCAL_USER, event => {
        if (event.type === "connections") updates.push(structuredClone(event));
      }));
      await context.route("**/*", async route => {
        const req = route.request();
        const url = req.url();
        const html = body => route.fulfill({ contentType: "text/html", body });
        if (url === local + "/") return html('<div id="root"></div><script type="module" src="/test.js"></script>');
        if (url === local + "/test.js") return route.fulfill({ contentType: "text/javascript", body: outputFiles[0].text });
        if (url.startsWith(local + "/api/")) {
          const path = url.slice(local.length);
          const response = await flow.request(path, { method: req.method(), headers: req.headers(), body: req.postData() });
          if (updates.length) await page.evaluate(events => events.forEach(window.deliver), updates.splice(0));
          if (delayed && path.endsWith("/connect")) {
            // Let Chrome's transient user activation expire before the provider responds.
            await delay(6_400);
          }
          return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
        }
        if (url === flow.url) return html('<a href="' + auth(app.scope) + '">Continue</a>');
        if (url === auth(app.scope)) return html('<a href="' + callback + '">Approve test connection</a>');
        if (url === callback) {
          flow.phase("active");
          return html("Confirmed");
        }
        if (req.isNavigationRequest()) unexpected.push(url);
        return route.abort();
      });
      const page = await context.newPage();
      await page.addInitScript(seed => { window.seed = seed; }, flow.seed);
      await page.goto(local);
      const click = name => page.getByRole("button", { name, exact: true }).click();
      await click("Connect " + app.name);
      const started = page.waitForResponse(r => r.url().endsWith("/connect"), { timeout: 15_000 });
      await click("Continue to Google");
      // Let the delayed response arrive before querying the page. Repeated
      // automation reads can refresh Chrome's transient user activation.
      const result = await started;
      assert.equal(result.status(), 200, await result.text());
      const link = page.getByRole("link", { name: en["models.openSignInPage"] });
      assert.equal(await link.getAttribute("href"), flow.url);
      if (delayed) {
        assert.equal(context.pages().length, 1);
        await link.click();
      }
      const oauthPage = context.pages().find(p => p !== page) ?? await context.waitForEvent("page", { timeout: 5_000 });
      await oauthPage.waitForURL(flow.url);
      assert.equal(await oauthPage.evaluate(() => window.opener === null), true);
      await oauthPage.getByText("Continue").click();
      await oauthPage.waitForURL(auth(app.scope));
      await oauthPage.getByText("Approve test connection").click();
      await oauthPage.waitForURL(callback);
      await oauthPage.close();
      await page.bringToFront();
      if (app.disabled) {
        await page.getByRole("heading", { name: "Turn " + app.name + " back on?" }).waitFor({ timeout: 10_000 });
        assert.equal(user().connections.find(c => c.app === app.app).state, "disabled");
        await click(en["common.turnOn"]);
      } else {
        await page.getByRole("heading", { name: app.name + " is ready" }).waitFor({ timeout: 10_000 });
        assert.equal(await page.getByRole("dialog").getByText(flow.email).count(), 1);
        await click(en["common.done"]);
      }
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      const enabled = page.getByRole("switch", { name: app.name + " is " + en["common.on"], exact: true });
      assert.equal(await enabled.getAttribute("aria-checked", { timeout: 3_000 }), "true");
      assert.ok(flow.polls.some(p => p.app === app.app && p.force && p.status === 200));
      assert.deepEqual(unexpected, []);
      flow.verify();
    });
  });
}
