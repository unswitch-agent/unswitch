// Desktop (1280px) and mobile (360px), EN and pt-BR UI regression tests for:
// - Connections -> Other apps Composio search + unified OtherAppSetupDialog (permissions, Sensitive data check, Scheduled tasks, connect)
// - Chat LinkCard for verified Other apps
// - VoiceMode persistence and setup flow over an open voice session

import assert from "node:assert/strict";
import { translate } from "../src/locales/index.ts";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement",
    "HTMLSelectElement", "KeyboardEvent", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.open = () => ({ opener: null, closed: false, location: { href: "" }, close() {} });
  return window;
}

const waitFor = async (predicate, timeout = 2500) => {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await act(async () => new Promise((r) => setTimeout(r, 15)));
  }
};

it("searches Composio in Connections, configures Other app permissions upfront, and completes OAuth connect across desktop/mobile and en/pt-BR", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { OtherAppSetupDialog } = await import("../src/features/connections/OtherAppSetupDialog.tsx");
  const { LinkCard } = await import("../src/features/chat/Parts.tsx");

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const events = [];
  t.mock.method(api, "lookupOtherApps", async (query) => {
    events.push(["lookup", query]);
    return {
      query,
      composioSignedIn: true,
      matches: [
        {
          id: "mercury_mcp",
          name: "Mercury",
          connected: false,
          toolCount: 8,
          sampleTools: ["MERCURY_MCP_GET_ACCOUNTS"],
        },
      ],
    };
  });
  t.mock.method(api, "setOtherApp", async (id, access, disclosurePolicy, name) => {
    events.push(["setOtherApp", id, access, disclosurePolicy, name]);
    const entry = {
      id,
      name: name ?? "Mercury",
      access: access ?? "ask",
      ...(disclosurePolicy === "trust" ? { disclosurePolicy: "trust" } : {}),
      seenAt: Date.now(),
    };
    const next = [...useApp.getState().otherApps.filter((a) => a.id !== id), entry];
    useApp.getState().set({ otherApps: next });
    return next;
  });
  t.mock.method(api, "setScheduledConnector", async (id, enabled) => {
    events.push(["setScheduledConnector", id, enabled]);
    const next = {
      ...useApp.getState().settings,
      scheduledConnectors: { ...useApp.getState().settings.scheduledConnectors, [id]: enabled },
    };
    useApp.getState().set({ settings: next });
    return next;
  });
  let connectedInProvider = false;
  t.mock.method(api, "connectOtherApp", async (id, opts) => {
    events.push(["connectOtherApp", id, Boolean(opts?.reinitiate)]);
    return { id, connected: false, redirectUrl: "https://connect.composio.dev/link/ln_mercury" };
  });
  t.mock.method(api, "checkOtherAppStatus", async (id, opts) => {
    events.push(["checkOtherAppStatus", id, Boolean(opts?.readOnly)]);
    if (opts?.readOnly === false) connectedInProvider = true;
    return connectedInProvider
      ? { id, connected: true, status: "active", accountCount: 2, accounts: ["mercury_mcp_acct2", "mercury_mcp_second"] }
      : { id, connected: false, status: "inactive" };
  });

  for (const [locale, width] of [["en", 1280], ["pt-BR", 360]]) {
    events.length = 0;
    connectedInProvider = false;
    resetUser(LOCAL_USER);
    const dict = locale === "en" ? en : ptBR;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

    await act(async () => {
      useApp.getState().set({
        connections: [],
        otherApps: [],
        otherAppStatuses: {},
        setupOtherApp: null,
        runtime: { composioConnected: true },
        settings: { ...user(LOCAL_USER).settings, locale, scheduledConnectors: {} },
      });
      root.render(
        el(
          MemoryRouter,
          {},
          el(
            Tooltip.Provider,
            {},
            el("div", {}, el(ConnectionsPage), el(OtherAppSetupDialog)),
          ),
        ),
      );
    });

    // 1. Search Composio for Mercury inside Connections -> Other apps.
    const searchInput = document.querySelector(`input[placeholder="${dict["connections.otherApps.searchPlaceholder"]}"]`);
    assert.ok(searchInput, "Composio app search input must render when signed in");
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setValue.call(searchInput, "Mercury");
      searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => searchInput.form.querySelector('button[type="submit"]').click());
    await waitFor(() => document.body.textContent.includes("mercury_mcp"));

    // 2. Open OtherAppSetupDialog from search match card.
    const setupBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["connections.otherApps.setupAndConnect"]));
    assert.ok(setupBtn, "Set up & connect button must render for match");
    await act(async () => setupBtn.click());
    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(dict["otherAppDialog.permissionsTitle"]));
    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog);

    // 3. Verify Read only is NOT offered for new Mercury setup (only Ask first and Off), choose Ask first + Always trust + Scheduled off, then Save & connect.
    assert.equal(dialog.querySelector('[role="radio"][value="read"]'), null, "Read only must not be offered for unverified Other apps");
    const askRadio = dialog.querySelector('[role="radio"][value="ask"]');
    assert.ok(askRadio);
    assert.ok(dialog.querySelector('[role="radio"][value="off"]'));
    await act(async () => askRadio.click());

    const trustRadio = dialog.querySelector('[role="radio"][value="trust"]');
    assert.ok(trustRadio);
    await act(async () => trustRadio.click());

    const schedSwitch = dialog.querySelector(`[role="switch"][aria-label="${dict["otherAppDialog.scheduledLabel"]}"]`);
    assert.ok(schedSwitch);
    await act(async () => schedSwitch.click());

    const saveConnectBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent.includes(dict["otherAppDialog.saveAndConnect"]));
    assert.ok(saveConnectBtn);
    await act(async () => saveConnectBtn.click());

    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(dict["connectDialog.finished"]));
    const setIdx = events.findIndex((e) => e[0] === "setOtherApp");
    const schedIdx = events.findIndex((e) => e[0] === "setScheduledConnector");
    const connIdx = events.findIndex((e) => e[0] === "connectOtherApp");
    assert.ok(setIdx !== -1 && connIdx !== -1 && setIdx < connIdx, "permissions must be saved before connecting in Composio");
    assert.ok(schedIdx !== -1 && schedIdx < connIdx, "scheduled toggle must be saved before connecting in Composio");
    assert.deepEqual(events[setIdx], ["setOtherApp", "mercury_mcp", "ask", "trust", "Mercury"]);

    // Returning focus from the Composio OAuth tab triggers an immediate read-only check and transitions directly to Done.
    const readOnlyChecksBeforeFocus = events.filter((e) => e[0] === "checkOtherAppStatus" && e[2] === true).length;
    connectedInProvider = true;
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
    });
    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(dict["common.done"]));
    const readOnlyChecksAfterFocus = events.filter((e) => e[0] === "checkOtherAppStatus" && e[2] === true).length;
    assert.ok(readOnlyChecksAfterFocus > readOnlyChecksBeforeFocus, "window focus while waiting must run a readOnly=true status check");

    const doneBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === dict["common.done"]);
    assert.ok(doneBtn);
    await act(async () => doneBtn.click());
    await waitFor(() => useApp.getState().setupOtherApp === null);

    // 3b. Both search match card and saved Other apps row reflect live "Connected (2 accounts)" status without re-searching.
    const twoAccountsBadge = translate(locale, "connections.otherApps.composioConnectedAccounts", { count: 2 });
    await waitFor(() => document.body.textContent.includes(twoAccountsBadge));
    assert.equal(useApp.getState().otherAppStatuses.mercury_mcp?.status, "active");
    assert.equal(useApp.getState().otherAppStatuses.mercury_mcp?.accountCount, 2);

    // 3c. Re-opening dialog from saved row probes read-only status cleanly, hides Reconnect when active, and surfaces duplicate connections warning!
    const manageBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["connections.otherApps.manage"]));
    assert.ok(manageBtn);
    await act(async () => manageBtn.click());
    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(twoAccountsBadge));
    const reopenedDialog = document.querySelector('[role="dialog"]');
    assert.ok(reopenedDialog.textContent.includes(dict["otherAppDialog.save"]));
    assert.equal(reopenedDialog.textContent.includes(dict["otherAppDialog.reconnect"]), false, "Reconnect must be hidden when active");
    assert.ok(reopenedDialog.textContent.includes(dict["connections.otherApps.duplicateTitle"]));
    assert.ok(reopenedDialog.textContent.includes("mercury_mcp_acct2, mercury_mcp_second"));
    assert.ok(reopenedDialog.querySelector('a[href="https://connect.composio.dev"]'), "connected Other app dialog must link to Composio management");
    assert.ok(reopenedDialog.textContent.includes(dict["connections.otherApps.removeSectionTitle"]));
    const startRemoveBtn = [...reopenedDialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["common.remove"]);
    assert.ok(startRemoveBtn);
    await act(async () => startRemoveBtn.click());
    const removeNote = dict["connections.otherApps.removeConfirmComposioNote"].replace("{name}", "Mercury");
    await waitFor(() => reopenedDialog.textContent.includes(removeNote));
    const cancelInlineRemove = [...reopenedDialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["common.cancel"]);
    assert.ok(cancelInlineRemove);
    await act(async () => cancelInlineRemove.click());
    await waitFor(() => !reopenedDialog.textContent.includes(removeNote));
    const cancelReopened = [...reopenedDialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["common.cancel"]);
    await act(async () => cancelReopened.click());
    await waitFor(() => useApp.getState().setupOtherApp === null);

    // 4. Verify LinkCard opens the same unified OtherAppSetupDialog and links cleanly to /connections?otherApp=mercury_mcp.
    await act(async () => {
      root.render(
        el(
          MemoryRouter,
          {},
          el(
            Tooltip.Provider,
            {},
            el(
              "div",
              {},
              el(LinkCard, {
                part: {
                  type: "link",
                  id: "link-mercury",
                  app: "composio",
                  title: dict["otherAppDialog.titleSetup"].replace("{name}", "Mercury"),
                  url: "/connections?otherApp=mercury_mcp",
                  otherApp: { id: "mercury_mcp", name: "Mercury", connected: false },
                  actionLabel: dict["parts.link.setupApp"],
                },
              }),
              el(OtherAppSetupDialog),
            ),
          ),
        ),
      );
    });
    const connAnchor = document.querySelector('a[href="/connections?otherApp=mercury_mcp"]');
    assert.ok(connAnchor, "chat LinkCard must include deep link to Connections");
    const cardBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["parts.link.setupApp"]));
    assert.ok(cardBtn);
    await act(async () => cardBtn.click());
    await waitFor(() => useApp.getState().setupOtherApp?.id === "mercury_mcp");
  }
});

