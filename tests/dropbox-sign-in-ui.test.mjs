import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import { defaultSettings, seedConnections } from "../server/store/seed.ts";
import { loadCatalog, translate } from "../src/locales/index.ts";

const authorization = () => "https://www.dropbox.com/oauth2/authorize?" + new URLSearchParams({
  client_id: "fixturedropbox1", response_type: "code", redirect_uri: "http://localhost:28787/dropbox/callback",
  scope: "account_info.read files.metadata.read files.content.read files.content.write sharing.read sharing.write",
  token_access_type: "offline", force_reapprove: "true", state: "s".repeat(43), code_challenge: "x".repeat(43), code_challenge_method: "S256",
});
const elsewhere = () => {
  const url = new URL(authorization());
  url.searchParams.delete("redirect_uri");
  url.searchParams.delete("state");
  return url.href;
};
const dialog = () => document.querySelector("[role=dialog]");
const button = label => [...dialog().querySelectorAll("button")].find(b => b.textContent.trim() === label);
const alert = () => dialog().querySelector("[role=alert]")?.textContent;

async function setup(t, { locale = "en", remote = false, status: check = async () => ({ available: true }), conn: fields = {} } = {}) {
  const { window } = new JSDOM('<div id="root"></div>', { url: remote ? "https://remote.example.test/" : "http://localhost/", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement",
    "HTMLSelectElement", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage",
  ]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { api, ApiError } = await import("../src/lib/api.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const opened = t.mock.method(window, "open", () => null);
  const status = t.mock.method(api, "dropboxStatus", check);
  const start = t.mock.method(api, "startDropbox", async () => ({ id: "flow", url: remote ? elsewhere() : authorization() }));
  const enter = t.mock.method(api, "enterDropboxCode", async () => ({ accepted: false }));
  const poll = t.mock.method(api, "pollDropbox", async () => ({ status: "waiting" }));
  const cancel = t.mock.method(api, "cancelDropbox", async () => ({}));
  await loadCatalog(locale);
  const connections = seedConnections();
  const conn = Object.assign(connections.find(c => c.app === "dropbox"), fields);
  useApp.getState().set({ connections, connectApp: "dropbox", connectAddAnother: false, runtime: { composioConnected: false },
    settings: { ...defaultSettings(), locale } });
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  const show = component => act(async () => root.render(component));
  await show(el(ConnectDialog));
  const text = key => translate(locale, key, { name: "Dropbox", vendor: "Dropbox" });
  return { window, ApiError, api, useApp, show, conn, opened, status, start, poll, cancel, enter, text,
    type: (input, value) => act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    }),
    submit: () => act(async () => { dialog().querySelector("button[type=submit]").click(); }),
    focus: () => act(async () => { window.dispatchEvent(new window.Event("focus")); }) };
}

for (const { code: locale } of SUPPORTED_LOCALES) {
  test("Dropbox explains its permissions, signs in and shows the connected account in " + locale, async t => {
    const ui = await setup(t, { locale });
    const { text } = ui;
    for (const key of ["connections.description.dropbox", "dropbox.permissions", "dropbox.limits", "dropbox.privacy"]) {
      assert.ok(dialog().textContent.includes(text(key)), key);
    }
    assert.ok(!dialog().querySelector("input[type=password], input[type=email]"));
    assert.equal(ui.start.mock.callCount(), 0);
    await ui.type(dialog().querySelector("input"), " Work ");
    await ui.submit();
    assert.deepEqual(ui.start.mock.calls[0].arguments, [{ alias: "Work" }]);
    assert.deepEqual(ui.opened.mock.calls[0].arguments, [authorization(), "_blank", "noopener,noreferrer"]);
    assert.equal(dialog().querySelector("a").href, authorization());
    await ui.focus();
    assert.deepEqual(ui.poll.mock.calls[0].arguments, ["flow"]);
    const connection = { ...ui.conn, state: "ready", accounts: [{ id: "dir_fixture", label: "work@example.test", alias: "Work", status: "active", connectedAt: 1 }] };
    ui.poll.mock.mockImplementation(async () => ({ status: "done", connection }));
    await ui.focus();
    assert.ok(dialog().textContent.includes("work@example.test"));
    assert.ok(dialog().textContent.includes(text("dropbox.limits")));
    assert.ok(!dialog().textContent.includes(text("connectDialog.realAccountReminder")), "nothing here can send, share or delete");
  });
}

