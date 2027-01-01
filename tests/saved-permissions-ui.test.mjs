// The Saved permissions list and Scheduled task access, checked against their registries.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { APP_IDS, BUILT_IN_CONNECTOR_IDS } from "../shared/types.ts";
import { SCHEDULE_DEFAULTS, scheduledPermission } from "../shared/scheduled-connectors.ts";
import { isScheduledCapabilityLocked, PLUGIN_CAPABILITY_META } from "../shared/capabilities.ts";
import { bg } from "../src/locales/bg.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";

const locales = [["en", en], ["pt-BR", ptBR], ["bg", bg]];

async function dom(t) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/connections", pretendToBeVisual: true });
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement", "HTMLButtonElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { loadCatalog } = await import("../src/locales/index.ts");
  for (const [locale] of locales) await loadCatalog(locale);
  return { root, useApp, api, window };
}

test("saved permissions are grouped by service, and one model or account is one row", async t => {
  const { root, useApp, api } = await dom(t);
  const { SavedPermissions } = await import("../src/features/settings/SavedPermissions.tsx");
  const model = { provider: "openrouter", model: "fixture/free-model" };
  const read = { provider: "Composio", purpose: "Read", category: "Account data", accountReads: true, app: "gmail" };
  const all = [
    // Four rows older versions saved for one model.
    { id: "m1", ...model, purpose: "Conversation", category: "conversation text" },
    { id: "m2", ...model, purpose: "Conversation", category: "conversation text, tools and results" },
    { id: "m3", ...model, purpose: "memory", category: "conversation text" },
    { id: "m4", ...model, purpose: "Conversation", category: "conversation text, attachments", task: "sched_fixture" },
    { id: "m5", ...model, model: "fixture/other-model", purpose: "Model", category: "conversation text, tools and results, attachments", reach: "everywhere" },
    { id: "g1", ...read, account: "GMAIL_FETCH_EMAILS · #0123456789", accountName: "one@example.test" },
    { id: "g2", ...read, account: "gmail · #0123456789 · me", accountName: "one@example.test", reach: "everywhere" },
    { id: "g3", ...read, account: "gmail · #abcdef0123 · me", accountName: "two@example.test", reach: "schedules" },
    { id: "g4", ...read, account: "gmail · #abcdef0123 · shared@example.test", accountName: "two@example.test" },
    { id: "g5", provider: "gmail", purpose: "Change", category: "Account changes", changes: { app: "gmail", list: [{ kind: "write" }] } },
    { id: "b1", provider: "OpenBudget", purpose: "Read", category: "Bank records", reach: "everywhere" },
    { id: "b2", provider: "OpenBudget", purpose: "Read", category: "Investment records", reach: "everywhere" },
    { id: "h1", provider: "http.oura", purpose: "Read", category: "Account data", app: "oura", reach: "schedules" },
    { id: "c1", ...read, provider: "mac-calendar", app: "mac-calendar", account: "mac-calendar · #0123456789", accountName: "Family", reach: "everywhere" },
    { id: "c2", ...read, provider: "mac-calendar", app: "mac-calendar", account: "mac-calendar · #0123456789", accountName: "Family", category: "Calendar", reach: "pages" },
    { id: "w1", provider: "https://portal.example", purpose: "Website", category: "typing", app: "browser" },
  ];
  let saved = all;
  t.mock.method(api, "dispatchPermissions", async () => ({ pending: null, saved: structuredClone(saved) }));
  const revoked = [];
  t.mock.method(api, "decideDispatch", async (row, action) => {
    revoked.push(row.id);
    assert.equal(action, "revoke");
    saved = saved.filter(item => item.id !== row.id);
    // One stale row must not leave the rest in place.
    if (row.id === "m2") throw new Error("Changed");
  });
  const groups = () => Object.fromEntries([...document.querySelectorAll("[data-permission-service]")].map(el =>
    [el.dataset.permissionService, [...el.querySelectorAll("button")]]));
  for (const [locale, copy] of locales) {
    saved = all;
    await act(async () => {
      useApp.setState(s => ({ settings: { ...s.settings, locale }, connections: [{ app: "gmail", name: "Gmail", connector: "composio", standing: [], reviewActions: [], notes: [] },
        { app: "mac-calendar", name: "Mac Calendar", connector: "direct", standing: [], reviewActions: [], notes: [] }],
        schedules: [{ id: "sched_fixture", name: "Morning summary" }], providers: [{ id: "openrouter", name: "OpenRouter" }], permissionRevision: (s.permissionRevision ?? 0) + 1 }));
      root.render(createElement(SavedPermissions, { key: locale }));
    });
    assert.deepEqual(Object.fromEntries(Object.entries(groups()).map(([id, rows]) => [id, rows.length])),
      { "model:openrouter": 2, gmail: 4, openbudget: 2, oura: 1, "mac-calendar": 2, browser: 1 });
    assert.deepEqual([...document.querySelectorAll("h3 bdi")].map(el => el.textContent),
      ["OpenRouter", "Gmail", copy["schedules.connector.openbudget"], copy["schedules.connector.oura"], "Mac Calendar", copy["schedules.connector.browser"]]);
    const text = document.body.textContent;
    for (const key of ["dispatch.everywhere", "dispatch.schedulesOnly", "dispatch.calendarPage", "dispatch.interactive", "dispatch.wholeModel", "openbudget.bankReads"]) assert.ok(text.includes(copy[key]), key);
    for (const word of ["one@example.test", "shared@example.test", "Morning summary", "https://portal.example"]) assert.ok(text.includes(word), word);
    assert.doesNotMatch(text, /#0123456789|GMAIL_FETCH|http\.oura/, "internal IDs stay out of the list");

    await act(async () => { groups()["model:openrouter"][0].click(); });
    assert.deepEqual(revoked.splice(0), ["m1", "m2", "m3", "m4"], "revoking a model withdraws every row saved for it");
    assert.equal(groups()["model:openrouter"].length, 1);
    await act(async () => { groups().gmail[0].click(); });
    assert.deepEqual(revoked.splice(0), ["g1", "g2"]);
    await act(async () => { groups()["mac-calendar"][1].click(); });
    assert.deepEqual(revoked.splice(0), ["c2"], "what chats may read stays when the Calendar page loses its choice");
  }
});

test("every connector in Scheduled task access shows the control its registry entry declares", async t => {
  const { root, useApp, api, window } = await dom(t);
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ScheduledAccessCard } = await import("../src/features/connections/ScheduledAccessCard.tsx");
  const plugins = Object.keys(PLUGIN_CAPABILITY_META).map(id => ({ id, state: "ready" }));
  // One app per answer that chats can give about changes. Slack's exception covers a single account.
  const access = { gmail: "write", notion: "write", outlook: "read" };
  const connections = user(LOCAL_USER).connections.map(conn => ({ ...conn, state: "ready", userDisabled: false, readPolicy: "chat", access: access[conn.app] ?? "ask",
    standing: conn.app === "slack" ? [{ kind: "write", accountId: "ca_fixture", connectedAt: 1 }] : [],
    accounts: [{ id: "one", composioId: "ca_fixture", label: "one@example.test", status: "active", connectedAt: 1 }] }));
  assert.deepEqual(connections.map(c => c.app).sort(), [...APP_IDS].sort());
  const status = { connected: true, readPolicy: "chat", scheduledReadPolicy: "inherit" };
  t.mock.method(api, "getHealthPermissions", async () => ({ policies: { garmin: status, oura: status } }));
  t.mock.method(api, "getOpenBudgetReads", async () => ({ connected: true, readPolicy: "allow", investmentReadPolicy: "each" }));
  // The vault holds no signed copy of Notion's Allow, so its row must not promise automatic reads.
  t.mock.method(api, "dispatchPermissions", async () => ({ pending: null, saved: [], unconfirmed: { chats: ["notion"], schedules: ["notion"], edits: ["notion"] } }));
  const saves = [];
  t.mock.method(api, "setScheduledReads", async (id, policy, accounts) => {
    saves.push([id, policy, accounts?.length ?? 0]);
    const { settings } = useApp.getState();
    return { ...settings, scheduledReads: { ...settings.scheduledReads, [id]: policy } };
  });
  for (const [locale, copy] of locales) for (const width of [1280, 360]) {
    window.innerWidth = width;
    const settings = { ...structuredClone(user(LOCAL_USER).settings), locale, memoryEnabled: true, scheduledReads: {},
      scheduledConnectors: Object.fromEntries([...Object.keys(SCHEDULE_DEFAULTS), "other:extra", "mcp:custom"].map(id => [id, true])) };
    await act(async () => {
      useApp.getState().set({ settings, connections, plugins, folders: [], runtime: { composioConnected: true },
        otherApps: [{ id: "extra", name: "Extra app", access: "ask", seenAt: 1 }], mcpServers: [{ id: "custom", name: "Custom server", enabled: true, access: "ask" }] });
      root.render(createElement(MemoryRouter, { key: locale + width, initialEntries: ["/connections?scheduledAccess=1"] },
        createElement(Tooltip.Provider, {}, createElement(ScheduledAccessCard))));
    });
    const rows = [...document.querySelectorAll("[data-scheduled-connector]")];
    assert.deepEqual(rows.map(row => row.dataset.scheduledConnector).sort(), [...Object.keys(SCHEDULE_DEFAULTS), "other:extra", "mcp:custom"].sort());
    assert.ok(BUILT_IN_CONNECTOR_IDS.every(id => rows.some(row => row.dataset.scheduledConnector === id)));
    const choices = [["inherit", copy["schedules.folder.policy.inherit"]], ["ask", copy["disclosure.policy.ask"]], ["allow", copy["disclosure.policy.allow"]]];
    const notes = { saved: "schedules.savedPermissions", review: "schedules.reviewRequired", changes: "schedules.reviewChanges",
      folders: "schedules.folderRules", none: "schedules.noPermission" };
    for (const row of rows) {
      const id = row.dataset.scheduledConnector, kind = scheduledPermission(id), select = row.querySelector("select");
      assert.equal(row.dataset.scheduledPermission, kind, id);
      if (kind === "reads" || kind === "lookups") {
        assert.deepEqual([...select.options].map(o => [o.value, o.textContent]), choices, id + " offers the same three answers");
        assert.ok([...select.options].every(o => !o.disabled), id);
        const shows = (key, permission = "") => assert.ok(row.textContent.includes(copy[key].replace("{permission}", permission)), id + " shows what chat allows now: " + key);
        if (APP_IDS.includes(id)) {
          shows("schedules.inChat.reads", copy["connections.readPolicy.chat"]);
          shows("schedules.inChat.changes", copy[{ write: "connections.access.write", read: "connections.access.read" }[access[id]] ?? "connections.access.askDefault"]);
          const edits = { gmail: "allowed", slack: "allowed", notion: "unconfirmed", outlook: "blocked" }[id] ?? "asks";
          for (const key of ["allowed", "asks", "askFirst", "blocked", "unconfirmed"])
            assert.equal(row.textContent.includes(copy["schedules.edits." + key]), key === edits, `${id} says what tasks do with routine edits: ${key}`);
          // Allowed edits say nothing about reads. Every app here asks once per chat before reading.
          assert.ok(!row.textContent.includes(copy["health.scheduled.hint.inheritAllow"]), id + " must not promise reads");
          if (id !== "notion") assert.ok(row.textContent.includes(copy["health.scheduled.hint.inheritChat"]), id);
          assert.equal(select.getAttribute("aria-label"), copy["schedules.permissionFor"].replace("{name}", connections.find(c => c.app === id).name));
        } else shows("schedules.inChat");
      } else {
        assert.equal(select, null, id);
        if (kind === "locked") assert.ok(isScheduledCapabilityLocked(id) && row.querySelector("[role=switch]").disabled, id);
        else assert.ok(row.textContent.includes(copy[notes[kind]]), id + " says how chat permissions apply");
      }
    }
    const unconfirmed = rows.filter(row => row.textContent.includes(copy["schedules.unconfirmed"])).map(row => row.dataset.scheduledConnector);
    assert.deepEqual(unconfirmed, ["notion"]);
    for (const id of ["gmail", "openbudget"]) {
      const select = document.querySelector(`[data-scheduled-connector="${id}"] select`);
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set.call(select, "allow");
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      assert.equal(document.querySelector(`[data-scheduled-connector="${id}"] select`).value, "allow", id);
    }
    assert.deepEqual(saves.splice(0), [["gmail", "allow", 1], ["openbudget", "allow", 0]]);
    // Always allow is about reads, so edits still follow chat. Ask first covers both.
    const said = id => document.querySelector(`[data-scheduled-connector="${id}"]`).textContent;
    assert.ok(said("gmail").includes(copy["schedules.edits.allowed"]));
    for (const [id, key] of [["gmail", "askFirst"], ["notion", "askFirst"], ["outlook", "blocked"]]) {
      await act(async () => {
        const select = document.querySelector(`[data-scheduled-connector="${id}"] select`);
        Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set.call(select, "ask");
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      assert.ok(said(id).includes(copy["schedules.edits." + key]), id);
      assert.ok(!said(id).includes(copy["schedules.edits.unconfirmed"]), id + " has nothing to confirm under Ask first");
    }
    saves.length = 0;
  }
});

test("an Allow the vault never confirmed can be confirmed once from the app's own settings", async t => {
  const { root, useApp, api } = await dom(t);
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ConnectionDetailsModal } = await import("../src/features/connections/ConnectionDetailsModal.tsx");
  const conn = { ...user(LOCAL_USER).connections.find(c => c.app === "notion"), state: "ready", userDisabled: false, live: true, readPolicy: "allow",
    accounts: [{ id: "one", composioId: "ca_fixture", label: "one@example.test", status: "active", connectedAt: 1 }] };
  let confirmed = false;
  t.mock.method(api, "dispatchPermissions", async () => ({ pending: null, saved: [], unconfirmed: confirmed ? { chats: [], schedules: [], edits: [] } : { chats: ["notion"], schedules: [], edits: [] } }));
  const saves = [];
  t.mock.method(api, "setReadPolicy", async (app, policy, accounts) => {
    saves.push([app, policy, accounts.length]);
    confirmed = true;
    return { ...conn };
  });
  for (const [locale, copy] of locales) {
    confirmed = false;
    await act(async () => {
      useApp.setState(s => ({ settings: { ...s.settings, locale }, connections: [conn] }));
      root.render(createElement(MemoryRouter, { key: locale }, createElement(Tooltip.Provider, {}, createElement(ConnectionDetailsModal, { conn, onClose() {} }))));
    });
    assert.ok(document.body.textContent.includes(copy["connections.readPolicy.unconfirmed"]));
    const button = [...document.querySelectorAll("button")].find(el => el.textContent === copy["connections.readPolicy.confirm"]);
    await act(async () => { button.click(); });
    assert.deepEqual(saves.splice(0), [["notion", "allow", 1]]);
    assert.ok(!document.body.textContent.includes(copy["connections.readPolicy.unconfirmed"]), "the notice leaves once the vault has the choice");
  }
});

test("Always allow for schedules can be confirmed again once another account is connected", async t => {
  const { root, useApp, api, window } = await dom(t);
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ScheduledAccessCard } = await import("../src/features/connections/ScheduledAccessCard.tsx");
  const account = id => ({ id, composioId: "ca_fixture_" + id, label: id + "@example.test", status: "active", connectedAt: 1 });
  const connections = user(LOCAL_USER).connections.map(conn => ({ ...conn, state: "ready", userDisabled: false, readPolicy: "chat", accounts: [account("one"), account("later")] }));
  const plugins = Object.keys(PLUGIN_CAPABILITY_META).map(id => ({ id, state: "ready" }));
  const garmin = { connected: true, readPolicy: "chat", scheduledReadPolicy: "allow" };
  t.mock.method(api, "getHealthPermissions", async () => ({ policies: { garmin, oura: { ...garmin, scheduledReadPolicy: "inherit" } } }));
  t.mock.method(api, "getOpenBudgetReads", async () => ({ connected: true, readPolicy: "each", investmentReadPolicy: "each" }));
  let gaps = [];
  t.mock.method(api, "dispatchPermissions", async () => ({ pending: null, saved: [], unconfirmed: { chats: [], schedules: [...gaps], edits: [] } }));
  const saves = [];
  const confirm = id => { gaps = gaps.filter(gap => gap !== id); };
  t.mock.method(api, "setScheduledReads", async (id, policy, accounts) => { saves.push([id, policy, accounts.length]); confirm(id); return { ...useApp.getState().settings }; });
  t.mock.method(api, "setHealthReadPolicy", async (id, patch) => { saves.push([id, patch.scheduledReadPolicy]); confirm(id); return { ...garmin }; });
  for (const [locale, copy] of locales) for (const width of [1280, 360]) {
    window.innerWidth = width;
    gaps = ["gmail", "garmin", "notion"];
    await act(async () => {
      useApp.getState().set({ connections, plugins, folders: [], otherApps: [], mcpServers: [], runtime: { composioConnected: true },
        settings: { ...structuredClone(user(LOCAL_USER).settings), locale, scheduledReads: { gmail: "allow", slack: "allow" },
          scheduledConnectors: Object.fromEntries(Object.keys(SCHEDULE_DEFAULTS).map(id => [id, true])) } });
      root.render(createElement(MemoryRouter, { key: locale + width, initialEntries: ["/connections?scheduledAccess=1"] },
        createElement(Tooltip.Provider, {}, createElement(ScheduledAccessCard))));
    });
    const row = id => document.querySelector(`[data-scheduled-connector="${id}"]`);
    const button = id => [...row(id).querySelectorAll("button")].find(el => el.textContent === copy["connections.readPolicy.confirm"]);
    // Notion follows chat. Its list still has the answer to choose, and it says so.
    assert.ok(row("notion").textContent.includes(copy["schedules.unconfirmed"]));
    for (const id of ["notion", "slack"]) assert.equal(button(id), undefined, id);
    for (const [id, saved] of [["gmail", ["gmail", "allow", 2]], ["garmin", ["garmin", "allow"]]]) {
      assert.ok(row(id).textContent.includes(copy["schedules.unconfirmedAllow"]), id);
      assert.ok(button(id).getAttribute("aria-label").startsWith(copy["connections.readPolicy.confirmFor"].split("{name}")[0]), id);
      await act(async () => { button(id).click(); });
      assert.deepEqual(saves.splice(0), [saved], id + " saves the same answer again");
      assert.equal(button(id), undefined, id);
      assert.ok(!row(id).textContent.includes(copy["schedules.unconfirmedAllow"]), "the notice leaves once the vault has the choice");
    }
  }
});

