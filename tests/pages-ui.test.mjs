// Calendar, Inbox and Tasks with the person's own accounts and note, inside the real app. What the server decides is in calendar-page.test.ts and inbox-page.test.ts.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, builtIn, db, main, named, now, open, press, until, wait, window } from "./helpers/app-ui.mjs";

let pageApi;
before(async () => { ({ pageApi } = await import("../src/features/pages/pageApi.ts")); });

const all = (query, root = document) => [...root.querySelectorAll(query)];
const labels = { "mac-calendar": "Family", "caldav-calendar": "Work", "google-calendar": "alex@example.test", "imap-mail": "alex@example.test", gmail: "alex@work.example" };
const hosted = { "google-calendar": "ca_calendar_primary", gmail: "ca_gmail_primary" };
/** The seeded connections, with some of them signed in. */
const connections = (states = {}) => db.resetUser(db.LOCAL_USER).connections.map(conn => {
  const state = states[conn.app];
  return state ? { ...conn, state: state === "expired" ? "ready" : state, accounts: [{ id: `${conn.app}-1`, label: labels[conn.app], status: state === "expired" ? "expired" : "active", connectedAt: 5,
    ...(conn.connector === "direct" ? {} : { composioId: hosted[conn.app] }) }] } : conn;
});
const known = name => hosted[name] ? { app: name, accountId: hosted[name] } : { app: name, accountId: `${name}-1`, connectedAt: 5 };
const hour = 3_600_000;
const event = (title, hours = 1) => ({ title, start: new Date(now + hours * hour).toISOString(), end: new Date(now + (hours + 1) * hour).toISOString() });
const source = (name, events, more = {}) => ({ ...known(name), events, checkedAt: now, ...more });
const pages = (...sources) => ({ calendar: { sources }, inbox: { sources: [] } });
const mail = (...sources) => ({ calendar: { sources: [] }, inbox: { sources } });
const plain = value => JSON.parse(JSON.stringify(value));
const dialog = () => $('[role="dialog"]');
const type = (input, value) => act(async () => {
  Object.getOwnPropertyDescriptor(input.constructor.prototype, "value").set.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const labelled = (name, root = document) => { const label = all("label", root).find(node => node.textContent.trim() === name); return label && document.getElementById(label.htmlFor); };
const twice = node => act(async () => { for (const [name, detail] of [["click", 1], ["click", 2], ["dblclick", 2]]) node.dispatchEvent(new window.MouseEvent(name, { bubbles: true, detail })); });

async function calendar(t, { mac = true, answer = { sources: [] }, ...state } = {}) {
  t.mock.method(api, "macCalendarStatus", async () => ({ available: mac }));
  const refresh = t.mock.method(api, "refreshPage", async page => app.getState().pages[page]);
  const show = t.mock.method(api, "showOnPage", async () => answer);
  await open(t, { path: "/calendar", pages: pages(), ...state });
  await until(() => $("h1"), "the page is open");
  return { refresh, show };
}

beforeEach(() => window.localStorage.clear());

describe("the Calendar page", () => {
  it("offers what is free and private first when nothing is connected", async t => {
    for (const [mac, first] of [[true, "Mac Calendar"], [false, "CalDAV"]]) await t.test(first, async t => {
      const { refresh } = await calendar(t, { mac, connections: connections() });
      await until(() => all("#main li").some(row => row.textContent.includes("Recommended")) && !!named("Connect Mac Calendar") === mac, "the choices settled");
      const rows = all("#main li").filter(row => row.textContent.endsWith("Connect"));
      assert.match(rows[0].textContent, new RegExp(`^${first}Recommended`));
      assert.equal(rows.filter(row => row.textContent.includes("Recommended")).length, 1);
      assert.match(rows.at(-1).textContent, /^Outlook/);
      await press(`Connect ${first}`);
      assert.equal(app.getState().connectApp, mac ? "mac-calendar" : "caldav-calendar");
      assert.equal(refresh.mock.callCount(), 0, "nothing to read yet");
    });
  });

  it("offers the calendars that are connected already, and reads one only after the person says to show it", async t => {
    const answer = { sources: [source("mac-calendar", [event("Dentist")])] };
    const { refresh, show } = await calendar(t, { connections: connections({ "mac-calendar": "ready", "google-calendar": "ready" }), answer });
    await until(() => named("Show Family on the Calendar page"), "the offer is shown");
    assert.match(main(), /no new sign-in/);
    assert.ok(named("Show all 2"));
    assert.equal(refresh.mock.callCount(), 0);
    await press("Show Family on the Calendar page");
    await until(() => main().includes("Dentist"), "its events are shown");
    assert.deepEqual(plain(show.mock.calls[0].arguments), ["calendar", [known("mac-calendar")], true]);
    assert.ok(named("Show alex@example.test on the Calendar page"), "the other one is still offered above the events");
  });

  it("shows several with one press", async t => {
    const { show } = await calendar(t, { connections: connections({ "mac-calendar": "ready", "google-calendar": "ready" }) });
    await until(() => named("Show all 2"), "the offer is shown");
    await press("Show all 2");
    assert.deepEqual(plain(show.mock.calls[0].arguments), ["calendar", [known("mac-calendar"), known("google-calendar")], true]);
  });

  it("puts the offer aside, and keeps every calendar behind Add calendar", async t => {
    await calendar(t, { connections: connections({ "mac-calendar": "ready", "google-calendar": "ready" }), pages: pages(source("mac-calendar", [event("Dentist")])) });
    await until(() => named("Not now"), "the offer is shown");
    await press("Not now");
    assert.ok(!named("Show alex@example.test on the Calendar page"));
    await press("Add calendar");
    const dialog = $('[role="dialog"]');
    assert.deepEqual(all('[role="switch"]', dialog).map(node => node.getAttribute("aria-checked")), ["true", "false"]);
    assert.ok(named("Connect CalDAV", dialog), "others can be connected from here");
  });

  it("stops showing one from the same place", async t => {
    const { show } = await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [event("Dentist")])) });
    await until(() => main().includes("Dentist"), "its events are shown");
    await press("Add calendar");
    await act(async () => $('[role="dialog"] [role="switch"]').click());
    assert.deepEqual(plain(show.mock.calls[0].arguments), ["calendar", [known("mac-calendar")], false]);
  });

  it("gives each calendar its own color when there are several", async t => {
    const colors = () => new Set(all("#main .uc-event").map(node => node.dataset.shade));
    await t.test("one", async t => {
      await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [event("Dentist", 0)])) });
      await until(() => main().includes("Dentist"), "its events are shown");
      assert.deepEqual([...colors()], [undefined]);
    });
    await t.test("two", async t => {
      await calendar(t, { connections: connections({ "mac-calendar": "ready", "caldav-calendar": "ready" }), pages: pages(source("mac-calendar", [event("Dentist", 0)]), source("caldav-calendar", [event("Launch review", 0)])) });
      await until(() => main().includes("Launch review"), "both are shown");
      assert.equal(colors().size, 2);
      assert.deepEqual(all("#main .uc-calendars li").map(node => node.textContent), ["Family", "Work"]);
    });
  });

  it("names the account that failed and still shows the others", async t => {
    const cases = [
      ["account", "Work (CalDAV) needs you to sign in again.", "Reconnect"],
      ["unreachable", "Work (CalDAV) didn’t answer.", "Try again"],
      ["permission", "Work (CalDAV) is no longer allowed here, so what came from it was removed.", "Show it again"],
      ["off", "Work (CalDAV) is turned off in Connections, so nothing from it is shown.", "Open connection"],
    ];
    for (const [problem, text, button] of cases) await t.test(problem, async t => {
      const failed = source("caldav-calendar", problem === "permission" ? [] : [event("Old review", 2)], { problem });
      const { refresh, show } = await calendar(t, {
        connections: connections({ "mac-calendar": "ready", "caldav-calendar": problem === "off" ? "disabled" : problem === "account" ? "expired" : "ready" }),
        pages: pages(source("mac-calendar", [event("Dentist")]), failed),
      });
      await until(() => main().includes(text), "the account is named");
      assert.ok(main().includes("Dentist"));
      assert.equal(main().includes("Old review"), problem === "account" || problem === "unreachable");
      const before = refresh.mock.callCount();
      await press(button);
      if (problem === "account") assert.deepEqual([app.getState().connectApp, app.getState().connectAddAnother], ["caldav-calendar", true]);
      if (problem === "unreachable") assert.deepEqual(plain(refresh.mock.calls[before].arguments), ["calendar", { force: true }]);
      if (problem === "permission") assert.deepEqual(plain(show.mock.calls[0].arguments), ["calendar", [known("caldav-calendar")], true]);
    });
  });

  it("shows an event once when two accounts bring the same calendar, and offers to drop one", async t => {
    const same = ["One", "Two", "Three", "Four"].map((title, index) => event(`Same ${title}`, index + 1));
    const { show } = await calendar(t, { connections: connections({ "mac-calendar": "ready", "google-calendar": "ready" }), pages: pages(source("mac-calendar", same), source("google-calendar", same)) });
    await until(() => main().includes("look like the same calendar"), "it says so");
    await press("Keep only Mac Calendar");
    assert.deepEqual(plain(show.mock.calls[0].arguments), ["calendar", [known("google-calendar")], false]);
  });

  it("looks again when the page opens, and at once on Update now", async t => {
    const { refresh } = await calendar(t, { connections: connections({ "google-calendar": "ready" }), pages: pages(source("google-calendar", [event("Dentist")])) });
    await until(() => refresh.mock.callCount() === 1, "it looked once");
    assert.deepEqual(plain(refresh.mock.calls[0].arguments), ["calendar", { free: false }]);
    await press("Update now");
    assert.deepEqual(plain(refresh.mock.calls[1].arguments), ["calendar", { force: true }]);
  });

  const own = (title, more = {}) => ({ id: title, ...event(title, 0), ref: { key: title, version: "1", start: "x" }, ...more });
  const can = ["create", "edit", "delete"];
  const button = title => all("#main .uc-event").find(node => node.textContent.includes(title));

  it("opens an event on a double click, and sends only what was changed", async t => {
    const change = t.mock.method(pageApi, "changeEvent", async () => pages(source("mac-calendar", [own("Dentist, moved")], { can })).calendar);
    const [saved] = [own("Dentist", { place: "Rua Augusta 12" })];
    await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [saved], { can })) });
    await until(() => button("Dentist"), "it is shown");
    await twice(button("Dentist"));
    await until(dialog, "its details are open");
    assert.equal(labelled("Place", dialog()).value, "Rua Augusta 12");
    assert.ok(named("Save", dialog()).disabled, "nothing is different yet");
    await type(labelled("Title", dialog()), "Dentist, moved");
    await press("Save", dialog());
    await until(() => button("Dentist, moved"), "the calendar follows");
    const [sent] = plain(change.mock.calls[0].arguments);
    assert.deepEqual([sent.do, sent.account, sent.ref, sent.only, sent.event.title, sent.event.start], ["edit", known("mac-calendar"), saved.ref, ["title"], "Dentist, moved", saved.start]);
    assert.equal(dialog(), null);
  });

  it("asks before it deletes one", async t => {
    const change = t.mock.method(pageApi, "changeEvent", async () => pages(source("mac-calendar", [], { can })).calendar);
    await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [own("Dentist")], { can })) });
    await until(() => button("Dentist"), "it is shown");
    await twice(button("Dentist"));
    await until(dialog, "its details are open");
    await press("Delete", dialog());
    assert.match(dialog().textContent, /Delete “Dentist” from your calendar\?/);
    assert.equal(change.mock.callCount(), 0);
    await press("Delete event", dialog());
    assert.equal(change.mock.calls[0].arguments[0].do, "delete");
  });

  it("adds an event to the calendar the person chooses", async t => {
    const change = t.mock.method(pageApi, "changeEvent", async () => pages(source("mac-calendar", [], { can })).calendar);
    await calendar(t, { connections: connections({ "mac-calendar": "ready", "google-calendar": "ready" }), pages: pages(source("mac-calendar", [own("Dentist")], { can }), source("google-calendar", [], { can: ["create"] })) });
    await until(() => named("New event"), "there is room for more");
    await press("New event");
    await until(dialog, "the form is open");
    assert.ok(named("Add event", dialog()).disabled, "it needs a title");
    await type(labelled("Title", dialog()), "Lunch");
    await press("Add event", dialog());
    const [sent] = plain(change.mock.calls[0].arguments);
    assert.deepEqual([sent.do, sent.account, sent.event.title], ["create", known("mac-calendar"), "Lunch"]);
    assert.equal(Date.parse(sent.event.end) - Date.parse(sent.event.start), hour);
  });

  it("says why an event can only be looked at", async t => {
    for (const [fixed, words] of [["repeats", /It repeats/], ["guests", /It has guests/], ["calendar", /can only be looked at/]]) await t.test(fixed, async t => {
      await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [own("Standup", { ref: undefined, fixed })], { can })) });
      await until(() => button("Standup"), "it is shown");
      await twice(button("Standup"));
      await until(dialog, "its details are open");
      assert.match(dialog().textContent, words);
      assert.ok(!named("Save", dialog()));
    });
  });

  it("sends the chosen event, or the days in view, along with what is typed", async t => {
    await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [own("Dentist")], { can })) });
    const chip = () => $(".composer-about").textContent;
    await until(() => button("Dentist"), "it is shown");
    assert.match(chip(), /, 1 event$/);
    await act(async () => button("Dentist").click());
    assert.equal(chip(), "“Dentist”");
  });
});

