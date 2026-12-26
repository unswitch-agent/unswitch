// Calendar and Inbox keep themselves up to date, inside the real app: when the window looks, and what a look leaves alone.
// When an account is due is decided by the server, see page-sources.test.ts and page-routes.test.ts.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, applyServerEvent, builtIn, db, main, named, now, open, press, until, window } from "./helpers/app-ui.mjs";

let pageApi, writeStart;
before(async () => {
  globalThis.AbortController = window.AbortController;
  ({ pageApi } = await import("../src/features/pages/pageApi.ts"));
  ({ writeStart } = await import("../shared/start-layout.ts"));
  await Promise.all([import("../src/features/pages/MailWriter.tsx"), import("../src/features/pages/KeepCurrent.ts"), import("../src/features/pages/PageCount.tsx")]);
});
beforeEach(() => window.localStorage.clear());

const all = (query, root = document) => [...root.querySelectorAll(query)];
const plain = value => JSON.parse(JSON.stringify(value));
const dialog = () => $('[role="dialog"]');
const hosted = { "google-calendar": "ca_calendar_primary", gmail: "ca_gmail_primary" };
const known = name => hosted[name] ? { app: name, accountId: hosted[name] } : { app: name, accountId: `${name}-1`, connectedAt: 5 };
const connections = (...names) => db.resetUser(db.LOCAL_USER).connections.map(conn => names.includes(conn.app)
  ? { ...conn, state: "ready", accounts: [{ id: `${conn.app}-1`, label: `${conn.app}@example.test`, status: "active", connectedAt: 5, ...(hosted[conn.app] ? { composioId: hosted[conn.app] } : {}) }] } : conn);
const hour = 3_600_000;
const event = (title, more = {}) => ({ id: title, title, start: new Date(now).toISOString(), end: new Date(now + hour).toISOString(), ref: { key: title, version: "1", start: "x" }, ...more });
const post = (id, from, subject, more = {}) => ({ id, ref: JSON.stringify(["INBOX", id, "7"]), from, subject, address: `${from.toLowerCase()}@example.test`, at: new Date(now - hour).toISOString(), ...more });
const days = (name, events, more = {}) => ({ ...known(name), events, checkedAt: Date.now(), can: ["create", "edit", "delete"], ...more });
const box = (name, messages, more = {}) => ({ ...known(name), messages, checkedAt: Date.now(), ...more });
const calendarOf = (revision, ...sources) => ({ sources, revision });
const both = (calendar = calendarOf(1), inbox = calendarOf(1)) => ({ calendar, inbox });
const arrives = page => act(async () => applyServerEvent({ type: "page", page }, app.setState));
const type = (input, value) => act(async () => {
  Object.getOwnPropertyDescriptor(input.constructor.prototype, "value").set.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const labelled = (name, root = document) => { const label = all("label", root).find(node => node.textContent.trim() === name); return label && document.getElementById(label.htmlFor); };

/** Opens the app with a clock that the test moves by hand. */
async function start(t, { path, answer = page => app.getState().pages[page], ...state }) {
  const turns = new Set(), refresh = t.mock.method(api, "refreshPage", async (...asked) => answer(...asked));
  t.mock.method(window, "setInterval", (run, every) => { if (every === 60_000) turns.add(run); return run; });
  t.mock.method(window, "clearInterval", run => { turns.delete(run); });
  t.mock.method(api, "macCalendarStatus", async () => ({ available: true }));
  await open(t, { path, tiles: builtIn, ...state });
  return { refresh, minute: () => act(async () => { for (const run of turns) run(); }) };
}
const calls = refresh => { const list = plain(refresh.mock.calls.map(call => call.arguments)); refresh.mock.resetCalls(); return list; };
const hidden = async value => {
  Object.defineProperty(document, "hidden", { configurable: true, value });
  await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
};

describe("when the window looks", () => {
  it("looks each minute and says where the person is", async t => {
    const pages = both(calendarOf(3, days("google-calendar", [event("Dentist")])), calendarOf(4, box("gmail", [post("w1", "Ana", "Dinner")])));
    const wall = names => writeStart({ tabs: ["start"], tiles: names.map(name => ({ name, size: "wide" })) });
    for (const [name, path, settings, calendar, inbox] of [
      ["the Calendar page", "/calendar", {}, "page", "elsewhere"],
      ["the Inbox page", "/inbox", {}, "elsewhere", "page"],
      ["Start", "/start", {}, "start", "start"],
      ["Start with the brief only", "/start", { startLayout: wall(["brief"]) }, "start", "elsewhere"],
      ["Start without them", "/start", { startLayout: wall(["notes"]) }, "elsewhere", "elsewhere"],
      ["another page", "/files", {}, "elsewhere", "elsewhere"],
    ]) await t.test(name, async t => {
      const { refresh, minute } = await start(t, { path, settings, connections: connections("google-calendar", "gmail"), pages });
      const expected = [["calendar", { seen: calendar, have: 3 }], ["inbox", { seen: inbox, have: 4 }]];
      await until(() => refresh.mock.callCount() === 2, "it looked at once");
      assert.deepEqual(calls(refresh), expected);
      await minute();
      assert.deepEqual(calls(refresh), expected, "and a minute later, once for the whole app");
    });
  });

  it("asks nothing while the window is hidden, and looks at once when it is back", async t => {
    const { refresh, minute } = await start(t, { path: "/calendar", connections: connections("mac-calendar"), pages: both(calendarOf(1, days("mac-calendar", []))) });
    t.after(() => { delete document.hidden; });
    await until(() => refresh.mock.callCount() === 1, "it looked");
    calls(refresh);
    await hidden(true);
    await minute();
    await minute();
    assert.equal(refresh.mock.callCount(), 0);
    await hidden(false);
    assert.deepEqual(calls(refresh), [["calendar", { seen: "page", have: 1 }]]);
  });

  it("asks nothing when no account is shown", async t => {
    const { refresh, minute } = await start(t, { path: "/inbox", connections: connections("imap-mail"), pages: both() });
    await minute();
    assert.equal(refresh.mock.callCount(), 0);
  });

  it("has an open folder follow along", async t => {
    const { minute } = await start(t, { path: "/inbox", connections: connections("imap-mail"), pages: both(undefined, calendarOf(1, box("imap-mail", [post("n1", "Ana", "Dinner")]))) });
    t.mock.method(pageApi, "folders", async () => ({ folders: [{ ref: "Travel", name: "Travel" }] }));
    let list = [post("f1", "Air", "Itinerary")], at = Date.now();
    const look = t.mock.method(pageApi, "folder", async () => ({ messages: list, checkedAt: at }));
    await until(() => main().includes("Dinner"), "the inbox is shown");
    await act(async () => all("#main button").find(node => node.textContent.startsWith("Folders")).dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0 })));
    const item = () => all('[role^="menuitem"]').find(node => node.textContent.includes("Travel"));
    await until(item, "the folders are listed");
    await act(async () => item().click());
    await until(() => main().includes("Itinerary"), "the folder is shown");
    look.mock.resetCalls();
    list = [post("f2", "Air", "New gate"), ...list]; at++;
    await minute();
    await until(() => main().includes("New gate"), "what is new is there by itself");
    assert.deepEqual(plain(look.mock.calls.map(call => call.arguments)), [[known("imap-mail"), "Travel", { due: true }]]);
    look.mock.mockImplementation(async () => { throw new Error("offline"); });
    await minute();
    assert.ok(main().includes("New gate") && !named("Try again"), "nobody asked, so nothing is said");
  });
});

