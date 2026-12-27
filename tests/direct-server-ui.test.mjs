import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { defaultSettings, seedConnections } from "../server/store/seed.ts";
import { loadCatalog, translate } from "../src/locales/index.ts";

const mailbox = domain => ["fixture", domain].join("@");
const first = "first@example.test";
const second = "second@example.test";
const custom = { imapHost: "imap.example.test", imapPort: 993, smtpHost: "smtp.example.test", smtpPort: 465 };
const dialog = () => document.querySelector("[role=dialog]");
const field = id => dialog().querySelector('[id$="' + id + '"]');
const alert = () => dialog().querySelector("[role=alert]")?.textContent;
const calendarPicker = () => {
  assert.equal(field("calendarProvider").value, "");
  assert.ok(!field("email") && !field("password") && !field("url") && !field("alias"));
};
const change = (id, value) => act(async () => {
  const input = field(id);
  assert.ok(input, id);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
  input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
});
const submit = () => act(async () => {
  const button = dialog().querySelector("button[type=submit]");
  assert.equal(button.disabled, false);
  button.click();
});

async function setup(t, app, { locale = "en", remote = false, composioConnected = true, mac = true } = {}) {
  const { window } = new JSDOM('<div id="root"></div>', {
    url: remote ? "https://remote.example.test/" : "http://localhost/", pretendToBeVisual: true,
  });
  for (const key of [
    "window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement",
    "HTMLSelectElement", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage",
  ]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.innerWidth = locale === "en" ? 1280 : 320;
  window.innerHeight = locale === "en" ? 800 : 310;
  const { createRoot } = await import("react-dom/client");
  const { ConnectDialog } = await import("../src/features/connections/ConnectDialog.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const macStatus = t.mock.method(api, "macCalendarStatus", async () => ({ available: mac }));
  if (app !== "mac-calendar") t.after(() => assert.equal(macStatus.mock.callCount(), 0));
  const opened = t.mock.method(window, "open", () => null);
  const connections = seedConnections();
  const conn = connections.find(c => c.app === app);
  const active = (email, alias) => ({ label: email, alias, id: email, status: "active" });
  const ready = accounts => ({ ...conn, accounts, state: "ready" });
  const outlook = connections.find(c => c.app === "outlook");
  Object.assign(outlook, { state: "ready", accounts: [active(first, "Existing")] });
  await loadCatalog(locale);
  useApp.getState().set({
    connections, connectApp: app, connectAddAnother: false, runtime: { composioConnected },
    settings: { ...defaultSettings(), locale },
  });
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });
  await act(async () => root.render(createElement(ConnectDialog)));
  if (app === "mac-calendar") assert.ok(dialog().querySelector(".overflow-y-auto"));
  else assert.ok(field(app === "caldav-calendar" ? "calendarProvider" : "email").closest(".overflow-y-auto"));
  if (app === "caldav-calendar") calendarPicker();
  assert.ok(!field("password"));
  const text = (key, name = conn.name) => translate(locale, key, { name, vendor: name });
  const click = (key, name) => act(async () => {
    const button = [...dialog().querySelectorAll("button")].find(b => b.textContent.trim() === text(key, name));
    assert.ok(button, text(key, name));
    button.click();
  });
  return { api, opened, useApp, active, ready, text, click };
}

for (const locale of ["en", "pt-BR", "bg"]) {
  test("Direct mail adds separate Gmail and custom accounts, clears credentials and localizes errors in " + locale, async t => {
    const { api, active, ready, text, click } = await setup(t, "imap-mail", { locale });
    const accounts = [];
    const connect = t.mock.method(api, "connectDirect", async (_, { email, alias }) => {
      accounts.push(active(email, alias));
      return { connection: ready([...accounts]) };
    });
    const gmail = mailbox("gmail.com");
    await change("email", gmail);
    assert.equal(field("provider").value, "gmail");
    assert.ok(field("provider").disabled);
    assert.match(dialog().textContent, /imap\.gmail\.com · 993 · TLS/);
    assert.match(dialog().textContent, /smtp\.gmail\.com · 465 · TLS/);
    assert.ok(dialog().querySelector('a[href="https://myaccount.google.com/apppasswords"]'));
    assert.ok(dialog().textContent.includes(text("serverAccount.gmailHint")));
    await change("alias", " Work ");
    await change("password", "invalid");
    await submit();
    assert.equal(alert(), text("serverAccount.gmailInvalid"));
    assert.equal(field("password").value, "");
    assert.equal(connect.mock.callCount(), 0);
    await change("password", "abcd efgh ijkl mnop");
    await submit();
    assert.deepEqual(connect.mock.calls[0].arguments, ["imap-mail", {
      email: gmail, alias: "Work", mailProvider: "gmail", password: "abcdefghijklmnop",
    }]);
    await click("connections.addAnotherAccount");
    assert.ok(dialog().textContent.includes("Work"));
    assert.equal(field("email").value, "");
    await change("email", second);
    assert.equal(field("alias").value, "");
    assert.equal(field("password").value, "");
    assert.equal(field("port").value, "587");
    await change("imap", "localhost");
    await change("smtp", custom.smtpHost);
    await change("password", "sample");
    await submit();
    assert.equal(alert(), text("serverAccount.badServers"));
    assert.equal(connect.mock.callCount(), 1);
    await change("imap", custom.imapHost);
    assert.equal(field("password").value, "");
    await change("port", "465");
    await change("alias", "Home");
    await change("password", "sample");
    await submit();
    assert.deepEqual(connect.mock.calls[1].arguments, ["imap-mail", {
      email: second, alias: "Home", mailProvider: "custom", ...custom, password: "sample",
    }]);
    assert.ok(dialog().textContent.includes("Work") && dialog().textContent.includes("Home"));
  });
}

