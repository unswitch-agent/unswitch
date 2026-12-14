import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { registerSignInFlow } from "../server/engine/signin.ts";
import { providerRoutes } from "../server/routes/providers.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { reviewFor } from "../server/connectors/composio/index.ts";

it("shows the subscription notice and edits standing permissions for the selected account in both locales", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of ["window", "document", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { Tooltip } = await import("radix-ui");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { SignInFlow } = await import("../src/features/models/SignInFlow.tsx");
  const { ProviderSetup } = await import("../src/features/models/ProviderSetup.tsx");
  const { ConnectionsPage } = await import("../src/features/connections/ConnectionsPage.tsx");
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => { await act(async () => root.unmount()); window.close(); });
  let openedTab;
  t.mock.method(window, "open", (...args) => { openedTab = args; return null; });
  const signin = async (id, path = "", body) => {
    const reply = await providerRoutes.request("/providers/" + id + "/signin" + path, {
      method: "POST", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    assert.equal(reply.status, 200);
    return reply.json();
  };
  t.mock.method(api, "signInStart", id => signin(id));
  t.mock.method(api, "signInAnswer", (id, promptId, value) => signin(id, "/answer", { promptId, value }));
  const render = component => root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, component)));
  const state = user(LOCAL_USER);
  const outlook = state.connections.find(c => c.app === "outlook");
  Object.assign(outlook, { state: "ready", access: "ask", accounts: ["Work", "Home"].map(label =>
    ({ id: label, composioId: label, status: "active", connectedAt: 21, label })) });
  const apiGrant = (grant, allow) => connectionRoutes.request("/connections/outlook", { method: "PATCH",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ standingDecision: { ...grant, allow } }) });
  t.mock.method(api, "setStanding", async (_app, grant, allow) => {
    const response = await apiGrant(grant, allow);
    assert.equal(response.status, 200);
    useApp.getState().set({ connections: [await response.json()] });
  });
  t.mock.method(api, "setSensitiveChanges", async (_app, accountId, connectedAt, effects, allow) => {
    const result = await connectionRoutes.request("/connections/outlook/sensitive-changes", { method: "PATCH",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ accountId, connectedAt, effects, allow }) });
    assert.equal(result.status, 200);
    useApp.getState().set({ connections: [await result.json()] });
  });
  const providers = ["anthropic", "claude-code"].map(id => ({ id, product: "Claude", title: "Claude", status: "needs-setup",
    installed: false, routes: [], models: [], tagline: "" }));
  const writeAction = account => reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_UPDATE_EMAIL", account, arguments: { message_id: "m1", is_read: true } }] }).outcome;
  const sendAction = account => reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_SEND_EMAIL", account, arguments: {} }] }).outcome;
  for (const [locale, width] of [["en", 1280], ["en", 375], ["pt-BR", 1280], ["pt-BR", 375]]) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    outlook.standing = [];
    await act(async () => {
      useApp.getState().set({ providers, settings: { ...state.settings, locale }, connections: [structuredClone(outlook)] });
      render(el(ProviderSetup, { providerId: "claude-code", onDone: () => {} }));
    });
    const notice = locale === "en" ? "Where Claude Code runs" : "Onde o Claude Code é executado";
    assert.ok(document.body.textContent.includes(notice));
    assert.ok(document.body.textContent.includes(locale === "en" ? "Linux VM" : "máquina virtual Linux"));
    await act(async () => document.querySelector('[role="radio"][value="key"]').click());
    assert.equal(document.body.textContent.includes(notice), false);
    await act(async () => render(el(ConnectionsPage)));
    const details = locale === "en" ? "Outlook details" : "Detalhes de Outlook";
    await act(async () => document.querySelector(`[aria-label="${details}"]`).click());
    const switchFor = name => [...document.querySelectorAll('[role="dialog"] [role="switch"]')]
      .find(e => e.getAttribute("aria-label")?.startsWith(name) && /Other changes|Outras alterações/.test(e.getAttribute("aria-label")));
    const work = switchFor("Work"), home = switchFor("Home");
    assert.ok(work && home);
    await act(async () => work.click());
    assert.equal(writeAction("Work"), "allow");
    assert.equal(writeAction("Home"), "ask");
    assert.equal(sendAction("Work"), "ask", "sending always asks even when write has a standing grant");
    await act(async () => work.click());
    assert.equal(writeAction("Work"), "ask");

    const draft = account => reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_UPDATE_EMAIL", account,
      arguments: { message_id: "draft", subject: "Meeting" } }] }).outcome;
    const draftSwitch = () => [...document.querySelectorAll('[role="dialog"] [role="switch"]')].find(e =>
      /^Work.*(?:mail drafts|rascunhos)/u.test(e.getAttribute("aria-label")));
    assert.equal(draftSwitch().getAttribute("aria-checked"), "false");
    await act(async () => draftSwitch().click());
    assert.equal(draft("Work"), "allow");
    assert.equal(draft("Home"), "ask");
    assert.equal(writeAction("Work"), "ask");
    assert.equal(sendAction("Work"), "ask");
    assert.equal(draftSwitch().getAttribute("aria-checked"), "true");
    const bulkButton = regex => [...document.querySelectorAll('[role="dialog"] button')].find(b => regex.test(b.textContent));
    await act(async () => bulkButton(/Allow all listed|Permitir todas as alterações listadas/).click());
    assert.deepEqual(outlook.standing.map(g => g.sensitive.effect).sort(), ["deleteMail", "draft"]);
    // Recipient-scoped sendMail requires an explicit email target (never granted by "Allow all listed").
    const sendSwitch = () => [...document.querySelectorAll('[role="dialog"] [role="switch"]')].find(e =>
      /^Work.*(?:Send emails|Enviar e-mails)/u.test(e.getAttribute("aria-label")));
    assert.equal(sendSwitch().disabled, true);
    const targetInput = document.querySelector('[role="dialog"] input[maxlength="2048"]');
    assert.ok(targetInput);
    const targetSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      targetSetter.call(targetInput, "Mat@Example.test");
      targetInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    assert.equal(sendSwitch().disabled, false);
    await act(async () => sendSwitch().click());
    assert.ok(outlook.standing.some(g => g.sensitive?.effect === "sendMail" && g.sensitive.target === "mat@example.test"));
    assert.equal(reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_SEND_EMAIL", account: "Work",
      arguments: { to: "mat@example.test", subject: "Briefing", body: "Ready" } }] }).outcome, "allow");
    assert.equal(reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_SEND_EMAIL", account: "Work",
      arguments: { to: "other@example.test", subject: "Briefing", body: "Ready" } }] }).outcome, "ask");
    await act(async () => {
      targetSetter.call(targetInput, "");
      targetInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => bulkButton(/Ask for all listed|Perguntar para todas as alterações listadas/).click());
    assert.deepEqual(outlook.standing, []);
    assert.equal(draft("Work"), "ask");
    assert.equal(draftSwitch().getAttribute("aria-checked"), "false");

    const login = "fixture-" + locale + width;
    const expected = "disposable-fixture-code", url = "https://claude.com/cai/oauth/authorize";
    const delivered = [];
    registerSignInFlow(login, { start: async (update, _signal, ask) => {
      update({ status: "waiting", url });
      delivered.push(await ask({ id: "", kind: "secret", message: "Code" }));
    } });
    await act(async () => render(el(SignInFlow, { id: login, label: "Start login", viaApp: true })));
    await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent.includes("Start login")).click());
    assert.deepEqual(openedTab, [url, "_blank", "noopener,noreferrer"]);
    const input = document.querySelector('input[type="password"]');
    assert.ok(input?.closest("label").textContent.includes(locale === "en" ? "Claude’s sign-in page" : "login do Claude"));
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(input, expected);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => document.querySelector('button[type="submit"]').click());
    assert.deepEqual(delivered, [expected]);
    assert.equal(input.value, "");
    assert.ok(!JSON.stringify(useApp.getState().signIns[login]).includes(expected));

  }
});