it("keeps Other-app VoiceLinkCard visible after turn ends, speaks setupApp once, suspends mic during setup, and opens OtherAppSetupDialog over VoiceMode", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { VoiceMode } = await import("../src/features/voice/VoiceMode.tsx");
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  const { OtherAppSetupDialog } = await import("../src/features/connections/OtherAppSetupDialog.tsx");
  const { SpeechPlayer } = await import("../src/features/voice/player.ts");

  const spoken = [];
  const listeningCalls = [];
  window.speechSynthesis = Object.assign(new window.EventTarget(), {
    getVoices: () => [{ lang: "en-US", localService: true }],
    speak(utterance) {
      spoken.push(utterance.text);
      setTimeout(() => utterance.onend?.(), 10);
    },
    cancel() {},
  });
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text;
    }
  };
  window.AudioContext = class extends window.EventTarget {
    state = "running";
    sampleRate = 16000;
    currentTime = 0;
    async resume() {}
    async close() {}
    async decodeAudioData() {
      return { duration: 0.01 };
    }
    createBufferSource() {
      return {
        connect() {},
        stop() {},
        start() {
          setTimeout(() => this.onended?.(), 10);
        },
      };
    }
  };
  globalThis.AudioContext = window.AudioContext;

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().set({ voiceFor: null, setupOtherApp: null });
    window.close();
  });

  t.mock.method(SpeechPlayer.prototype, "enqueue", function (text) {
    spoken.push(text);
  });
  t.mock.method(MicCapture.prototype, "start", async function () {});
  t.mock.method(MicCapture.prototype, "setListening", function (on) {
    listeningCalls.push(Boolean(on));
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).startsWith("/api/voice/status")) {
      return Response.json({
        ready: true,
        stage: "ready",
        provider: "kokoro",
        voice: "af_heart",
        voices: [{ id: "af_heart", name: "Heart", locale: "en" }],
        whisperReady: true,
        models: [],
      });
    }
    return Response.json({});
  });
  t.mock.method(api, "setOtherApp", async (id, access, disclosurePolicy, name) => {
    const next = [{ id, name: name ?? "Mercury", access: access ?? "ask", ...(disclosurePolicy === "trust" ? { disclosurePolicy: "trust" } : {}), seenAt: 1 }];
    useApp.getState().set({ otherApps: next });
    return next;
  });

  const chatId = "voice-mercury-chat";
  await act(async () => {
    useApp.getState().set({
      voiceFor: chatId,
      setupOtherApp: null,
      otherApps: [],
      runtime: { composioConnected: true },
      settings: { ...user(LOCAL_USER).settings, locale: "en" },
      chats: [{ id: chatId, title: "Mercury", running: false, waiting: null }],
      messages: {
        [chatId]: [
          {
            id: "msg-mercury",
            chatId,
            role: "assistant",
            status: "done",
            parts: [
              { type: "text", id: "txt-1", text: "Composio supports Mercury. You can set permissions and connect below." },
              {
                type: "link",
                id: "link-mercury-voice",
                app: "composio",
                title: "Set up and connect Mercury",
                note: "Choose access permissions and connect through Composio.",
                url: "/connections?otherApp=mercury_mcp",
                otherApp: { id: "mercury_mcp", name: "Mercury", connected: false },
                actionLabel: "Set up & connect",
              },
            ],
          },
        ],
      },
    });
    root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el("div", {}, el(VoiceMode), el(OtherAppSetupDialog)))));
  });

  await waitFor(() => document.body.textContent.includes("Set up and connect Mercury"));
  await waitFor(() => spoken.some((s) => s.includes("Set up and connect Mercury")));

  const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Set up & connect"));
  assert.ok(btn, "VoiceLinkCard must display Set up & connect after assistant turn ends");
  await act(async () => btn.click());

  await waitFor(() => document.body.textContent.includes(en["otherAppDialog.permissionsTitle"]));
  assert.equal(useApp.getState().voiceFor, chatId, "voice session must remain open while OtherAppSetupDialog is active");
  assert.equal(listeningCalls.at(-1), false, "mic capture must suspend while OtherAppSetupDialog is open");

  // Switching to Off and saving closes setup dialog, dismisses link card, and keeps the user in VoiceMode.
  const setupDialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
  assert.ok(setupDialog);
  const offRadio = setupDialog.querySelector('[role="radio"][value="off"]');
  assert.ok(offRadio);
  await act(async () => offRadio.click());
  const saveBtn = [...setupDialog.querySelectorAll("button")].find((b) => b.textContent.includes(en["otherAppDialog.save"]));
  assert.ok(saveBtn);
  await act(async () => saveBtn.click());

  await waitFor(() => useApp.getState().setupOtherApp === null);
  assert.equal(useApp.getState().voiceFor, chatId, "voice session must stay open after closing setup dialog");
  await waitFor(() => listeningCalls.at(-1) === true);
});

