import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { defaultSettings, seedConnections } from "../server/store/seed.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";
import { bg } from "../src/locales/bg.ts";

async function setup(t) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement",
    "HTMLInputElement", "HTMLSelectElement", "KeyboardEvent", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
    "localStorage", "sessionStorage",
  ]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  const render = (locale) => root.render(el(MemoryRouter, { key: locale }, el(Tooltip.Provider, {}, el(ConnectionsPage), el(ConnectDialog))));
  const click = async (button) => act(async () => { assert.ok(button); button.click(); });
  const byText = (value) => [...document.querySelectorAll("button")].find((b) => b.textContent === value);
  const change = (input, value) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
    input.dispatchEvent(new window.Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
  const visible = (name) => [...document.querySelectorAll("h3")].some((heading) => heading.textContent === name);
  const plugins = [
    { id: "signal", kind: "plugin", name: "Signal", state: "available" },
    { id: "telegram", kind: "plugin", name: "Telegram", state: "available" },
  ];
  return { window, api, useApp, plugins, render, click, change, visible, byText };
}

test("Connections filters local apps, account labels, messaging and saved apps without remote searches", async (t) => {
  const { window, api, useApp, plugins, render, click, change, visible, byText } = await setup(t);
  const lookup = t.mock.method(api, "lookupOtherApps", async () => null);
  const check = t.mock.method(api, "checkOtherAppStatus", async (id) =>
    ({ id, status: "active", connected: true, accounts: ["Design Studio"] }));

  for (const [locale, copy, width] of [["en", en, 1280], ["pt-BR", ptBR, 360], ["bg", bg, 320]]) {
    window.innerWidth = width;
    window.innerHeight = width >= 640 ? 800 : 310;
    const connections = seedConnections();
    Object.assign(connections.find((row) => row.app === "zoom"), {
      state: "ready",
      accounts: [{ id: "ca_zoom_work", alias: "São Paulo", label: "host@example.test", status: "active" }],
    });
    await act(async () => {
      useApp.getState().set({
        settings: { ...defaultSettings(), locale },
        plugins,
        connections,
        otherApps: [{ id: "figma", name: "Figma", access: "ask", seenAt: 1 }],
        otherAppStatuses: {},
        runtime: { composioConnected: true },
      });
      render(locale);
    });
    const statusChecks = check.mock.callCount();
    const input = document.querySelector('input[type="search"]');
    assert.equal(input.getAttribute("aria-label"), copy["connections.directory.search"]);
    const category = (id) => width >= 640
      ? click([...document.querySelectorAll("[aria-pressed]")].find(b => b.textContent.startsWith(copy["connections.directory." + id])))
      : change(document.querySelector(`select[aria-label="${copy["skills.categoriesAria"]}"]`), id);
    await category("mail");
    assert.ok(visible("IMAP / SMTP") && visible("CalDAV") && visible("Mac Calendar") && visible("Gmail") && visible("Outlook"));
    assert.ok(!visible("Zoom"));
    for (const provider of ["fastmail", "nextcloud", "yahoo", "webdav"]) {
      await change(input, provider);
      assert.ok(visible("CalDAV"));
      assert.ok(!visible("Mac Calendar"));
    }
    await change(input, "Mac Calendar");
    assert.ok(visible("Mac Calendar") && !visible("CalDAV"));
    await change(input, "");
    await category("meetings");
    assert.ok(visible("Zoom") && visible("Google Meet") && visible("Microsoft Teams"));
    assert.ok(!visible("Slack") && !visible("Gmail"));
    await change(input, "PAULO  sao ");
    assert.ok(visible("Zoom") && !visible("Google Meet"));
    await change(input, "host@example.test");
    assert.ok(visible("Zoom"));
    await change(input, "unlisted-account");
    assert.ok(document.querySelector("[role=status]").textContent.includes(copy["connections.directory.noMatch"]));
    await click(byText(copy["skills.clearFilters"]));
    assert.equal(input.value, "");
    assert.equal(document.activeElement, input);
    assert.ok(visible("Gmail"));
    await category("messages");
    assert.ok(visible("Microsoft Teams") && visible("Slack") && !visible("Zoom"));
    assert.ok(visible("Telegram") && visible("Signal"));
    await click(byText(copy["skills.clearFilters"]));
    await change(input, "Design Studio");
    assert.ok(document.body.textContent.includes("Figma") && !visible("Zoom"));
    await change(input, copy["web.connectors.web_fetch"]);
    assert.ok(document.querySelector('a[href="/connections?builtin=web_fetch"]'));
    await change(input, "icloud");
    assert.ok(visible("iCloud Mail") && !visible("Gmail"));
    await click(byText(copy["connections.directory.permissions"]));
    assert.equal(document.activeElement.tagName, "H2");
    await click(byText(copy["connections.directory.back"]));
    assert.equal(input.value, "icloud");
    assert.equal(check.mock.callCount(), statusChecks);
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test("Mac Calendar has a separate direct card and CalDAV never probes the Mac calendar service", async t => {
  const { api, useApp, render, click } = await setup(t);
  const mac = t.mock.method(api, "macCalendarStatus", async () => ({ available: true }));
  const list = t.mock.method(api, "listMacCalendars", async () => ({ calendars: [] }));
  const hosted = t.mock.method(api, "connect", async () => ({}));
  await act(async () => {
    useApp.getState().set({
      settings: { ...defaultSettings(), locale: "en" }, connections: seedConnections(), plugins: [], otherApps: [],
      connectApp: null, connectAddAnother: false, runtime: { composioConnected: false },
    });
    render("en");
  });
  const dialog = () => document.querySelector("[role=dialog]");
  await click(document.querySelector('button[aria-label="Connect CalDAV"]'));
  assert.equal(useApp.getState().connectApp, "caldav-calendar");
  assert.ok(dialog().querySelector('select[id$="calendarProvider"]'));
  assert.ok(!dialog().querySelector('option[value="mac"]'));
  assert.equal(mac.mock.callCount(), 0);
  await click(dialog().querySelector('button[aria-label="Close"]'));
  await click(document.querySelector('button[aria-label="Connect Mac Calendar"]'));
  assert.equal(useApp.getState().connectApp, "mac-calendar");
  assert.equal(mac.mock.callCount(), 1);
  assert.ok(dialog().textContent.includes(en["serverAccount.macChoose"]));
  assert.ok(!dialog().querySelector("select,input"));
  assert.doesNotMatch(dialog().textContent, /CalDAV|Composio/i);
  assert.equal(list.mock.callCount(), 0);
  assert.equal(hosted.mock.callCount(), 0);
});

test("Messenger rows load only after installation and refresh account labels after Signal and Telegram pairing", async (t) => {
  const { useApp, plugins, render, click, change, visible, byText } = await setup(t);
  await import("../plugins/signal/client.tsx");
  await import("../plugins/telegram/client.tsx");
  let signal = { connected: false, accounts: [] };
  let telegram = { reads: false };
  const listed = [{ id: "signal_fixture_1", label: "Studio" }, { id: "signal_fixture_2", label: "Home" }];
  const calls = [];
  const username = "unswitch_example_bot";
  let failStatus = false;
  t.mock.method(globalThis, "fetch", async (path, { method, body }) => {
    if (path.endsWith("/chat-reads")) return Response.json({ connectorReads: [], desktopReads: [] });
    if (path.endsWith("/health/permissions")) return Response.json({ garmin: [], oura: [] });
    if (path.endsWith("/model-context")) return Response.json({});
    calls.push([path, method, body && JSON.parse(body)]);
    if (path.endsWith("/install")) return Response.json({ ...plugins.find((p) => path.includes(p.id)), state: "ready" });
    if (path.endsWith("/signal/status")) return Response.json(signal);
    if (path.endsWith("/signal/discover")) return Response.json({ accounts: listed });
    if (path.endsWith("/signal/connection")) {
      signal = { connected: true, accounts: listed.filter((a) => a.id === JSON.parse(body).accountId) };
      return Response.json(signal);
    }
    if (path.endsWith("/telegram/status")) return Response.json(telegram, { status: failStatus ? 503 : 200 });
    if (path.endsWith("/telegram/start")) return Response.json({ username, start: "a".repeat(32), attempt: "pair_fixture" });
    if (path.endsWith("/telegram/pair")) {
      telegram = { reads: false, account: { username, owner: 1234 }, problem: "poll" };
      return Response.json(telegram);
    }
    return Response.json({}, { status: 404 });
  });
  await act(async () => {
    useApp.getState().set({
      settings: defaultSettings(), plugins, connections: [], otherApps: [], runtime: { composioConnected: false },
    });
    render("en");
  });
  const close = () => click(document.querySelector('[role=dialog] button[aria-label="Close"]'));
  assert.deepEqual(calls, []);
  await click(byText("Add Signal"));
  assert.deepEqual(calls[0].slice(0, 2), ["/api/plugins/signal/install", "POST"]);
  assert.ok(!calls.some(([path]) => path.includes("telegram")));
  const existing = document.querySelector("[role=dialog] details");
  assert.equal(existing.open, false);
  await click(existing.querySelector("summary"));
  assert.equal(existing.open, true);
  await click(byText(en["signal.discover"]));
  await change(document.querySelector("[role=dialog] select"), listed[1].id);
  await click(byText(en["connections.connect"]));
  await close();
  assert.ok(document.body.textContent.includes("Home"));
  assert.ok(!document.body.textContent.includes("Studio"));
  await click(byText("Add Telegram"));
  await change(document.querySelector('input[type="password"]'), "synthetic-token");
  await click(byText(en["telegram.link"]));
  assert.ok(!document.body.textContent.includes("synthetic-token"));
  assert.ok(document.querySelector(`a[href^="https://t.me/${username}?start="]`));
  await click(byText(en["telegram.finish"]));
  await close();
  const input = document.querySelector('input[type="search"]');
  await change(input, "@" + username);
  assert.ok(visible("Telegram") && !visible("Signal"));
  assert.ok(document.body.textContent.includes(en["connections.state.needsAttention"]));
  await change(input, "");
  failStatus = true;
  await act(async () => window.dispatchEvent(new window.Event("focus")));
  assert.ok(document.body.textContent.includes(en["connections.checkError"]));
  failStatus = false;
  await click(byText(en["skills.details.retry"]));
  assert.ok(document.body.textContent.includes("@" + username));
  await act(async () => useApp.getState().set({ plugins }));
  assert.ok(!document.body.textContent.includes("@" + username));
});

test("messaging read permissions are scoped to the linked account and chat grants can be revoked", async t => {
  const { useApp, plugins, render, click, byText } = await setup(t);
  await import("../plugins/signal/client.tsx");
  await import("../plugins/telegram/client.tsx");
  const { consentControlId } = await import("../src/features/connections/consentControls.ts");
  const ready = plugins.map(plugin => ({ ...plugin, state: "ready" }));
  const changes = [];
  let statuses, grants, barrier;
  t.mock.method(globalThis, "fetch", async (path, { method, body }) => {
    if (path.endsWith("/health/permissions")) return Response.json({ garmin: [], oura: [] });
    if (path.endsWith("/model-context")) return Response.json({});
    if (path.endsWith("/chat-reads")) {
      if (method === "GET") return Response.json({ connectorReads: grants, desktopReads: [] });
      changes.push([path, method, JSON.parse(body)]);
      grants = grants.filter(row => row.grantKey !== JSON.parse(body).grantKey);
      return Response.json({ ok: true });
    }
    const [, id, action] = path.match(/^\/api\/plugins\/(signal|telegram)\/(status|connection|permissions)$/) ?? [];
    if (!id) return Response.json({}, { status: 404 });
    if (action !== "status") {
      const patch = JSON.parse(body);
      changes.push([path, method, patch]);
      if (barrier) await barrier.promise;
      if (action === "permissions" && patch.readVersion !== statuses[id].readVersion) return Response.json({}, { status: 409 });
      Object.assign(statuses[id], patch);
      if (patch.reads === true) statuses[id].readVersion = "telegram_v1";
      if (patch.reads === false) {
        statuses[id].readPolicy = "each";
        delete statuses[id].readVersion;
        grants = grants.filter(row => row.app !== id);
      }
    }
    return Response.json(statuses[id]);
  });
  const dialog = () => document.querySelector("[role=dialog]");
  const radio = policy => dialog().querySelector('[role="radio"][value="' + policy + '"]');
  for (const [locale, copy] of [["en", en], ["pt-BR", ptBR], ["bg", bg]]) {
    statuses = {
      signal: { connected: true, accounts: [{ id: "signal_fixture", label: "Studio" }], readPolicy: "each", readVersion: "signal_v1" },
      telegram: { account: { username: "unswitch_fixture_bot", owner: 1234 }, reads: false, readPolicy: "each" },
    };
    grants = [];
    await act(async () => {
      useApp.getState().set({
        settings: { ...defaultSettings(), locale }, plugins: ready, connections: [], otherApps: [],
        connectApp: null, runtime: { composioConnected: false },
      });
      render(locale);
    });
    for (const { id, name } of ready) {
      const label = copy["connections.detailsAria"].replace("{name}", name);
      await click(document.querySelector('button[aria-label="' + label + '"]'));
      const group = dialog().querySelector('[role="radiogroup"]');
      assert.equal(group.closest("[data-consent-control]").dataset.consentControl, consentControlId("plugin-read-auto"));
      assert.equal(group.getAttribute("aria-label"), copy["messaging.reads"].replace("{name}", name));
      assert.deepEqual([...group.querySelectorAll("[role=radio]")].map(item => item.value), ["each", "chat", "allow"]);
      assert.equal(radio("each").getAttribute("aria-checked"), "true");
      if (id === "telegram") {
        assert.ok(radio("allow").disabled);
        assert.ok(dialog().textContent.includes(copy["telegram.collectFirst"]));
        await click(dialog().querySelector("[role=switch]"));
        assert.deepEqual(changes.at(-1), ["/api/plugins/telegram/connection", "PATCH", { reads: true }]);
      }
      const path = "/api/plugins/" + id + "/permissions";
      barrier = Promise.withResolvers();
      await click(radio("allow"));
      assert.ok(radio("chat").disabled);
      assert.deepEqual(changes.at(-1), [path, "PATCH", { readPolicy: "allow", readVersion: id + "_v1" }]);
      await act(async () => barrier.resolve());
      barrier = null;
      assert.equal(radio("allow").getAttribute("aria-checked"), "true");
      // A different device relinked this account. Reject the old form and reload, never retry a grant.
      statuses[id] = { ...statuses[id], readPolicy: "each", readVersion: id + "_v2" };
      await click(radio("chat"));
      assert.deepEqual(changes.at(-1), [path, "PATCH", { readPolicy: "chat", readVersion: id + "_v1" }]);
      assert.equal(radio("each").getAttribute("aria-checked"), "true");
      assert.ok(dialog().textContent.includes(copy["common.actionFailed"]));
      await click(radio("allow"));
      assert.deepEqual(changes.at(-1), [path, "PATCH", { readPolicy: "allow", readVersion: id + "_v2" }]);
      await click(radio("each"));
      assert.deepEqual(changes.at(-1), [path, "PATCH", { readPolicy: "each", readVersion: id + "_v2" }]);
      assert.equal(radio("each").getAttribute("aria-checked"), "true");
      await click(radio("chat"));
      assert.deepEqual(changes.at(-1), [path, "PATCH", { readPolicy: "chat", readVersion: id + "_v2" }]);
      assert.equal(radio("chat").getAttribute("aria-checked"), "true");
      await click(dialog().querySelector('button[aria-label="' + copy["common.close"] + '"]'));
    }
    grants = ready.map(({ id, name }) => ({
      app: id, appName: name, chatId: "chat_" + id,
      chatTitle: "Review " + id, grantKey: "plugin-read:" + id + ":fixture",
    }));
    await act(async () => useApp.getState().set({ plugins: [...ready] }));
    assert.ok(document.body.textContent.includes("Signal · Review signal"));
    assert.ok(document.body.textContent.includes("Review telegram"));
    await click(byText(copy["connections.revokeHealth"]));
    assert.deepEqual(changes.at(-1), ["/api/connections/chat-reads", "DELETE", {
      kind: "connector", chatId: "chat_signal", grantKey: "plugin-read:signal:fixture",
    }]);
    assert.ok(!document.body.textContent.includes("Review signal"));
    assert.ok(document.body.textContent.includes("Review telegram"));
    const label = copy["connections.detailsAria"].replace("{name}", "Telegram");
    await click(document.querySelector('button[aria-label="' + label + '"]'));
    await click(dialog().querySelector("[role=switch]"));
    assert.ok(radio("allow").disabled);
    assert.equal(radio("each").getAttribute("aria-checked"), "true");
    assert.equal(statuses.signal.readPolicy, "chat");
    await click(dialog().querySelector('button[aria-label="' + copy["common.close"] + '"]'));
    await act(async () => useApp.getState().set({ settings: { ...useApp.getState().settings } }));
    assert.ok(!document.body.textContent.includes("Review telegram"));
  }
});

test("connected apps use the same read choices and preserve the existing account default", async t => {
  const { useApp, render, click } = await setup(t);
  const changes = [];
  const calendar = seedConnections().find(c => c.app === "google-calendar");
  t.mock.method(globalThis, "fetch", async (path, { method, body }) => {
    if (path.endsWith("/chat-reads")) return Response.json({ connectorReads: [], desktopReads: [] });
    if (path.endsWith("/health/permissions")) return Response.json({ garmin: [], oura: [] });
    if (path.endsWith("/model-context")) return Response.json({});
    if (path === "/api/connections/google-calendar" && method === "PATCH") {
      const patch = JSON.parse(body);
      changes.push(patch);
      return Response.json({ ...calendar, state: "ready", ...patch });
    }
    return Response.json({}, { status: 404 });
  });
  for (const [locale, copy] of [["en", en], ["pt-BR", ptBR], ["bg", bg]]) {
    await act(async () => {
      useApp.getState().set({
        settings: { ...defaultSettings(), locale }, plugins: [], connections: [{ ...calendar, state: "ready" }],
        otherApps: [], connectApp: null, runtime: { composioConnected: true },
      });
      render(locale);
    });
    const label = copy["connections.detailsAria"].replace("{name}", calendar.name);
    await click(document.querySelector('button[aria-label="' + label + '"]'));
    const group = document.querySelector('[role=dialog] [role=radiogroup][aria-label="' + copy["connections.readPolicy.title"] + '"]');
    const radios = [...group.querySelectorAll("[role=radio]")];
    assert.deepEqual(radios.map(r => r.value), ["each", "chat", "allow"]);
    assert.deepEqual(radios.map(r => r.textContent), ["each", "chat", "always"].map(key => copy["connections.readPolicy." + key]));
    assert.equal(radios[2].getAttribute("aria-checked"), "true");
    for (const radio of radios) {
      await click(radio);
      assert.deepEqual(changes.at(-1), { readPolicy: radio.value });
      assert.equal(radio.getAttribute("aria-checked"), "true");
    }
  }
});

test("Signal installs on request, shows the pairing code, then stops polling and refreshes the linked account", async t => {
  const { window, useApp, plugins, render, click, byText } = await setup(t);
  await import("../plugins/signal/client.tsx");
  const open = t.mock.method(window, "open", () => null);
  const account = { id: "signal_fixture_1", label: "Signal Studio" };
  const disconnected = { connected: false, accounts: [] };
  let status = disconnected;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path, { method }) => {
    if (path.endsWith("/chat-reads")) return Response.json({ connectorReads: [], desktopReads: [] });
    if (path.endsWith("/health/permissions")) return Response.json({ garmin: [], oura: [] });
    if (path.endsWith("/model-context")) return Response.json({});
    if (path === "/api/plugins/signal/status") return Response.json(status);
    if (path === "/api/plugins/signal/setup") {
      requests.push(method);
      if (method === "POST") status = { ...disconnected, setup: { phase: "installing", percent: 47 } };
      return Response.json(status);
    }
    return Response.json({}, { status: 404 });
  });
  await act(async () => {
    useApp.getState().set({
      settings: defaultSettings(), plugins: [{ ...plugins[0], state: "ready" }],
      connections: [], otherApps: [], runtime: { composioConnected: false },
    });
    render("en");
  });
  await click(document.querySelector('button[aria-label="Signal details"]'));
  const dialog = document.querySelector("[role=dialog]");
  assert.deepEqual(requests, []);
  assert.equal(dialog.querySelector("a"), null);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const poll = () => act(async () => t.mock.timers.tick(1_000));
  await click(byText(en["signal.install"]));
  assert.deepEqual(requests, ["POST"]);
  assert.equal(dialog.querySelector("progress").value, 47);
  const uri = "sgnl://linkdevice?uuid=fixture&pub_key=" + "M".repeat(64);
  status = { ...disconnected, setup: { phase: "pairing", uri } };
  await poll();
  const qr = dialog.querySelector('svg[role="img"]');
  assert.equal(qr.getAttribute("aria-label"), en["signal.qr"]);
  assert.ok(qr.querySelector("path").getAttribute("d"));
  assert.ok(!dialog.innerHTML.includes(uri));
  status = { connected: true, managed: true, installed: true, accounts: [account] };
  await poll();
  assert.equal(dialog.querySelector('svg[role="img"]'), null);
  assert.ok(dialog.textContent.includes(account.label));
  assert.ok(byText(en["connections.disconnect"]));
  await poll();
  assert.deepEqual(requests, ["POST", "GET", "GET"]);
  t.mock.timers.reset();
  await click(dialog.querySelector('button[aria-label="Close"]'));
  assert.ok(document.body.textContent.includes(account.label));
  assert.equal(open.mock.callCount(), 0);
});

test("a delayed Signal install cannot take over a Google Meet dialog and each app opens its own Composio sign-in", async t => {
  const { Hono } = await import("hono");
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const { connectionRoutes } = await import("../server/routes/connections.ts");
  const { syncComposioStatusFromBroker } = await import("../server/connectors/composio/oauth.ts");
  const { LOCAL_USER, resetUser, user } = await import("../server/store/db.ts");
  const { window, useApp, plugins, render, click, byText, change } = await setup(t);
  await import("../plugins/signal/client.tsx");
  resetUser(LOCAL_USER);
  const broker = startTestBroker();
  t.after(() => broker.close());
  broker.vault.writeBlob("composio:oauth", {
    serverUrl: "https://connect.composio.dev/mcp",
    tokens: { access_token: "fixture", token_type: "Bearer" },
    tokensExpireAt: Date.now() + 3_600_000,
  });
  await syncComposioStatusFromBroker();
  const connections = structuredClone(user(LOCAL_USER).connections);
  const signal = { ...plugins[0], state: "ready" };
  const install = Promise.withResolvers();
  const app = new Hono().route("/api", connectionRoutes);
  app.post("/api/plugins/signal/install", async c => { await install.promise; return c.json(signal); });
  app.get("/api/plugins/signal/status", c => c.json({ connected: false, accounts: [] }));
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path.endsWith("/connect")) requests.push(path);
    return app.request(path, options);
  });

  // Exercise the actual route, account discovery, toolkit selection and consent URL parser.
  const base = "https://connect.composio.dev";
  const oauth = "?response_type=code&client_id=fixture&redirect_uri=" + encodeURIComponent("https://backend.composio.dev/callback");
  const cases = [
    ["google-meet", "googlemeet", "https://accounts.google.com/o/oauth2/v2/auth" + oauth],
    ["microsoft-teams", "microsoft_teams", "https://login.microsoftonline.com/common/oauth2/v2.0/authorize" + oauth],
    ["zoom", "zoom", "https://zoom.us/oauth/authorize" + oauth],
    ["gmail", "gmail", base + "/link/gmail_fixture"],
    ["google-calendar", "googlecalendar", "https://accounts.google.com/o/oauth2/v2/auth" + oauth + "&state=calendar_fixture"],
  ];
  const calls = [];
  t.mock.method(broker.broker.composio, "send", async (input, init) => {
    const req = new Request(input, init);
    assert.equal(req.url, base + "/mcp");
    const { method, id, params } = await req.json();
    const reply = result => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Fixture", version: "1" },
    });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list") return reply({ tools: [
      { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
      { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { toolkits: { type: "array" } } } },
    ] });
    assert.equal(method, "tools/call");
    const result = data => reply({ content: [{ type: "text", text: JSON.stringify({ data }) }] });
    if (params.name === "COMPOSIO_SEARCH_TOOLS") {
      const toolkit = params.arguments.queries[0].use_case.split(" ").at(-1);
      return result({ toolkit_connection_statuses: [{ toolkit, has_active_connection: false, accounts: [] }] });
    }
    assert.equal(params.name, "COMPOSIO_MANAGE_CONNECTIONS");
    calls.push(params.arguments.toolkits);
    const [toolkit] = params.arguments.toolkits;
    const redirect_url = cases.find(([, slug]) => slug === toolkit)?.[2];
    return result({ results: { [toolkit]: { status: "INITIATED", redirect_url } } });
  });
  // A successful noopener popup can return null, just like a blocked popup.
  const open = t.mock.method(window, "open", () => null);
  await act(async () => {
    useApp.getState().set({
      settings: defaultSettings(), plugins: [plugins[0]], connections, otherApps: [], runtime: { composioConnected: true },
    });
    render("en");
  });
  const dialog = () => {
    const open = document.querySelectorAll("[role=dialog]");
    assert.equal(open.length, 1, "only the selected setup is open");
    return open[0];
  };
  const close = () => click(dialog().querySelector('button[aria-label="Close"]'));
  const button = (element, label) => [...element.querySelectorAll("button")].find(b => b.textContent.trim() === label);
  const search = document.querySelector('input[type="search"]');
  await click(byText("Add Signal"));
  assert.ok(dialog().textContent.includes(en["common.loading"]));
  await close();
  for (const [i, [id, toolkit, expected]] of cases.entries()) {
    const { name, vendor } = connections.find(c => c.app === id);
    if (i) {
      await change(search, "");
      await click(document.querySelector('button[aria-label="Signal details"]'));
      assert.equal(dialog().querySelector("h2").textContent, "Signal");
      assert.equal(dialog().querySelector('a[href*="github.com"]'), null);
      assert.equal(open.mock.callCount(), i);
      await close();
    }
    if (i > 1) await change(search, name);
    if (i % 2) {
      await click(document.querySelector('button[aria-label="' + name + ' details"]'));
      await click(button(dialog(), "Connect " + name));
    } else {
      await click(document.querySelector('button[aria-label="Connect ' + name + '"]'));
    }
    if (!i) await act(async () => install.resolve());
    assert.equal(dialog().querySelector("h2").textContent, "Connect " + name);
    await click(button(dialog(), "Continue to " + vendor));
    assert.equal(requests.at(-1), "/api/connections/" + id + "/connect");
    assert.deepEqual(calls.at(-1), [toolkit], dialog().textContent);
    assert.equal(open.mock.callCount(), i + 1);
    assert.deepEqual(open.mock.calls[i].arguments, [expected, "_blank", "noopener,noreferrer"], dialog().textContent);
    const links = [...dialog().querySelectorAll("a")];
    assert.deepEqual(links.map(a => a.href), [expected]);
    assert.equal(links[0].target, "_blank");
    await close();
  }

  // The provider search also returns built-ins. "Add account" must open the additive flow.
  await change(search, "");
  await act(async () => useApp.getState().set({
    connections: connections.map(c => c.app === "google-meet" ? { ...c, state: "ready" } : c),
  }));
  const lookup = document.querySelector('input[placeholder="' + en["connections.otherApps.searchPlaceholder"] + '"]');
  await change(lookup, "Google Meet");
  await click(lookup.form.querySelector('button[type="submit"]'));
  const results = lookup.form.nextElementSibling;
  assert.ok(results.textContent.includes(en["connections.otherApps.builtInMatch"]));
  await click(button(results, en["connections.addAccount"]));
  assert.equal(dialog().querySelector("h2").textContent, "Add another Google Meet account");
});