describe("what a look changes", () => {
  it("draws nothing again when there is no news, and says in calm words that all is well", async t => {
    const old = Date.now() - 20 * 60_000;
    let answer = { revision: 5, looked: [{ ...known("mac-calendar"), checkedAt: old }] };
    const { minute } = await start(t, { path: "/calendar", connections: connections("mac-calendar"), pages: both(calendarOf(5, days("mac-calendar", [event("Dentist")], { checkedAt: old }))), answer: () => answer });
    const line = () => all("#main button").find(node => node.textContent.startsWith("1 calendar")).textContent;
    await until(() => /Dentist/.test(main()), "it is shown");
    assert.equal(line(), "1 calendar · checked 20 min ago");
    const { pages } = app.getState();
    answer = { revision: 5, looked: [{ ...known("mac-calendar"), checkedAt: Date.now() }] };
    await minute();
    assert.equal(line(), "1 calendar · Up to date");
    assert.equal(app.getState().pages, pages, "the page is the very same");
    await arrives({ calendar: calendarOf(4, days("mac-calendar", [event("Yesterday’s news")])) });
    assert.equal(app.getState().pages, pages, "an older answer that comes late is left aside");
    await arrives({ calendar: calendarOf(6, days("mac-calendar", [event("Dentist, moved")], { problem: "unreachable", checkedAt: old })) });
    assert.ok(main().includes("Dentist, moved") && main().includes("didn’t answer"));
  });

  it("never brings back what was just deleted, whatever arrives first", async t => {
    const rows = [post("u1", "Ana", "Dinner"), post("u2", "Bo", "Lunch", { unread: true })], page = (revision, messages) => ({ inbox: calendarOf(revision, box("imap-mail", messages)) });
    await start(t, { path: "/inbox", connections: connections("imap-mail"), pages: both(undefined, page(1, rows).inbox) });
    const answers = [];
    t.mock.method(pageApi, "changeMail", () => new Promise((resolve, reject) => answers.push({ resolve, reject })));
    const row = name => all("#main .uc-inbox-list li").find(node => node.textContent.includes(name));
    await until(() => row("Dinner"), "the list is shown");
    await act(async () => named("Delete", row("Dinner")).click());
    await act(async () => named("Mark as read", row("Lunch")).click());
    const settled = what => assert.deepEqual([!!row("Dinner"), row("Lunch").hasAttribute("data-unread")], [false, false], what);
    settled("both are done at once");
    await arrives(page(2, [post("u3", "Cy", "Tea"), ...rows]));
    assert.ok(row("Tea"), "new mail is there");
    settled("a look from before the change says nothing about it");
    await act(async () => { answers[1].resolve({ ok: true, revision: 5 }); answers[0].resolve({ ok: true, revision: 4 }); });
    await arrives(page(3, [post("u3", "Cy", "Tea"), ...rows]));
    settled("nor does one that comes after the account said yes");
    await arrives(page(5, [post("u3", "Cy", "Tea"), post("u2", "Bo", "Lunch")]));
    settled("the app has it now");
    await arrives(page(6, [post("u3", "Cy", "Tea"), ...rows]));
    assert.ok(row("Dinner") && row("Lunch").hasAttribute("data-unread"), "what happens after that, elsewhere, counts again");
  });

  it("keeps the open message, the ticks and a half-written answer", async t => {
    const rows = [post("k1", "Ana", "Dinner"), post("k2", "Bo", "Lunch"), post("k3", "Cy", "Tea")], page = (revision, messages, more) => ({ inbox: calendarOf(revision, box("imap-mail", messages, more)) });
    await start(t, { path: "/inbox", connections: connections("imap-mail"), pages: both(undefined, page(1, rows).inbox) });
    t.mock.method(pageApi, "openMessage", async () => ({ text: "Eight o’clock?", links: [], files: [] }));
    const order = () => all("#main [data-message]").map(node => node.dataset.message);
    await until(() => order().length === 3, "the list is shown");
    for (const name of ["Ana, Dinner", "Cy, Tea"]) await act(async () => named(`Choose ${name}`).click());
    await act(async () => $('[data-message="k2"]').click());
    await until(() => main().includes("Eight o’clock?"), "the message is open");
    const reader = $(".uc-reader h3");
    await arrives(page(2, [post("k4", "Di", "Cake"), rows[0]]));
    assert.deepEqual(order(), ["k4", "k2", "k1"], "the open one stays, although it was filed away elsewhere");
    assert.ok(reader.isConnected && main().includes("Eight o’clock?"));
    assert.match($(".uc-chosen").textContent, /1 chosen/);
    await press("Reply");
    await until(() => dialog()?.querySelector(".tiptap"), "the answer is open");
    await arrives(page(3, [rows[0]], { problem: "unreachable" }));
    assert.ok(dialog()?.querySelector(".tiptap"), "a hiccup of the account doesn't close it");
    await press("Discard", dialog());
    await arrives(page(4, [rows[0]]));
    await act(async () => $('[data-message="k1"]').click());
    assert.deepEqual(order(), ["k1"], "it goes when another one is opened");
  });

  it("keeps an open event as it was when it was opened", async t => {
    await start(t, { path: "/calendar", connections: connections("mac-calendar"), pages: both(calendarOf(1, days("mac-calendar", [event("Dentist")]))) });
    const change = t.mock.method(pageApi, "changeEvent", async () => calendarOf(9, days("mac-calendar", [])));
    const button = () => all("#main .uc-event").find(node => node.textContent.includes("Dentist"));
    await until(button, "it is shown");
    await act(async () => { for (const [name, detail] of [["click", 1], ["click", 2], ["dblclick", 2]]) button().dispatchEvent(new window.MouseEvent(name, { bubbles: true, detail })); });
    await until(dialog, "its details are open");
    await type(labelled("Title", dialog()), "Dentist at noon");
    await arrives({ calendar: calendarOf(2, days("mac-calendar", [], { problem: "unreachable" })) });
    assert.equal(labelled("Title", dialog()).value, "Dentist at noon");
    await press("Save", dialog());
    assert.deepEqual(plain(change.mock.calls[0].arguments[0].ref), event("Dentist").ref, "the account decides whether that version is still there");
  });

  it("leaves the rows on screen where they are when mail arrives above them", async t => {
    const rows = Array.from({ length: 20 }, (_, index) => post(`s${index}`, "Ana", `Note ${index}`)), page = (revision, messages) => ({ inbox: calendarOf(revision, box("imap-mail", messages)) });
    await start(t, { path: "/inbox", connections: connections("imap-mail"), pages: both(undefined, page(1, rows).inbox) });
    await until(() => $("#main [data-message]"), "the list is shown");
    // Rows of 50 below a head of 100, in a window of 400.
    const scroller = $("#main [data-message]").closest(".page-scroll"), rect = (top, height) => ({ top, height, bottom: top + height });
    t.mock.method(window.HTMLElement.prototype, "getBoundingClientRect", function () {
      if (this === scroller) return rect(0, 400);
      const index = all("[data-message]", scroller).indexOf(this);
      return index < 0 ? rect(0, 0) : rect(100 + index * 50 - scroller.scrollTop, 50);
    });
    await arrives(page(2, [post("new-1", "Bo", "First"), ...rows]));
    assert.equal(scroller.scrollTop, 0, "at the top, what is new is there to be seen");
    scroller.scrollTop = 320;
    await arrives(page(3, [post("new-3", "Bo", "Third"), post("new-2", "Bo", "Second"), post("new-1", "Bo", "First"), ...rows]));
    assert.equal(scroller.scrollTop, 420);
    await arrives(page(4, rows));
    assert.equal(scroller.scrollTop, 270, "also when some above them go");
  });
});
