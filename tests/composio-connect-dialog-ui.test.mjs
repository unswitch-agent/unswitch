import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { en } from "../src/locales/en.ts";
import { translate } from "../src/locales/index.ts";

// Styles are the browser's business.
registerHooks({ load: (url, context, next) => url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context) });

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  assert.ok(predicate(), "condition did not become true within timeout");
}

function setupDom() {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connections", pretendToBeVisual: true });
  const { window } = dom;
  for (const key of [
    "window",
    "document",
    "EventTarget",
    "Element",
    "DocumentFragment",
    "HTMLElement",
    "HTMLFormElement",
    "HTMLInputElement",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
    "sessionStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  const openedTabs = [];
  window.open = (...args) => { openedTabs.push(args); return null; };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return { window, openedTabs };
}

test("ConnectDialog forwards reinitiate on reconnect, shows connect-specific Composio dashboard copy, and offers Open Composio Connect on errors", async (t) => {
  const { window, openedTabs } = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  const connectCalls = [];
  let connectBehavior = "dashboard";
  t.mock.method(api, "connect", async (app, opts) => {
    connectCalls.push({ app, opts });
    if (connectBehavior === "dashboard") {
      return { redirectUrl: "https://connect.composio.dev", viaDashboard: true };
    }
    if (connectBehavior === "error") {
      throw new Error("No auth config found for toolkit notion");
    }
    return { redirectUrl: "https://connect.composio.dev/link/ln_reauth" };
  });

  const baseNotion = {
    app: "notion",
    name: "Notion",
    vendor: "Notion",
    connector: "composio",
    description: "Find and edit pages and database relations.",
    reviewActions: ["send", "share", "invite", "delete", "write"],
    state: "needs-setup",
    live: true,
    access: "ask",
    standing: [],
    notes: [],
  };

  const sync = t.mock.method(api, "syncConnections", async () => ({
    connections: [
      {
        ...baseNotion,
        state: "ready",
        account: "Notion account",
        accounts: [{ id: "ca_notion_1", composioId: "ca_notion_1", label: "Notion account", status: "active", connectedAt: 100 }],
      },
    ],
  }));

  useApp.getState().set({
    connections: [baseNotion],
    connectApp: "notion",
    connectAddAnother: false,
    runtime: {
      version: "0.1.0",
      piVersion: "0.0.0",
      location: "This computer",
      runtime: "running",
      sandbox: "os",
      sandboxEngine: "macos-seatbelt",
      sandboxDetail: "",
      isolation: { engine: "macos-seatbelt", state: "standalone", detail: "" },
      keyring: "file-fallback",
      composioConnected: true,
      dataDir: "/Users/alice/.unswitch",
    },
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  await act(async () => root.render(createElement(ConnectDialog)));

  // 1. Connect mode falling back to Composio dashboard displays connect-specific copy (not "add another").
  const continueBtn = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(en["connectDialog.continueTo"].replace("{vendor}", "Notion")),
  );
  assert.ok(continueBtn);
  await act(async () => continueBtn.click());

  await waitFor(() => document.querySelector("[role=dialog]")?.textContent?.includes("Connect Notion in Composio"));
  const waitingDialog = document.querySelector("[role=dialog]");
  assert.ok(waitingDialog.textContent.includes("Open Composio Connect to connect Notion."));
  assert.equal(waitingDialog.textContent.includes("add another"), false);
  assert.deepEqual(openedTabs, []);
  assert.equal(waitingDialog.querySelector("a")?.href, "https://connect.composio.dev/");
  assert.equal(connectCalls[0]?.opts?.reinitiate, false);

  // Clicking "I have finished" syncs and marks Notion ready.
  const finishedBtn = [...waitingDialog.querySelectorAll("button")].find((b) => b.textContent?.includes(en["connectDialog.finished"]));
  assert.ok(finishedBtn);
  await act(async () => finishedBtn.click());
  await waitFor(() => document.querySelector("[role=dialog]")?.textContent?.includes("Notion is ready"));

  // 2. Reconnect mode forwards reinitiate: true and shows Open Composio Connect escape hatch on error.
  connectBehavior = "error";
  await act(async () => {
    useApp.getState().set({ connectApp: null });
  });
  await act(async () => {
    useApp.getState().set({
      connections: [{ ...baseNotion, state: "needs-attention", attention: "Notion sign-in expired." }],
      connectApp: "notion",
      connectAddAnother: false,
    });
  });

  const reconnectContinue = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(en["connectDialog.continueTo"].replace("{vendor}", "Notion")),
  );
  assert.ok(reconnectContinue);
  await act(async () => reconnectContinue.click());

  await waitFor(() => document.querySelector("[role=dialog]")?.textContent?.includes("No auth config found for toolkit notion"));
  assert.equal(connectCalls[1]?.opts?.reinitiate, true);
  const errorDialog = document.querySelector("[role=dialog]");
  assert.ok(
    errorDialog.querySelector('a[href="https://connect.composio.dev"]'),
    "error step must provide a direct Open Composio Connect link",
  );

  // An expired account with a known identity should be repaired in place via the dashboard.
  connectBehavior = "dashboard";
  let poll;
  t.mock.method(window, "setInterval", callback => { poll = callback; return 1; });
  await act(async () => useApp.getState().set({ connectApp: null }));
  await act(async () => useApp.getState().set({
    connections: [{
      ...baseNotion, state: "needs-attention",
      accounts: [{ id: "ca_notion_1", composioId: "ca_notion_1", label: "Workspace", status: "needs-attention" }],
    }],
    connectApp: "notion",
  }));
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = key => [...dialog().querySelectorAll("button")].find(b => b.textContent.trim() === en[key]);
  assert.ok(dialog().textContent.includes(en["connectDialog.repairHint"]));
  await act(async () => button("otherAppDialog.reconnect").click());
  assert.equal(connectCalls[2].opts.repair, true);
  assert.equal(connectCalls[2].opts.addAnother, false);
  assert.equal(connectCalls[2].opts.reinitiate, false);
  assert.ok(dialog().textContent.includes("Workspace"));
  assert.ok(dialog().textContent.includes(en["connectDialog.repairPending"]));
  await act(async () => poll());
  assert.deepEqual(sync.mock.calls.at(-1).arguments[0], { force: true, app: "notion", repair: true });
  assert.ok(dialog().textContent.includes("Notion is ready"));
});

test("Calendar and Meet require the live Composio session even if a cached connector still says live", async t => {
  const { window, openedTabs } = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  const update = patch => act(async () => useApp.getState().set(patch));
  const button = text => [...document.querySelectorAll("[role=dialog] button")].find(b => b.textContent.trim() === text);
  const signIn = () => button(en["composio.signInButton"]);
  const proceed = () => button(en["connectDialog.continueTo"].replace("{vendor}", "Google"));
  const accountUrl = "https://connect.composio.dev/authorize?state=fixture";
  const signInStart = t.mock.method(api, "signInStart", async providerId => ({ providerId, status: "waiting", url: accountUrl }));
  const active = { composioConnected: true };
  const lost = { composioConnected: false };
  let next;
  const connect = t.mock.method(api, "connect", async () => next.promise);
  for (const [app, name, runtime, width, height] of [
    ["google-calendar", "Google Calendar", lost, 1280, 800],
    ["google-meet", "Google Meet", { ...active, composioAttention: "Session expired." }, 320, 310],
  ]) {
    window.innerWidth = width;
    window.innerHeight = height;
    const fresh = { app, name, vendor: "Google", connector: "composio", state: "needs-setup", live: true, access: "read" };
    await update({ settings: { ...useApp.getState().settings, locale: "en" }, runtime, signIns: {},
      connections: [fresh], connectApp: app, connectAddAnother: false });
    await act(async () => root.render(createElement(ConnectDialog)));
    const before = connect.mock.callCount();
    assert.ok(signIn(), "A stale live flag must not hide account sign-in");
    assert.equal(proceed().disabled, true);
    await act(async () => proceed().click());
    assert.equal(connect.mock.callCount(), before);
    await act(async () => signIn().click());
    assert.deepEqual(signInStart.mock.calls.at(-1).arguments, ["composio"]);
    assert.deepEqual(openedTabs.splice(0), [[accountUrl, "_blank", "noopener,noreferrer"]]);
    await update({ runtime: active, signIns: { composio: { providerId: "composio", status: "done" } } });
    assert.equal(signIn(), undefined);
    assert.equal(proceed().disabled, false);
    next = Promise.withResolvers();
    await act(async () => proceed().click());
    assert.equal(connect.mock.calls.at(-1).arguments[0], app);
    await update({ runtime: lost });
    await act(async () => next.resolve({ redirectUrl: "https://connect.composio.dev/link/obsolete" }));
    assert.deepEqual(openedTabs, []);
    assert.ok(signIn());
    assert.equal(proceed().disabled, true);
    await update({ connectApp: null });
    // Older runtime snapshots can omit the flag. Keep the verified ready account and its policy.
    const ready = { ...fresh, state: "ready", accounts: [{ id: "ca_fixture_active", label: "Work", status: "active" }] };
    await update({ connectApp: app, runtime: {}, connections: [ready] });
    assert.ok(button(en["connections.addAnotherAccount"]));
    assert.equal(signIn(), undefined);
    assert.equal(useApp.getState().connections[0].access, "read");
    await update({ connectApp: null });
  }
});

test("returning to Calendar shares a slow account check with polling and manual confirmation, then completes", async t => {
  const { window } = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  const fresh = { app: "google-calendar", name: "Google Calendar", vendor: "Google", connector: "composio", state: "needs-setup" };
  const ready = { ...fresh, state: "ready", accounts: [{ id: "ca_fixture_active", label: "Work", status: "active" }] };
  const button = text => [...document.querySelectorAll("[role=dialog] button")].find(b => b.textContent.trim() === text);
  let poll;
  t.mock.method(window, "setInterval", callback => { poll = callback; return 1; });
  t.mock.method(api, "connect", async () => ({ redirectUrl: "https://connect.composio.dev/link/calendar" }));
  const delayed = Promise.withResolvers();
  const sync = t.mock.method(api, "syncConnections", async () => delayed.promise);
  await act(async () => {
    useApp.getState().set({ settings: { ...useApp.getState().settings, locale: "en" },
      connections: [fresh], runtime: { composioConnected: true }, connectApp: fresh.app, connectAddAnother: false });
    root.render(createElement(ConnectDialog));
  });
  await act(async () => button(en["connectDialog.continueTo"].replace("{vendor}", "Google")).click());
  const refocus = () => window.dispatchEvent(new window.Event("focus"));
  await act(async () => { refocus(); });
  assert.equal(sync.mock.callCount(), 1);
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
    poll();
    poll();
    button(en["connectDialog.finished"]).click();
  });
  assert.equal(sync.mock.callCount(), 1, "one outstanding request per attempt");
  assert.deepEqual(sync.mock.calls[0].arguments, [{ app: fresh.app, force: true }]);
  await act(async () => delayed.resolve({ connections: [fresh] }));
  assert.ok(document.body.textContent.includes(en["otherAppDialog.notConnectedYet"].replace("{name}", fresh.name)));
  sync.mock.mockImplementation(async () => { throw new Error("Service unavailable"); });
  await act(async () => { refocus(); });
  assert.ok(document.body.textContent.includes(en["connectDialog.stillWaitingError"]));
  assert.ok(!document.body.textContent.includes(en["otherAppDialog.notConnectedYet"].replace("{name}", fresh.name)));
  sync.mock.mockImplementation(async () => ({ connections: [ready] }));
  await act(async () => { refocus(); });
  assert.ok(document.body.textContent.includes(en["connectDialog.titleReady"].replace("{name}", fresh.name)));
  await act(async () => { refocus(); });
  assert.equal(sync.mock.callCount(), 3, "stop polling when connected");
});

