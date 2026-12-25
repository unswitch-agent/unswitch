// Desktop (1280px) & narrow mobile (375px), en & pt-BR UI regression tests for:
// - Standardized Sensitive data check in Connections (listed apps), Built-in Web tools, and Chat model permissions
// - Inline Obsidian Vault permission selector in Settings -> Notes (NotesPreference)
// - Disclosure-trust approval cards in both Text chat (Parts.tsx) and Voice mode (VoiceCards.tsx)

import assert from "node:assert/strict";
import { translate } from "../src/locales/index.ts";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { DISCLOSURE_TRUST_OWNERS } from "../shared/consent-registry.ts";
import { withWebPolicyOwner } from "./helpers/web-policy-owner.ts";
import { connectionRoutes as connectionHandlers } from "../server/routes/connections.ts";
import { reviewFor } from "../server/connectors/composio/index.ts";
import { upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement",
    "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

const connectionRoutes = withWebPolicyOwner(connectionHandlers);

it("renders and toggles Sensitive data check in Connections, Web, Notes, Text chat and Voice cards across desktop/mobile and en/pt-BR", async (t) => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { ModelContextPermissions } = await import("../src/features/connections/ModelContextPermissions.tsx");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { WebPermissionSettings } = await import("../src/features/connections/WebPermissionSettings.tsx");
  const { NotesPreference } = await import("../src/features/notes/NotesPreference.tsx");
  const { ApprovalCard } = await import("../src/features/chat/Parts.tsx");
  const { VoiceApprovalCard } = await import("../src/features/voice/VoiceCards.tsx");
  const { approvalPrompt } = await import("../src/features/voice/voiceApproval.ts");

  const broker = startTestBroker({ dataDir: process.env.UNSWITCH_DATA_DIR });
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    broker.close();
    window.close();
  });

  const render = (component) => root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, component)));

  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const gmail = state.connections.find((c) => c.app === "gmail");
  Object.assign(gmail, {
    state: "ready",
    access: "write",
    live: true,
    webProtectionInstalled: true,
    accounts: [{ id: "work", composioId: "ca_work", label: "work@example.test", status: "active", connectedAt: 100 }],
  });

  let interruptReset = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (typeof url === "string" && url.split("?")[0] === "/api/connections/model-context") {
      if (init?.method === "DELETE" && interruptReset) {
        interruptReset = false;
        return Response.json({ error: "Interrupted reset" }, { status: 503 });
      }
      return connectionRoutes.request(url.slice(4), init);
    }
    return Response.json({}, { status: 404 });
  });
  t.mock.method(api, "setDisclosurePolicy", async (app, disclosurePolicy) => {
    const res = await connectionRoutes.request(`/connections/${app}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ disclosurePolicy }),
    });
    assert.equal(res.status, 200);
    const updated = await res.json();
    useApp.getState().set({ connections: state.connections.map((c) => (c.app === app ? updated : c)) });
    return updated;
  });

  t.mock.method(api, "disconnect", async (app) => {
    const res = await connectionRoutes.request(`/connections/${app}/disconnect`, { method: "POST" });
    assert.equal(res.status, 200, `expected POST /connections/${app}/disconnect to return 200`);
    return await res.json();
  });

  t.mock.method(api, "uninstallConnector", async (app) => {
    const res = await connectionRoutes.request(`/connections/${app}/installation`, { method: "DELETE" });
    assert.equal(res.status, 200, `expected DELETE /connections/${app}/installation to return 200`);
    return await res.json();
  });

  t.mock.method(api, "setWebDisclosurePolicy", async (id, disclosurePolicy) => {
    const res = await connectionRoutes.request(`/connections/built-in/${id}/permissions`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ disclosurePolicy }),
    });
    assert.equal(res.status, 200);
    const nextSettings = await res.json();
    useApp.getState().set({ settings: structuredClone(nextSettings) });
    return nextSettings;
  });

  const vaultGrant = { id: "fld_obs_ui", name: "ObsidianVault", path: "/tmp/ObsidianVault", mode: "write", writePolicy: "ask", addedAt: 1 };
  state.folders = [vaultGrant];
  state.settings.notes = { provider: "obsidian", path: vaultGrant.path };
  t.mock.method(api, "getNotes", async () => ({
    config: state.settings.notes,
    workspace: { provider: "obsidian", rootPath: vaultGrant.path, tree: [] },
  }));
  const folderPatches = [];
  t.mock.method(api, "patchFolder", async (id, patch) => {
    folderPatches.push({ id, patch });
    Object.assign(vaultGrant, patch);
    useApp.getState().set({ folders: [structuredClone(vaultGrant)] });
    return [structuredClone(vaultGrant)];
  });

  const sentDecisions = [];
  t.mock.method(api, "decide", async (chatId, body) => {
    sentDecisions.push({ chatId, body });
    return { ok: true };
  });

  const gmailSearchPayload = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "work@example.test", arguments: { query: "secret project" } }] };

  for (const [locale, width] of [["en", 1280], ["en", 375], ["pt-BR", 1280], ["pt-BR", 375]]) {
    const dict = locale === "pt-BR" ? ptBR : en;
    const tFn = (key, vars) => translate(locale, key, vars);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

    // 1. ConnectionsPage -> Gmail details -> Sensitive data check toggles and updates backend reviewFor() immediately!
    state.settings.locale = locale;
    gmail.disclosurePolicy = undefined;
    await act(async () => {
      useApp.getState().set({
        settings: { ...state.settings, locale },
        connections: [structuredClone(gmail)],
        folders: [structuredClone(vaultGrant)],
      });
      render(el(ConnectionsPage));
    });

    const detailsAria = tFn("connections.detailsAria", { name: "Gmail" });
    await act(async () => document.querySelector(`[aria-label="${detailsAria}"]`).click());
    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog, "expected Gmail details modal");
    assert.ok(dialog.textContent.includes(dict["disclosure.sensitiveCheck"]));

    // Before trusting: Gmail search with private context asks.
    assert.equal(reviewFor(LOCAL_USER, gmailSearchPayload, { privateSources: ["notes"] }).outcome, "ask");

    // Click "Always trust" radio in Sensitive data check group.
    const trustRadio = dialog.querySelector(`[role="radiogroup"][aria-label="${dict["disclosure.sensitiveCheck"]}: Gmail"] [role="radio"][value="trust"]`);
    assert.ok(trustRadio, "expected Sensitive data check Always trust option");
    await act(async () => trustRadio.click());
    assert.equal(gmail.disclosurePolicy, "trust");
    assert.equal(reviewFor(LOCAL_USER, gmailSearchPayload, { privateSources: ["notes"] }).outcome, "allow");

    // Toggle back to "Ask first" -> immediately revokes!
    const askRadio = dialog.querySelector(`[role="radiogroup"][aria-label="${dict["disclosure.sensitiveCheck"]}: Gmail"] [role="radio"][value="ask"]`);
    await act(async () => askRadio.click());
    assert.equal(gmail.disclosurePolicy, undefined);
    assert.equal(reviewFor(LOCAL_USER, gmailSearchPayload, { privateSources: ["notes"] }).outcome, "ask");

    // 1b. Disconnect button in ConnectionDetails succeeds (never 409), shows Composio note, updates store immediately, and uninstalls cleanly!
    const discTrigger = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["connections.disconnect"]);
    assert.ok(discTrigger, "expected Disconnect button in Gmail details");
    await act(async () => discTrigger.click());
    assert.ok(
      dialog.textContent.includes(dict["connections.disconnectConfirmBodyComposio"]),
      "expected Composio-specific disconnect explanation in confirmation card",
    );
    const discConfirm = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["connections.disconnect"]);
    assert.ok(discConfirm, "expected confirm Disconnect button");
    await act(async () => discConfirm.click());
    assert.equal(gmail.state, "needs-setup");
    assert.equal(gmail.disconnected, true);
    assert.equal(useApp.getState().connections.find((c) => c.app === "gmail")?.state, "needs-setup");
    assert.ok(
      useApp.getState().toasts.some((toast) => toast.text === tFn("connections.disconnectedToast", { name: "Gmail" })),
      "expected disconnected success toast",
    );
    assert.ok(
      !dialog.textContent.includes(dict["connections.disconnectConfirmTitle"].replace("{name}", "Gmail")),
      "disconnect confirm card should close after disconnecting",
    );

    // Uninstall connector button removes web protection and closes modal.
    const uninstallBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["connections.uninstall"]);
    assert.ok(uninstallBtn, "expected Uninstall connector button");
    await act(async () => uninstallBtn.click());
    const confirmUninstallBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["connections.confirmUninstall"]);
    assert.ok(confirmUninstallBtn, "expected Confirm uninstall button");
    await act(async () => confirmUninstallBtn.click());
    assert.equal(gmail.uninstalled, true);
    assert.equal(gmail.webProtectionInstalled, false);
    assert.equal(document.querySelector('[role="dialog"]'), null, "modal should close after uninstall");

    // Restore Gmail ready state for the next locale/viewport iteration.
    gmail.uninstalled = false;
    gmail.disconnected = undefined;
    gmail.webProtectionInstalled = true;
    gmail.live = true;
    gmail.state = "ready";
    gmail.access = "write";
    gmail.account = "work@example.test";
    gmail.accounts = [{ id: "work", composioId: "ca_work", label: "work@example.test", status: "active", connectedAt: 100 }];

    // 1c. Direct connector (iCloud Mail) Disconnect UI shows standard Direct copy, wipes broker account, and updates store!
    await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-mail", email: "me@icloud.com", password: "app-pw" });
    const icloud = state.connections.find((c) => c.app === "icloud-mail");
    assert.equal(icloud.state, "ready");
    await act(async () => {
      useApp.getState().set({ connections: [structuredClone(gmail), structuredClone(icloud)] });
      render(el(ConnectionsPage));
    });
    const icloudAria = tFn("connections.detailsAria", { name: "iCloud Mail" });
    await act(async () => document.querySelector(`[aria-label="${icloudAria}"]`).click());
    const icloudDialog = document.querySelector('[role="dialog"]');
    assert.ok(icloudDialog, "expected iCloud Mail details modal");
    const icloudDiscBtn = [...icloudDialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["connections.disconnect"]);
    assert.ok(icloudDiscBtn);
    await act(async () => icloudDiscBtn.click());
    assert.ok(icloudDialog.textContent.includes(dict["connections.disconnectConfirmBody"]));
    assert.ok(!icloudDialog.textContent.includes(dict["connections.disconnectConfirmBodyComposio"]));
    const icloudConfirm = [...icloudDialog.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["connections.disconnect"]);
    await act(async () => icloudConfirm.click());
    assert.equal(icloud.state, "needs-setup");
    assert.equal(useApp.getState().connections.find((c) => c.app === "icloud-mail")?.state, "needs-setup");
    assert.equal((await broker.client.call("direct.listAccounts", { app: "icloud-mail" })).length, 0);

    // 2. WebPermissionSettings renders Sensitive data check for both web_search and web_fetch and persists changes!
    await act(async () => render(el(ModelContextPermissions)));
    const allowMemory = () => document.querySelector('[role="radio"][value="allow"]');
    const resetButton = () => [...document.querySelectorAll("button")].find(b => b.textContent === translate(locale, "disclosure.resetAll"));
    await act(async () => allowMemory().click());
    assert.equal(state.settings.modelDisclosure.memory, "allow");
    interruptReset = true;
    await act(async () => resetButton().click());
    assert.equal(allowMemory().getAttribute("aria-checked"), "true");
    assert.equal(state.settings.modelDisclosure.memory, "allow");
    assert.equal(resetButton().disabled, false);
    await act(async () => resetButton().click());
    assert.equal(state.settings.modelDisclosure, undefined);
    assert.equal(allowMemory().getAttribute("aria-checked"), "false");

    for (const builtInId of ["web_search", "web_fetch"]) {
      await act(async () => render(el(WebPermissionSettings, { id: builtInId })));
      assert.ok(document.body.textContent.includes(dict["disclosure.sensitiveCheck"]));
      const webTrust = document.querySelector('[role="radio"][value="trust"]');
      assert.ok(webTrust);
      await act(async () => webTrust.click());
      assert.equal(state.settings.webDisclosure?.[builtInId], "trust");
      const webAsk = document.querySelector('[role="radio"][value="ask"]');
      await act(async () => webAsk.click());
      assert.equal(state.settings.webDisclosure?.[builtInId], undefined);
    }

    // 3. NotesPreference displays the Obsidian Vault permission selector inline and persists "never"!
    vaultGrant.writePolicy = "ask";
    await act(async () => {
      useApp.getState().set({ folders: [structuredClone(vaultGrant)], settings: { ...state.settings, locale } });
      render(el(NotesPreference));
    });
    assert.ok(document.body.textContent.includes(dict["notes.pref.vaultAccessLabel"]));
    const select = document.querySelector("select");
    assert.ok(select, "expected inline Obsidian vault permission select");
    assert.equal(select.value, "ask");
    const prevPatches = folderPatches.length;
    await act(async () => {
      select.value = "never";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.equal(folderPatches.length, prevPatches + 1);
    assert.deepEqual(folderPatches.at(-1), { id: vaultGrant.id, patch: { mode: "write", writePolicy: "never" } });

    // 4. ApprovalCard (Text chat) AND VoiceApprovalCard (Voice mode) render disclosureTrustTarget cleanly!
    const disclosurePart = {
      type: "approval",
      id: `part-${locale}-${width}`,
      app: "gmail",
      kind: "read",
      reason: "read-disclosure",
      title: "Allow this lookup to send these details to Gmail?",
      account: "work@example.test",
      fields: [{ label: "Action", value: "Fetch emails" }],
      details: '{"query":"secret project"}',
      canAlways: true,
      disclosureTrustTarget: { kind: "connection", app: "gmail", label: "Gmail" },
      status: "pending",
    };
    const expectedTrustLabel = tFn("disclosure.trustServiceAlways", { name: "Gmail" });

    // Text chat ApprovalCard: check box -> Approve sends always: true, via: "click"!
    await act(async () => render(el("div", { key: `text-${locale}-${width}`, "data-decision-view": `text-${locale}-${width}` }, el(ApprovalCard, { part: disclosurePart, chatId: "chat-ui-1" }))));
    assert.ok(document.body.textContent.includes(expectedTrustLabel), "text approval card must show localized trust label");
    const checkbox = document.querySelector('input[type="checkbox"]');
    assert.ok(checkbox, "expected checkbox for disclosureTrustTarget");
    await act(async () => checkbox.click());
    const approveBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === dict["parts.approval.allowLookup"]);
    assert.ok(approveBtn);
    await act(async () => approveBtn.click());
    assert.deepEqual(sentDecisions.at(-1), {
      chatId: "chat-ui-1",
      body: { partId: disclosurePart.id, decision: "approve", via: "click", always: true },
    });

    // VoiceApprovalCard: spoken prompt stays brief Yes/No (or Sim/Não), checkbox lets on-screen click opt in!
    const voiceDecisions = [];
    const prompt = approvalPrompt(disclosurePart, tFn);
    assert.equal(prompt.approve, dict["common.yes"]);
    assert.equal(prompt.deny, dict["common.no"]);
    await act(async () => render(el("div", { key: `voice-${locale}-${width}`, "data-decision-view": `voice-${locale}-${width}` }, el(VoiceApprovalCard, {
      approval: { ...disclosurePart, id: `vpart-${locale}-${width}` },
      prompt,
      busy: false,
      status: "Listening",
      onDecide: (choice, remember) => voiceDecisions.push({ choice, remember }),
    }))));
    assert.ok(document.body.textContent.includes(expectedTrustLabel), "voice approval card must show localized trust label");
    const vCheck = document.querySelector('input[type="checkbox"]');
    assert.ok(vCheck);
    await act(async () => vCheck.click());
    const vYes = [...document.querySelectorAll("button")].find((b) => b.textContent === prompt.approve);
    assert.ok(vYes);
    await act(async () => vYes.click());
    assert.deepEqual(voiceDecisions, [{ choice: "approve", remember: true }]);

    // Mandatory model reviews also give immediate access to the real permission controls.
    const required = { ...disclosurePart, id: "required", app: "model-provider", kind: "send", reason: undefined,
      canAlways: false, disclosureTrustTarget: undefined };
    for (const view of [el(ApprovalCard, { part: required, chatId: "model-settings" }),
      el(VoiceApprovalCard, { approval: required, prompt: approvalPrompt(required, tFn), onDecide: assert.fail })]) {
      await act(async () => render(view));
      const manage = [...document.querySelectorAll("button")].find(b => b.textContent === dict["disclosure.manageModelPermissions"]);
      assert.ok(manage);
      await act(async () => manage.click());
      assert.equal(manage.getAttribute("aria-expanded"), "true");
      const controls = document.getElementById(manage.getAttribute("aria-controls"));
      assert.ok(controls.querySelector('[role="radio"][value="trust"]'));
      assert.equal(sentDecisions.at(-1).body.partId, disclosurePart.id, "opening settings must not approve the pending transfer");
      await act(async () => manage.click());
    }
  }
});

it("can revoke Composio Search trust, turn it off and keep that restriction when adding its name again", async t => {
  const window = setupDom();
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const persist = async (id, access, disclosurePolicy) => {
    const response = await connectionRoutes.request("/other-apps/" + id, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ access, disclosurePolicy }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  t.mock.method(api, "setOtherApp", persist);
  const decision = () => reviewFor(LOCAL_USER, { tools: [{ tool_slug: "COMPOSIO_SEARCH_WEB", arguments: { query: "public parks" } }] }, { privateSources: ["notes"] }).outcome;
  for (const [locale, width] of [["en", 1280], ["pt-BR", 360]]) {
    const dict = locale === "en" ? en : ptBR;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    const otherApps = await persist("composio_search", "ask", "trust");
    await act(async () => {
      useApp.getState().set({ connections: [], settings: { ...state.settings, locale }, otherApps, runtime: { composioConnected: false } });
      root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el(ConnectionsPage))));
    });
    assert.equal(decision(), "allow");
    const choose = async hint => {
      const trigger = document.querySelector('button[aria-label^="Composio Search"]');
      assert.ok(trigger);
      await act(async () => trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const item = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes(hint));
      assert.ok(item, hint);
      await act(async () => item.click());
    };
    await choose(dict["disclosure.sensitive.askHint"]);
    assert.equal(decision(), "ask");
    await choose(dict["connections.otherApps.offHint"]);
    assert.equal(decision(), "refuse");
    const input = document.querySelector('input[placeholder="' + dict["connections.otherApps.addPlaceholder"] + '"]');
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setValue.call(input, "composio_search");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => input.form.querySelector('button[type="submit"]').click());
    assert.equal(decision(), "refuse");
    assert.equal(state.otherApps.length, 1);
  }
});

it("keeps Podcast ElevenLabs out of Connections and manages Sensitive data check + Revoke inside Podcast settings across desktop/mobile and en/pt-BR", async (t) => {
  const window = setupDom();
  const { Hono } = await import("hono");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { registerBuiltInPlugins } = await import("../plugins/index.ts");
  const { listExtensions, mountPluginRoutes, setExtensionEnabledAsync } = await import("../server/core/plugins.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const { PluginSettingsSlot } = await import("../src/lib/pluginUi.tsx");
  await import("../plugins/podcast/client.tsx");

  const broker = startTestBroker({ dataDir: process.env.UNSWITCH_DATA_DIR });
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    broker.close();
    window.close();
  });

  resetUser(LOCAL_USER);
  registerBuiltInPlugins();
  await broker.vault.writeSecret("elevenlabs", "sk_test_podcast_ui_123456");
  const podcastApp = new Hono();
  mountPluginRoutes(podcastApp);
  const state = user(LOCAL_USER);

  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (typeof url === "string" && url.startsWith("/api/plugins/podcast/")) {
      return podcastApp.request(url, init);
    }
    if (typeof url === "string" && url.split("?")[0] === "/api/connections/model-context") {
      return connectionRoutes.request(url.slice(4), init);
    }
    return Response.json({}, { status: 404 });
  });

  const renderAndSettle = async (component, patch) => {
    await act(async () => {
      if (patch) useApp.getState().set(patch);
      root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, component)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  };

  for (const [locale, width] of [["en", 1280], ["en", 375], ["pt-BR", 1280], ["pt-BR", 375]]) {
    const dict = locale === "pt-BR" ? ptBR : en;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

    // 1. ConnectionsPage must never render a floating Podcast · ElevenLabs card even when trust is set.
    state.settings.locale = locale;
    await setExtensionEnabledAsync(LOCAL_USER, "podcast", true);
    state.pluginSettings.podcast = { quality: "hyper", disclosurePolicy: "trust" };
    await renderAndSettle(el(ConnectionsPage), {
      connections: [],
      otherApps: [],
      plugins: listExtensions(LOCAL_USER),
      settings: { ...state.settings, locale },
      runtime: { composioConnected: false },
    });
    assert.equal(document.body.textContent.includes("ElevenLabs"), false, "ConnectionsPage must not show floating ElevenLabs settings");

    // 2. Podcast plugin settings slot renders Sensitive data check and toggles trust <-> ask.
    state.pluginSettings.podcast = { quality: "hyper" };
    await renderAndSettle(el(PluginSettingsSlot, { pluginId: "podcast" }), {
      plugins: listExtensions(LOCAL_USER),
      settings: { ...state.settings, locale },
    });
    assert.ok(document.body.textContent.includes(dict["disclosure.sensitiveCheck"]));

    const trustRadio = document.querySelector(`[role="radiogroup"][aria-label="ElevenLabs · ${dict["disclosure.sensitiveCheck"]}"] [role="radio"][value="trust"]`);
    assert.ok(trustRadio, "expected Always trust radio in Podcast plugin settings");
    assert.equal(trustRadio.closest("[data-consent-control]")?.dataset.consentControl, DISCLOSURE_TRUST_OWNERS.plugin.settingsUiControlId);
    await act(async () => trustRadio.click());
    assert.equal(state.pluginSettings.podcast?.disclosurePolicy, "trust");

    const askRadio = document.querySelector(`[role="radiogroup"][aria-label="ElevenLabs · ${dict["disclosure.sensitiveCheck"]}"] [role="radio"][value="ask"]`);
    assert.ok(askRadio, "expected Ask first radio in Podcast plugin settings");
    await act(async () => askRadio.click());
    assert.equal(state.pluginSettings.podcast?.disclosurePolicy, undefined);

    // 3. Re-enable trust, disable Podcast plugin, and verify Revoke button calls DELETE /voice/disclosure cleanly.
    await act(async () => trustRadio.click());
    assert.equal(state.pluginSettings.podcast?.disclosurePolicy, "trust");
    await setExtensionEnabledAsync(LOCAL_USER, "podcast", false);
    await act(async () => {
      useApp.getState().set({ plugins: listExtensions(LOCAL_USER) });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const revokeBtn = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === dict["sensitive.revoke"]);
    assert.ok(revokeBtn, "expected Revoke button in disabled Podcast plugin settings when trust is saved");
    await act(async () => revokeBtn.click());
    assert.equal(state.pluginSettings.podcast?.disclosurePolicy, undefined);
  }
});

it("renders Voice ElevenLabs Sensitive data check, MCP/Podcast partial cards, and concise copy across desktop/mobile and en/pt-BR", async (t) => {
  const window = setupDom();
  const { Hono } = await import("hono");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { VoiceSection } = await import("../src/features/settings/sections/VoiceSection.tsx");
  const { ApprovalCard } = await import("../src/features/chat/Parts.tsx");
  const { VoiceApprovalCard } = await import("../src/features/voice/VoiceCards.tsx");
  const { approvalPrompt, approvalSpec } = await import("../src/features/voice/voiceApproval.ts");
  const { voiceRoutes } = await import("../server/voice/index.ts");
  const { clearElevenLabsCache } = await import("../server/voice/elevenlabs.ts");

  clearElevenLabsCache();
  const broker = startTestBroker({
    dataDir: process.env.UNSWITCH_DATA_DIR,
    providerFetch: async (input) => {
      if (String(input).includes("/v1/voices")) {
        return Response.json({ voices: [{ voice_id: "cjVigY5qzO86Huf0OWal", name: "Eric", category: "premade" }] });
      }
      return new Response(null, { status: 404 });
    },
  });
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    clearElevenLabsCache();
    broker.close();
    window.close();
  });

  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  await broker.vault.writeSecret("elevenlabs", "sk_test_voice_ui_123456");

  const voiceApp = new Hono();
  voiceApp.route("/", voiceRoutes);

  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (typeof url === "string" && url.startsWith("/api/voice/")) {
      return voiceApp.request(url.slice("/api/voice".length), init);
    }
    return Response.json({}, { status: 404 });
  });

  const sentDecisions = [];
  t.mock.method(api, "decide", async (chatId, body) => {
    sentDecisions.push({ chatId, body });
    return { ok: true };
  });

  const renderAndSettle = async (component, patch) => {
    await act(async () => {
      if (patch) useApp.getState().set(patch);
      root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, component)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  };

  for (const [locale, width] of [["en", 1280], ["en", 375], ["pt-BR", 1280], ["pt-BR", 375]]) {
    const dict = locale === "pt-BR" ? ptBR : en;
    const tFn = (key, vars) => translate(locale, key, vars);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });

    // 1. Copy stays short, scannable (<140 chars), and contains no stale claim that secrets still prompt under trust.
    for (const key of ["disclosure.sensitive.trustHint", "disclosure.sensitiveCheckHint", "disclosure.sensitiveModelDesc"]) {
      const value = tFn(key, { brand: "Unswitch" });
      assert.ok(value.length <= 140, `${locale} ${key} too long (${value.length}): ${value}`);
      assert.doesNotMatch(value, /secrets still|tokens still|credenciais continuam/i);
    }

    // 2. VoiceSection renders ElevenLabs Sensitive data check, toggles trust, and still lets user revoke after switching back to Kokoro.
    state.settings.locale = locale;
    state.settings.voice = { ttsProvider: "elevenlabs", elevenLabsVoiceId: "cjVigY5qzO86Huf0OWal" };
    await renderAndSettle(el(VoiceSection), { settings: structuredClone(state.settings) });

    const groupSel = `[role="radiogroup"][aria-label="ElevenLabs · ${dict["disclosure.sensitiveCheck"]}"]`;
    const trustBtn = document.querySelector(`${groupSel} [role="radio"][value="trust"]`);
    assert.ok(trustBtn, `${locale} ${width}: expected Always trust radio in VoiceSection`);
    await act(async () => trustBtn.click());
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    assert.equal(state.settings.voice?.disclosurePolicy, "trust");

    // Switch provider back to Kokoro while disclosurePolicy === "trust" -> standalone revocation card stays visible!
    const providerGroup = document.querySelector(`[role="radiogroup"][aria-label="${dict["settings.nav.voice"]}"]`);
    assert.ok(providerGroup);
    const kokoroBtn = providerGroup.querySelector('[role="radio"][aria-checked="false"]');
    assert.ok(kokoroBtn, `${locale} ${width}: expected Kokoro radio button in VoiceSection`);
    await act(async () => kokoroBtn.click());
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    const askAfterSwitch = document.querySelector(`${groupSel} [role="radio"][value="ask"]`);
    assert.ok(askAfterSwitch, `${locale} ${width}: expected standalone ElevenLabs revocation control when switched to Kokoro`);
    await act(async () => askAfterSwitch.click());
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    assert.equal(state.settings.voice?.disclosurePolicy, undefined);

    // 3. ApprovalCard & VoiceApprovalCard render Always trust checkbox for Custom MCP and long partial: true Podcast scripts.
    const cardsToCheck = [
      {
        part: {
          type: "approval",
          id: `mcp-${locale}-${width}`,
          app: "mcp",
          kind: "send",
          reason: "unverified-tool",
          title: "Allow this call to Internal Docs?",
          fields: [{ label: "Destination", value: "https://mcp.example.test/mcp" }],
          details: '{"query":"hello"}',
          canAlways: true,
          disclosureTrustTarget: { kind: "mcp", serverId: "srv-1", label: "Internal Docs" },
          status: "pending",
        },
        trustName: "Internal Docs",
      },
      {
        part: {
          type: "approval",
          id: `pod-partial-${locale}-${width}`,
          app: "podcast",
          kind: "share",
          partial: true,
          title: "Send this podcast script to ElevenLabs?",
          fields: [{ label: "Destination", value: "ElevenLabs (api.elevenlabs.io)" }],
          details: "Alex: " + "Long script segment. ".repeat(1200),
          canAlways: true,
          disclosureTrustTarget: { kind: "plugin", pluginId: "podcast", label: "ElevenLabs" },
          status: "pending",
        },
        trustName: "ElevenLabs",
      },
    ];

    for (const { part, trustName } of cardsToCheck) {
      const expectedTrust = tFn("disclosure.trustServiceAlways", { name: trustName });
      await renderAndSettle(el("div", { key: `text-${part.id}`, "data-decision-view": `text-${part.id}` }, el(ApprovalCard, { part, chatId: "ui-chat-2" })));
      assert.ok(document.body.textContent.includes(expectedTrust), `missing "${expectedTrust}" on text ApprovalCard`);
      const textBox = document.querySelector('input[type="checkbox"]');
      assert.ok(textBox);
      await act(async () => textBox.click());
      const approveLabel = dict[approvalSpec(part).chatYesKey];
      const approveBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === approveLabel);
      assert.ok(approveBtn, `expected approve button "${approveLabel}" on text ApprovalCard`);
      await act(async () => approveBtn.click());
      assert.deepEqual(sentDecisions.at(-1), {
        chatId: "ui-chat-2",
        body: { partId: part.id, decision: "approve", via: "click", always: true },
      });

      const voiceDecisions = [];
      const prompt = approvalPrompt(part, tFn);
      assert.equal(prompt.approve, dict["common.yes"]);
      assert.equal(prompt.deny, dict["common.no"]);
      await renderAndSettle(el("div", { key: `voice-${part.id}`, "data-decision-view": `voice-${part.id}` }, el(VoiceApprovalCard, {
        approval: part,
        prompt,
        busy: false,
        status: "Listening",
        onDecide: (choice, remember) => voiceDecisions.push({ choice, remember }),
      })));
      assert.ok(document.body.textContent.includes(expectedTrust), `missing "${expectedTrust}" on VoiceApprovalCard`);
      const vBox = document.querySelector('input[type="checkbox"]');
      assert.ok(vBox);
      await act(async () => vBox.click());
      const yesBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === prompt.approve);
      assert.ok(yesBtn);
      await act(async () => yesBtn.click());
      assert.deepEqual(voiceDecisions, [{ choice: "approve", remember: true }]);
    }
  }
});