test("Changing providers never reuses passwords or custom settings, and server errors cannot echo credentials", async t => {
  const { api, text } = await setup(t, "imap-mail");
  const connect = t.mock.method(api, "connectDirect", async (_, data) => { throw new Error(data.password); });
  await change("email", first);
  await change("imap", custom.imapHost);
  await change("smtp", custom.smtpHost);
  await change("password", "sample");
  await change("provider", "gmail");
  assert.equal(field("password").value, "");
  assert.ok(!field("imap") && !field("smtp"));
  await change("password", "abcdefghijklmnop");
  await submit();
  assert.equal(alert(), text("serverAccount.gmailFailed"));
  assert.equal(field("password").value, "");
  assert.ok(!dialog().textContent.includes("abcdefghijklmnop"));
  assert.deepEqual(connect.mock.calls[0].arguments, ["imap-mail", {
    email: first, alias: undefined, mailProvider: "gmail", password: "abcdefghijklmnop",
  }]);
});

const calendarProviders = ["google", "outlook", "icloud", "fastmail", "yahoo", "nextcloud", "custom"];
const checkDirectCalendar = () => {
  assert.doesNotMatch(dialog().textContent, /composio/i);
  assert.ok(!dialog().querySelector('a[href*="composio" i], button[aria-label*="composio" i]'));
  assert.ok(!dialog().querySelector('a[href*="myaccount.google.com/apppasswords"]'));
};
const chooseCalendar = async value => {
  await change("calendarProvider", value);
  assert.equal(field("calendarProvider").value, value);
  checkDirectCalendar();
};
const calendarUrl = "https://calendar.example.test/dav/";
function checkAppPasswordLink(href) {
  const link = [...dialog().querySelectorAll("a")].find(a => a.href === href);
  assert.ok(link, "Missing app password link for " + href);
  assert.equal(link.target, "_blank");
  assert.ok(link.relList.contains("noreferrer") && link.relList.contains("noopener"));
}

async function calendarSetup(t, locale = "en", composioConnected = true, remote = false) {
  const ui = await setup(t, "caldav-calendar", { locale, composioConnected, remote });
  t.mock.method(ui.api, "googleCalendarStatus", async () => ({ available: false }));
  const hosted = t.mock.method(ui.api, "connect", async () => ({}));
  const sync = t.mock.method(ui.api, "syncConnections", async () => ({ connections: [] }));
  const connect = t.mock.method(ui.api, "connectDirect", async (app, { email, alias }) => {
    const conn = ui.useApp.getState().connections.find(c => c.app === app);
    const accounts = [...(conn.accounts ?? []), ui.active(email, alias)];
    return { connection: { ...conn, accounts, state: "ready" } };
  });
  t.after(() => {
    assert.equal(hosted.mock.callCount(), 0);
    assert.equal(sync.mock.callCount(), 0);
    assert.equal(ui.opened.mock.callCount(), 0);
    for (const call of connect.mock.calls) {
      assert.ok(["caldav-calendar", "icloud-calendar"].includes(call.arguments[0]));
    }
  });
  checkDirectCalendar();
  const options = [...field("calendarProvider").options].map(o => o.value);
  assert.deepEqual(new Set(options), new Set(["", ...calendarProviders]));
  assert.equal(field("calendarProvider").labels[0].textContent, ui.text("serverAccount.calendarProvider"));
  assert.equal(field("calendarProvider").selectedOptions[0].textContent, ui.text("serverAccount.chooseCalendar"));
  return { ...ui, connect };
}