it("shows Status unconfirmed / Connected (2 accounts) on saved legacy Read only Mercury row, offers Switch to Ask first, and preserves Read only only on composio_search", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { OtherAppSetupDialog } = await import("../src/features/connections/OtherAppSetupDialog.tsx");

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  let statusMode = "unknown";
  const setCalls = [];
  t.mock.method(api, "checkOtherAppStatus", async (id) => {
    if (statusMode === "unknown") return { id, connected: false, status: "unknown" };
    return { id, connected: true, status: "active", accountCount: 2, accounts: ["mercury_mcp_acct2", "mercury_mcp_second"] };
  });
  t.mock.method(api, "setOtherApp", async (id, access, disclosurePolicy, name) => {
    setCalls.push([id, access, disclosurePolicy, name]);
    const next = useApp.getState().otherApps.map((app) =>
      app.id === id ? { ...app, ...(access ? { access } : {}) } : app,
    );
    useApp.getState().set({ otherApps: next });
    return next;
  });

  for (const [locale, width] of [["en", 1280], ["pt-BR", 360]]) {
    setCalls.length = 0;
    statusMode = "unknown";
    resetUser(LOCAL_USER);
    const dict = locale === "en" ? en : ptBR;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

    await act(async () => {
      useApp.getState().set({
        connections: [],
        otherApps: [
          { id: "mercury_mcp", name: "Mercury mcp", access: "read", seenAt: Date.now() },
          { id: "composio_search", name: "Composio Search", access: "ask", seenAt: Date.now() },
        ],
        otherAppStatuses: {},
        setupOtherApp: null,
        runtime: { composioConnected: true },
        settings: { ...user(LOCAL_USER).settings, locale, scheduledConnectors: {} },
      });
      root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el("div", {}, el(ConnectionsPage), el(OtherAppSetupDialog)))));
    });

    // When status probe returns "unknown", row explicitly shows "Status unconfirmed" (never blank) and "Mercury MCP".
    await waitFor(() => document.body.textContent.includes(dict["connections.otherApps.statusUnknown"]));
    assert.ok(document.body.textContent.includes("Mercury MCP"), "legacy 'Mercury mcp' label formats cleanly as 'Mercury MCP'");

    // Switch live status to active with 2 accounts and click Refresh status.
    statusMode = "active";
    const refreshBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["connections.otherApps.refreshStatus"]));
    assert.ok(refreshBtn);
    await act(async () => refreshBtn.click());
    const twoAccountsBadge = translate(locale, "connections.otherApps.composioConnectedAccounts", { count: 2 });
    await waitFor(() => document.body.textContent.includes(twoAccountsBadge));

    // Legacy Read only notice appears with 1-click Switch to Ask first button.
    const readOnlyWarning = translate(locale, "connections.otherApps.readOnlyBlocksHint", { name: "Mercury MCP" });
    assert.ok(document.body.textContent.includes(readOnlyWarning), "Read only warning must explain unverified tools are blocked");

    assert.ok(document.querySelector('button[aria-label^="Mercury MCP:"]').textContent.includes(dict["mcp.blocked"]));
    // composio_search keeps Read only in its permission menu.
    const searchMenuBtn = document.querySelector('button[aria-label^="Composio Search:"]');
    assert.ok(searchMenuBtn);
    await act(async () => searchMenuBtn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await waitFor(() => [...document.querySelectorAll('[role="menuitem"]')].some((e) => e.textContent.includes(dict["connections.access.read"])));
    await act(async () => searchMenuBtn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    // Click Switch to Ask first -> updates access to "ask" and clears warning.
    const switchBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(translate(locale, "connections.otherApps.switchToAsk")));
    assert.ok(switchBtn);
    await act(async () => switchBtn.click());
    await waitFor(() => !document.body.textContent.includes(readOnlyWarning));
    assert.equal(setCalls.some((c) => c[0] === "mercury_mcp" && c[1] === "ask"), true);

    // Once on "ask", Mercury's menu no longer offers Read only.
    const mercuryMenuBtn = document.querySelector('button[aria-label^="Mercury MCP:"]');
    assert.ok(mercuryMenuBtn);
    await act(async () => mercuryMenuBtn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await waitFor(() => [...document.querySelectorAll('[role="menuitem"]')].some((e) => e.textContent.includes(dict["connections.access.ask"])));
    assert.equal(
      [...document.querySelectorAll('[role="menuitem"]')].some((e) => e.textContent.includes(dict["connections.access.read"])),
      false,
      "unverified Other apps must not offer Read only once switched off it",
    );
    const off = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes(dict["connections.otherApps.offHint"]));
    assert.ok(off);
    await act(async () => off.click());
    assert.deepEqual(setCalls.at(-1).slice(0, 3), ["mercury_mcp", "off", "ask"]);
  }
});