test("routine edits saved for chats alone are confirmed once, from Changes in the app's own settings", async t => {
  const { root, useApp, api, window } = await dom(t);
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { ConnectionDetailsModal } = await import("../src/features/connections/ConnectionDetailsModal.tsx");
  const account = (id, status = "active") => ({ id, composioId: "ca_fixture_" + id, label: id + "@example.test", status, connectedAt: 1 });
  const edit = id => ({ kind: "write", accountId: "ca_fixture_" + id, connectedAt: 1 });
  const base = { ...user(LOCAL_USER).connections.find(c => c.app === "notion"), state: "ready", userDisabled: false, live: true, readPolicy: "allow",
    accounts: [account("one"), account("two"), account("old", "expired")] };
  let confirmed = false;
  t.mock.method(api, "dispatchPermissions", async () => ({ pending: null, saved: [], unconfirmed: { chats: [], schedules: [], edits: confirmed ? [] : ["notion"] } }));
  const saves = [];
  const saved = conn => async (app, choice, allow) => { saves.push([app, choice.accountId ?? choice, allow]); confirmed = true; return { ...conn }; };
  for (const [conn, expected] of [
    [{ ...base, access: "write", standing: [] }, [["notion", "write", undefined]]],
    [{ ...base, access: "ask", standing: [edit("one"), edit("two"), edit("old"), { ...edit("one"), kind: "invite" }] },
      [["notion", "ca_fixture_one", true], ["notion", "ca_fixture_two", true]]],
  ]) {
    t.mock.method(api, "setAccess", saved(conn));
    t.mock.method(api, "setStanding", saved(conn));
    for (const [locale, copy] of locales) for (const width of [1280, 360]) {
      window.innerWidth = width;
      confirmed = false;
      await act(async () => {
        useApp.setState(s => ({ settings: { ...s.settings, locale }, connections: [conn] }));
        root.render(createElement(MemoryRouter, { key: locale + width + conn.access }, createElement(Tooltip.Provider, {}, createElement(ConnectionDetailsModal, { conn, onClose() {} }))));
      });
      assert.ok(document.body.textContent.includes(copy["connections.edits.unconfirmed"]));
      assert.ok(!document.body.textContent.includes(copy["connections.readPolicy.unconfirmed"]), "reads are already confirmed");
      const button = document.querySelector(`button[aria-label="${copy["connections.edits.confirmFor"].replace("{name}", conn.name)}"]`);
      await act(async () => { button.click(); });
      assert.deepEqual(saves.splice(0), expected, "saves the same choice again, for accounts that are still signed in");
      assert.ok(!document.body.textContent.includes(copy["connections.edits.unconfirmed"]), "the notice leaves once the vault has the choice");
    }
  }
});
