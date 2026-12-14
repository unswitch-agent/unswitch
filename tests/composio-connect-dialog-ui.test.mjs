import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { en } from "../src/locales/en.ts";
import { translate } from "../src/locales/index.ts";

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
  window.open = () => {
    const tab = {
      opener: window,
      closed: false,
      location: { href: "" },
      close() {
        this.closed = true;
      },
    };
    openedTabs.push(tab);
    return tab;
  };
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
  assert.ok(waitingDialog.textContent.includes("Connect Notion in the Composio tab."));
  assert.equal(waitingDialog.textContent.includes("add another"), false);
  assert.equal(openedTabs[0]?.location.href, "https://connect.composio.dev/");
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
    assert.ok(page.textContent.includes(text("connections.state.ready")));
    assert.equal(button(page, reconnect), undefined);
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
      assert.equal(openedTabs.at(-1).closed, true);
      assert.equal(openedTabs.at(-1).location.href, "");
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