test("Calendar and Meet leave browser tabs alone on discovery, error, dismissal and dashboard fallback", async t => {
  const { window, useApp, render, click } = await setup(t);
  const previous = { location: { href: "https://yahoo.example.test/" }, close: t.mock.fn() };
  const open = t.mock.method(window, "open", () => previous);
  const connections = seedConnections();
  const calendar = connections.find(c => c.app === "google-calendar");
  const requests = [];
  t.mock.method(globalThis, "fetch", async path => {
    if (path.endsWith("/connect")) {
      const reply = Promise.withResolvers();
      requests.push({ path, reply });
      return reply.promise;
    }
    if (path.endsWith("/chat-reads")) return Response.json({ connectorReads: [], desktopReads: [] });
    if (path.endsWith("/health/permissions")) return Response.json({ garmin: [], oura: [] });
    if (path.endsWith("/model-context")) return Response.json({});
    return Response.json({}, { status: 404 });
  });
  await act(async () => {
    useApp.getState().set({
      settings: defaultSettings(), connections, plugins: [], otherApps: [], signIns: {},
      runtime: { composioConnected: true }, connectApp: null, connectAddAnother: false,
    });
    render("en");
  });
  const dialog = () => document.querySelector("[role=dialog]");
  const close = () => click(dialog().querySelector('button[aria-label="Close"]'));
  const untouched = () => {
    assert.equal(open.mock.callCount(), 0, "never open a placeholder tab");
    assert.equal(previous.close.mock.callCount(), 0);
    assert.equal(previous.location.href, "https://yahoo.example.test/");
  };
  const start = async app => {
    const name = connections.find(c => c.app === app).name;
    await click(document.querySelector('button[aria-label="Connect ' + name + '"]'));
    await click([...dialog().querySelectorAll("button")].find(b => b.textContent.trim() === "Continue to Google"));
    const { path, reply } = requests.at(-1);
    assert.equal(path, "/api/connections/" + app + "/connect");
    untouched();
    return async (data, status = 200) => {
      await act(async () => reply.resolve(Response.json(data, { status })));
      untouched();
    };
  };
  // A provider account discovered by the server needs no browser sign-in.
  const connected = await start("google-calendar");
  await connected({ connection: { ...calendar, state: "ready", live: true,
    accounts: [{ id: "ca_calendar_fixture", label: "work@example.test", status: "active" }] } });
  assert.equal(dialog().querySelector("h2").textContent, "Google Calendar is ready");
  await close();

  const failed = await start("google-meet");
  await failed({ error: "Synthetic provider failure" }, 503);
  assert.ok(dialog().textContent.includes("Synthetic provider failure"));
  await close();

  const dismissed = await start("google-meet");
  await close();
  const dashboard = await start("google-meet");
  await dismissed({ redirectUrl: "https://connect.composio.dev/link/obsolete_fixture" });
  assert.equal(dialog().querySelector("a"), null);
  await dashboard({ redirectUrl: "https://connect.composio.dev", viaDashboard: true });
  assert.equal(dialog().querySelector("a").href, "https://connect.composio.dev/");
  assert.equal(dialog().querySelector("a").target, "_blank");
  await close();
  untouched();
});

