import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { registerSignInFlow } from "../server/engine/signin.ts";
import { providerRoutes } from "../server/routes/providers.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { translate } from "../src/locales/index.ts";
import { reviewDirectAction } from "../server/connectors/direct/store.ts";
import { reviewFor } from "../server/connectors/composio/index.ts";

it("shows the subscription notice and edits standing permissions for the selected account in both locales", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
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
  const patch = async (app, body, path = "") => {
    const response = await connectionRoutes.request("/connections/" + app + path, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  t.mock.method(api, "setStanding", (app, grant, allow) => patch(app, { standingDecision: { ...grant, allow } }));
  t.mock.method(api, "setAccess", (app, access) => patch(app, { access }));
  t.mock.method(api, "setSensitiveChanges", (app, accountId, connectedAt, effects, allow) =>
    patch(app, { accountId, connectedAt, effects, allow }, "/sensitive-changes"));
  const enter = async (input, value) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const providers = ["anthropic", "claude-code"].map(id => ({ id, product: "Claude", title: "Claude", status: "needs-setup",
    installed: false, routes: [], models: [], tagline: "" }));
  const writeAction = account => reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_UPDATE_EMAIL", account, arguments: { message_id: "m1", is_read: true } }] }).outcome;
  const sendAction = account => reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_SEND_EMAIL", account, arguments: {} }] }).outcome;
  for (const [locale, width] of [["en", 1280], ["en", 375], ["pt-BR", 1280], ["pt-BR", 375]]) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: width < 400 ? 360 : 800 });
    outlook.standing = [];
    outlook.access = "ask";
    const tr = key => translate(locale, key);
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
    const dialog = document.querySelector('[role="dialog"]');
    const workDetails = dialog.querySelector("details");
    assert.equal(workDetails.open, false);
    assert.ok(workDetails.querySelector("summary").textContent.includes(tr("connections.noExceptions")));
    await act(async () => workDetails.querySelector("summary").click());
    const workButton = key => [...workDetails.querySelectorAll("button")].find(b => b.textContent.trim() === tr(key));
    const switchFor = name => [...document.querySelectorAll('[role="dialog"] [role="switch"]')]
      .find(e => e.getAttribute("aria-label")?.startsWith(name) && e.getAttribute("aria-label").includes(tr("connections.review.write.title")));
    const work = switchFor("Work"), home = switchFor("Home");
    assert.ok(work && home);
    assert.equal(work.getAttribute("aria-checked"), "false");
    await act(async () => work.click());
    assert.equal(work.getAttribute("aria-checked"), "true");
    assert.equal(home.getAttribute("aria-checked"), "false");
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
    assert.equal(work.getAttribute("aria-checked"), "false");
    assert.match(workDetails.querySelector("summary").textContent, /mail drafts|rascunhos/u);
    await act(async () => workButton("sensitive.allExceptSending").click());
    assert.deepEqual(outlook.standing.map(g => g.sensitive.effect).sort(), ["deleteMail", "draft"]);
    // There is no account-wide send switch. Adding a recipient leaves the other settings in place.
    assert.equal([...workDetails.querySelectorAll('[role="switch"]')].some(e =>
      /Send emails|Enviar e-mails/u.test(e.getAttribute("aria-label"))), false);
    await act(async () => workButton("sensitive.addRecipient").click());
    const targetInput = workDetails.querySelector('input[inputmode="email"]');
    assert.ok(targetInput);
    assert.equal(workButton("sensitive.allow").disabled, true);
    await enter(targetInput, "invalid");
    assert.equal(workButton("sensitive.allow").disabled, true);
    await enter(targetInput, "Mat@Example.test");
    assert.equal(draftSwitch().getAttribute("aria-checked"), "true");
    await act(async () => workButton("sensitive.allow").click());
    assert.equal(workDetails.querySelector("input"), null);
    assert.ok(workDetails.textContent.includes("mat@example.test"));
    assert.ok(outlook.standing.some(g => g.sensitive?.effect === "sendMail" && g.sensitive.target === "mat@example.test"));
    assert.equal(reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_SEND_EMAIL", account: "Work",
      arguments: { to: "mat@example.test", subject: "Briefing", body: "Ready" } }] }).outcome, "allow");
    assert.equal(reviewFor(LOCAL_USER, { tools: [{ tool_slug: "OUTLOOK_SEND_EMAIL", account: "Work",
      arguments: { to: "other@example.test", subject: "Briefing", body: "Ready" } }] }).outcome, "ask");
    await act(async () => workButton("sensitive.reset").click());
    assert.deepEqual(outlook.standing, []);
    assert.equal(draft("Work"), "ask");
    assert.equal(draftSwitch().getAttribute("aria-checked"), "false");

    // The switch also reads as "allow" for routine edits. Widening to write keeps only sensitive exceptions.
    await act(async () => work.click());
    await act(async () => draftSwitch().click());
    await act(async () => dialog.querySelector('[role="radio"][value="write"]').click());
    assert.equal(switchFor("Work"), undefined);
    assert.equal(writeAction("Home"), "allow");
    assert.equal(draft("Work"), "allow");
    assert.equal(draft("Home"), "ask");
    assert.deepEqual(outlook.standing.map(g => g.sensitive.effect), ["draft"]);
    await act(async () => dialog.querySelector('[role="radio"][value="read"]').click());
    assert.deepEqual(outlook.standing, []);
    assert.equal(dialog.querySelector("details"), null);
    // Showing an account on the Calendar or Inbox page is a choice of its own.
    assert.equal([...dialog.querySelectorAll('[role="switch"]')].filter(e => !e.closest('[data-consent-control="connections.details.pages"]')).length, 0);
    assert.ok(dialog.querySelector('[data-consent-control="connections.details.accountReads"]'));
    assert.ok(dialog.querySelector('[data-consent-control="connections.details.disclosure"]'));
    assert.equal(writeAction("Work"), "refuse");

    const login = "fixture-" + locale + width;
    const expected = "disposable-fixture-code", url = "https://claude.ai/oauth/authorize?z-" + "A".repeat(43);
    const delivered = [];
    registerSignInFlow(login, { start: async (update, _signal, ask) => {
      update({ status: "waiting", url });
      delivered.push(await ask({ id: "", kind: "secret", message: "Code" }));
    } });
    await act(async () => render(el(SignInFlow, { id: login, label: "Start login", viaApp: true })));
    await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent.includes("Start login")).click());
    assert.deepEqual(openedTab, [url, "_blank", "noopener,noreferrer"]);
    assert.equal(document.querySelector("a[target='_blank']")?.href, url, "a blocked popup leaves a usable link");
    const input = document.querySelector('input[type="password"]');
    assert.ok(input?.closest("label").textContent.includes(locale === "en" ? "Claude’s sign-in page" : "login do Claude"));
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(input, expected);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const publish = (status, extra = {}) => useApp.setState(s => ({
      signIns: { ...s.signIns, [login]: { providerId: login, status, ...extra } },
    }));
    const delayed = t.mock.method(api, "signInAnswer", async (id, promptId, value) => {
      const snapshot = await signin(id, "/answer", { promptId, value });
      publish("finishing");
      return snapshot;
    });
    await act(async () => document.querySelector('button[type="submit"]').click());
    delayed.mock.restore();
    assert.deepEqual(delivered, [expected]);
    assert.ok(document.body.textContent.includes(tr("models.finishingUp")));
    assert.equal(document.querySelector("a, input"), null);
    assert.ok(!JSON.stringify(useApp.getState().signIns[login]).includes(expected));
    await act(async () => publish("error", { error: "Sign-in did not finish. Try again from Connections." }));
    assert.ok(document.body.textContent.includes(tr("models.claudeSignInRetry")));
    assert.ok(!document.body.textContent.includes("Try again from Connections."));
    await act(async () => publish("starting"));
    assert.ok(document.body.textContent.includes(tr("models.gettingSignInPage")));
    assert.ok(!document.body.textContent.includes(tr("models.signInViaAppHint")));
  }

  // Reproduce the direct mail settings with an account-wide draft exception and disclosure trust.
  const mail = state.connections.find(c => c.app === "imap-mail");
  const accountId = "mail_fixture";
  const enrollment = { accountId, connectedAt: 33 };
  const draftGrant = { ...enrollment, kind: "write", sensitive: { effect: "folderDraft", target: null } };
  Object.assign(mail, { state: "ready", live: true, access: "ask", readPolicy: "chat", disclosurePolicy: "trust",
    accounts: [{ id: accountId, label: "work@example.test", status: "active", connectedAt: 33 }], standing: [draftGrant] });
  const review = (kind, scope) => reviewDirectAction(LOCAL_USER, mail.app, kind, () => ({ fields: [] }),
    { accountId, sensitive: scope && [scope] }).outcome;
  const setMail = async () => act(async () => useApp.getState().set({ connections: [structuredClone(mail)] }));
  await act(async () => {
    useApp.getState().set({ settings: { ...state.settings, locale: "en" }, connections: [structuredClone(mail)] });
    render(el(ConnectionsPage));
  });
  await act(async () => document.querySelector('[aria-label="IMAP / SMTP details"]').click());
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog.querySelector("summary").textContent.includes("Allowed without asking · Save drafts"));
  assert.ok(dialog.querySelector('[value="chat"][aria-checked="true"]'));
  assert.ok(dialog.querySelector('[value="trust"][aria-checked="true"]'));
  assert.ok(dialog.querySelector('[value="ask"][aria-checked="true"]'));
  await act(async () => dialog.querySelector("summary").click());
  const toggle = text => [...dialog.querySelectorAll('[role="switch"]')].find(el => el.getAttribute("aria-label").includes(text));
  const button = text => [...dialog.querySelectorAll("button")].find(el => el.textContent.trim() === text);
  assert.equal(toggle("Mark messages").getAttribute("aria-checked"), "false");
  assert.equal(toggle("Save drafts").getAttribute("aria-checked"), "true");
  assert.equal(review("write"), "ask");
  assert.equal(review("write", { effect: "folderDraft", target: "Drafts" }), "allow");
  assert.equal(review("send", { effect: "sendMail", target: "reader@example.test" }), "ask");
  await act(async () => toggle("Save drafts").click());
  assert.equal(review("write", { effect: "folderDraft", target: "Drafts" }), "ask");
  await act(async () => dialog.querySelector('[aria-label^="Add folder · Save drafts"]').click());
  const folder = dialog.querySelector('input[maxlength="2048"]');
  await enter(folder, "   ");
  assert.equal(button("Allow without asking").disabled, true);
  await enter(folder, "Drafts");
  await act(async () => button("Allow without asking").click());
  assert.equal(review("write", { effect: "folderDraft", target: "Drafts" }), "allow");
  assert.equal(review("write", { effect: "folderDraft", target: "Other" }), "ask");
  assert.equal(review("share", { effect: "moveMail", target: "Drafts" }), "ask");
  assert.equal(toggle("Save drafts").getAttribute("aria-checked"), "false");
  assert.ok(dialog.textContent.includes("Ask except for the destinations below"));
  await act(async () => toggle("Mark messages").click());
  assert.equal(review("write"), "allow");
  assert.equal(review("write", { effect: "folderDraft", target: "Other" }), "ask");

  // Retained permissions stay revocable without presenting dormant rules as active.
  mail.state = "disabled";
  await setMail();
  assert.equal(dialog.querySelector("details"), null);
  assert.equal(dialog.querySelectorAll('[aria-label^="Revoke ·"]').length, 2);
  await act(async () => dialog.querySelector('[aria-label^="Revoke ·"][aria-label$=" · Drafts"]').click());
  assert.deepEqual(mail.standing, [{ ...enrollment, kind: "write" }]);
  mail.state = "ready";
  mail.accounts[0].connectedAt++;
  await setMail();
  assert.equal(toggle("Mark messages").getAttribute("aria-checked"), "false");
  await act(async () => dialog.querySelector('[aria-label^="Revoke · mail_fixture"]').click());
  assert.deepEqual(mail.standing, []);
});