it("Start leaves out accounts that count against a limit", async t => {
  const refresh = t.mock.method(api, "refreshPage", async page => app.getState().pages[page]);
  await t.test("hosted", async t => {
    await open(t, { path: "/start", connections: connections({ "google-calendar": "ready" }), pages: pages(source("google-calendar", [event("Dentist")])) });
    await until(() => $(".start"), "Start is open");
    await act(async () => wait(20));
    assert.equal(refresh.mock.callCount(), 0);
  });
  await t.test("on this computer", async t => {
    await open(t, { path: "/start", connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [event("Dentist")])) });
    await until(() => refresh.mock.callCount() === 1, "it looked");
    assert.deepEqual(plain(refresh.mock.calls[0].arguments), ["calendar", { free: true }]);
  });
});

describe("the Inbox page", () => {
  const post = (id, from, subject, more = {}) => ({ id, from, subject, address: `${from.toLowerCase()}@example.test`, at: new Date(now - hour).toISOString(), ...more });
  const box = (name, messages, more = {}) => { const { events: _events, ...rest } = source(name, [], more); return { ...rest, messages }; };
  const inbox = async (t, { answer = { sources: [] }, ...state } = {}) => {
    const refresh = t.mock.method(api, "refreshPage", async page => app.getState().pages[page]);
    const show = t.mock.method(api, "showOnPage", async () => answer);
    const send = t.mock.method(app.getState(), "send", async () => assert.fail("no chat is needed"));
    await open(t, { path: "/inbox", pages: pages(), send, ...state });
    await until(() => $("h1"), "the page is open");
    return { refresh, show, send };
  };

  it("recommends the free and private one first, with nothing about prompts or schedules", async t => {
    await inbox(t, { connections: connections() });
    await until(() => named("Connect IMAP / SMTP"), "the choices are shown");
    const rows = all("#main li").filter(row => row.textContent.endsWith("Connect"));
    assert.match(rows[0].textContent, /^IMAP \/ SMTPRecommended/);
    assert.equal(rows.length, 6);
    assert.doesNotMatch(main(), /schedule|sample|example/i);
  });

  it("shows a mailbox that is connected already with one press, without a chat or a schedule", async t => {
    const { show, send } = await inbox(t, { connections: connections({ gmail: "ready" }), answer: { sources: [box("gmail", [post("m1", "Ana", "Dinner on Friday?", { unread: true })])] } });
    await until(() => named("Show alex@work.example in Inbox"), "the offer is shown");
    await press("Show alex@work.example in Inbox");
    await until(() => main().includes("Dinner on Friday?"), "its mail is shown");
    assert.deepEqual(plain(show.mock.calls[0].arguments), ["inbox", [known("gmail")], true]);
    assert.equal(send.mock.callCount(), 0);
  });

  it("reads the text only when the message is opened, and never runs what is in it", async t => {
    const read = t.mock.method(pageApi, "openMessage", async () => ({ text: "See https://example.com/menu. <img src=x onerror=alert(1)>", links: [{ label: "Pay now", href: "https://pay.example.net/x" }, { label: "Bad", href: "javascript:alert(1)" }], files: [{ name: "menu.pdf", part: "2", size: 9 }] }));
    await inbox(t, { connections: connections({ "imap-mail": "ready" }), pages: mail(box("imap-mail", [post("text-1", "Ana", "Dinner on Friday?"), post("text-2", "Tomás", "Notes")])) });
    await until(() => main().includes("Dinner on Friday?"), "the list is shown");
    assert.equal(read.mock.callCount(), 0);
    await act(async () => all("#main button").find(node => node.textContent.includes("Dinner on Friday?")).click());
    await until(() => main().includes("menu.pdf"), "the message is open");
    assert.deepEqual(read.mock.calls.map(call => call.arguments), [["text-1"]]);
    assert.equal($("#main .uc-reader img"), null);
    assert.deepEqual(all("#main .uc-reader a").map(node => node.getAttribute("href")), ["https://example.com/menu", "https://pay.example.net/x"]);
    assert.match(main(), /pay\.example\.net/, "a link says where it goes");
  });

  it("keeps the list when a message can't be opened, and tries again", async t => {
    let fail = true;
    t.mock.method(pageApi, "openMessage", async () => { if (fail) throw new Error("offline"); return { text: "Eight o’clock.", links: [], files: [] }; });
    await inbox(t, { connections: connections({ "imap-mail": "ready" }), pages: mail(box("imap-mail", [post("retry-1", "Ana", "Dinner on Friday?")])) });
    await until(() => main().includes("Dinner on Friday?"), "the list is shown");
    await act(async () => all("#main button").find(node => node.textContent.includes("Dinner on Friday?")).click());
    await until(() => main().includes("couldn’t be opened"), "it says so");
    fail = false;
    await press("Try again");
    await until(() => main().includes("Eight o’clock."), "the text is shown");
  });

  it("names the account that failed and still shows the other's mail", async t => {
    await inbox(t, { connections: connections({ "imap-mail": "ready", gmail: "ready" }), pages: mail(box("imap-mail", [post("a", "Ana", "Dinner on Friday?")]), box("gmail", [], { problem: "account" })) });
    await until(() => main().includes("alex@work.example (Gmail) needs you to sign in again."), "the account is named");
    assert.ok(main().includes("Dinner on Friday?"));
  });

  const mailbox = (t, messages, more) => inbox(t, { connections: connections({ "imap-mail": "ready" }), pages: mail(box("imap-mail", messages)), ...more });
  const at = (id, from, subject, more) => post(id, from, subject, { ref: JSON.stringify(["INBOX", id, "7"]), ...more });
  const openRow = subject => act(async () => all("#main button").find(node => node.textContent.includes(subject)).click());

  it("shows a message with its own formatting in a frame that can't run or load anything", async t => {
    t.mock.method(pageApi, "openMessage", async () => ({ text: "Hello", html: '<h1>Hello</h1><img data-picture="0">', pictures: ["https://news.example.com/a.png"], links: [], files: [] }));
    const load = t.mock.method(pageApi, "pictures", async () => ({ pictures: {} }));
    await mailbox(t, [at("rich-1", "News", "December")]);
    await until(() => main().includes("December"), "the list is shown");
    await openRow("December");
    await until(() => $("#main iframe"), "the message is open");
    const frame = $("#main iframe");
    assert.doesNotMatch(frame.getAttribute("sandbox"), /allow-(?:scripts|forms|top-navigation|modals|downloads)/);
    assert.match(frame.getAttribute("srcdoc"), /default-src 'none'; style-src 'unsafe-inline'; img-src data:/);
    assert.doesNotMatch(frame.getAttribute("srcdoc"), /news\.example\.com/);
    assert.equal(load.mock.callCount(), 0);
    await press("Show pictures");
    assert.deepEqual(load.mock.calls[0].arguments, [["https://news.example.com/a.png"]]);
  });

  it("answers and forwards from the page", async t => {
    t.mock.method(pageApi, "openMessage", async () => ({ text: "Eight?", to: "alex@example.test, Bo <bo@example.test>", own: "alex@example.test", messageId: "<one@example.test>", links: [], files: [{ name: "menu.pdf", part: "2" }] }));
    const mailed = t.mock.method(pageApi, "sendMail", async () => ({ ok: true }));
    const first = at("reply-1", "Ana", "Dinner");
    await mailbox(t, [first]);
    await until(() => main().includes("Dinner"), "the list is shown");
    await openRow("Dinner");
    await until(() => named("Reply all") && !named("Reply all").disabled, "the message is open");
    await press("Reply all");
    await until(dialog, "the answer is open");
    const text = labelled("Message", dialog());
    assert.match(text.value, /> Eight\?/);
    await type(text, "Yes." + text.value);
    await press("Send", dialog());
    await until(() => !dialog(), "it is sent");
    const [sent] = plain(mailed.mock.calls[0].arguments);
    assert.deepEqual([sent.account, sent.to, sent.subject, sent.answers, sent.forwards], [known("imap-mail"), "ana@example.test, Bo <bo@example.test>", "Re: Dinner", "<one@example.test>", undefined]);
    assert.match(sent.text, /^Yes\./);
    await press("Forward");
    await until(dialog, "the copy is open");
    assert.ok(named("Send", dialog()).disabled, "it needs someone to go to");
    await type(labelled("To", dialog()), "cy@example.test");
    await press("Send", dialog());
    await until(() => mailed.mock.callCount() === 2, "it is sent");
    assert.deepEqual([mailed.mock.calls[1].arguments[0].forwards, mailed.mock.calls[1].arguments[0].subject], [first.ref, "Fwd: Dinner"]);
  });

  it("deletes the ticked messages at once, and brings them back when the account says no", async t => {
    let fail;
    const change = t.mock.method(pageApi, "changeMail", () => new Promise((_, reject) => { fail = reject; }));
    const rows = [at("tick-1", "Ana", "Dinner"), at("tick-2", "Bo", "Lunch"), at("tick-3", "Cy", "Tea")];
    const { refresh } = await mailbox(t, rows);
    await until(() => main().includes("Tea"), "the list is shown");
    const before = app.getState().pages;
    for (const name of ["Choose Ana, Dinner", "Choose Cy, Tea"]) await act(async () => all("#main [role=checkbox]").find(node => node.getAttribute("aria-label") === name).click());
    assert.match(main(), /2 chosen/);
    assert.equal($(".composer-about").textContent, "2 messages");
    await press("Delete");
    assert.deepEqual(plain(change.mock.calls[0].arguments), [{ account: known("imap-mail"), do: "trash", refs: [rows[0].ref, rows[2].ref] }]);
    assert.ok(!main().includes("Dinner") && main().includes("Lunch"));
    refresh.mock.mockImplementation(async page => before[page]);
    await act(async () => fail(Object.assign(new Error("x"), { status: 409 })));
    await until(() => main().includes("Dinner"), "they are back");
    assert.equal(app.getState().toasts.length, 1);
  });

  it("opens the account's other folders", async t => {
    t.mock.method(pageApi, "folders", async () => ({ folders: [{ ref: "INBOX", name: "Inbox", role: "inbox" }, { ref: "Travel", name: "Travel", unread: 2 }] }));
    const look = t.mock.method(pageApi, "folder", async () => ({ messages: [at("far-1", "Air", "Itinerary")] }));
    await mailbox(t, [at("near-1", "Ana", "Dinner")]);
    await until(() => main().includes("Dinner"), "the inbox is shown");
    const menu = all("#main button").find(node => node.textContent.startsWith("Folders"));
    await act(async () => menu.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0 })));
    const item = () => all('[role^="menuitem"]').find(node => node.textContent.includes("Travel"));
    await until(item, "the folders are listed");
    await act(async () => item().click());
    await until(() => main().includes("Itinerary"), "the folder is shown");
    assert.deepEqual(plain(look.mock.calls[0].arguments), [known("imap-mail"), "Travel"]);
    assert.ok(!main().includes("Dinner"));
    assert.equal($(".composer-about").textContent, "Travel, 1 message");
  });

  it("changes nothing in an account that is set to reading only", async t => {
    t.mock.method(pageApi, "openMessage", async () => ({ text: "Eight?", links: [], files: [] }));
    const only = connections({ "imap-mail": "ready" }).map(conn => conn.app === "imap-mail" ? { ...conn, access: "read" } : conn);
    await mailbox(t, [at("only-1", "Ana", "Dinner")], { connections: only });
    await until(() => main().includes("Dinner"), "the list is shown");
    await openRow("Dinner");
    await until(() => main().includes("is set to read only in Connections"), "it says why");
    for (const name of ["Reply", "Delete", "New message"]) assert.ok(!named(name));
    assert.equal($("#main [role=checkbox]"), null);
  });
});

