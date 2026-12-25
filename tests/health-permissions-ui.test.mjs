// Desktop (1280px) & narrow mobile (360px/375px), en & pt-BR UI tests for
// Garmin & Oura read-consent + scheduled-task permissions in both Plugin Details and Scheduled task access.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { Hono } from "hono";
import { CONSENT_REGISTRY } from "../shared/consent-registry.ts";
import { garminPlugin } from "../plugins/garmin/server.ts";
import { clearGarminStatus } from "../plugins/garmin/settings.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { ouraPlugin } from "../plugins/oura/server.ts";
import { clearOuraVault } from "../plugins/oura/settings.ts";
import { _setBrokerClientForTest } from "../server/broker/client.ts";
import { healthPermissionPolicy, setHealthReadPolicies } from "../server/connectors/health-consent.ts";
import { listExtensions, pluginContextFor, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/skills", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement",
    "HTMLSelectElement", "HTMLButtonElement", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    if (window[key] !== undefined) {
      Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
    }
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

const jsonBody = (method, data) => ({
  method,
  headers: { "content-type": "application/json" },
  body: data ? JSON.stringify(data) : undefined,
});

describe("Garmin and Oura read-consent and scheduled permission UI", () => {
  it("renders and toggles chat & scheduled read permissions in Garmin/Oura panels and Scheduled task access across en/pt-BR and desktop/mobile", async (t) => {
    const window = setupDom();
    const { createRoot } = await import("react-dom/client");
    const { MemoryRouter } = await import("react-router");
    const { Tooltip } = await import("radix-ui");
    const { useApp } = await import("../src/lib/store.ts");
    const { PluginSettingsSlot } = await import("../src/lib/pluginUi.tsx");
    const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
    await import("../plugins/garmin/client.tsx");
    await import("../plugins/oura/client.tsx");

    registerBuiltInPlugins();
    resetUser(LOCAL_USER);
    clearGarminStatus();

    const broker = startTestBroker({
      providerFetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname.includes("garmin")) {
          return new Response(JSON.stringify({ access_token: "garmin-ui-jwt", expires_in: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ email: "ui@example.test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const prevBroker = _setBrokerClientForTest(broker.client);
    const root = createRoot(document.querySelector("#root"));

    const serverApp = new Hono();
    serverApp.route("/api", connectionRoutes);
    serverApp.route("/api", settingsRoutes);
    const runtimeFor = (id) => ({ contextFor: () => pluginContextFor(LOCAL_USER, id) });
    serverApp.route("/api/plugins/garmin", garminPlugin.routes(runtimeFor("garmin")));
    serverApp.route("/api/plugins/oura", ouraPlugin.routes(runtimeFor("oura")));

    t.mock.method(globalThis, "fetch", async (url, init) => {
      const path = typeof url === "string" ? url : url instanceof URL ? url.pathname + url.search : url.url;
      if (path.startsWith("/api/")) {
        return serverApp.request(path, init);
      }
      return Response.json({}, { status: 404 });
    });

    t.after(async () => {
      await act(async () => root.unmount());
      await clearOuraVault();
      clearGarminStatus();
      _setBrokerClientForTest(prevBroker);
      broker.close();
      resetUser(LOCAL_USER);
      window.close();
    });

    const settle = async () => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25));
      });
    };

    const clickAndSettle = async (node) => {
      await act(async () => {
        node.click();
        await new Promise((r) => setTimeout(r, 25));
      });
    };

    const renderAndSettle = async (node, patch) => {
      await act(async () => {
        if (patch) useApp.getState().set(patch);
        root.render(el(MemoryRouter, { initialEntries: ["/connections"] }, el(Tooltip.Provider, {}, node)));
      });
      await settle();
    };

    const setSelectValue = async (select, value) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set.call(select, value);
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 25));
      });
    };

    await setExtensionEnabledAsync(LOCAL_USER, "garmin", true);
    await setExtensionEnabledAsync(LOCAL_USER, "oura", true);

    // 1. Disconnected state: plugin panel shows Ask once per chat and disables widening to allow.
    const state = user(LOCAL_USER);
    await renderAndSettle(el(PluginSettingsSlot, { pluginId: "garmin" }), {
      plugins: listExtensions(LOCAL_USER),
      settings: structuredClone(state.settings),
      connections: [],
      otherApps: [],
      mcpServers: [],
      folders: [],
      chats: [],
      runtime: { composioConnected: false },
    });
    const garminAllowDisabled = document.querySelector(
      `[data-consent-control="${CONSENT_REGISTRY["health-read-auto"].settingsUiControlId}"] [role="radio"][value="allow"]`,
    );
    assert.ok(garminAllowDisabled, "expected Allow without asking radio in Garmin settings");
    assert.equal(garminAllowDisabled.getAttribute("data-disabled"), "", "widening must be disabled before connecting");

    // Connect Garmin & Oura.
    assert.equal(
      (await serverApp.request("/api/plugins/garmin/config", jsonBody("POST", { region: "global", key: "garmin-ui-key-123456" }))).status,
      200,
    );
    assert.equal(
      (await serverApp.request("/api/plugins/oura/token", jsonBody("POST", { token: "oura-ui-token-12345678" }))).status,
      200,
    );

    for (const [locale, width] of [["en", 1280], ["en", 360], ["pt-BR", 1280], ["pt-BR", 375]]) {
      const dict = locale === "pt-BR" ? ptBR : en;
      state.settings.locale = locale;
      state.settings.scheduledConnectors = {};
      setHealthReadPolicies(LOCAL_USER, "garmin", { readPolicy: "chat", scheduledReadPolicy: "inherit" });
      setHealthReadPolicies(LOCAL_USER, "oura", { readPolicy: "chat", scheduledReadPolicy: "inherit" });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

      for (const provider of ["garmin", "oura"]) {
        await renderAndSettle(el(PluginSettingsSlot, { pluginId: provider }), {
          plugins: listExtensions(LOCAL_USER),
          settings: structuredClone(state.settings),
        });

        const readRoot = document.querySelector(`[data-consent-control="${CONSENT_REGISTRY["health-read-auto"].settingsUiControlId}"]`);
        const schedRoot = document.querySelector(`[data-consent-control="${CONSENT_REGISTRY["health-read-scheduled"].settingsUiControlId}"]`);
        assert.ok(readRoot && schedRoot, `expected both consent controls for ${provider} (${locale} ${width}px)`);

        // Switch chat read policy to allow and back to chat.
        const allowRadio = readRoot.querySelector('[role="radio"][value="allow"]');
        const chatRadio = readRoot.querySelector('[role="radio"][value="chat"]');
        assert.ok(allowRadio && chatRadio);
        await clickAndSettle(allowRadio);
        assert.equal(healthPermissionPolicy(LOCAL_USER, provider).readPolicy, "allow");

        await clickAndSettle(chatRadio);
        assert.equal(healthPermissionPolicy(LOCAL_USER, provider).readPolicy, "chat");

        // Toggle Allow in scheduled tasks ON -> choose Allow reads without asking -> toggle OFF resets override.
        const schedSwitch = schedRoot.querySelector('[role="switch"]');
        assert.ok(schedSwitch);
        await clickAndSettle(schedSwitch);
        assert.equal(state.settings.scheduledConnectors[provider], true);

        const schedAllow = schedRoot.querySelector('[role="radio"][value="allow"]');
        assert.ok(schedAllow, `expected scheduled Allow reads radio for ${provider}`);
        await clickAndSettle(schedAllow);
        assert.equal(healthPermissionPolicy(LOCAL_USER, provider).scheduledReadPolicy, "allow");

        await clickAndSettle(schedSwitch);
        assert.equal(state.settings.scheduledConnectors[provider], false);
        assert.equal(healthPermissionPolicy(LOCAL_USER, provider).scheduledReadPolicy, "inherit");
      }

      // Connections -> Scheduled task access shows per-provider Garmin & Oura scheduled read policy selects when enabled.
      await renderAndSettle(el(ConnectionsPage), {
        plugins: listExtensions(LOCAL_USER),
        settings: structuredClone(state.settings),
        connections: [],
        otherApps: [],
        mcpServers: [],
        folders: [],
      });
      const trigger = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["schedules.access.title"]));
      assert.ok(trigger);
      await clickAndSettle(trigger);

      const dialog = document.querySelector("[role=dialog]");
      assert.ok(dialog);
      const garminSwitch = dialog.querySelector(
        `[role="switch"][aria-label="${dict["schedules.connector.garmin"]} · ${dict["schedules.useConnector"]}"]`,
      );
      assert.ok(garminSwitch);
      await clickAndSettle(garminSwitch);

      const garminSelect = dialog.querySelector(
        `select[aria-label="${dict["health.scheduled.aria"].replace("{name}", dict["schedules.connector.garmin"])}"]`,
      );
      assert.ok(garminSelect, `expected Garmin scheduled read select (${locale} ${width}px)`);
      assert.deepEqual([...garminSelect.options].map((o) => o.value), ["inherit", "ask", "allow"]);
      await setSelectValue(garminSelect, "allow");
      assert.equal(healthPermissionPolicy(LOCAL_USER, "garmin").scheduledReadPolicy, "allow");

      await clickAndSettle(garminSwitch);
      assert.equal(healthPermissionPolicy(LOCAL_USER, "garmin").scheduledReadPolicy, "inherit");
    }

    // 2. Disabled plugin with saved allow policy renders Revoke buttons and revokes via DELETE.
    state.settings.locale = "en";
    state.settings.scheduledConnectors = { oura: true };
    setHealthReadPolicies(LOCAL_USER, "oura", { readPolicy: "allow", scheduledReadPolicy: "allow" });
    await setExtensionEnabledAsync(LOCAL_USER, "oura", false);
    await renderAndSettle(el(PluginSettingsSlot, { pluginId: "oura" }), {
      plugins: listExtensions(LOCAL_USER),
      settings: structuredClone(state.settings),
    });

    assert.ok(document.body.textContent.includes(en["health.scheduled.inactive"]));
    assert.ok(!document.body.textContent.includes(en["health.scheduled.hint.allow"]));
    const revokeButtons = [...document.querySelectorAll("button")].filter((b) => b.textContent.trim() === en["sensitive.revoke"]);
    assert.equal(revokeButtons.length, 2, "expected Revoke buttons for both chat and scheduled auto-grant while disabled");
    await clickAndSettle(revokeButtons[0]);
    assert.equal(healthPermissionPolicy(LOCAL_USER, "oura").readPolicy, "chat");

    const remainingRevoke = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === en["sensitive.revoke"]);
    assert.ok(remainingRevoke);
    await clickAndSettle(remainingRevoke);
    assert.equal(healthPermissionPolicy(LOCAL_USER, "oura").scheduledReadPolicy, "inherit");
  });
});
