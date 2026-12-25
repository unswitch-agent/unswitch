// Desktop (1280px) & narrow mobile (360px), en & pt-BR UI + Voice/Text parity tests for
// Composio lookup trust cards, Garmin/Oura on-card consent checkboxes, ComposioAccount controls,
// and Scheduled task access Composio discovery controls.

import assert from "node:assert/strict";
import { translate } from "../src/locales/index.ts";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { Hono } from "hono";
import { CONSENT_REGISTRY } from "../shared/consent-registry.ts";
import { SCHEDULE_DEFAULTS } from "../shared/scheduled-connectors.ts";
import { syncComposioStatusFromBroker } from "../server/connectors/composio/index.ts";
import { composioDisclosureSettings, setComposioDisclosurePolicies } from "../server/connectors/composio/policy.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/connections", pretendToBeVisual: true });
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

describe("Composio lookup & health on-card consent UI across text chat, voice mode, Connections, and Scheduled task access", () => {
  it("renders click-only checkboxes in ApprovalCard & VoiceApprovalCard and manages policies in Connections & ScheduledAccessCard (en/pt-BR, desktop/mobile)", async (t) => {
    const window = setupDom();
    const { createRoot } = await import("react-dom/client");
    const { MemoryRouter } = await import("react-router");
    const { Tooltip } = await import("radix-ui");
    const { useApp } = await import("../src/lib/store.ts");
    const { api } = await import("../src/lib/api.ts");
    const { ApprovalCard } = await import("../src/features/chat/Parts.tsx");
    const { VoiceApprovalCard } = await import("../src/features/voice/VoiceCards.tsx");
    const { approvalPrompt } = await import("../src/features/voice/voiceApproval.ts");
    const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");

    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    broker.vault.writeBlob("composio:oauth", {
      tokens: { access_token: "fixture-composio-token" },
      tokensExpireAt: Date.now() + 3_600_000,
    });
    await syncComposioStatusFromBroker();

    const app = new Hono();
    app.route("/api", connectionRoutes);
    app.route("/api", settingsRoutes);

    const routeJson = async (path, init) => {
      const res = await app.request(`/api${path}`, init);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    };

    t.mock.method(api, "setComposioDisclosurePolicy", (patch) => routeJson("/connections/composio/policy", jsonBody("PATCH", patch)));
    t.mock.method(api, "revokeComposioDisclosurePolicy", (scope) =>
      routeJson(`/connections/composio/policy${scope ? `?scope=${scope}` : ""}`, { method: "DELETE" }),
    );
    t.mock.method(api, "setScheduledConnector", (id, enabled) =>
      routeJson("/settings/scheduled-connectors", jsonBody("PATCH", { id, enabled })),
    );
    t.mock.method(api, "getHealthPermissions", () => routeJson("/connections/health/permissions"));
    t.mock.method(api, "listChatGrants", () => routeJson("/connections/chat-reads"));

    const root = createRoot(document.getElementById("root"));
    t.after(async () => {
      await act(async () => root.unmount());
      await broker.client.call("composio.signOut").catch(() => undefined);
      await syncComposioStatusFromBroker().catch(() => undefined);
      broker.close();
      window.close();
      resetUser(LOCAL_USER);
    });

    const click = async (node) => {
      assert.ok(node, "expected clickable element");
      await act(async () => {
        node.click();
      });
    };
    const setSelect = async (select, value) => {
      assert.ok(select, "expected select element");
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set.call(select, value);
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
    };

    for (const [locale, copy] of [["en", en], ["pt-BR", ptBR]]) {
      const state = user(LOCAL_USER);
      state.settings.locale = locale;
      setComposioDisclosurePolicies(LOCAL_USER, { policy: "ask", scheduledPolicy: "inherit" });
      state.settings.scheduledConnectors.composio = true;

      for (const width of [1280, 360]) {
        window.innerWidth = width;
        await act(async () => {
          useApp.getState().set({
            settings: structuredClone(state.settings),
            connections: state.connections,
            otherApps: [],
            mcpServers: [],
            folders: [],
            plugins: [],
            chats: [],
            runtime: { composioConnected: true },
          });
        });

        // 1. Text ApprovalCard AND VoiceApprovalCard for Composio lookup (interactive & scheduled) and Garmin health consent.
        const cards = [
          {
            part: {
              type: "approval",
              id: "card-comp-chat",
              app: "composio",
              kind: "read",
              reason: "read-disclosure",
              title: "Allow this lookup to send these details to Composio?",
              fields: [{ label: "Action", value: "Composio search tools" }],
              canAlways: true,
              disclosureTrustTarget: { kind: "composio", label: "Composio" },
              remember: { kind: "disclosure-trust", target: { kind: "composio", label: "Composio" } },
              status: "pending",
            },
            expectedLabel: translate(locale, "disclosure.trustServiceAlways", { name: "Composio" }),
          },
          {
            part: {
              type: "approval",
              id: "card-comp-sched",
              app: "composio",
              kind: "read",
              reason: "read-disclosure",
              title: "Allow this lookup to send these details to Composio?",
              fields: [{ label: "Action", value: "Composio search tools" }],
              canAlways: true,
              disclosureTrustTarget: { kind: "composio", label: "Composio", scheduled: true },
              remember: { kind: "disclosure-trust", target: { kind: "composio", label: "Composio", scheduled: true } },
              status: "pending",
            },
            expectedLabel: translate(locale, "disclosure.trustServiceScheduledAlways", { name: "Composio" }),
          },
          {
            part: {
              type: "approval",
              id: "card-garmin-chat",
              app: "garmin",
              kind: "share",
              title: "Share your Garmin health data in this chat?",
              fields: [{ label: "Asked for now", value: "Garmin activities" }],
              canAlways: true,
              healthReadTarget: { provider: "garmin", label: "Garmin Connect" },
              remember: { kind: "health-read-auto", target: { provider: "garmin", label: "Garmin Connect" } },
              status: "pending",
            },
            expectedLabel: copy["health.readPolicy.remember"].replace("{name}", "Garmin Connect"),
          },
        ];

        const tFn = (key, vars) => translate(locale, key, vars);

        for (const { part, expectedLabel } of cards) {
          // Text chat card
          await act(async () => {
            root.render(el(MemoryRouter, {}, el(ApprovalCard, { chatId: "c1", part })));
          });
          assert.ok(document.body.textContent.includes(expectedLabel), `Text card missing "${expectedLabel}" (${locale} ${width}px)`);
          assert.ok(document.querySelector('input[type="checkbox"]'), `Text card missing checkbox (${part.id})`);

          // Voice mode card
          const prompt = approvalPrompt(part, tFn, locale);
          await act(async () => {
            root.render(el(MemoryRouter, {}, el(VoiceApprovalCard, { approval: part, prompt, busy: false, status: null, onDecide: () => {} })));
          });
          assert.ok(document.body.textContent.includes(expectedLabel), `Voice card missing "${expectedLabel}" (${locale} ${width}px)`);
          assert.ok(document.querySelector('input[type="checkbox"]'), `Voice card missing checkbox (${part.id})`);
        }

        // 2. ConnectionsPage: ComposioAccount shows Tool discovery & sensitive data control and ScheduledAccessCard shows scheduled select.
        await act(async () => {
          root.render(
            el(MemoryRouter, { initialEntries: ["/connections"] }, el(Tooltip.Provider, {}, el(ConnectionsPage))),
          );
        });
        const chatControl = document.querySelector(`[data-consent-control="${CONSENT_REGISTRY["composio-disclosure-trust"].settingsUiControlId}"]`);
        assert.ok(chatControl, `Expected ComposioAccount disclosure control (${locale} ${width}px)`);
        const trustBtn = [...chatControl.querySelectorAll('[role="radio"]')].find((b) =>
          b.textContent.includes(copy["disclosure.sensitive.trust"]),
        );
        const askBtn = [...chatControl.querySelectorAll('[role="radio"]')].find((b) =>
          b.textContent.includes(copy["disclosure.sensitive.ask"]),
        );
        assert.ok(trustBtn && askBtn);
        assert.equal(askBtn.getAttribute("aria-checked"), "true");

        if (width === 1280) {
          await click(trustBtn);
          assert.equal(composioDisclosureSettings(LOCAL_USER).policy, "trust");
          assert.equal(trustBtn.getAttribute("aria-checked"), "true");

          await click(askBtn);
          assert.equal(composioDisclosureSettings(LOCAL_USER).policy, "ask");
          assert.equal(askBtn.getAttribute("aria-checked"), "true");
        }

        // Open Scheduled task access modal and verify Composio scheduled dropdown without altering switch count!
        const schedTrigger = [...document.querySelectorAll("button")].find((b) =>
          b.textContent.includes(copy["schedules.access.title"]),
        );
        await click(schedTrigger);
        const dialog = document.querySelector("[role=dialog]");
        assert.ok(dialog);
        assert.equal(dialog.querySelectorAll("[role=switch]").length, Object.keys(SCHEDULE_DEFAULTS).length);
        const schedControl = dialog.querySelector(
          `[data-consent-control="${CONSENT_REGISTRY["composio-disclosure-scheduled"].settingsUiControlId}"]`,
        );
        assert.ok(schedControl, `Expected scheduled Composio control (${locale} ${width}px)`);
        const select = schedControl.querySelector(`select[aria-label="${copy["composio.lookup.scheduledAria"]}"]`);
        assert.ok(select);
        assert.deepEqual([...select.options].map((o) => o.value), ["inherit", "ask", "allow"]);

        if (width === 1280) {
          await setSelect(select, "allow");
          assert.equal(composioDisclosureSettings(LOCAL_USER).scheduledPolicy, "trust");
          await setSelect(select, "ask");
          assert.equal(composioDisclosureSettings(LOCAL_USER).scheduledPolicy, "ask");
          await setSelect(select, "inherit");
          assert.equal(composioDisclosureSettings(LOCAL_USER).scheduledPolicy, "inherit");
        }

        await click(dialog.querySelector(`button[aria-label="${copy["common.close"]}"]`));
      }
    }

    // 3. Signed-out revoke fallback: if policy="trust" were somehow present while signed out, ComposioAccount still offers Revoke.
    setComposioDisclosurePolicies(LOCAL_USER, { policy: "trust", scheduledPolicy: "trust" });
    await act(async () => {
      useApp.getState().set({
        settings: structuredClone(user(LOCAL_USER).settings),
        runtime: { composioConnected: false },
      });
      root.render(el(MemoryRouter, { initialEntries: ["/connections"] }, el(Tooltip.Provider, {}, el(ConnectionsPage))));
    });
    await click([...document.querySelectorAll("button")].find(b => b.textContent.includes(ptBR["schedules.access.title"])));
    const inactive = document.querySelector(`[data-consent-control="${CONSENT_REGISTRY["composio-disclosure-scheduled"].settingsUiControlId}"]`);
    assert.ok(inactive.textContent.includes(ptBR["disclosure.inactiveTrust"]));
    assert.equal(inactive.querySelector("select"), null, "Do not offer inheritance as a substitute for revoking trust");
    await click(inactive.querySelector("button"));
    assert.deepEqual(composioDisclosureSettings(LOCAL_USER), { policy: "trust", scheduledPolicy: "ask" });
    assert.equal(inactive.isConnected, false, "nothing is left to choose while signed out");
    assert.ok(document.querySelector("[role=dialog]").textContent.includes(ptBR["schedules.composioSignedOut"]));
    await click(document.querySelector(`[role=dialog] button[aria-label="${ptBR["common.close"]}"]`));

    const signedOutControl = document.querySelector(`[data-consent-control="${CONSENT_REGISTRY["composio-disclosure-trust"].settingsUiControlId}"]`);
    assert.ok(signedOutControl, "Signed-out ComposioAccount must still allow revoking persisted trust");
    const revokeBtn = [...signedOutControl.querySelectorAll("button")].find((b) => b.textContent.includes(ptBR["sensitive.revoke"]));
    assert.ok(revokeBtn);
    await click(revokeBtn);
    assert.equal(composioDisclosureSettings(LOCAL_USER).policy, "ask");
  });
});