describe("the Tasks page", () => {
  const row = (id, title, status = "todo") => ({ id, title, status });
  const note = (items, more = {}) => ({ provider: "folder", note: { path: "To-Do.md", name: "To-Do" }, items, notes: ["To-Do.md", "Work/Plan.md"], ...more });
  const box = title => all("#main button, #main input").find(node => (node.getAttribute("aria-label") ?? "").includes(title));
  const tasks = async (t, page, state) => {
    t.mock.method(api, "tasksPage", typeof page === "function" ? page : async () => page);
    await open(t, { path: "/tasks", tasksPage: null, ...state });
  };

  it("shows the person's note with what the assistant added, each task once", async t => {
    const filled = builtIn.map(tile => tile.id === "tile_tasks" ? { ...tile, content: { type: "tasks", items: [row("x", "call maya"), row("y", "Send the slides")] } } : tile);
    await tasks(t, note([row("a", "Call Maya")]), { tiles: filled });
    await until(() => main().includes("Call Maya"), "the note's task is shown");
    assert.ok(main().includes("Send the slides"));
    assert.ok(!main().includes("call maya"));
  });

  it("ticks the note, and takes the tick back when it can't be saved", async t => {
    let fail;
    const set = t.mock.method(api, "setPageTask", () => new Promise((_, reject) => { fail = reject; }));
    const update = t.mock.method(api, "updateTile", async () => assert.fail("the tile isn't where this task lives"));
    await tasks(t, note([row("a", "Call Maya")]));
    await until(() => box("Call Maya"), "the task is shown");
    await act(async () => box("Call Maya").click());
    const status = () => app.getState().tasksPage.items[0].status;
    assert.notEqual(status(), "todo");
    assert.deepEqual(set.mock.calls[0].arguments, ["a", status()]);
    await act(async () => fail(new Error("offline")));
    await until(() => status() === "todo", "the tick is taken back");
    assert.equal(update.mock.callCount(), 0);
    assert.equal(app.getState().toasts.length, 1);
  });

  it("adds to the note, and starts one when there is none", async t => {
    const add = t.mock.method(api, "addPageTask", async title => note([row("n", title)]));
    await tasks(t, note([], { note: null, notes: [] }));
    await until(() => main().includes("A new to-do note"), "it says where the task will go");
    const field = $('#main input[aria-label="Add a task"]');
    await type(field, "  Pack  ");
    await press("Add");
    await until(() => main().includes("Pack"), "the task is shown");
    assert.deepEqual(add.mock.calls[0].arguments, ["Pack"]);
    assert.equal(field.value, "");
    assert.ok(named("Open note"));
  });

  it("opens a task to change it, and asks before it is deleted", async t => {
    const edit = t.mock.method(pageApi, "editTask", async () => ({ ...note([row("b", "Call Maya back")]), changed: "b" }));
    const drop = t.mock.method(pageApi, "deleteTask", async () => note([]));
    await tasks(t, note([row("a", "Call Maya")]));
    await until(() => named("Details of Call Maya"), "the task is shown");
    await press("Details of Call Maya");
    await until(dialog, "its details are open");
    await type(labelled("Task", dialog()), "Call Maya back");
    await press("Save", dialog());
    await until(() => !dialog() && main().includes("Call Maya back"), "the list follows");
    assert.deepEqual(plain(edit.mock.calls[0].arguments), ["a", { title: "Call Maya back" }]);
    assert.equal($(".composer-about").textContent, "“Call Maya back”", "it is still the one the message is about");
    await press("Details of Call Maya back");
    await until(dialog, "its details are open");
    await press("Delete", dialog());
    assert.equal(drop.mock.callCount(), 0);
    await press("Delete task", dialog());
    await until(() => !main().includes("Call Maya back"), "it is gone");
    assert.deepEqual(drop.mock.calls[0].arguments, ["b"]);
  });

  it("says when the notes can't be read, and leads to Notes", async t => {
    await tasks(t, note([], { note: null, notes: [], unavailable: true }));
    await until(() => main().includes("Your notes can’t be read right now"), "it says so");
    assert.equal(named("Open Notes").getAttribute("href"), "/notes");
  });

  it("keeps the answer to a change when an older look comes back after it", async t => {
    let late;
    let look = 0;
    await tasks(t, () => look++ ? new Promise(resolve => { late = resolve; }) : Promise.resolve(note([row("a", "Call Maya")])));
    t.mock.method(api, "setPageTask", async (id, status) => note([row(id, "Call Maya", status)]));
    await until(() => box("Call Maya"), "the task is shown");
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    assert.ok(late, "coming back looks again");
    await act(async () => box("Call Maya").click());
    await act(async () => late(note([row("a", "Call Maya")])));
    assert.notEqual(app.getState().tasksPage.items[0].status, "todo");
  });
});

