// What a paired phone shows for the steps that only work on the computer running Unswitch.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { defaultTelebeeInboundSettings, defaultTelebeeOutboundSettings } from "../shared/telebee.ts";
import { loadCatalog, translate } from "../src/locales/index.ts";
import { app, open, until, wait, window } from "./helpers/app-ui.mjs";

const brand = "Unswitch";
const phone = "https://my-mac.tail1234.ts.net:8443/";
const computer = "http://localhost/";
const text = () => document.body.textContent;
const button = label => [...document.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent).trim() === label);
const settle = (ms = 30) => act(async () => wait(ms));

/** Opens the page at another address, as a paired phone does. */
async function visit(t, url, { locale = "en", width = 375, height = 420 } = {}) {
  const { JSDOM } = await import("jsdom");
  const { window: other } = new JSDOM("", { url });
  t.mock.getter(window, "innerWidth", () => width);
  t.mock.getter(window, "innerHeight", () => height);
  // The address of a jsdom window can't change its host, so the page sees another window's address.
  const seen = new Proxy(window, { get: (target, key) => {
    if (key === "location") return other.location;
    const value = Reflect.get(target, key, target);
    return typeof value === "function" && !/^[A-Z]/.test(String(key)) ? value.bind(target) : value;
  } });
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: seen });
  t.after(() => { Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: window }); other.close(); });
  await loadCatalog(locale);
  return (key, values) => {
    const words = translate(locale, key, { brand, ...values });
    assert.ok(words, "no text for " + key);
    return words;
  };
}

async function show(t, node, locale) {
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const previous = app.getState();
  app.setState({ settings: { ...previous.settings, locale }, toasts: [],
    plugins: ["oura", "openbudget", "telebee", "fastforward"].map(id => ({ id, name: id, state: "ready" })) });
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => { await act(async () => root.unmount()); app.setState(previous, true); });
  await act(async () => root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, node))));
  await settle();
}

function serve(t, routes) {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const path = String(url).replace(/^\/api\/(plugins\/)?/, "");
    asked.push([init.method ?? "GET", path, init.body && JSON.parse(init.body)]);
    const answer = routes[path];
    return answer ? Response.json(await (typeof answer === "function" ? answer(asked.at(-1)[2]) : answer)) : Response.json({ error: "Not part of this test" }, { status: 404 });
  });
  return asked;
}

const oura = { connected: false, authMode: "none", hasClientCredentials: true, clientId: "oura_client_id_123456", hasRefreshToken: false, signIn: "idle",
  redirectUri: "http://localhost:8787/oauth/oura/callback", developerPortalUrl: "https://developer.ouraring.com/applications", readPolicy: "chat", scheduledReadPolicy: "inherit" };
const openbudget = { connected: false, signIn: "idle", readPolicy: "each", investmentReadPolicy: "each", disclosurePolicy: "ask" };
const telebee = { connected: false, signIn: "idle", readPolicy: "chat", disclosurePolicy: "ask", inbound: defaultTelebeeInboundSettings(),
  outbound: defaultTelebeeOutboundSettings(), availableCalendars: [], availableNotePaths: [], notesProvider: "builtin" };

async function plugin(t, id, status, locale) {
  await import("../src/app/plugins.ts");
  const { PluginSettingsSlot } = await import("../src/lib/pluginUi.tsx");
  const asked = serve(t, { [id + "/status"]: status });
  await show(t, el(PluginSettingsSlot, { pluginId: id }), locale);
  await until(() => document.querySelector("#root button, #root a"), id + " settings are open");
  return asked;
}

for (const locale of ["en", "pt-BR", "bg"]) {
  test(`a phone says where to sign in to Oura, OpenBudget and Telebee (${locale})`, async t => {
    const tr = await visit(t, phone, { locale });
    for (const [id, name, status, buttons] of [
      ["oura", "Oura", oura, ["oura.signInWithSaved", "oura.saveAndSignIn"]],
      ["openbudget", "OpenBudget", openbudget, ["openbudget.signIn"]],
      ["telebee", "Telebee", telebee, ["telebee.signIn"]],
    ]) await t.test(id, async t => {
      await plugin(t, id, status, locale);
      assert.ok(text().includes(tr("connections.signInOnComputer", { name })), text());
      for (const key of buttons) assert.ok(!button(tr(key)), key);
      if (id === "telebee") assert.ok(button(tr("telebee.useApiKey")), "an API key works from anywhere");
    });
  });
}

test("a phone shows a connected account, and where to renew its sign-in", async t => {
  const tr = await visit(t, phone);
  await t.test("OpenBudget", async t => {
    await plugin(t, "openbudget", { ...openbudget, connected: true, readVersion: "1" }, "en");
    assert.ok(text().includes(tr("openbudget.againOnComputer")));
    assert.ok(!button(tr("models.signInAgain")));
    assert.ok(button(tr("connections.disconnect")));
  });
  await t.test("Telebee with an API key", async t => {
    await plugin(t, "telebee", { ...telebee, connected: true, authMode: "api-key", keyPrefix: "telebee_sk_fix", readVersion: "1" }, "en");
    assert.ok(text().includes(tr("telebee.oauthOnComputer")));
    assert.ok(!button(tr("telebee.switchOAuth")));
  });
});

test("the computer keeps its sign-in buttons", async t => {
  const tr = await visit(t, computer, { width: 1280, height: 800 });
  for (const [id, status, key] of [["openbudget", openbudget, "openbudget.signIn"], ["telebee", telebee, "telebee.signIn"]]) await t.test(id, async t => {
    await plugin(t, id, status, "en");
    assert.ok(button(tr(key)));
    assert.ok(!text().includes(tr("connections.signInOnComputer", { name: id === "telebee" ? "Telebee" : "OpenBudget" })));
  });
});