for (const composioConnected of [true, false]) {
  test("All calendar providers stay direct with Composio " + (composioConnected ? "connected" : "disconnected"), async t => {
    const { useApp, connect, text } = await calendarSetup(t, composioConnected ? "en" : "pt-BR", composioConnected);
    for (const provider of calendarProviders) {
      await chooseCalendar(provider);
      for (const [domain, warning] of [["gmail.com", "serverAccount.googleCalendarLimit"], ["outlook.com", "serverAccount.outlookCalendarLimit"]]) {
        await change("email", mailbox(domain));
        checkDirectCalendar();
        assert.equal(useApp.getState().connectApp, "caldav-calendar");
        assert.equal(field("calendarProvider").value, provider);
        const allowLogin = ["icloud", "nextcloud", "google", "outlook"].includes(provider);
        assert.equal(dialog().textContent.includes(text(warning)), !allowLogin);
        assert.equal(!!field("password"), ["icloud", "nextcloud", "custom"].includes(provider));
        assert.equal(!!field("url"), ["custom", "nextcloud", "outlook"].includes(provider));
      }
    }
    assert.equal(connect.mock.callCount(), 0);
    await change("url", "cloud.example.test");
    await change("password", "sample");
    await submit();
    assert.deepEqual(connect.mock.calls[0].arguments, ["caldav-calendar", {
      email: mailbox("outlook.com"), alias: undefined, password: "sample", calendarProvider: "custom", caldavUrl: "https://cloud.example.test/",
    }]);
    assert.equal(useApp.getState().connectApp, "caldav-calendar");
    checkDirectCalendar();
  });
}

test("Google and Outlook fill in real CalDAV addresses and keep credentials tied to the selected service", async t => {
  const { connect, text, click } = await calendarSetup(t);
  const address = () => dialog().querySelector("input[readonly]");
  await chooseCalendar("google");
  assert.ok(dialog().textContent.includes(text("serverAccount.googleUnavailable")));
  assert.ok(dialog().textContent.includes(text("serverAccount.googleExternal")));
  const external = dialog().querySelector("a");
  assert.equal(external.href, "https://calendar.google.com/");
  assert.equal(external.target, "_blank");
  assert.ok(external.relList.contains("noreferrer") && external.relList.contains("noopener"));
  assert.equal(external.textContent.trim(), text("serverAccount.googleOpen"));
  assert.equal(field("email").closest("details").open, false);
  await act(async () => dialog().querySelector("summary").click());
  assert.ok(!field("password") && !field("url"));
  await change("email", first);
  assert.equal(address().value, "https://apidata.googleusercontent.com/caldav/v2/first%40example.test/events");
  await change("email", "two+calendar@example.test");
  assert.equal(address().value, "https://apidata.googleusercontent.com/caldav/v2/two%2Bcalendar%40example.test/events");
  assert.ok(!dialog().querySelector('button[type="submit"]'));
  await chooseCalendar("outlook");
  assert.ok(!address() && !field("password"));
  await change("email", second);
  await change("url", "outlook.office.com");
  assert.ok(!address() && !field("password"));
  await change("url", "dav.example.test");
  assert.equal(address().value, "https://dav.example.test/users/second@example.test/calendar/");
  await change("password", "sample");
  await change("email", first);
  assert.equal(field("password").value, "");
  await change("password", "sample");
  await submit();
  assert.deepEqual(connect.mock.calls[0].arguments, ["caldav-calendar", {
    email: first, calendarProvider: "outlook", password: "sample", alias: undefined,
    caldavUrl: "https://dav.example.test/users/first@example.test/calendar/",
  }]);
  await click("connections.addAnotherAccount");
  calendarPicker();
});

test("Google sign-in starts only on request and uses the direct calendar endpoint", async t => {
  const { api, useApp, text } = await calendarSetup(t);
  api.googleCalendarStatus.mock.mockImplementation(async () => ({ available: true }));
  const begin = t.mock.method(api, "startGoogleCalendar", async () => { throw new Error("synthetic failure"); });
  await chooseCalendar("google");
  await change("email", first);
  assert.ok(!field("password") && !field("url"));
  assert.ok(!field("email").closest("details"));
  assert.equal(dialog().querySelector("input[readonly]").closest("details").open, false);
  assert.equal(dialog().querySelector("button[type=submit]").textContent, text("serverAccount.googleSignIn"));
  assert.equal(begin.mock.callCount(), 0);
  await submit();
  assert.deepEqual(begin.mock.calls[0].arguments, [{ email: first, alias: undefined }]);
  assert.equal(useApp.getState().connectApp, "caldav-calendar");
  checkDirectCalendar();
});