describe("a calendar in Connections", () => {
  it("has its own switch for the Calendar page, apart from what chats may read", async t => {
    const access = t.mock.method(api, "setAccess", async () => assert.fail("chats keep their own permission"));
    const { show } = await calendar(t, { path: "/connections?details=mac-calendar", connections: connections({ "mac-calendar": "ready" }), answer: pages(source("mac-calendar", [event("Dentist")])).calendar });
    const section = () => $('[role="dialog"] [data-consent-control="connections.details.pages"]');
    await until(section, "the choice is shown");
    const control = section().querySelector('[role="switch"]');
    assert.equal(control.getAttribute("aria-checked"), "false");
    await act(async () => control.click());
    assert.deepEqual(plain(show.mock.calls[0].arguments), ["calendar", [known("mac-calendar")], true]);
    assert.equal(control.getAttribute("aria-checked"), "true");
    assert.equal(access.mock.callCount(), 0);
  });

  it("offers the Calendar page right after connecting", async t => {
    const { show } = await calendar(t, { path: "/connections", connections: connections({ "caldav-calendar": "ready" }), connectApp: "caldav-calendar", answer: pages(source("caldav-calendar", [event("Dentist")])).calendar });
    await until(() => named("Show on your Calendar page"), "the offer is shown");
    await press("Show on your Calendar page");
    assert.deepEqual(plain(show.mock.calls[0].arguments), ["calendar", [known("caldav-calendar")], true]);
    await until(() => named("Open Calendar"), "it leads there");
    assert.equal(named("Open Calendar").getAttribute("href"), "/calendar");
  });
});

describe("setup", () => {
  const step = async (t, name, mac = true) => {
    t.mock.method(api, "macCalendarStatus", async () => ({ available: mac }));
    await open(t, { path: "/setup", connections: connections(), setup: { completed: false, modelReady: true, step: name } });
    await until(() => all("li").some(row => row.textContent.includes("Recommended")), "the apps are shown");
    await act(async () => wait(10));
    return all("li").filter(row => row.textContent.endsWith("Connect")).map(row => row.textContent);
  };
  it("recommends IMAP for mail, and Mac Calendar or CalDAV for the calendar", async t => {
    for (const [name, mac, first, last] of [["email", true, "IMAP / SMTP", "Outlook"], ["calendar", true, "Mac Calendar", "Outlook"], ["calendar", false, "CalDAV", "Outlook"]]) {
      await t.test(`${name}, ${mac ? "on" : "off"} a Mac`, async t => {
        const rows = await step(t, name, mac);
        assert.ok(rows[0].startsWith(`${first}Recommended`), rows[0]);
        assert.match(rows[0], /Free and private/);
        assert.equal(rows.filter(row => row.includes("Recommended")).length, 1);
        assert.ok(rows.at(-1).startsWith(last), "the ones that go through another service come last");
      });
    }
  });
});