test("a phone that lost its sign-in is told how to pair again, and the computer how to open Unswitch", async t => {
  await t.test("phone", async t => {
    const tr = await visit(t, phone);
    await open(t, { status: "locked" });
    assert.ok(text().includes(tr("splash.pairTitle")) && text().includes(tr("splash.pairBody")));
    assert.ok(!text().includes(tr("splash.lockedMacText")) && !text().includes(tr("splash.lockedCliText")));
    assert.ok(!button(tr("splash.pairThisBrowser")));
    assert.ok(button(tr("common.tryAgain")));
  });
  await t.test("computer", async t => {
    const tr = await visit(t, computer);
    await open(t, { status: "locked" });
    assert.ok(text().includes(tr("splash.lockedTitle")) && text().includes(tr("splash.lockedMacText")));
    assert.ok(!text().includes(tr("splash.pairTitle")));
    assert.ok(button(tr("splash.pairThisBrowser")));
  });
});

test("Voice Mode asks about Live Desktop only on the computer", async t => {
  const { useLiveDesktop } = await import("../src/features/voice/useLiveDesktop.ts");
  const Voice = () => { useLiveDesktop("c1", {}); return null; };
  for (const [name, url, expected] of [["phone", phone, 0], ["computer", computer, 1]]) await t.test(name, async t => {
    await visit(t, url);
    const asked = serve(t, {});
    await show(t, el(Voice), "en");
    assert.equal(asked.filter(([, path]) => /live/.test(path) && /status/.test(path)).length, expected, JSON.stringify(asked));
  });
});

test("the note about confirming on the computer waits, then leaves with the request", async t => {
  const { ConfirmOnComputer } = await import("../src/features/folders/ConfirmOnComputer.tsx");
  const { useState } = await import("react");
  const tr = await visit(t, phone);
  let setWaiting;
  const Demo = () => { const [waiting, set] = useState(true); setWaiting = set; return el(ConfirmOnComputer, { waiting }); };
  const note = () => document.querySelector('[role="status"]')?.textContent;
  await show(t, el(Demo), "en");
  assert.equal(note(), undefined, "a request that needs no answer shows nothing");
  await until(() => note(), "the note appears");
  assert.equal(note(), tr("folders.checkingAccess"));
  await act(async () => setWaiting(false));
  assert.equal(note(), undefined);
});

function computerUse(settings = {}, native = {}) {
  return {
    enabled: true, platform: "darwin", defaultBlockedBundleIds: [], inferring: false, inferStage: null, inferScreenCount: 0, reviewPending: false,
    settings: { computerUseEnabled: false, desktopNeedsReauthorization: false, promptPrepEnabled: false, ghostTextEnabled: false, paused: false, computerUseAccess: "full-control",
      allowPhysicalInput: true, computerUseModel: null, computerUseThinkingEffort: "low", hotkey: "right-option", focusOnHotkey: true, recorderScreens: 12, shareTypedContext: false,
      inferenceModel: null, onDeviceCompletions: false, dictionaryCompletions: false, liveStreamingEnabled: false, localLLMEnabled: false, localLLMURL: "http://127.0.0.1:11434/v1/completions",
      localLLMModel: "", extraBlockedBundleIds: [], ...settings },
    agentDesktop: { available: true, installed: true, status: "ready", path: "/opt/homebrew/bin/agent-desktop", detail: "" },
    native: { supported: true, running: true, accessibility: false, screenRecording: false, inputMonitoring: false, secureInput: false, onDeviceModelAvailable: false, frontmostApp: "",
      frontmostBundleId: "", bufferedScreens: 0, bufferedEvents: 0, responsibleAppName: brand, responsibleAppPath: "/Applications/Unswitch.app", eventTapActive: false,
      eventTapMode: "inactive", adHocSigned: true, macOSMajorVersion: 27, ...native },
  };
}

for (const [name, url] of [["phone", phone], ["computer", computer]]) {
  test(`turning on Computer Use from a ${name} ${name === "phone" ? "leaves the Mac's settings closed" : "opens the Mac's settings"}`, async t => {
    const tr = await visit(t, url);
    const { FastForwardSettingsPanel } = await import("../plugins/fastforward/SettingsPanel.tsx");
    await import("../plugins/fastforward/client-state.tsx");
    let status = computerUse();
    const confirmed = Promise.withResolvers();
    const asked = serve(t, {
      "fastforward/status": () => status,
      "fastforward/settings": async patch => { await confirmed.promise; return status = computerUse(patch); },
      "fastforward/open-permission": { ok: true, granted: false, prompted: [], openedPane: null },
    });
    await show(t, el(FastForwardSettingsPanel), "en");
    const setting = document.querySelector('button[role="switch"][aria-label="Computer Use"]');
    await act(async () => setting.click());
    assert.ok(text().includes(tr("fastforward.confirmingHost")), "the person is told where to confirm");
    await act(async () => confirmed.resolve());
    await settle();
    assert.equal(asked.some(([, path]) => path === "fastforward/open-permission"), name === "computer");
    assert.equal(text().includes(tr("fastforward.finishOnComputer")), name === "phone");
    const steps = [...document.querySelectorAll("li button")].map(node => node.textContent.trim());
    assert.equal(steps.length > 0, name === "computer", steps.join(", "));
  });
}
