// Notifications in the window: the page in Settings, and which window shows one. When one is raised is in alerts.test.ts.
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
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

describe("Settings → Notifications on a phone", () => {
  const KEY = createECDH("prime256v1").generateKeys("base64url");
  const bytes = text => Uint8Array.from(Buffer.from(text, "base64url")).buffer;
  /** Its browser, and the server that remembers what it was handed. */
  function phone(t, { push = true, installed = false, ua = "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/143.0 Mobile Safari/537.36", host = "fcm.googleapis.com/fcm/send" } = {}) {
    const has = { here: { native: "none", phone: "off", base: "", key: KEY }, subscription: null, given: [], heard: null, count: 0 };
    const match = window.matchMedia;
    t.mock.method(window, "matchMedia", query => ({ ...match.call(window, query), matches: /pointer: coarse/.test(query) || installed && /standalone/.test(query) }));
    const agent = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: ua });
    const pushManager = {
      getSubscription: async () => has.subscription,
      subscribe: async ({ applicationServerKey, userVisibleOnly }) => {
        assert.ok(userVisibleOnly);
        const endpoint = `https://${host}/${++has.count}`;
        return has.subscription = { options: { applicationServerKey: applicationServerKey.buffer }, toJSON: () => ({ endpoint, keys: { p256dh: "point", auth: "secret" } }), unsubscribe: async () => { has.subscription = null; return true; } };
      },
    };
    const registration = { active: {}, pushManager };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {
      register: async (script, { scope }) => { assert.deepEqual([script, scope], ["/phone-worker.js", "/app/start/"]); return registration; },
      getRegistration: async () => registration,
      addEventListener: (type, run) => { has.heard = data => run({ data }); }, removeEventListener: () => {},
    } });
    if (push) window.PushManager = class {};
    t.mock.method(api, "alerts", async () => has.here);
    t.mock.method(api, "phoneAlerts", async given => {
      has.given.push(given);
      has.here = { ...has.here, phone: given ? "on" : "off", base: given?.base ?? "" };
      return { ok: true };
    });
    t.after(() => {
      delete navigator.serviceWorker; delete window.PushManager;
      if (agent) Object.defineProperty(navigator, "userAgent", agent); else delete navigator.userAgent;
    });
    return has;
  }

  it("turns them on with an address of its own, tests them, and turns them off again", async t => {
    const has = phone(t);
    await open(t, page);
    await until(() => named("Turn on"), "it offers them");
    assert.match(text(), /This device/);
    assert.match(text(), /Google or Apple, delivers them encrypted/, "who delivers them is said before");
    await press("Turn on");
    await until(() => named("Turn off"), "they are on");
    assert.deepEqual(has.given, [{ endpoint: "https://fcm.googleapis.com/fcm/send/1", p256dh: "point", auth: "secret", base: "" }]);
    assert.deepEqual(new Uint8Array(has.subscription.options.applicationServerKey), new Uint8Array(bytes(KEY)));

    let ok = true;
    t.mock.method(api, "testAlert", async () => ({ ok }));
    await press("Send test");
    ok = false;
    has.here = { ...has.here, phone: "renew" };
    await press("Send test");
    await until(() => has.given.length === 2, "a failed test gets a new address");
    assert.equal(has.given[1].endpoint, "https://fcm.googleapis.com/fcm/send/2");
    assert.match(app.getState().toasts.map(toast => toast.message ?? toast.text).join(), /couldn’t be sent/);

    await press("Turn off");
    await until(() => named("Turn on"), "they are off");
    assert.equal(has.given.at(-1), null);
    assert.equal(has.subscription, null);
  });

  it("says so when this browser has no push service that Unswitch sends to", async t => {
    const has = phone(t, { host: "push.example.test" });
    await open(t, page);
    await until(() => named("Turn on"), "it offers them");
    await press("Turn on");
    assert.deepEqual(has.given, []);
    assert.ok(named("Turn on"));
    assert.match(app.getState().toasts.map(toast => toast.message ?? toast.text).join(), /couldn’t turn them on/);
  });

  it("sends iPhones to the Home Screen first, and other browsers to one that can", async t => {
    const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15 Version/26.2 Mobile/15E148 Safari/604.1";
    phone(t, { push: false, ua });
    await open(t, page);
    await until(() => /Add to Home Screen/.test(text()), "it says where to open it");
    assert.equal(named("Turn on"), undefined);
  });

  it("does without in a browser that can't, and never sends a phone to a computer", async t => {
    phone(t, { push: false });
    await open(t, page);
    await until(() => /Use Chrome or Firefox on Android/.test(text()), "it names browsers that can");
  });

  it("hands over a new address when the last one stopped working, and only if they are on", async t => {
    const { renewPhone } = await import("../src/lib/phone.ts"), has = phone(t);
    permission = "granted";
    await renewPhone();
    assert.deepEqual(has.given, [], "turned off stays off");
    has.here = { ...has.here, phone: "on" };
    await renewPhone();
    assert.equal(has.given.length, 1, "the browser had lost its address");
    await renewPhone();
    assert.equal(has.given.length, 1, "nothing to do");
    has.here = { ...has.here, phone: "renew" };
    await renewPhone();
    assert.equal(has.given[1].endpoint, "https://fcm.googleapis.com/fcm/send/2");
    has.here = { ...has.here, key: "AAAA" };
    await renewPhone();
    assert.equal(has.given.length, 3, "another computer has another key");
  });

  it("opens the page of a notification that was pressed", async t => {
    const has = phone(t), { PageApp } = await import("../src/features/pin/PageApp.tsx");
    assert.ok(PageApp);
    await open(t, { path: "/today" });
    await until(() => has.heard, "it listens");
    await act(async () => has.heard({ type: "unswitch.open", path: "https://example.test/" }));
    assert.equal(window.location.pathname, "/today");
    await act(async () => has.heard({ type: "unswitch.open", path: "/chat/c1" }));
    assert.equal(window.location.pathname, "/chat/c1");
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
    assert.equal(seen.mock.callCount(), 2, "a phone needs to hear that too");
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