test("Google retries a failed status check before offering a connection", async t => {
  const { api, text, click } = await calendarSetup(t);
  const pending = Promise.withResolvers();
  api.googleCalendarStatus.mock.mockImplementation(() => pending.promise);
  await chooseCalendar("google");
  assert.ok(dialog().textContent.includes(text("disclosure.loading")));
  assert.ok(!field("email") && !dialog().querySelector("a"));
  await act(async () => pending.reject(new Error("private-fixture")));
  assert.equal(alert(), text("serverAccount.googleStatusFailed"));
  assert.ok(!dialog().textContent.includes("private-fixture"));
  api.googleCalendarStatus.mock.mockImplementation(async () => ({ available: true }));
  await click("common.tryAgain");
  assert.ok(!alert() && field("email") && !field("email").closest("details"));
  assert.ok(dialog().textContent.includes(text("serverAccount.googleSignIn")));
});

test("Remote clients never probe or request Mac calendar access or start local Google sign-in", async t => {
  const { api, text, click, useApp } = await calendarSetup(t, "pt-BR", false, true);
  await change("calendarProvider", "google");
  assert.equal(api.googleCalendarStatus.mock.callCount(), 0);
  assert.equal(api.macCalendarStatus.mock.callCount(), 0);
  // Google can't return to a phone, so this points to the connection that works there.
  assert.ok(dialog().textContent.includes(text("serverAccount.googleHosted")));
  assert.ok(!dialog().querySelector('a[href="https://calendar.google.com/"]'));
  await chooseCalendar("outlook");
  assert.ok(field("url") && !field("method"));
  await change("calendarProvider", "google");
  await click("serverAccount.hosted", "Google Calendar");
  assert.equal(useApp.getState().connectApp, "google-calendar");
});

const localCalendars = [
  { id: "holidays", title: "Holidays", source: "Shared", writable: false },
  { id: "work", title: "Schedule", source: "Exchange", writable: true },
  { id: "personal", title: "Schedule", source: "Google", writable: true },
];
const radio = id => dialog().querySelector('input[type=radio][value="' + id + '"]');

for (const locale of ["en", "pt-BR", "bg"]) {
  test("Standalone Mac Calendar connects only an explicitly selected writable calendar in " + locale, async t => {
    const { api, text, click, ready, active, opened } = await setup(t, "mac-calendar", { locale, composioConnected: false });
    const hosted = t.mock.method(api, "connect", async () => ({}));
    const connect = t.mock.method(api, "connectDirect", async () => ({}));
    const list = t.mock.method(api, "listMacCalendars", async () => ({ calendars: localCalendars }));
    const accounts = [];
    const mac = t.mock.method(api, "connectMacCalendar", async ({ id, alias }) => {
      accounts.push(active(id, alias));
      return { accountId: id, connection: ready([...accounts]) };
    });
    checkDirectCalendar();
    assert.equal(api.macCalendarStatus.mock.callCount(), 1);
    assert.ok(dialog().textContent.includes(text("serverAccount.macAdd")));
    assert.ok(dialog().textContent.includes(text("serverAccount.macPermission")));
    assert.ok(dialog().textContent.includes(text("serverAccount.macLimits")));
    assert.equal(list.mock.callCount(), 0);
    assert.ok(!field("calendarProvider") && !field("email") && !field("password") && !field("url") && !field("alias"));
    await click("serverAccount.macChoose");
    assert.equal(list.mock.callCount(), 1);
    assert.equal(radio("holidays").disabled, true);
    assert.ok(radio("holidays").labels[0].textContent.includes(text("serverAccount.macReadOnly")));
    assert.ok(radio("personal").labels[0].textContent.includes("Google"));
    assert.ok(radio("work").labels[0].textContent.includes("Exchange"));
    assert.ok(dialog().querySelector("button[type=submit]").disabled);
    await act(async () => radio("work").click());
    await change("alias", "Office");
    await click("serverAccount.macRefresh");
    assert.ok(!field("alias") && !radio("work").checked);
    await act(async () => radio("personal").click());
    assert.equal(field("alias").value, "");
    await change("alias", " Home ");
    assert.equal(mac.mock.callCount(), 0);
    assert.ok(dialog().textContent.includes(text("serverAccount.macConfirmHint")));
    await submit();
    assert.deepEqual(mac.mock.calls[0].arguments, [{ id: "personal", alias: "Home" }]);
    assert.equal(connect.mock.callCount(), 0);
    assert.ok(dialog().textContent.includes("Home"));
    await click("serverAccount.macAnother");
    assert.ok(!radio("personal") && !field("alias"));
    assert.equal(list.mock.callCount(), 2);
    await click("serverAccount.macChoose");
    await act(async () => radio("work").click());
    await change("alias", "Office");
    await submit();
    assert.deepEqual(mac.mock.calls[1].arguments, [{ id: "work", alias: "Office" }]);
    assert.ok(dialog().textContent.includes("Home") && dialog().textContent.includes("Office"));
    assert.equal(opened.mock.callCount(), 0);
    assert.equal(hosted.mock.callCount(), 0);
    assert.equal(connect.mock.callCount(), 0);
  });
}