test("Connections repairs unavailable Sheets accounts without creating a new one and keeps Add account separate", async t => {
  const { window } = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  t.mock.method(globalThis, "fetch", async url => Response.json(url === "/api/connections/health/permissions" ? { garmin: [], oura: [] } : {}));
  t.mock.method(api, "listChatGrants", async () => ({ connectorReads: [], desktopReads: [], otherAppGrants: [] }));

  const work = { id: "ca_sheets_work", label: "work@example.test", status: "active", connectedAt: 100 };
  const home = { id: "ca_sheets_home", alias: "Personal", label: "long-account-label-for-narrow-phone-testing@example.test", status: "needs-attention" };
  const sheets = {
    app: "google-sheets", name: "Google Sheets", vendor: "Google", connector: "composio",
    reviewActions: ["write"], state: "ready", live: true, access: "ask", standing: [], notes: [],
    accounts: [work, home],
  };
  const restored = { ...sheets, accounts: [work, { ...home, status: "active", connectedAt: 200 }] };
  const reconciled = { ...sheets, accounts: [work] };
  let current;
  let sync;
  let redirect;
  const connect = t.mock.method(api, "connect", async () => redirect ? { redirectUrl: "https://connect.composio.dev", viaDashboard: true } : { connection: current });
  const syncAccounts = t.mock.method(api, "syncConnections", async () => sync ?? { connections: [current] });
  const dialog = () => document.querySelector("[role=dialog]");
  const button = (scope, label) => [...scope.querySelectorAll("button")].find(b => b.textContent.trim() === label);
  const click = button => act(async () => { assert.ok(button); button.click(); });

  for (const [locale, width, height, status] of [
    ["en", 1280, 800, "needs-attention"], ["pt-BR", 375, 410, "inactive"], ["bg", 320, 375, "needs-attention"],
  ]) {
    window.innerWidth = width;
    window.innerHeight = height;
    const text = (key, vars) => translate(locale, key, vars);
    const reconnect = text("connections.reconnect");
    const attention = text("connections.state.needsAttention");
    current = { ...sheets, accounts: [work, { ...home, status }] };
    await act(async () => {
      useApp.getState().set({
        settings: { ...useApp.getState().settings, locale }, connections: [current],
        connectApp: null, connectAddAnother: false, runtime: { composioConnected: true },
      });
      root.render(createElement(MemoryRouter, {}, createElement(Tooltip.Provider, {}, createElement(ConnectionsPage), createElement(ConnectDialog))));
    });
    const page = document.getElementById("root");
    const warning = [...page.querySelectorAll('[role="status"]')].find(el => el.textContent.includes(home.label));
    assert.ok(warning?.textContent.includes(home.alias));
    assert.ok(warning.textContent.includes(text(status === "inactive" ? "connections.accountInactive" : "connections.accountNeedsAttention")));
    assert.ok(!warning.textContent.includes(work.label));
    assert.ok(page.textContent.includes(attention) && page.textContent.includes(work.label));
    const switchLabel = text("connections.switchLabel", { name: sheets.name, state: text("common.on") });
    assert.equal(page.querySelector(`[aria-label="${switchLabel}"]`)?.getAttribute("aria-checked"), "true");

    await click(page.querySelector(`[aria-label="${text("connections.detailsAria", { name: sheets.name })}"]`));
    assert.ok(dialog().textContent.includes(attention));
    assert.ok(dialog().textContent.includes(text("connections.connected")));
    const pending = Promise.withResolvers();
    sync = pending.promise;
    await click(button(dialog(), text("connections.refreshAccounts")));
    assert.deepEqual(syncAccounts.mock.calls.at(-1).arguments[0], { force: true, app: sheets.app });
    assert.equal(button(dialog(), reconnect).disabled, true);
    await act(async () => pending.reject(new Error("Offline")));
    sync = undefined;
    assert.ok(dialog().textContent.includes(home.label));
    assert.equal(button(dialog(), reconnect).disabled, false);
    const ready = text("connectDialog.titleReady", { name: sheets.name });
    const finished = text("connectDialog.finished");
    const repair = text("otherAppDialog.reconnect");
    if (locale === "pt-BR") {
      current = restored;
      await click(button(dialog(), text("connections.refreshAccounts")));
      assert.equal(button(dialog(), reconnect), undefined);
      await click(dialog().querySelector(`[aria-label="${text("common.close")}"]`));
      // A status-only repair can remove a stale inactive row immediately, with no OAuth tab or new ID.
      await act(async () => useApp.getState().set({ connections: [sheets] }));
      await click(button(page, reconnect));
      current = reconciled;
      redirect = false;
      await click(button(dialog(), repair));
      assert.ok(dialog().textContent.includes(ready));
      assert.ok(!dialog().textContent.includes(home.label));
      await click(button(dialog(), text("common.done")));
    } else {
      if (locale === "en") {
        await click(dialog().querySelector(`[aria-label="${text("common.close")}"]`));
        await click(button(warning, reconnect));
      } else {
        await click(button(dialog(), reconnect));
      }
      assert.ok(dialog().textContent.includes(home.label));
      redirect = locale === "en";
      await click(button(dialog(), repair));
      const [app, opts] = connect.mock.calls.at(-1).arguments;
      assert.equal(app, sheets.app);
      assert.equal(opts.repair, true);
      assert.equal(opts.addAnother, false);
      assert.equal(opts.reinitiate, false);
      assert.ok(!dialog().textContent.includes(ready));
      if (!redirect) {
        assert.ok(dialog().querySelector('[role="alert"]'));
        assert.ok(dialog().textContent.includes(home.label));
        redirect = true;
        await click(button(dialog(), text("common.tryAgain")));
      }
      assert.ok(dialog().textContent.includes(repair));
      assert.ok(dialog().textContent.includes(home.label));
      assert.ok(!dialog().textContent.includes(text("connectDialog.dashboardHint")));
      await click(button(dialog(), finished));
      assert.deepEqual(syncAccounts.mock.calls.at(-1).arguments[0], { force: true, app: sheets.app, repair: true });
      assert.ok(dialog().textContent.includes(text("connectDialog.repairPending")));
      if (locale === "bg") {
        // A different newly activated account cannot make the original warning disappear.
        current = { ...sheets, accounts: [...sheets.accounts, { id: "ca_sheets_extra", label: "extra@example.test", status: "active" }] };
        await click(button(dialog(), finished));
        assert.ok(!dialog().textContent.includes(ready));
        assert.ok(dialog().textContent.includes(attention));
        assert.ok(dialog().textContent.includes(home.label));
        assert.equal(button(dialog(), text("common.done")), undefined);
      }
      current = locale === "en" ? reconciled : restored;
      await click(button(dialog(), finished));
      assert.ok(dialog().textContent.includes(ready));
      if (locale === "en") {
        await click(button(dialog(), text("connections.addAnotherAccount")));
        await click(button(dialog(), text("connectDialog.continueTo", { vendor: sheets.vendor })));
        const [, add] = connect.mock.calls.at(-1).arguments;
        assert.equal(add.addAnother, true);
        assert.equal(add.repair, false);
        await click(button(dialog(), finished));
        assert.deepEqual(syncAccounts.mock.calls.at(-1).arguments[0], { force: true, app: sheets.app });
        assert.ok(dialog().textContent.includes(text("connectDialog.noNewAccountYet", { name: sheets.name })));
        current = restored;
        await click(button(dialog(), finished));
        assert.ok(dialog().textContent.includes(ready));
      }
      await click(button(dialog(), text("common.done")));
    }
    assert.equal(page.querySelector(`[aria-label="${switchLabel}"]`)?.getAttribute("aria-checked"), "true");
    assert.equal(button(page, reconnect), undefined);
    await click(page.querySelector(`[aria-label="${text("connections.detailsAria", { name: sheets.name })}"]`));
    assert.ok(dialog().textContent.includes(text("connections.state.ready")));
    await click(dialog().querySelector(`[aria-label="${text("common.close")}"]`));
  }

  // A dashboard return uses the same read-only repair sync, once, from this tab's pending sign-in.
  const returnToConnections = key => act(async () => root.render(createElement(MemoryRouter, {
    key, initialEntries: ["/connections?connected=google-sheets&status=connected"],
  }, createElement(Tooltip.Provider, {}, createElement(ConnectionsPage)))));
  const count = syncAccounts.mock.callCount();
  await returnToConnections("callback");
  assert.deepEqual(syncAccounts.mock.calls.at(-1).arguments[0], { force: true, app: sheets.app, repair: true });
  await returnToConnections("repeated-callback");
  assert.equal(syncAccounts.mock.callCount(), count + 1);
});