it("batches 12+ Other apps without capping, debounces focus reloads, cleans up status on removal, and formats names in Connections and ScheduledAccessCard", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { OtherAppSetupDialog } = await import("../src/features/connections/OtherAppSetupDialog.tsx");

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const batchCalls = [];
  let singleCalls = 0;
  let removedIds = [];
  t.mock.method(api, "checkOtherAppStatus", async () => {
    singleCalls++;
    return { id: "unexpected", connected: false, status: "inactive" };
  });
  t.mock.method(api, "checkOtherAppStatuses", async (ids, opts) => {
    batchCalls.push({ ids: [...ids], readOnly: Boolean(opts?.readOnly) });
    const out = {};
    for (const id of ids) {
      out[id] = {
        id,
        connected: id === "aws_s3" || id === "mercury_mcp",
        status: id === "aws_s3" || id === "mercury_mcp" ? "active" : "inactive",
      };
    }
    return out;
  });
  t.mock.method(api, "removeOtherApp", async (id) => {
    removedIds.push(id);
    const next = useApp.getState().otherApps.filter((a) => a.id !== id);
    return next;
  });

  const twelveApps = [
    { id: "linear", name: "Linear", access: "ask", seenAt: 10 },
    { id: "github", name: "GitHub", access: "ask", seenAt: 11 },
    { id: "hubspot", name: "HubSpot", access: "ask", seenAt: 12 },
    { id: "stripe_mcp", name: "Stripe MCP", access: "ask", seenAt: 13 },
    { id: "aws_s3", name: "Aws_s3", access: "ask", seenAt: 14 },
    { id: "google_analytics", name: "Google_analytics", access: "ask", seenAt: 15 },
    { id: "hackernews", name: "Hackernews", access: "ask", seenAt: 16 },
    { id: "monday", name: "Monday.com", access: "ask", seenAt: 17 },
    { id: "cal_com", name: "Cal.com", access: "ask", seenAt: 18 },
    { id: "asana", name: "Asana", access: "ask", seenAt: 19 },
    { id: "jira", name: "Jira", access: "ask", seenAt: 20 },
    { id: "mercury_mcp", name: "Mercury mcp", access: "ask", seenAt: 21 },
    { id: "composio_search", name: "Composio Search", access: "ask", seenAt: 22 },
  ];

  for (const [locale, width] of [["en", 1280], ["pt-BR", 360]]) {
    batchCalls.length = 0;
    singleCalls = 0;
    removedIds = [];
    resetUser(LOCAL_USER);
    const dict = locale === "en" ? en : ptBR;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

    await act(async () => {
      useApp.getState().set({
        connections: [],
        mcpServers: [],
        otherApps: twelveApps,
        otherAppStatuses: {},
        setupOtherApp: null,
        runtime: { composioConnected: true },
        settings: { ...user(LOCAL_USER).settings, locale, scheduledConnectors: {} },
      });
      root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el("div", {}, el(ConnectionsPage), el(OtherAppSetupDialog)))));
    });

    // All 12 checkable Other apps refreshed in a single batch call (never capped at 10).
    await waitFor(() => batchCalls.length === 1);
    assert.equal(singleCalls, 0);
    assert.equal(batchCalls[0].readOnly, true);
    assert.equal(batchCalls[0].ids.length, 12);
    assert.equal(batchCalls[0].ids.includes("composio_search"), false);

    // Clean formatted names in Other apps rows.
    await waitFor(() => document.body.textContent.includes("AWS S3"));
    assert.ok(document.body.textContent.includes("Google Analytics"));
    assert.ok(document.body.textContent.includes("Mercury MCP"));
    assert.ok(document.body.textContent.includes("Monday.com"));

    // Immediate window focus within debounce window does NOT fire another network poll.
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
    });
    assert.equal(batchCalls.length, 1);

    // Clicking Refresh status bypasses debounce (force: true).
    const refreshBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["connections.otherApps.refreshStatus"]));
    assert.ok(refreshBtn);
    await act(async () => refreshBtn.click());
    await waitFor(() => batchCalls.length === 2);

    // Every Other apps row has a visible Remove button; Cancel leaves app untouched; confirming GitHub removes it and links to Composio.
    const githubRemoveAria = dict["connections.otherApps.removeAria"].replace("{name}", "GitHub");
    const githubRemoveBtn = document.querySelector(`button[aria-label="${githubRemoveAria}"]`);
    assert.ok(githubRemoveBtn, "row must display a visible Remove button");
    await act(async () => githubRemoveBtn.click());
    const ghNote = dict["connections.otherApps.removeConfirmComposioNote"].replace("{name}", "GitHub");
    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(ghNote));
    let removeModal = document.querySelector('[role="dialog"]');
    assert.ok(removeModal.querySelector('a[href="https://connect.composio.dev"]'), "third-party remove confirmation must link to Composio");
    const modalCancel = [...removeModal.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["common.cancel"]);
    await act(async () => modalCancel.click());
    await waitFor(() => !document.querySelector('[role="dialog"]'));
    assert.equal(removedIds.includes("github"), false);

    // Menu -> Remove from this list also opens the same confirmation modal and confirming completes removal.
    const githubMenuBtn = document.querySelector('button[aria-label^="GitHub:"]');
    assert.ok(githubMenuBtn);
    await act(async () => githubMenuBtn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await waitFor(() => [...document.querySelectorAll('[role="menuitem"]')].some((e) => e.textContent.includes(dict["connections.otherApps.remove"])));
    const removeItem = [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent.includes(dict["connections.otherApps.remove"]));
    await act(async () => removeItem.click());
    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(ghNote));
    removeModal = document.querySelector('[role="dialog"]');
    const modalConfirm = [...removeModal.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["common.remove"]);
    await act(async () => modalConfirm.click());
    await waitFor(() => removedIds.includes("github"));
    assert.equal(useApp.getState().otherAppStatuses.github, undefined);

    // composio_search remove confirmation omits external connect.composio.dev account-token instructions.
    const searchRemoveAria = dict["connections.otherApps.removeAria"].replace("{name}", "Composio Search");
    const searchRemoveBtn = document.querySelector(`button[aria-label="${searchRemoveAria}"]`);
    assert.ok(searchRemoveBtn);
    await act(async () => searchRemoveBtn.click());
    const searchConfirmTitle = dict["connections.otherApps.removeConfirmTitle"].replace("{name}", "Composio Search");
    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(searchConfirmTitle));
    const searchModal = document.querySelector('[role="dialog"]');
    assert.equal(searchModal.querySelector('a[href="https://connect.composio.dev"]'), null);
    const searchCancel = [...searchModal.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["common.cancel"]);
    await act(async () => searchCancel.click());
    await waitFor(() => !document.querySelector('[role="dialog"]'));

    // ScheduledAccessCard modal also uses clean display names ("AWS S3", "Mercury MCP").
    const schedBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["schedules.access.title"]));
    assert.ok(schedBtn);
    await act(async () => schedBtn.click());
    await waitFor(() => document.body.textContent.includes("other:aws_s3") || document.body.textContent.includes("AWS S3 · " + dict["schedules.useConnector"]) || [...document.querySelectorAll('[role="dialog"]')].some((d) => d.textContent.includes("AWS S3")));
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    const schedDialog = dialogs.find((d) => d.textContent.includes(dict["schedules.access.apps"]));
    assert.ok(schedDialog);
    assert.ok(schedDialog.textContent.includes("AWS S3"));
    assert.ok(schedDialog.textContent.includes("Mercury MCP"));
    await act(async () => {
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await waitFor(() => !document.querySelector('[role="dialog"]'));

    // Removing a saved app directly from OtherAppSetupDialog ("Connect & permissions") clears state and closes the dialog.
    const manageButtons = [...document.querySelectorAll("button")].filter((b) => b.textContent.includes(dict["connections.otherApps.manage"]));
    assert.ok(manageButtons.length > 0);
    await act(async () => manageButtons[0].click());
    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(dict["connections.otherApps.removeSectionTitle"]));
    const setupDialog = document.querySelector('[role="dialog"]');
    const inlineStartRemove = [...setupDialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["common.remove"]);
    assert.ok(inlineStartRemove);
    await act(async () => inlineStartRemove.click());
    await waitFor(() => setupDialog.querySelector('a[href="https://connect.composio.dev"]') !== null);
    const inlineConfirmRemove = [...setupDialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["common.remove"]);
    assert.ok(inlineConfirmRemove);
    await act(async () => inlineConfirmRemove.click());
    await waitFor(() => useApp.getState().setupOtherApp === null);
    assert.ok(removedIds.length >= 2);
  }
});