test("Mac calendar permission, read-only lists and failed confirmations recover without exposing raw errors", async t => {
  const { api, text, click } = await setup(t, "mac-calendar", { locale: "bg" });
  const { ApiError } = await import("../src/lib/api.ts");
  const list = t.mock.method(api, "listMacCalendars", async () => { throw new ApiError("private-fixture", 403); });
  const mac = t.mock.method(api, "connectMacCalendar", async () => { throw new Error("private-fixture"); });
  await click("serverAccount.macChoose");
  assert.equal(alert(), text("serverAccount.macPermissionDenied"));
  assert.ok(!dialog().textContent.includes("private-fixture"));
  list.mock.mockImplementation(async () => ({ calendars: [localCalendars[0]] }));
  await click("common.tryAgain");
  assert.ok(dialog().textContent.includes(text("serverAccount.macNoWritable")));
  assert.ok(!dialog().querySelector("button[type=submit]") && radio("holidays").disabled);
  list.mock.mockImplementation(async () => ({ calendars: localCalendars }));
  await click("serverAccount.macRefresh");
  await act(async () => radio("work").click());
  await submit();
  assert.equal(alert(), text("serverAccount.macConnectFailed"));
  assert.ok(!dialog().textContent.includes("private-fixture"));
  assert.equal(mac.mock.callCount(), 1);
  assert.ok(!radio("work") && !dialog().querySelector("button[type=submit]"));
  await click("serverAccount.macRefresh");
  assert.ok(!radio("work").checked);
  assert.equal(alert(), undefined);
});

test("Mac Calendar distinguishes cancellation, a revoked OS permission and an enrollment that stays off", async t => {
  const { api, text, click, ready, active } = await setup(t, "mac-calendar");
  const { ApiError } = await import("../src/lib/api.ts");
  t.mock.method(api, "listMacCalendars", async () => ({ calendars: localCalendars }));
  const mac = t.mock.method(api, "connectMacCalendar", async () => { throw new ApiError("private-fixture", 409); });
  const enable = t.mock.method(api, "setEnabled", async () => ({}));
  const choose = async key => {
    await click(key);
    await act(async () => radio("work").click());
    await submit();
  };
  await choose("serverAccount.macChoose");
  assert.ok(dialog().textContent.includes(text("serverAccount.macCancelled")));
  assert.ok(!alert() && !radio("work"));
  mac.mock.mockImplementation(async () => { throw new ApiError("private-fixture", 403); });
  await choose("serverAccount.macRefresh");
  assert.equal(alert(), text("serverAccount.macPermissionDenied"));
  mac.mock.mockImplementation(async () => ({
    accountId: "work", connection: { ...ready([active("work", "Office")]), state: "disabled" },
  }));
  await choose("common.tryAgain");
  assert.ok(dialog().textContent.includes(text("connectDialog.turnBackOnTitle")));
  assert.equal(enable.mock.callCount(), 0);
  await click("connectDialog.keepOff");
  assert.equal(enable.mock.callCount(), 0);
});

for (const remote of [false, true]) {
  test("Standalone Mac Calendar never requests access when " + (remote ? "remote" : "unsupported"), async t => {
    const { api, text, click } = await setup(t, "mac-calendar", { remote, mac: false });
    assert.equal(api.macCalendarStatus.mock.callCount(), remote ? 0 : 1);
    assert.ok(dialog().textContent.includes(text(remote ? "serverAccount.macHost" : "serverAccount.macUnavailable")));
    assert.ok(!dialog().textContent.includes(text("serverAccount.macChoose")));
    assert.ok(!dialog().querySelector("a,input,select"));
    await click("common.close");
    assert.ok(!dialog());
  });
}