test("Dropbox refuses substituted consent pages, callbacks and permission changes", async t => {
  const ui = await setup(t);
  const original = authorization();
  for (const url of [
    original.replace("www.dropbox.com", "www.dropbox.com.example.test"), original.replace("https://", "http://"), original.replace("https://", "https://login@"),
    original.replace("/oauth2/authorize", "/oauth2/authorize/other"), original.replace("localhost%3A28787", "remote.example.test%3A28787"),
    original.replace("28787", "28790"), original.replace("S256", "plain"), original.replace("files.content.read", "files.permanent_delete"),
    original.replace("fixturedropbox1", "fixture"), original + "&state=second", original + "&team_member=1", original + "#fragment", elsewhere(),
  ]) {
    ui.start.mock.mockImplementation(async () => ({ id: "flow", url }));
    await ui.submit();
    assert.equal(alert(), ui.text("connectDialog.badUrl"), url);
  }
  assert.equal(ui.cancel.mock.callCount(), ui.start.mock.callCount());
  assert.equal(ui.opened.mock.callCount(), 0);
});

test("Dropbox names busy ports, hides raw errors and lets the person try again", async t => {
  const ui = await setup(t);
  ui.start.mock.mockImplementation(async () => { throw new ui.ApiError("private-fixture", 400, "ports-busy"); });
  await ui.submit();
  assert.equal(alert(), ui.text("dropbox.portsBusy"));
  ui.start.mock.mockImplementation(async () => { throw new ui.ApiError("private-fixture", 400); });
  await ui.submit();
  assert.equal(alert(), ui.text("dropbox.failed"));
  assert.ok(!dialog().textContent.includes("private-fixture"));
  ui.start.mock.mockImplementation(async () => ({ id: "flow", url: authorization() }));
  await ui.submit();
  ui.poll.mock.mockImplementation(async () => ({ status: "error" }));
  await ui.focus();
  assert.equal(alert(), ui.text("dropbox.failed"), "declining on Dropbox's page returns to the form");
  assert.ok(button(ui.text("dropbox.signIn")));
});

for (const { code: locale } of SUPPORTED_LOCALES) {
  test("a phone finishes Dropbox sign-in by pasting the code in " + locale, async t => {
    const ui = await setup(t, { locale, remote: true });
    const { text } = ui;
    assert.equal(ui.status.mock.callCount(), 1);
    await ui.submit();
    assert.deepEqual(ui.opened.mock.calls[0].arguments, [elsewhere(), "_blank", "noopener,noreferrer"]);
    assert.ok(dialog().textContent.includes(text("dropbox.codeSteps")));
    assert.equal(dialog().querySelector("a").href, elsewhere());
    const input = dialog().querySelector("input");
    assert.equal(dialog().querySelector(`label[for="${input.id}"]`).textContent, text("dropbox.code"));
    assert.ok(input.matches("[data-hands]"), "the code opens the account, so voice mode leaves it alone");
    assert.equal(button(text("common.continue")).disabled, true);
    await ui.type(input, "fixture-other");
    await ui.submit();
    assert.deepEqual(ui.enter.mock.calls[0].arguments, ["flow", "fixture-other"]);
    assert.equal(alert(), text("dropbox.codeRefused"));
    assert.equal(dialog().querySelector("input").value, "fixture-other", "the person can correct it");
    assert.equal(document.activeElement.textContent, text("dropbox.codeRefused"), "it is scrolled into view above a phone keyboard");

    const connection = { ...ui.conn, state: "ready", accounts: [{ id: "dir_fixture", label: "work@example.test", status: "active", connectedAt: 1 }] };
    ui.enter.mock.mockImplementation(async () => ({ accepted: true }));
    ui.poll.mock.mockImplementation(async () => ({ status: "done", connection }));
    await ui.type(dialog().querySelector("input"), "fixture-code");
    await ui.submit();
    assert.ok(dialog().textContent.includes("work@example.test"), "the account appears without waiting for the next check");
  });
}

test("a phone keeps the code through a dropped connection and starts again after the sign-in ends", async t => {
  const ui = await setup(t, { remote: true });
  await ui.submit();
  await ui.type(dialog().querySelector("input"), "fixture-code");
  ui.enter.mock.mockImplementation(async () => { throw new TypeError("private-fixture"); });
  await ui.submit();
  assert.equal(alert(), ui.text("connectDialog.stillWaitingError"));
  assert.equal(dialog().querySelector("input").value, "fixture-code");
  ui.enter.mock.mockImplementation(async () => { throw new ui.ApiError("private-fixture", 409); });
  await ui.submit();
  assert.equal(alert(), ui.text("dropbox.failed"));
  await ui.submit();
  assert.equal(dialog().querySelector("input").value, "", "a new sign-in never starts with the old code");
});

test("each device accepts only the kind of consent page it can finish", async t => {
  const phone = await setup(t, { remote: true });
  for (const url of [authorization(), elsewhere() + "&state=" + "s".repeat(43), elsewhere() + "&redirect_uri=https%3A%2F%2Fremote.example.test%2F"]) {
    phone.start.mock.mockImplementation(async () => ({ id: "flow", url }));
    await phone.submit();
    assert.equal(alert(), phone.text("connectDialog.badUrl"), url);
  }
  assert.equal(phone.opened.mock.callCount(), 0);
});