test("Composio account and app sign-in never navigate to unrelated links, even with popups blocked", async t => {
  const { window, useApp, render, click } = await setup(t);
  const unrelated = "https://github.com/example/signal-cli";
  const accountUrl = "https://connect.composio.dev/authorize?state=fixture";
  const googleUrl = "https://connect.composio.dev/link/meet_fixture";
  let providerStart = Promise.withResolvers();
  let providerUrl = accountUrl + "_first";
  let redirectUrl = unrelated;
  let blocked = false;
  const earlier = { location: { href: accountUrl + "_first" }, close: t.mock.fn() };
  const open = t.mock.method(window, "open", () => blocked ? null : earlier);
  t.mock.method(globalThis, "fetch", async (path) => {
    if (path === "/api/providers/composio/signin") {
      await providerStart.promise;
      return Response.json({ providerId: "composio", status: "waiting", url: providerUrl });
    }
    if (path === "/api/connections/google-meet/connect") return Response.json({ redirectUrl });
    if (path.endsWith("/chat-reads")) return Response.json({ connectorReads: [], desktopReads: [] });
    if (path.endsWith("/health/permissions")) return Response.json({ garmin: [], oura: [] });
    if (path.endsWith("/model-context")) return Response.json({});
    return Response.json({}, { status: 404 });
  });
  await act(async () => {
    useApp.getState().set({
      settings: defaultSettings(), connections: seedConnections(), plugins: [], signIns: {}, otherApps: [],
      connectApp: null, connectAddAnother: false,
      runtime: { composioConnected: false },
    });
    render("en");
  });
  const dialog = () => document.querySelector("[role=dialog]");
  const action = label => click([...dialog().querySelectorAll("button")].find(b => b.textContent.trim() === label));
  const hrefs = () => [...dialog().querySelectorAll("a")].map(a => a.href);
  // Leave an earlier tab open while the compact sign-in form takes over.
  await click([...document.querySelectorAll("button")].find(b => b.textContent === en["composio.signInButton"]));
  assert.equal(open.mock.callCount(), 0, "account sign-in still has no URL");
  await act(async () => render("en"));
  await act(async () => providerStart.resolve());
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(open.mock.calls[0].arguments, [providerUrl, "_blank", "noopener,noreferrer"]);
  await act(async () => useApp.getState().set({ signIns: {} }));
  providerStart = Promise.withResolvers();
  providerUrl = accountUrl + "_obsolete";
  await click(document.querySelector('button[aria-label="Connect Google Calendar"]'));
  await action(en["composio.signInButton"]);
  await click(dialog().querySelector('button[aria-label="Close"]'));
  await act(async () => providerStart.resolve());
  assert.equal(open.mock.callCount(), 1, "a dismissed account form cannot open a tab");
  providerUrl = unrelated;
  await click(document.querySelector('button[aria-label="Connect Google Meet"]'));
  await action(en["composio.signInButton"]);
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(hrefs(), []);
  providerUrl = accountUrl;
  await action(en["common.tryAgain"]);
  assert.equal(open.mock.callCount(), 2);
  assert.deepEqual(open.mock.calls[1].arguments, [accountUrl, "_blank", "noopener,noreferrer"]);
  assert.deepEqual(hrefs(), [accountUrl]);
  assert.equal(earlier.location.href, accountUrl + "_first");
  assert.equal(earlier.close.mock.callCount(), 0);
  await act(async () => useApp.getState().set({
    runtime: { composioConnected: true }, signIns: { composio: { providerId: "composio", status: "done" } },
  }));
  await action("Continue to Google");
  assert.equal(open.mock.callCount(), 2);
  assert.ok(!hrefs().includes(unrelated));
  assert.ok(dialog().textContent.includes(en["connectDialog.badUrl"]));
  redirectUrl = "https://zoom.us/oauth/authorize?response_type=code&client_id=fixture&redirect_uri=https%3A%2F%2Fbackend.composio.dev%2Fcallback";
  await action(en["common.tryAgain"]);
  assert.equal(open.mock.callCount(), 2);
  assert.ok(!hrefs().includes(redirectUrl));
  blocked = true;
  redirectUrl = googleUrl;
  await action(en["common.tryAgain"]);
  assert.equal(open.mock.callCount(), 3);
  assert.deepEqual(open.mock.calls[2].arguments, [googleUrl, "_blank", "noopener,noreferrer"]);
  assert.deepEqual(hrefs(), [googleUrl]);
  assert.equal(dialog().querySelector("a").target, "_blank");
  assert.equal(earlier.close.mock.callCount(), 0);
  assert.equal(earlier.location.href, accountUrl + "_first");
});