test("iCloud connects in the picker with an Apple app password, then offers another direct Apple account", async t => {
  const { connect, click, useApp, text } = await calendarSetup(t, "bg", false);
  const email = mailbox("gmail.com");
  await chooseCalendar("icloud");
  checkAppPasswordLink("https://account.apple.com/");
  await change("email", email);
  assert.ok(!field("url") && !field("calendarUsername"));
  await change("password", "abcd-efgh-ijkl-mnop");
  await change("alias", "Apple");
  await submit();
  assert.deepEqual(connect.mock.calls[0].arguments, ["icloud-calendar", {
    email, alias: "Apple", password: "abcd-efgh-ijkl-mnop",
  }]);
  assert.equal(useApp.getState().connectApp, "icloud-calendar");
  assert.ok(dialog().textContent.includes(text("connectDialog.titleReady", "iCloud Calendar")));
  assert.ok(dialog().textContent.includes("Apple"));
  checkDirectCalendar();
  await click("connections.addAnotherAccount");
  assert.equal(useApp.getState().connectApp, "icloud-calendar");
  assert.equal(dialog().querySelector('input[type="email"]').value, "");
  assert.equal(dialog().querySelector('input[type="password"]').value, "");
  checkDirectCalendar();
});

test("A disabled iCloud connection cannot be bypassed through the direct picker", async t => {
  const { useApp, connect, text, click } = await calendarSetup(t);
  await act(async () => useApp.getState().set({
    connections: useApp.getState().connections.map(c => c.app === "icloud-calendar" ? { ...c, state: "disabled", userDisabled: true } : c),
  }));
  await chooseCalendar("icloud");
  assert.ok(dialog().textContent.includes(text("serverAccount.appleDisabled")));
  assert.ok(!field("password") && !field("email") && !dialog().querySelector("button[type=submit]"));
  await click("connectDialog.turnBackOnTitle", "iCloud Calendar");
  assert.equal(useApp.getState().connectApp, "icloud-calendar");
  assert.equal(connect.mock.callCount(), 0);
});

test("Fastmail and Yahoo offer app password links and fixed servers for separate accounts", async t => {
  const { click, connect, text } = await calendarSetup(t, "pt-BR");
  const profiles = [
    ["fastmail", first, "https://caldav.fastmail.com/", "https://app.fastmail.com/settings/security/devicekeys"],
    ["yahoo", mailbox("yahoo.com"), "https://caldav.calendar.yahoo.com/", "https://login.yahoo.com/account/security"],
  ];
  for (const [i, [calendarProvider, email, caldavUrl, help]] of profiles.entries()) {
    await chooseCalendar(calendarProvider);
    checkAppPasswordLink(help);
    assert.ok(dialog().textContent.includes(text(calendarProvider === "fastmail" ? "serverAccount.fastmailHint" : "serverAccount.yahooHint")));
    await change("email", email);
    assert.ok(!field("url") && !field("calendarUsername"));
    assert.equal(field("password").value, "");
    assert.equal(field("alias").value, "");
    const alias = "Calendar " + i;
    await change("alias", alias);
    await change("password", "sample");
    await submit();
    assert.deepEqual(connect.mock.calls[i].arguments, ["caldav-calendar", {
      email, alias, password: "sample", calendarProvider, caldavUrl,
    }]);
    await click("connections.addAnotherAccount");
    calendarPicker();
  }
  assert.ok(dialog().textContent.includes("Calendar 0") && dialog().textContent.includes("Calendar 1"));
});

test("Custom and Nextcloud calendars require HTTPS and store the intended endpoint for each account", async t => {
  const { text, connect, click } = await calendarSetup(t, "bg");
  const profiles = [
    ["custom", first, calendarUrl, calendarUrl],
    ["nextcloud", second, "https://cloud.example.test/team/", "https://cloud.example.test/team/remote.php/dav/"],
  ];
  for (const [i, [calendarProvider, email, url, caldavUrl]] of profiles.entries()) {
    await chooseCalendar(calendarProvider);
    await change("email", email);
    for (const bad of [
      "http://calendar.example.test", "https://127.0.0.1/", url + "?q=test", "https://user@calendar.example.test/",
      "calendar.google.com", "https://outlook.office.com/calendar/",
    ]) {
      await change("url", bad);
      assert.ok(!dialog().querySelector("a"), "An invalid server must not generate a security settings link");
      await change("password", "sample");
      await submit();
      checkDirectCalendar();
      assert.equal(alert(), text("serverAccount.badCalendar"));
    }
    assert.equal(connect.mock.callCount(), i);
    await change("url", url);
    const login = calendarProvider === "nextcloud" ? { calendarUsername: "calendar-fixture" } : {};
    if (calendarProvider === "nextcloud") {
      checkAppPasswordLink("https://cloud.example.test/team/index.php/settings/user/security");
      await change("calendarUsername", login.calendarUsername);
    }
    assert.equal(field("password").value, "");
    await change("password", "sample");
    await change("alias", "Calendar " + i);
    await submit();
    assert.deepEqual(connect.mock.calls[i].arguments, ["caldav-calendar", {
      email, alias: "Calendar " + i, password: "sample", calendarProvider, caldavUrl, ...login,
    }]);
    await click("connections.addAnotherAccount");
    calendarPicker();
  }
  assert.ok(dialog().textContent.includes(first) && dialog().textContent.includes(second));
});

