// Notifications in the window: the page in Settings, and which window shows one. When one is raised is in alerts.test.ts.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, applyServerEvent, named, open, press, until, visit, window } from "./helpers/app-ui.mjs";

before(() => import("../src/features/settings/SettingsPage.tsx"));

globalThis.PopStateEvent ??= window.PopStateEvent;
let shown, permission;
beforeEach(() => {
  visit("http://localhost/today");
  shown = [];
  permission = "default";
  window.isSecureContext = true;
  globalThis.Notification = class {
    static get permission() { return permission; }
    static async requestPermission() { return permission = "granted"; }
    constructor(title, options) { shown.push(this); Object.assign(this, { title, ...options }); }
    close() { this.closed = true; }
  };
});

const page = { path: "/settings?section=notifications" }, text = () => document.body.textContent;
const alert = (path, native = false, kind = "approval") => act(async () => {
  applyServerEvent({ type: "alert", native, alert: { id: "alert_" + path, kind, title: "Unswitch", body: "Something needs your approval.", path } }, app.setState, app.getState);
});

describe("Settings → Notifications", () => {
  it("asks the browser where there is no Mac app, and then sends a test", async t => {
    t.mock.method(api, "alerts", async () => ({ native: "none" }));
    const sent = t.mock.method(api, "testAlert", async () => ({ ok: true })), patched = t.mock.method(api, "patchSettings", async patch => ({ ...app.getState().settings, ...patch }));
    await open(t, page);
    await until(() => named("Turn on"), "it offers to ask");
    assert.match(text(), /This browser/);
    assert.equal(named("Send test"), undefined);
    await press("Turn on");
    await press("Send test");
    assert.equal(sent.mock.callCount(), 1);
    await act(async () => $('[role="switch"][aria-label="Also when a reply is ready"]').click());
    assert.deepEqual(patched.mock.calls[0].arguments[0], { alertReplies: true });
  });

  it("goes through the Mac app where there is one, and to System Settings after a refusal", async t => {
    let native = "ask";
    t.mock.method(api, "alerts", async () => ({ native }));
    const ordered = t.mock.method(api, "orderAlerts", async () => ({ ok: true }));
    await open(t, page);
    await until(() => /Unswitch on this Mac/.test(text()), "the Mac app is there");
    await press("Turn on");
    native = "off";
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    await until(() => named("Open System Settings"), "it was refused");
    await press("Open System Settings");
    assert.deepEqual(ordered.mock.calls.map(call => call.arguments[0]), ["ask", "settings"]);
    assert.equal(permission, "default", "the browser is not asked on top");
  });

  it("offers the browser once macOS refuses to ask", async t => {
    let native = "ask";
    t.mock.method(api, "alerts", async () => ({ native }));
    const ordered = t.mock.method(api, "orderAlerts", async () => ({ ok: true }));
    await open(t, page);
    await until(() => /Unswitch on this Mac/.test(text()), "the Mac app is there");
    native = "none";
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    await until(() => /This browser/.test(text()), "the browser takes over");
    await press("Turn on");
    assert.equal(permission, "granted");
    assert.equal(ordered.mock.calls.length, 0);
  });
});

describe("the offer at the top of the window", () => {
  const offer = () => $('section[aria-label="Notifications"]');

  it("says where macOS asks before it does, and goes on to System Settings after a refusal", async t => {
    let native = "ask";
    t.mock.method(api, "alerts", async () => ({ native }));
    const ordered = t.mock.method(api, "orderAlerts", async () => ({ ok: true }));
    await open(t, { path: "/schedules" });
    await until(offer, "it is offered");
    assert.match(offer().textContent, /top right corner/);
    assert.equal(ordered.mock.calls.length, 0, "macOS asks only after the press");
    await press("Turn on");
    await until(() => /asking now/.test(offer().textContent), "it says that macOS is asking");
    native = "off";
    await until(() => /still off/.test(offer().textContent), "it was refused");
    await press("Open System Settings");
    assert.deepEqual(ordered.mock.calls.map(call => call.arguments[0]), ["ask", "settings"]);
  });

  it("stays away after Not now, and where someone refused before", async t => {
    let native = "off";
    t.mock.method(api, "alerts", async () => ({ native }));
    await open(t, { path: "/schedules" });
    assert.equal(offer(), null, "a refusal is final");
    native = "ask";
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    await until(offer, "it is offered");
    await press("Not now");
    assert.equal(offer(), null);
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    assert.equal(offer(), null);
  });
});

describe("a notification", () => {
  it("shows in a browser with permission, and a click opens its page", async t => {
    permission = "granted";
    await open(t, { path: "/today" });
    await alert("/chat/c1");
    assert.deepEqual(shown.map(({ title, body }) => ({ title, body })), [{ title: "Unswitch", body: "Something needs your approval." }]);
    await act(async () => shown[0].onclick());
    assert.equal(window.location.pathname, "/chat/c1");
    assert.ok(shown[0].closed);
  });

  it("leaves it to the Mac app on that Mac, and stays quiet without permission", async t => {
    permission = "granted";
    await open(t, { path: "/today" });
    await alert("/chat/c1", true);
    permission = "denied";
    await alert("/chat/c2");
    assert.equal(shown.length, 0);
  });

  it("is not needed for a page in front of the person, and the Mac app hears that", async t => {
    permission = "granted";
    t.mock.method(document, "hasFocus", () => true);
    const seen = t.mock.method(api, "alertSeen", async () => ({ ok: true }));
    await open(t, { path: "/today" });
    await alert("/today", true, "today");
    assert.deepEqual(seen.mock.calls[0].arguments, ["alert_/today"]);
    await alert("/today", false, "today");
    assert.equal(shown.length, 0);
  });

  it("clicked on the Mac, opens in the window that came to the front", async t => {
    await open(t, { path: "/today" });
    const go = path => act(async () => { applyServerEvent({ type: "alert.open", path }, app.setState, app.getState); });
    const focus = t.mock.method(document, "hasFocus", () => false);
    await go("/chat/c1");
    assert.equal(window.location.pathname, "/today");
    await act(async () => { window.dispatchEvent(new window.Event("focus")); });
    assert.equal(window.location.pathname, "/chat/c1");
    focus.mock.mockImplementation(() => true);
    await go("/today");
    assert.equal(window.location.pathname, "/today");
  });
});
