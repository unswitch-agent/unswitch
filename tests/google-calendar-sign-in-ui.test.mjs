import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const account = { email: "fixture@example.test", alias: "Work" };
function authorization() {
  return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: "123-fixture.apps.googleusercontent.com", response_type: "code",
    scope: "openid email https://www.googleapis.com/auth/calendar", access_type: "offline", prompt: "consent select_account",
    redirect_uri: "http://127.0.0.1:45678/", state: "s".repeat(43), code_challenge: "x".repeat(43), code_challenge_method: "S256",
  });
}

async function setup(t, remote = false) {
  const { window } = new JSDOM('<div id="root"></div>', {
    url: remote ? "https://remote.example.test/" : "http://localhost/", pretendToBeVisual: true,
  });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const { api } = await import("../src/lib/api.ts");
  const { useGoogleCalendar } = await import("../src/features/connections/useGoogleCalendar.ts");
  const opened = t.mock.method(window, "open", () => null);
  const status = t.mock.method(api, "googleCalendarStatus", async () => ({ available: true }));
  const cancel = t.mock.method(api, "cancelGoogleCalendar", async () => ({}));
  const start = t.mock.method(api, "startGoogleCalendar", async () => ({ id: "flow", url: authorization() }));
  const poll = t.mock.method(api, "pollGoogleCalendar", async () => ({ status: "waiting" }));
  const error = t.mock.fn();
  const connected = t.mock.fn();
  const root = createRoot(document.getElementById("root"));
  let current;
  function Harness({ enabled }) {
    current = useGoogleCalendar(enabled, connected, error);
    return null;
  }
  const select = enabled => act(async () => root.render(createElement(Harness, { enabled })));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  await select(true);
  return { select, opened, error, connected, status, cancel, start, poll, state: () => current,
    begin: () => act(async () => { await current.start(account); }),
    focus: () => act(async () => { window.dispatchEvent(new window.Event("focus")); }) };
}

test("Google Calendar opens a validated provider link, resumes on focus and verifies the direct calendar connection", async t => {
  const ui = await setup(t);
  await ui.begin();
  assert.deepEqual(ui.start.mock.calls[0].arguments, [account]);
  assert.deepEqual(ui.opened.mock.calls[0].arguments, [authorization(), "_blank", "noopener,noreferrer"]);
  assert.equal(ui.state().url, authorization());
  await ui.focus();
  assert.deepEqual(ui.poll.mock.calls[0].arguments, ["flow"]);
  assert.equal(ui.connected.mock.callCount(), 0);
  const connection = { app: "caldav-calendar", state: "ready" };
  ui.poll.mock.mockImplementation(async () => ({ status: "done", connection }));
  await ui.focus();
  assert.deepEqual(ui.connected.mock.calls[0].arguments, [connection]);
  assert.equal(ui.state().url, undefined);
  assert.equal(ui.cancel.mock.callCount(), 0);
  await ui.begin();
  ui.poll.mock.mockImplementation(async () => ({ status: "done", connection: { ...connection, app: "google-calendar" } }));
  await ui.focus();
  assert.equal(ui.connected.mock.callCount(), 1);
  assert.deepEqual(ui.error.mock.calls[0].arguments, ["serverAccount.googleCalendarFailed"]);
  const disabled = { ...connection, state: "disabled", accounts: [{ status: "active" }] };
  ui.poll.mock.mockImplementation(async () => ({ status: "done", connection: disabled }));
  await ui.begin();
  await ui.focus();
  assert.deepEqual(ui.connected.mock.calls[1].arguments, [disabled]);
});

test("Google calendar refuses substituted consent pages, callbacks, credentials and scope changes", async t => {
  const ui = await setup(t);
  const original = authorization();
  for (const url of [
    original.replace("accounts.google.com", "accounts.google.com.example.test"),
    original.replace("127.0.0.1", "remote.example.test"), original.replace("45678", "70000"),
    original.replace("S256", "plain"), original.replace("openid", "openid+profile"),
    original + "&state=second", original + "&response_mode=fragment", original + "#fragment",
    original.replace("https://", "https://login@"), original.replace("https://", "http://"),
  ]) {
    ui.start.mock.mockImplementation(async () => ({ id: "flow", url }));
    await ui.begin();
    assert.equal(ui.state().url, undefined);
    assert.deepEqual(ui.error.mock.calls.at(-1).arguments, ["connectDialog.badUrl"]);
  }
  assert.equal(ui.cancel.mock.callCount(), ui.start.mock.callCount());
  assert.equal(ui.opened.mock.callCount(), 0);
  assert.equal(ui.poll.mock.callCount(), 0);
});

test("changing calendar provider while Google opens discards the late result and cancels the attempt", async t => {
  const ui = await setup(t);
  const late = Promise.withResolvers();
  ui.start.mock.mockImplementation(() => late.promise);
  await act(async () => { void ui.state().start(account); });
  assert.ok(ui.state().opening);
  await ui.select(false);
  await act(async () => late.resolve({ id: "late", url: authorization() }));
  assert.equal(ui.opened.mock.callCount(), 0);
  assert.deepEqual(ui.cancel.mock.calls[0].arguments, ["late"]);
  assert.equal(ui.state().opening, false);
  assert.equal(ui.state().url, undefined);
});

test("paired remote browsers never start a Google calendar sign-in on the host", async t => {
  const ui = await setup(t, true);
  assert.equal(ui.state().onHost, false);
  assert.equal(ui.state().available, false);
  await ui.begin();
  assert.equal(ui.status.mock.callCount(), 0);
  assert.equal(ui.start.mock.callCount(), 0);
  assert.equal(ui.opened.mock.callCount(), 0);
});

test("a late status response cannot enable sign-in for another selection, and a failed check is retryable", async t => {
  const ui = await setup(t);
  const old = Promise.withResolvers();
  await ui.select(false);
  ui.status.mock.mockImplementation(() => old.promise);
  await ui.select(true);
  assert.equal(ui.state().available, undefined);
  await ui.select(false);
  ui.status.mock.mockImplementation(async () => { throw new Error("status unavailable"); });
  await ui.select(true);
  await act(async () => old.resolve({ available: true }));
  assert.equal(ui.state().statusFailed, true);
  assert.equal(ui.state().available, false);
  await ui.begin();
  assert.equal(ui.start.mock.callCount(), 0);
  ui.status.mock.mockImplementation(async () => ({ available: false }));
  await act(async () => ui.state().retryStatus());
  assert.equal(ui.state().statusFailed, false);
  assert.equal(ui.state().available, false);
});