test("A known address in custom setup offers its matching provider without sharing secrets or switching silently", async t => {
  const { text, click, connect, opened } = await calendarSetup(t);
  for (const [domain, provider] of [
    ["icloud.com", "icloud"],
    ["fastmail.com", "fastmail"], ["yahoo.com", "yahoo"],
  ]) {
    await chooseCalendar("custom");
    await change("email", first);
    await change("url", calendarUrl);
    await change("password", "sample");
    await change("email", mailbox(domain));
    assert.equal(field("calendarProvider").value, "custom");
    assert.equal(field("password").value, "");
    assert.ok(field("url"));
    checkDirectCalendar();
    const name = [...field("calendarProvider").options].find(o => o.value === provider).textContent;
    assert.ok(dialog().textContent.includes(text("serverAccount.useProvider", name)));
    await click("serverAccount.useProvider", name);
    assert.equal(field("calendarProvider").value, provider);
    assert.ok(!field("url") && !field("password")?.value);
    assert.equal(field("email").value, mailbox(domain));
    checkDirectCalendar();
  }
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(opened.mock.callCount(), 0);
});

test("A conflicting address hides the selected provider’s app password prompt until the user chooses a matching provider", async t => {
  const { connect, click, opened } = await calendarSetup(t, "pt-BR");
  for (const [source, domain, target] of [["fastmail", "yahoo.com", "yahoo"], ["yahoo", "fastmail.com", "fastmail"]]) {
    await chooseCalendar(source);
    await change("email", first);
    await change("password", "sample");
    await change("email", mailbox(domain));
    assert.equal(field("calendarProvider").value, source);
    assert.ok(!field("password") && !field("alias") && !dialog().querySelector("a"));
    const name = [...field("calendarProvider").options].find(o => o.value === target).textContent;
    await click("serverAccount.useProvider", name);
    assert.equal(field("calendarProvider").value, target);
    assert.ok(!field("password")?.value);
  }
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(opened.mock.callCount(), 0);
});

test("Nextcloud accepts a contact email from another provider and keeps its optional login private", async t => {
  const { connect } = await calendarSetup(t);
  const email = mailbox("gmail.com");
  await chooseCalendar("nextcloud");
  await change("email", email);
  await change("url", "https://cloud.example.test/remote.php/dav/");
  await change("calendarUsername", "private-user");
  await change("alias", "Personal");
  await change("password", "sample");
  await chooseCalendar("custom");
  assert.equal(field("email").value, "");
  assert.ok(!field("alias")?.value && !field("url")?.value && !field("password")?.value);
  assert.ok(!field("calendarUsername"));
  await chooseCalendar("nextcloud");
  await change("email", email);
  await change("url", "cloud.example.test");
  checkAppPasswordLink("https://cloud.example.test/index.php/settings/user/security");
  assert.equal(field("calendarUsername").value, "");
  assert.equal(field("password").value, "");
  await change("password", "sample");
  await submit();
  assert.equal(connect.mock.callCount(), 1);
  const [, input] = connect.mock.calls[0].arguments;
  assert.equal(input.calendarProvider, "nextcloud");
  assert.equal(input.calendarUsername, undefined);
  assert.equal(input.caldavUrl, "https://cloud.example.test/remote.php/dav/");
  assert.equal(input.email, email);
});

