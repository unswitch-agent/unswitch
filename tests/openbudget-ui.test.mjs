import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { OPENBUDGET_MANIFEST } from "../plugins/openbudget/manifest.ts";
import { translate } from "../src/locales/index.ts";

const disconnected = { connected: false, signIn: "idle", readPolicy: "each", investmentReadPolicy: "each" };

async function setupUI(t) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://fixture.example.test/skills", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLInputElement", "HTMLFormElement",
    "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame",
    "cancelAnimationFrame", "localStorage",
  ]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  await import("../src/app/plugins.ts");

  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  return { window, root, useApp, MemoryRouter, Tooltip };
}

test("OpenBudget Needs setup dialog exposes the registered sign-in and read controls", async (t) => {
  const { root, useApp, MemoryRouter, Tooltip } = await setupUI(t);
  const { SkillDetails } = await import("../src/features/skills/SkillDetails.tsx");
  const plugin = { ...OPENBUDGET_MANIFEST, kind: "plugin", source: "built-in", state: "ready", needsSetup: true };
  const tr = (key) => translate("en", key);
  useApp.setState({ settings: { ...useApp.getState().settings, locale: "en" }, plugins: [plugin] });
  t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(init.method, "GET");
    if (path === "/api/plugins/openbudget") return Response.json(plugin);
    assert.equal(path, "/api/plugins/openbudget/status");
    return Response.json(disconnected);
  });
  await act(async () => {
    const details = el(SkillDetails, { plugin, connections: [], onClose() {} });
    root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, details)));
  });
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog?.textContent.includes(tr("skills.needsSetup")));
  assert.equal(dialog.textContent.includes(tr("skills.details.noConnections")), false);
  const manage = dialog.querySelector('a[href="https://www.openbudget.sh/accounts"]');
  assert.equal(manage?.textContent.trim(), tr("openbudget.manage"));
  const signIn = [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === tr("openbudget.signIn"));
  assert.equal(signIn?.disabled, false);
  const groups = [...dialog.querySelectorAll('[role="radiogroup"]')];
  assert.deepEqual(groups.map((g) => g.getAttribute("aria-label")), [tr("openbudget.bankReads"), tr("openbudget.investmentReads")]);
  for (const group of groups) {
    const choices = [...group.querySelectorAll('[role="radio"]')];
    assert.deepEqual(choices.map((x) => x.textContent.trim()), [tr("connections.readPolicy.each"), tr("connections.readPolicy.always")]);
    assert.equal(choices[0].getAttribute("aria-checked"), "true");
    assert.ok(choices.every((x) => x.disabled));
  }
});

test("a newer plugin in an older tab offers to reload instead of silently dropping its settings", async (t) => {
  const { root, useApp, MemoryRouter, Tooltip } = await setupUI(t);
  const { SkillDetails } = await import("../src/features/skills/SkillDetails.tsx");
  // Only the refreshed server knows about this plugin. Its client is absent from this tab's registry.
  const plugin = { ...OPENBUDGET_MANIFEST, id: "fixture-new-plugin", kind: "plugin", state: "ready", needsSetup: true };
  t.mock.method(globalThis, "fetch", async (path) => {
    assert.equal(path, "/api/plugins/" + plugin.id);
    return Response.json(plugin);
  });
  for (const locale of ["en", "pt-BR", "bg"]) {
    const tr = (key) => translate(locale, key);
    await act(async () => {
      useApp.setState({ settings: { ...useApp.getState().settings, locale }, plugins: [plugin] });
      const details = el(SkillDetails, { plugin, connections: [], onClose() {} });
      root.render(el(MemoryRouter, { key: locale }, el(Tooltip.Provider, {}, details)));
    });
    const dialog = document.querySelector('[role="dialog"]');
    assert.equal(dialog.querySelector('[role="alert"]')?.textContent, tr("skills.details.missingPanel"));
    assert.ok([...dialog.querySelectorAll("button")].some(b => b.textContent.trim() === tr("common.reload") && !b.disabled));
    assert.equal(dialog.textContent.includes(tr("skills.details.noConnections")), false);
  }
});