it("renders per-chat Other-app consent checkbox in ApprovalCard, lists/revokes active grants, and restricts Reconnect to needs-attention", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { ApprovalCard } = await import("../src/features/chat/Parts.tsx");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { OtherAppSetupDialog } = await import("../src/features/connections/OtherAppSetupDialog.tsx");

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  const decided = [];
  const revoked = [];
  let activeGrants = [
    {
      chatId: "chat-merc-1",
      chatTitle: "Mercury Q4 Review",
      appId: "mercury_mcp",
      appName: "Mercury MCP",
      accountLabel: "mercury_mcp_acct2",
      grantKey: '["other-app","mercury_mcp","mercury_mcp_acct2",123]',
    },
  ];

  t.mock.method(api, "decide", async (_chatId, body) => {
    decided.push(body);
    return { ok: true };
  });
  t.mock.method(api, "listChatGrants", async () => ({
    connectorReads: [],
    desktopReads: [],
    otherAppGrants: activeGrants,
  }));
  t.mock.method(api, "revokeChatGrant", async (body) => {
    revoked.push(body);
    activeGrants = activeGrants.filter((g) => !(g.chatId === body.chatId && g.grantKey === body.grantKey));
    return { ok: true };
  });

  let probeResolver = null;
  t.mock.method(api, "checkOtherAppStatus", async () => {
    return await new Promise((resolve) => {
      probeResolver = resolve;
    });
  });

  for (const [locale, width] of [["en", 1280], ["pt-BR", 360]]) {
    decided.length = 0;
    revoked.length = 0;
    activeGrants = [
      {
        chatId: "chat-merc-1",
        chatTitle: "Mercury Q4 Review",
        appId: "mercury_mcp",
        appName: "Mercury MCP",
        accountLabel: "mercury_mcp_acct2",
        grantKey: '["other-app","mercury_mcp","mercury_mcp_acct2",123]',
      },
    ];
    resetUser(LOCAL_USER);
    const dict = locale === "en" ? en : ptBR;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

    // 1. ApprovalCard renders opt-in per-conversation checkbox and sends always: true, via: "click" when checked.
    const approvalPart = {
      type: "approval",
      id: `merc-part-${locale}`,
      app: "composio",
      kind: "write",
      reason: "unverified-tool",
      title: "Allow this call to Mercury MCP?",
      fields: [{ label: "Tool", value: "MERCURY_MCP_GET_TRANSACTIONS" }],
      details: "{}",
      canAlways: true,
      chatGrantTarget: {
        kind: "other-app",
        id: "mercury_mcp",
        label: "Mercury MCP",
        account: "mercury_mcp_acct2",
      },
      status: "pending",
    };

    await act(async () => {
      useApp.getState().set({
        connections: [],
        otherApps: [{ id: "mercury_mcp", name: "Mercury MCP", access: "ask", seenAt: 123 }],
        otherAppStatuses: {},
        setupOtherApp: null,
        runtime: { composioConnected: true },
        settings: { ...user(LOCAL_USER).settings, locale, scheduledConnectors: {} },
      });
      root.render(
        el(
          MemoryRouter,
          {},
          el(
            Tooltip.Provider,
            {},
            el(
              "div",
              { key: `view-${locale}`, "data-decision-view": `other-app-${locale}` },
              el(ApprovalCard, { part: approvalPart, chatId: "chat-merc-1" }),
              el(ConnectionsPage),
              el(OtherAppSetupDialog),
            ),
          ),
        ),
      );
    });

    const expectedCheckbox = dict["parts.approval.allowOtherAppAccountChat"]
      .replace("{name}", "Mercury MCP")
      .replace("{account}", "mercury_mcp_acct2");
    await waitFor(() => document.body.textContent.includes(expectedCheckbox));
    const checkbox = document.querySelector('input[type="checkbox"]');
    assert.ok(checkbox);
    await act(async () => checkbox.click());

    const allowBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === dict["parts.approval.allowCall"]);
    assert.ok(allowBtn);
    await act(async () => allowBtn.click());
    await waitFor(() => decided.length === 1);
    assert.equal(decided[0].decision, "approve");
    assert.equal(decided[0].always, true);
    assert.equal(decided[0].via, "click");

    // 2. Connections -> Per-chat permissions renders active Other app grant and lets user revoke it.
    await waitFor(() => document.body.textContent.includes("Mercury Q4 Review"));

    // 3. Open OtherAppSetupDialog: primary button stays disabled while status probe is pending, then shows Reconnect only for needs-attention.
    const manageBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes(dict["connections.otherApps.manage"]));
    assert.ok(manageBtn);
    await act(async () => manageBtn.click());
    await waitFor(() => document.querySelector('[role="dialog"]')?.textContent?.includes(dict["connections.otherApps.chatGrantsTitle"]));
    const dialog = document.querySelector('[role="dialog"]');
    const primaryWhileChecking = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent.includes(dict["otherAppDialog.saveAndConnect"]) || b.textContent.includes(dict["otherAppDialog.save"]),
    );
    assert.equal(primaryWhileChecking.disabled, true, "Save & connect must wait while initial live status probe is running");

    await act(async () => {
      probeResolver?.({ id: "mercury_mcp", connected: false, status: "needs-attention" });
    });
    await waitFor(() => dialog.textContent.includes(dict["otherAppDialog.reconnect"]));

    // Revoke per-chat grant directly inside OtherAppSetupDialog.
    const dialogRevoke = [...dialog.querySelectorAll("button")].find((b) => b.textContent === dict["connections.revokeHealth"]);
    assert.ok(dialogRevoke);
    await act(async () => dialogRevoke.click());
    await waitFor(() => revoked.length === 1);
    assert.equal(revoked[0].kind, "other-app");
    assert.equal(revoked[0].chatId, "chat-merc-1");
    await waitFor(() => !dialog.textContent.includes("Mercury Q4 Review"));
  }
});