test("CalDAV redacts failed requests and clears secrets on retry or provider change", async t => {
  const { api, text } = await setup(t, "caldav-calendar", { locale: "pt-BR" });
  const connect = t.mock.method(api, "connectDirect", async (_, data) => { throw new Error(data.password); });
  await chooseCalendar("custom");
  await change("email", first);
  await change("url", calendarUrl);
  await change("password", "private-fixture");
  await submit();
  assert.equal(alert(), text("serverAccount.calendarFailed"));
  assert.equal(field("password").value, "");
  assert.ok(!dialog().textContent.includes("private-fixture"));
  await change("password", "sample");
  await chooseCalendar("fastmail");
  await change("email", first);
  assert.equal(field("password").value, "");
  assert.ok(!field("url"));
  assert.equal(connect.mock.callCount(), 1);
});

for (const remote of [true, false]) {
  test("Outlook offers hosted sign-in explicitly when " + (remote ? "remote" : "direct sign-in is unavailable"), async t => {
    const { api, useApp, opened, click, text } = await setup(t, "imap-mail", { remote, locale: "pt-BR" });
    const status = t.mock.method(api, "microsoftMailStatus", async () => ({ available: false }));
    await change("email", mailbox("hotmail.com"));
    assert.equal(field("provider").value, "outlook");
    assert.match(dialog().textContent, /smtp-mail\.outlook\.com · 587 · STARTTLS/);
    assert.equal(status.mock.callCount(), remote ? 0 : 1);
    assert.ok(dialog().textContent.includes(text(remote ? "serverAccount.microsoftHost" : "serverAccount.microsoftHosted")));
    assert.ok(!field("password") && !field("alias"));
    assert.equal(opened.mock.callCount(), 0);
    await click("serverAccount.hosted", "Outlook");
    assert.equal(useApp.getState().connectApp, "outlook");
    assert.equal(useApp.getState().connectAddAnother, true);
  });
}

function authorization(tenant) {
  const params = new URLSearchParams({
    client_id: "fixture", state: "fixture", response_type: "code", response_mode: "query",
    scope: "offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send",
    redirect_uri: "http://localhost:54321/microsoft/mail", code_challenge: "fixture", code_challenge_method: "S256",
    prompt: "select_account",
  });
  return "https://login.microsoftonline.com/" + tenant + "/oauth2/v2.0/authorize?" + params;
}

test("Microsoft 365 uses provider sign-in and checks completion when the host regains focus", async t => {
  const { api, opened, ready, active, text } = await setup(t, "imap-mail");
  const url = authorization("organizations");
  t.mock.method(api, "microsoftMailStatus", async () => ({ available: true }));
  const start = t.mock.method(api, "startMicrosoftMail", async () => ({ id: "flow", url }));
  const poll = t.mock.method(api, "pollMicrosoftMail", async () => ({ status: "done", connection: ready([active(first, "Work")]) }));
  const cancel = t.mock.method(api, "cancelMicrosoftMail", async () => ({}));
  await change("email", first);
  await change("password", "sample");
  await change("provider", "microsoft365");
  assert.ok(!field("password"));
  assert.match(dialog().textContent, /smtp\.office365\.com · 587 · STARTTLS/);
  await change("alias", "Work");
  await submit();
  assert.deepEqual(start.mock.calls[0].arguments, [{ mailProvider: "microsoft365", email: first, alias: "Work" }]);
  assert.deepEqual(opened.mock.calls[0].arguments, [url, "_blank", "noopener,noreferrer"]);
  assert.equal(dialog().querySelector("a").href, url);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  assert.deepEqual(poll.mock.calls[0].arguments, ["flow"]);
  assert.ok(dialog().textContent.includes(text("connectDialog.titleReady")));
  assert.equal(cancel.mock.callCount(), 0);
});

test("Microsoft rejects wrong tenants and extra scopes and cancels dismissed attempts even when the link arrives late", async t => {
  const { api, opened, click, text } = await setup(t, "imap-mail");
  t.mock.method(api, "microsoftMailStatus", async () => ({ available: true }));
  const late = Promise.withResolvers();
  let result = { id: "bad", url: authorization("organizations") };
  t.mock.method(api, "startMicrosoftMail", async () => result);
  const cancel = t.mock.method(api, "cancelMicrosoftMail", async () => ({}));
  await change("email", mailbox("outlook.com"));
  await submit();
  assert.equal(alert(), text("connectDialog.badUrl"));
  result = { id: "broad", url: authorization("consumers").replace("offline_access", "offline_access+Mail.Read") };
  await submit();
  assert.equal(alert(), text("connectDialog.badUrl"));
  result = late.promise;
  await submit();
  await click("common.cancel");
  await act(async () => late.resolve({ id: "late", url: authorization("consumers") }));
  assert.equal(opened.mock.callCount(), 0);
  assert.deepEqual(cancel.mock.calls.map(c => c.arguments), [["bad"], ["broad"], ["late"]]);
});