test("OpenBudget plugin setup, browser sign-in, read policy, voice and disconnect across locales", async (t) => {
  const { window, root, useApp, MemoryRouter, Tooltip } = await setupUI(t);
  const { PluginSettingsSlot } = await import("../src/lib/pluginUi.tsx");
  const { approvalServiceName, approvalWords } = await import("../src/features/chat/approvalCopy.ts");
  const { approvalPrompt, spokenDecision } = await import("../src/features/voice/voiceApproval.ts");
  const login = "https://api.openbudget.sh/oauth/authorize?state=fixture";
  let status, authorizeUrl, pending;
  let failLoad = false, failStart = false, blockPopup = false;
  const changes = [];
  const opened = [];
  const tab = { location: { href: "https://previous.example.test/" }, close() { this.closed = true; } };
  t.mock.method(window, "open", (...args) => {
    opened.push(args);
    return blockPopup ? null : tab;
  });
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const action = init.method + " " + path;
    switch (action) {
      case "GET /api/plugins/openbudget/status":
        if (failLoad) return Response.json({}, { status: 503 });
        break;
      case "POST /api/plugins/openbudget/oauth/start":
        if (failStart) return Response.json({}, { status: 503 });
        status = { ...disconnected, signIn: "waiting" };
        if (pending) await pending.promise;
        return Response.json({ authorizeUrl });
      case "DELETE /api/plugins/openbudget/oauth/pending":
      case "DELETE /api/plugins/openbudget/connection":
        changes.push(action);
        status = disconnected;
        break;
      case "PATCH /api/plugins/openbudget/permissions":
        changes.push(JSON.parse(init.body));
        if (changes.at(-1).readVersion !== status.readVersion) return Response.json({}, { status: 409 });
        status = { ...status, ...JSON.parse(init.body) };
        break;
      default:
        throw new Error("Unexpected API path");
    }
    return Response.json(status);
  });

  for (const [locale, width, height] of [["en", 1280, 800], ["pt-BR", 360, 640], ["bg", 320, 350]]) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
    const tr = (key, vars) => translate(locale, key, vars);
    const render = (state) => act(async () => {
      useApp.setState({ settings: { ...useApp.getState().settings, locale }, plugins: [{ id: "openbudget", state }] });
      root.render(el(MemoryRouter, { key: locale }, el(Tooltip.Provider, {}, el(PluginSettingsSlot, { pluginId: "openbudget" }))));
    });
    const click = (key) => act(async () => {
      const button = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === tr(key));
      assert.ok(button, "Missing " + tr(key));
      button.click();
    });
    const focus = () => act(async () => { window.dispatchEvent(new window.Event("focus")); });
    const radio = (group, value) => document.querySelector(`[role=radiogroup][aria-label="${tr(group)}"] [role=radio][value="${value}"]`);
    const accounts = (value) => radio("openbudget.bankReads", value);
    const investments = (value) => radio("openbudget.investmentReads", value);
    status = disconnected;
    failLoad = true;
    await render("available");
    assert.ok(document.body.textContent.includes(tr("connections.checkError")));
    failLoad = false;
    await click("skills.details.retry");
    assert.ok(document.body.textContent.includes(tr("openbudget.addFirst")));
    assert.equal(accounts("allow").disabled, true);
    assert.equal(investments("allow").disabled, true);
    await render("ready");
    assert.ok(document.body.textContent.includes(tr("openbudget.trial")));
    assert.ok(document.body.textContent.includes(tr("openbudget.limits")));
    assert.ok(document.body.textContent.includes(tr("openbudget.investor")));
    assert.match(tr("openbudget.investor"), /Investor/);
    assert.ok(document.body.textContent.includes(tr("openbudget.scheduleHint")));
    assert.ok(document.querySelector('a[href="https://www.openbudget.sh/accounts"]'));
    assert.ok(document.querySelector('a[href="https://www.openbudget.sh/pricing"]'));
    assert.equal(document.querySelector("input"), null, "no API key, URL, or banking credentials in Unswitch");

    opened.length = 0;
    failStart = true;
    await click("openbudget.signIn");
    assert.ok(document.body.textContent.includes(tr("connections.signInIncomplete")));
    assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
    assert.deepEqual(opened, []);
    failStart = false;
    for (authorizeUrl of [undefined, "", "https://unrelated.example.test/authorize"]) {
      await click("openbudget.signIn");
      assert.deepEqual(opened, [], "failed or missing destinations must not open a blank tab");
      assert.ok(document.body.textContent.includes(tr("connectDialog.badUrl")));
      assert.equal(changes.at(-1), "DELETE /api/plugins/openbudget/oauth/pending");
    }

    authorizeUrl = login;
    blockPopup = true;
    await click("openbudget.signIn");
    assert.deepEqual(opened, [[login, "_blank", "noopener,noreferrer"]]);
    assert.equal(document.querySelector('a[href="' + login + '"]').rel, "noopener noreferrer");
    assert.equal(useApp.getState().voiceSuspendedByPlugin, true);
    await click("common.cancel");
    assert.equal(changes.at(-1), "DELETE /api/plugins/openbudget/oauth/pending");
    assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
    blockPopup = false;
    await click("openbudget.signIn");
    assert.equal(opened.length, 2);
    assert.deepEqual(opened.at(-1), [login, "_blank", "noopener,noreferrer"]);
    status = { ...disconnected, signIn: "failed" };
    await focus();
    assert.ok(document.body.textContent.includes(tr("connections.signInIncomplete")));
    await click("openbudget.signIn");
    status = { ...disconnected, connected: true, readVersion: "budget_v1" };
    await focus();
    assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
    assert.ok(document.body.textContent.includes(tr("openbudget.connected")));
    assert.equal(document.querySelector('a[href="' + login + '"]'), null);
    assert.equal(accounts("each").getAttribute("aria-checked"), "true");
    assert.equal(investments("each").getAttribute("aria-checked"), "true");
    status = { ...status, readVersion: "budget_v2" };
    await act(async () => investments("allow").click());
    assert.deepEqual(changes.at(-1), { investmentReadPolicy: "allow", readVersion: "budget_v1" });
    assert.equal(investments("each").getAttribute("aria-checked"), "true");
    assert.ok(document.body.textContent.includes(tr("common.actionFailed")));
    await act(async () => accounts("allow").click());
    assert.equal(accounts("allow").getAttribute("aria-checked"), "true");
    assert.equal(investments("each").getAttribute("aria-checked"), "true");
    await act(async () => investments("allow").click());
    assert.equal(investments("allow").getAttribute("aria-checked"), "true");
    await act(async () => accounts("each").click());
    assert.equal(investments("allow").getAttribute("aria-checked"), "true");
    await act(async () => investments("each").click());
    assert.deepEqual(changes.slice(-4), [
      { readPolicy: "allow", readVersion: "budget_v2" }, { investmentReadPolicy: "allow", readVersion: "budget_v2" },
      { readPolicy: "each", readVersion: "budget_v2" }, { investmentReadPolicy: "each", readVersion: "budget_v2" },
    ]);

    const part = { app: "openbudget", kind: "read", readDuration: "once", account: "Fixture account", status: "pending" };
    assert.equal(approvalServiceName(part, undefined, tr), "OpenBudget");
    assert.equal(approvalWords(part, "OpenBudget", tr).always, "");
    const voice = approvalPrompt(part, tr, locale);
    assert.doesNotMatch(voice.speech, /Fixture/);
    assert.equal(spokenDecision(tr("common.yes"), voice), "approve");
    assert.equal(spokenDecision(tr("common.no"), voice), "deny");

    await click("connections.disconnect");
    assert.equal(changes.at(-1), "DELETE /api/plugins/openbudget/connection");
    assert.equal(accounts("allow").disabled, true);
    assert.equal(investments("allow").disabled, true);

    pending = Promise.withResolvers();
    const previousCount = opened.length;
    await click("openbudget.signIn");
    assert.equal(opened.length, previousCount, "a pending request must not open a tab");
    assert.equal(useApp.getState().voiceSuspendedByPlugin, true);
    await act(async () => root.render(null));
    await act(async () => pending.resolve());
    pending = undefined;
    assert.equal(opened.length, previousCount, "closed settings must not open a stale sign-in page");
    assert.equal(tab.closed, undefined);
    assert.equal(tab.location.href, "https://previous.example.test/");
    assert.equal(useApp.getState().voiceSuspendedByPlugin, false);
  }
});