test("first-run setup adopts existing Composio accounts and offers repair for unavailable siblings", async t => {
  const { window, openedTabs } = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { Setup } = await import("../src/features/setup/Setup.tsx");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ stage: "ready" }));
  let discovered;
  const connect = t.mock.method(api, "connect", async () => ({ connection: discovered }));
  const primary = { id: "ca_setup_work", label: "work@example.test", status: "active" };
  const expired = { id: "ca_setup_personal", label: "long-account-label-for-narrow-phone-testing@example.test", status: "needs-attention" };
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = (scope, label) => [...scope.querySelectorAll("button")].find(b => b.textContent.trim() === label);
  const click = button => act(async () => { assert.ok(button); button.click(); });
  for (const [locale, width, height, step, app, name] of [
    ["en", 1280, 800, "email", "gmail", "Gmail"],
    ["pt-BR", 375, 410, "calendar", "google-calendar", "Google Calendar"],
    ["bg", 320, 375, "cloud", "google-drive", "Google Drive"],
  ]) {
    window.innerWidth = width;
    window.innerHeight = height;
    const text = (key, vars) => translate(locale, key, vars);
    const fresh = { app, name, vendor: "Google", connector: "composio", state: "needs-setup", live: true, description: "Test app" };
    const healthy = { ...fresh, state: "ready", accounts: [primary] };
    const mixed = { ...healthy, accounts: [primary, expired] };
    discovered = locale === "en" ? healthy : mixed;
    await act(async () => {
      useApp.getState().set({
        settings: { ...useApp.getState().settings, locale }, setup: { modelReady: true, step },
        runtime: { composioConnected: true }, connections: [fresh], connectApp: null, connectAddAnother: false,
      });
      root.render(createElement(MemoryRouter, {}, createElement(Tooltip.Provider, {}, createElement(Setup), createElement(ConnectDialog))));
    });
    const page = document.getElementById("root");
    const reconnect = text("connections.reconnect");
    const done = text("common.done");
    const before = connect.mock.callCount();
    await click(button(page, text("connections.connect")));
    if (locale === "bg") {
      // Composio sign-in discovery can finish after Connect opens but before a click.
      await act(async () => useApp.getState().set({ connections: [discovered] }));
      assert.equal(connect.mock.callCount(), before);
    } else {
      await click(button(dialog(), text("connectDialog.continueTo", { vendor: fresh.vendor })));
      assert.equal(connect.mock.callCount(), before + 1);
      assert.deepEqual(openedTabs, []);
      assert.equal(connect.mock.calls.at(-1).arguments[1].addAnother, false);
    }
    assert.ok(dialog().textContent.includes(primary.label));
    if (discovered === healthy) {
      assert.ok(dialog().textContent.includes(text("connectDialog.titleReady", { name })));
      await click(button(dialog(), done));
      assert.ok(button(page, text("connections.addAnother")));
      await act(async () => useApp.getState().set({ connections: [mixed] }));
    } else {
      assert.ok(dialog().textContent.includes(expired.label));
      assert.equal(button(dialog(), text("connections.addAnotherAccount")), undefined);
      const beforeRepair = connect.mock.callCount();
      await click(button(dialog(), reconnect));
      assert.ok(dialog().textContent.includes(text("connectDialog.repairHint")));
      assert.equal(connect.mock.callCount(), beforeRepair);
      await click(button(dialog(), text("common.notNow")));
    }
    assert.ok(page.textContent.includes(expired.label));
    assert.ok(page.textContent.includes(text("connections.state.needsAttention")));
    assert.equal(button(page, text("connections.addAnother")), undefined);
    await click(button(page, reconnect));
    assert.ok(dialog().textContent.includes(text("connectDialog.repairHint")));
    discovered = healthy;
    await click(button(dialog(), text("otherAppDialog.reconnect")));
    const opts = connect.mock.calls.at(-1).arguments[1];
    assert.equal(opts.repair, true);
    assert.equal(opts.addAnother, false);
    assert.ok(dialog().textContent.includes(text("connectDialog.titleReady", { name })));
    await click(button(dialog(), done));
    assert.ok(button(page, text("connections.addAnother")));
    assert.ok(!page.textContent.includes(expired.label));
  }
});
