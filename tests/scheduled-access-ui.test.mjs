import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { folderRoutes } from "../server/routes/folders.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { SCHEDULE_DEFAULTS } from "../shared/scheduled-connectors.ts";
import { bg } from "../src/locales/bg.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";

test("Connections keeps all scheduled permissions behind one card and saves each web choice independently", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/connections", pretendToBeVisual: true });
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement", "HTMLButtonElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const state = user(LOCAL_USER);
  state.otherApps = [{ id: "extra", name: "Extra app", access: "ask", seenAt: 1 }];
  state.mcpServers = [{ id: "custom", name: "Custom server" }];
  t.mock.method(api, "setScheduledConnector", async (id, enabled) => {
    const response = await settingsRoutes.request("/settings/scheduled-connectors", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, enabled }),
    });
    assert.equal(response.status, 200);
    return response.json();
  });
  let healthError = false;
  t.mock.method(api, "getHealthPermissions", async () => {
    if (healthError) throw new Error("Unavailable");
    return { policies: {
      garmin: { connected: true, readPolicy: "allow", scheduledReadPolicy: "chat" },
      oura: { connected: true, readPolicy: "allow", scheduledReadPolicy: "allow" },
    } };
  });
  const revokes = [];
  t.mock.method(api, "revokeHealthReadPolicy", async (id, scope) => {
    revokes.push([id, scope]);
    return { connected: true, readPolicy: "allow", scheduledReadPolicy: "chat" };
  });
  let pendingPatch = Promise.resolve();
  t.mock.method(api, "patchFolder", async (id, patch) => {
    const req = (async () => {
      const response = await folderRoutes.request(`/folders/${encodeURIComponent(id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
      });
      assert.equal(response.status, 200);
      return response.json();
    })();
    pendingPatch = req.then(() => undefined, () => undefined);
    return req;
  });
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const click = button => act(async () => { assert.ok(button); button.click(); });
  const setSelectValue = async (select, value) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set.call(select, value);
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await pendingPatch;
    });
  };

  for (const [locale, copy] of [["en", en], ["pt-BR", ptBR]]) {
    state.settings.locale = locale;
    state.settings.scheduledConnectors = { web_search: true, web_fetch: false };
    state.folders = [
      { id: "fld_obs", name: "Obsidian", path: "/Users/test/Obsidian", mode: "write", writePolicy: "never", addedAt: 1 },
      { id: "fld_ro", name: "Archive", path: "/Users/test/Archive", mode: "read", writePolicy: "ask", addedAt: 2 },
    ];
    for (const width of [1280, 360]) {
      window.innerWidth = width;
      await act(async () => {
        useApp.getState().set({
          settings: structuredClone(state.settings),
          connections: state.connections,
          otherApps: state.otherApps,
          mcpServers: state.mcpServers,
          folders: structuredClone(state.folders),
          runtime: { composioConnected: true },
        });
        root.render(createElement(MemoryRouter, { initialEntries: ["/connections"] }, createElement(Tooltip.Provider, {}, createElement(ConnectionsPage))));
      });
      const trigger = [...document.querySelectorAll("button")].find(button => button.textContent.includes(copy["schedules.access.title"]));
      assert.ok(trigger.textContent.includes(copy["schedules.access.description"]));
      assert.ok(!document.body.textContent.includes(copy["schedules.useConnector"]));
      await click(trigger);
      const dialog = () => document.querySelector("[role=dialog]");
      const switches = () => [...dialog().querySelectorAll("[role=switch]")];
      const row = name => switches().find(button => button.getAttribute("aria-label") === name + " · " + copy["schedules.useConnector"]);
      assert.equal(switches().length, Object.keys(SCHEDULE_DEFAULTS).length + 2);
      assert.ok(row(copy["schedules.connector.desktop"]).disabled);
      for (const name of ["Gmail", "Extra app", "Custom server"]) assert.ok(row(name));

      // Verify per-folder scheduled permission section renders alongside tools/apps without changing switch count.
      assert.ok(dialog().textContent.includes(copy["schedules.access.folders"]));
      const obsSelect = dialog().querySelector(`select[aria-label="${copy["schedules.folder.aria"].replace("{name}", "Obsidian")}"]`);
      const roSelect = dialog().querySelector(`select[aria-label="${copy["schedules.folder.aria"].replace("{name}", "Archive")}"]`);
      assert.ok(obsSelect && roSelect, "Expected per-folder selects inside Scheduled task access");
      assert.deepEqual([...obsSelect.options].map(o => o.value), ["inherit", "off", "read", "ask", "never"]);
      assert.deepEqual([...roSelect.options].map(o => o.value), ["inherit", "off"]);

      if (width === 1280) {
        await setSelectValue(obsSelect, "never");
        assert.equal(state.folders.find(f => f.id === "fld_obs")?.scheduledPolicy, "never");
        await setSelectValue(roSelect, "off");
        assert.equal(state.folders.find(f => f.id === "fld_ro")?.scheduledPolicy, "off");
        // Reset back for next pass.
        await setSelectValue(obsSelect, "inherit");
        await setSelectValue(roSelect, "inherit");
        assert.equal(state.folders.find(f => f.id === "fld_obs")?.scheduledPolicy, undefined);
      }

      const close = () => click(dialog().querySelector('button[aria-label="' + copy["common.close"] + '"]'));
      await close();
      assert.equal(dialog(), null);
    }

    // Re-open on desktop to exercise existing web toggles & info tooltips.
    window.innerWidth = 1280;
    const trigger = [...document.querySelectorAll("button")].find(button => button.textContent.includes(copy["schedules.access.title"]));
    await click(trigger);
    const dialog = () => document.querySelector("[role=dialog]");
    const switches = () => [...dialog().querySelectorAll("[role=switch]")];
    const row = name => switches().find(button => button.getAttribute("aria-label") === name + " · " + copy["schedules.useConnector"]);
    const tipTriggers = [...dialog().querySelectorAll('[tabindex="0"][title]')];
    assert.ok(tipTriggers.length >= 2, "Expected hover tooltip info triggers inside Scheduled Tasks permissions");
    assert.ok(tipTriggers.some((el) => el.getAttribute("aria-label") === `${copy["web.connectors.web_fetch"]}: ${copy["schedules.connectorDesc.web_fetch"]}`));
    assert.ok(tipTriggers.some((el) => el.getAttribute("aria-label") === `${copy["schedules.connector.web_request"]}: ${copy["schedules.connectorDesc.web_request"]}`));
    assert.match(copy["schedules.connectorDesc.web_fetch"], /GET|read-only|leitura/i);
    assert.match(copy["schedules.connectorDesc.web_request"], /run_code|HTTP|revis/i);
    const search = copy["web.connectors.web_search"], reading = copy["web.connectors.web_fetch"];
    await click(row(search));
    assert.deepEqual(state.settings.scheduledConnectors, { web_search: false, web_fetch: false });
    await click(row(reading));
    assert.deepEqual(state.settings.scheduledConnectors, { web_search: false, web_fetch: true });
    const close = () => click(dialog().querySelector('button[aria-label="' + copy["common.close"] + '"]'));
    await close();
    assert.equal(dialog(), null);
    await click(trigger);
    assert.equal(row(search).getAttribute("aria-checked"), "false");
    assert.equal(row(reading).getAttribute("aria-checked"), "true");
    await close();
  }

  for (const [locale, copy] of [["en", en], ["pt-BR", ptBR], ["bg", bg]]) {
    const overrides = { memory: true, "local-files": false, composio: false, garmin: true, oura: true, "mcp:custom": true, "other:extra": true, podcast: true };
    const settings = { ...structuredClone(state.settings), locale, memoryEnabled: false, scheduledConnectors: overrides };
    const render = async () => act(async () => {
      useApp.getState().set({ settings, plugins: [{ id: "garmin", state: "available" }],
        mcpServers: [{ id: "custom", name: "Custom server", enabled: true, access: "read" }] });
    });
    await render();
    await click([...document.querySelectorAll("button")].find(b => b.textContent.includes(copy["schedules.access.title"])));
    const dialog = document.querySelector("[role=dialog]");
    for (const key of ["schedules.memoryOff", "schedules.hostedOff", "schedules.callsBlocked", "schedules.folder.inactive", "schedules.pluginOff"]) {
      assert.ok(dialog.textContent.includes(copy[key]), key);
    }
    assert.ok(!dialog.textContent.includes(copy["schedules.folder.hint.inherit"]));
    const garmin = () => dialog.querySelector(`select[aria-label="${copy["health.scheduled.aria"].replace("{name}", copy["schedules.connector.garmin"])}"]`);
    assert.equal(garmin(), null, "Inactive plugin cannot widen reads via inheritance or Always allow");
    assert.ok(!dialog.textContent.includes(copy["health.scheduled.hint.inheritAllow"]));
    const oura = () => dialog.querySelector(`select[aria-label="${copy["health.scheduled.aria"].replace("{name}", copy["schedules.connector.oura"])}"]`);
    assert.equal(oura(), null);
    assert.ok(dialog.textContent.includes(copy["health.scheduled.inactive"]));
    await click([...dialog.querySelectorAll("button")].find(b => b.textContent === copy["sensitive.revoke"]));
    assert.deepEqual(revokes.splice(0), [["oura", "scheduled"]]);
    assert.equal(oura(), null, "Revoking scheduled access must not restore automatic reads through chat");
    assert.ok(!dialog.textContent.includes(copy["health.scheduled.inactive"]));
    await act(async () => useApp.getState().set({ plugins: [{ id: "garmin", state: "ready" }] }));
    const select = garmin();
    assert.equal(select.value, "ask");
    assert.ok([...select.options].every(option => !option.disabled));
    assert.ok(dialog.textContent.includes(copy["health.scheduled.hint.chat"]));
    healthError = true;
    await render();
    await act(async () => useApp.getState().set({ plugins: [{ id: "garmin", state: "ready" }] }));
    assert.ok(dialog.textContent.includes(copy["connections.checkError"]));
    assert.ok(!select.isConnected, "Never show a guessed policy on failure");
    healthError = false;
    await click(dialog.querySelector('button[aria-label="' + copy["common.close"] + '"]'));
  }

  // Deep-linking to /connections?scheduledAccess=1 opens the Scheduled task access dialog automatically.
  await act(async () => {
    useApp.getState().set({
      settings: { ...structuredClone(state.settings), locale: "en" },
      folders: structuredClone(state.folders),
    });
    root.render(createElement(MemoryRouter, { key: "deep-link", initialEntries: ["/connections?scheduledAccess=1"] }, createElement(Tooltip.Provider, {}, createElement(ConnectionsPage))));
  });
  const deepDialog = document.querySelector("[role=dialog]");
  assert.ok(deepDialog && deepDialog.textContent.includes(en["schedules.access.title"]), "Expected ?scheduledAccess=1 to open Scheduled task access automatically");
  await click(deepDialog.querySelector('button[aria-label="' + en["common.close"] + '"]'));
  assert.equal(document.querySelector("[role=dialog]"), null);

  // Connections page separates Direct vs Composio connections and keeps enabled connections first.
  const { isConnectionEnabled, isOtherAppEnabled, sortConnectionsForDisplay, sortOtherAppsForDisplay } = await import(
    "../src/features/connections/ConnectionsPage.tsx"
  );
  state.settings.locale = "en";
  const sampleConnections = [
    { app: "gmail", name: "Gmail", vendor: "Google", description: "Email", connector: "composio", state: "needs-setup", reviewActions: ["send"], standing: [], notes: [] },
    { app: "slack", name: "Slack", vendor: "Slack", description: "Chat", connector: "composio", state: "disabled", userDisabled: true, reviewActions: ["send"], standing: [], notes: [] },
    { app: "notion", name: "Notion", vendor: "Notion", description: "Docs", connector: "composio", state: "ready", reviewActions: ["write"], standing: [], notes: [] },
    { app: "proton-mail", name: "Proton Mail", vendor: "Proton", description: "Mail", connector: "direct", state: "needs-setup", reviewActions: ["send"], standing: [], notes: [] },
    { app: "icloud-mail", name: "iCloud Mail", vendor: "Apple", description: "Mail", connector: "direct", state: "ready", reviewActions: ["send"], standing: [], notes: [] },
  ];
  assert.equal(isConnectionEnabled(sampleConnections[2]), true);
  assert.equal(isConnectionEnabled(sampleConnections[1]), false);
  assert.equal(isConnectionEnabled(sampleConnections[0]), false);
  const sortedConns = sortConnectionsForDisplay(sampleConnections);
  assert.deepEqual(sortedConns.map((c) => c.app), ["notion", "icloud-mail", "gmail", "slack", "proton-mail"]);

  const sampleOtherApps = [
    { id: "linear", name: "Linear", access: "off", seenAt: 1 },
    { id: "asana", name: "Asana", access: "ask", seenAt: 2 },
    { id: "github", name: "GitHub", access: "read", seenAt: 3 },
  ];
  assert.equal(isOtherAppEnabled(sampleOtherApps[0]), false);
  assert.equal(isOtherAppEnabled(sampleOtherApps[1]), true);
  assert.deepEqual(sortOtherAppsForDisplay(sampleOtherApps).map((a) => a.id), ["asana", "github", "linear"]);

  await act(async () => {
    useApp.getState().set({
      settings: structuredClone(state.settings),
      connections: sampleConnections,
      otherApps: sampleOtherApps,
      mcpServers: state.mcpServers,
      runtime: { composioConnected: true },
    });
    root.render(createElement(MemoryRouter, {}, createElement(Tooltip.Provider, {}, createElement(ConnectionsPage))));
  });
  const bodyText = document.body.textContent ?? "";
  const composioIndex = bodyText.indexOf(en["connections.composioGroupTitle"]);
  const directIndex = bodyText.indexOf(en["connections.directGroupTitle"]);
  assert.ok(composioIndex !== -1);
  assert.ok(directIndex !== -1);
  assert.ok(composioIndex < directIndex, "Expected Composio connections to render before Direct connections");
});
