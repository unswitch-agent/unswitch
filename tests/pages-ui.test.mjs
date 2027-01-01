// Calendar, Inbox and Tasks with the person's own accounts and note, inside the real app. What the server decides is in calendar-page.test.ts and inbox-page.test.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { before, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, builtIn, db, main, named, now, open, press, until, wait, window } from "./helpers/app-ui.mjs";

let pageApi, ApiError;
before(async () => {
  // The pretend browser only takes its own.
  globalThis.AbortController = window.AbortController;
  ({ pageApi } = await import("../src/features/pages/pageApi.ts"));
  ({ ApiError } = await import("../src/lib/api.ts"));
  await import("../src/features/pages/MailWriter.tsx");
});

const all = (query, root = document) => [...root.querySelectorAll(query)];
/** In the tab that is in front. The ones beside it load a moment later, and have the same parts. */
const here = query => $(`.pivot-page:not([inert]) ${query}`);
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
/** Where a message is written. The element carries its editor. */
const editor = () => dialog()?.querySelector(".tiptap");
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
    for (const [mac, first] of [[true, "Mac Calendar"], [false, "iCloud Calendar"]]) await t.test(first, async t => {
      const { refresh } = await calendar(t, { mac, connections: connections() });
      await until(() => all("#main li").some(row => row.textContent.includes("Recommended")) && !!named("Connect Mac Calendar") === mac, "the choices settled");
      const rows = all("#main li").filter(row => row.textContent.endsWith("Connect"));
      assert.match(rows[0].textContent, new RegExp(`^${first}Recommended`));
      assert.equal(rows.filter(row => row.textContent.includes("Recommended")).length, 1);
      assert.match(rows.at(-1).textContent, /^Outlook/);
      await press(`Connect ${first}`);
      assert.equal(app.getState().connectApp, mac ? "mac-calendar" : "icloud-calendar");
      assert.equal(refresh.mock.callCount(), 0, "nothing to read yet");
    });
  });

  it("offers CalDAV without recommending it, even when it comes first", async t => {
    await calendar(t, { mac: false, connections: connections().map(conn => conn.app === "icloud-calendar" ? { ...conn, uninstalled: true } : conn) });
    await until(() => named("Connect CalDAV") && !named("Connect Mac Calendar"), "the choices settled");
    const rows = all("#main li").filter(row => row.textContent.endsWith("Connect"));
    assert.match(rows[0].textContent, /^CalDAV/);
    assert.doesNotMatch(main(), /Recommended/);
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
      // It starts now: later on a Sunday evening would be next week, which the page doesn't show yet.
      const failed = source("caldav-calendar", problem === "permission" ? [] : [event("Old review", 0)], { problem });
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

  it("looks when the page opens, and at once on Check now beside the accounts", async t => {
    const { refresh } = await calendar(t, { connections: connections({ "google-calendar": "ready" }), pages: pages(source("google-calendar", [event("Dentist")])) });
    await until(() => refresh.mock.callCount() === 1, "it looked once");
    assert.deepEqual(plain(refresh.mock.calls[0].arguments), ["calendar", { seen: "page" }]);
    assert.ok(!named("Update now"), "the page does that by itself");
    await press("1 calendar · Up to date");
    await press("Check now", dialog());
    assert.deepEqual(plain(refresh.mock.calls[1].arguments), ["calendar", { force: true }]);
  });

  const own = (title, more = {}) => ({ id: title, identity: title, ...event(title, 0), ref: { key: title, version: "1", start: "x" }, ...more });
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

  it("moves an event at once, one change after the other, and takes it back", async t => {
    // The account answers when the test says so, with a new version and, for a new start, a new ID.
    const waiting = [], fixed = own("Fixed", { ref: undefined, fixed: "repeats" });
    let version = 1;
    const change = t.mock.method(pageApi, "changeEvent", ({ event: { start, end } }) => new Promise((resolve, reject) => waiting.push({ reject, resolve: () => {
      version++;
      resolve(pages(source("mac-calendar", [{ ...own("Dentist"), id: start, start, end, ref: { key: "k", version: String(version), start } }, fixed], { can })).calendar);
    } })));
    const start = new Date(now); start.setHours(12, 0, 0, 0);
    const first = { ...own("Dentist"), start: start.toISOString(), end: new Date(+start + hour).toISOString(), ref: { key: "k", version: "1", start: "x" } };
    await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [first, fixed], { can })) });
    await until(() => button("Dentist"), "it is shown");
    const key = (title, name, more = {}) => act(async () => { button(title).dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more })); });
    const move = async () => { await key("Dentist", "ArrowDown", { altKey: true }); await key("Dentist", "Enter"); };
    const begins = () => { const [, hours, minutes] = /(\d+):(\d+)/.exec(button("Dentist").getAttribute("aria-label")); return (hours - 12) * 60 + Number(minutes); };
    await move();
    assert.equal(begins(), 15, "it is there before the account knows");
    await move();
    assert.deepEqual([begins(), change.mock.callCount()], [30, 1], "the second change waits, because it needs the event's new version");
    await act(async () => waiting.shift().resolve());
    await until(() => waiting.length, "the second change is on its way");
    assert.equal(begins(), 30, "the first answer doesn't pull it back");
    const sent = plain(change.mock.calls.map(call => call.arguments[0]));
    assert.deepEqual(sent.map(item => [item.do, item.only, item.ref.version, (Date.parse(item.event.start) - start) / 60_000]), [["edit", ["start", "end"], "1", 15], ["edit", ["start", "end"], "2", 30]]);
    await act(async () => waiting.shift().resolve());
    await until(() => app.getState().toasts.length === 2, "it says where it went");
    assert.match(app.getState().toasts[1].text, /^Moved to .*12:30/);
    await act(async () => app.getState().toasts[1].undo.run());
    assert.equal(begins(), 15, "back to where it was before that move");
    await until(() => waiting.length, "that is a change of its own");
    await act(async () => waiting.shift().reject(new Error("offline")));
    await until(() => begins() === 30, "it stands where the account has it when that fails");
    await key("Fixed", "ArrowDown", { altKey: true });
    await key("Fixed", "Enter");
    assert.equal(change.mock.callCount(), 3, "what can't be changed can't be moved");
  });

  it("takes a move back, and that back again", async t => {
    // An event's ID comes from its time, and so does the version some calendars give, so going back brings back both.
    const change = t.mock.method(pageApi, "changeEvent", async ({ event: { start, end } }) =>
      pages(source("mac-calendar", [{ ...own("Dentist"), id: start, start, end, ref: { key: "k", version: start, start } }], { can })).calendar);
    const start = new Date(now); start.setHours(12, 0, 0, 0);
    const time = start.toISOString();
    const first = { ...own("Dentist"), id: time, start: time, end: new Date(+start + hour).toISOString(), ref: { key: "k", version: time, start: time } };
    await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [first], { can })) });
    await until(() => button("Dentist"), "it is shown");
    const at = () => /\d+:\d+/.exec(button("Dentist")?.getAttribute("aria-label") ?? "")?.[0];
    let last;
    const saved = async shown => {
      await until(() => app.getState().toasts.at(-1)?.id !== last, "the calendar has it");
      last = app.getState().toasts.at(-1).id;
      assert.equal(at(), shown);
    };
    await act(async () => { button("Dentist").dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true })); });
    await act(async () => { button("Dentist").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await saved("12:15");
    for (const shown of ["12:00", "12:15", "12:00"]) {
      await act(async () => app.getState().toasts.at(-1).undo.run());
      await saved(shown);
    }
    assert.equal(change.mock.callCount(), 4);
    await twice(button("Dentist"));
    await until(dialog, "its details still open");
    await type(labelled("Title", dialog()), "Dentist again");
    await press("Save", dialog());
    await until(() => change.mock.callCount() === 5, "it can still be changed");
    assert.equal(change.mock.calls[4].arguments[0].ref.version, time);
  });

  describe("another event with the same words and time", () => {
    const noon = new Date(now); noon.setHours(12, 0, 0, 0);
    const time = minutes => new Date(+noon + minutes * 60_000).toISOString();
    /** The server gives an event an ID from its time, and an identity from the event itself. */
    const focus = (file, from, version, to = from + 60) => ({ id: `${file} ${from}`, identity: file, title: "Focus", start: time(from), end: time(to), ref: { url: `https://calendar.example.test/main/${file}.ics`, version } });
    const shows = (...events) => pages(source("caldav-calendar", events, { can }));
    const start = async (t, ...events) => {
      await calendar(t, { connections: connections({ "caldav-calendar": "ready" }), pages: shows(...events) });
      await until(() => button("Focus"), "it is shown");
    };
    const at = () => all("#main .uc-event").filter(node => node.textContent.includes("Focus")).map(node => /\d+:\d+/.exec(node.getAttribute("aria-label"))[0]).sort();
    const drag = async (from, name = "ArrowDown", more = { altKey: true }) => {
      const node = all("#main .uc-event").find(item => item.getAttribute("aria-label").includes(from));
      const key = (key, more) => act(async () => node.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })));
      await key(name, more); await key("Enter");
    };
    const toast = () => app.getState().toasts.at(-1);
    const files = change => plain(change.mock.calls.map(({ arguments: [asked] }) => [asked.ref.url.split("/").at(-1), asked.ref.version, asked.event.start, asked.event.end]));

    it("takes back the one that was moved, in whatever order the calendar lists them", async t => {
      for (const order of [list => list, list => list.toReversed()]) await t.test(String(order), async t => {
        // The other one came into the calendar while the first was moved.
        const other = focus("other", 15, "a1");
        const change = t.mock.method(pageApi, "changeEvent", async () => shows(...order([other, focus("mine", 15, "2")])).calendar);
        await start(t, focus("mine", 0, "1"));
        await drag("12:00");
        await until(() => toast(), "it is saved");
        change.mock.mockImplementation(async () => shows(...order([other, focus("mine", 0, "3")])).calendar);
        await act(async () => toast().undo.run());
        await until(() => change.mock.callCount() === 2, "it is taken back");
        assert.deepEqual(files(change), [["mine.ics", "1", time(15), time(75)], ["mine.ics", "2", time(0), time(60)]]);
        await until(() => at().join() === "12:00,12:15", "only that one moved");
      });
    });

    it("takes back a longer time from the one that got it", async t => {
      const other = focus("other", 0, "a1", 75);
      const change = t.mock.method(pageApi, "changeEvent", async () => shows(other, focus("mine", 0, "2", 75)).calendar);
      await start(t, focus("mine", 0, "1"));
      await drag("12:00", "ArrowDown", { altKey: true, shiftKey: true });
      await until(() => toast(), "it is saved");
      await act(async () => toast().undo.run());
      await until(() => change.mock.callCount() === 2, "it is taken back");
      assert.deepEqual(files(change), [["mine.ics", "1", time(0), time(75)], ["mine.ics", "2", time(0), time(60)]]);
    });

    it("offers no way back when it isn't clear where the event is", async t => {
      for (const [name, events] of [
        ["it left", [focus("other", 15, "a1")]],
        ["it is there twice", [focus("mine", 15, "2"), { ...focus("mine", 15, "2"), id: "again" }]],
        ["it is somewhere else", [focus("mine", 300, "3"), focus("other", 15, "a1")]],
        ["an older version doesn't say which one it is", [{ ...focus("mine", 15, "2"), identity: undefined }]],
      ]) await t.test(name, async t => {
        t.mock.method(pageApi, "changeEvent", async () => shows(...events).calendar);
        await start(t, focus("mine", 0, "1"));
        await drag("12:00");
        await until(() => toast(), "it is saved");
        assert.match(toast().text, /^Moved to/);
        assert.equal(toast().undo, undefined);
      });
    });

    it("moves it from where the calendar has it, after it was moved back elsewhere", async t => {
      const change = t.mock.method(pageApi, "changeEvent", async () => shows(focus("mine", 15, "2")).calendar);
      await start(t, focus("mine", 0, "1"));
      await drag("12:00");
      await until(() => toast(), "it is saved");
      const back = toast().undo.run;
      // The very same version as before, which some calendars give again.
      await act(async () => app.setState({ pages: shows(focus("mine", 0, "1")) }));
      await act(async () => back());
      assert.match(toast().text, /changed or moved in the meantime/);
      assert.equal(change.mock.callCount(), 1, "nothing is taken back that is no longer there");
      await twice(button("Focus"));
      await until(dialog, "its details are open");
      await type(labelled("Title", dialog()), "Focus time");
      change.mock.mockImplementation(async () => shows(focus("mine", 0, "4")).calendar);
      await press("Save", dialog());
      await until(() => change.mock.callCount() === 2, "it is saved");
      await drag("12:00");
      await until(() => change.mock.callCount() === 3, "it is moved");
      assert.deepEqual(files(change).map(([file, version]) => [file, version]), [["mine.ics", "1"], ["mine.ics", "1"], ["mine.ics", "4"]]);
    });

    /** A calendar that syncs: `current` is what it has, and it refuses a change that names any other version. */
    const syncing = (t, current) => {
      const calendar = { current, refused: 0 };
      calendar.change = t.mock.method(pageApi, "changeEvent", async ({ ref, only, event: { title, start, end } }) => {
        if (ref.version !== calendar.current.ref.version) { calendar.refused++; throw new ApiError("This changed in the meantime.", 404); }
        const now = { title, start, end }, version = String(Number(ref.version) + 1);
        calendar.current = { ...calendar.current, ...Object.fromEntries(only.map(name => [name, now[name]])), id: `mine ${start}`, ref: { ...ref, version } };
        return shows(calendar.current).calendar;
      });
      /** The account took the event over from this device, which gives it a new version. The page isn't told. */
      calendar.synced = (more = {}) => { const { ref } = calendar.current; calendar.current = { ...calendar.current, ...more, ref: { ...ref, version: String(Number(ref.version) + 1) } }; };
      return calendar;
    };
    const looks = calendar => { api.refreshPage.mock.mockImplementation(async () => shows(calendar.current).calendar); };

    it("moves it again after its calendar gave it a new version by itself", async t => {
      const mine = syncing(t, focus("mine", 0, "1"));
      await start(t, mine.current);
      looks(mine);
      await drag("12:00");
      await until(() => toast(), "it is saved");
      mine.synced();
      await drag("12:15");
      await until(() => app.getState().toasts.length === 2, "it is saved again");
      assert.match(toast().text, /^Moved to .*12:30/);
      assert.deepEqual([mine.refused, mine.current.start, at()], [1, time(30), ["12:30"]]);
      mine.synced();
      await act(async () => toast().undo.run());
      await until(() => at().join() === "12:15" && mine.current.start === time(15), "taking it back works the same way");
      assert.equal(mine.refused, 2);
    });

    it("doesn't move it again when someone else changed what it says", async t => {
      const mine = syncing(t, focus("mine", 0, "1"));
      await start(t, mine.current);
      looks(mine);
      await drag("12:00");
      await until(() => toast(), "it is saved");
      mine.synced({ start: time(300), end: time(360) });
      await drag("12:15");
      await until(() => app.getState().toasts.length === 2, "both are over");
      assert.match(toast().text, /changed or moved in the meantime/);
      await until(() => at().join() === "5:00", "it stands where the calendar has it");
      assert.deepEqual([mine.refused, mine.change.mock.callCount()], [1, 2]);
    });

    it("gives up when its calendar never takes it", async t => {
      const change = t.mock.method(pageApi, "changeEvent", async () => { throw new ApiError("This changed in the meantime.", 404); });
      await start(t, focus("mine", 0, "1"));
      await drag("12:00");
      await until(() => toast(), "it says so");
      assert.match(toast().text, /changed or moved in the meantime/);
      assert.equal(change.mock.callCount(), 3);
      assert.deepEqual(at(), ["12:00"]);
    });

    it("saves its details after a new version, except for what the page can't compare", async t => {
      const mine = syncing(t, focus("mine", 0, "1"));
      await start(t, mine.current);
      looks(mine);
      await twice(button("Focus"));
      await until(dialog, "its details are open");
      mine.synced();
      await type(labelled("Title", dialog()), "Focus time");
      await press("Save", dialog());
      await until(() => !dialog(), "it is saved");
      assert.deepEqual([mine.current.title, mine.refused], ["Focus time", 1]);
      await twice(button("Focus time"));
      await until(dialog, "its details are open");
      mine.synced();
      await type(labelled("Notes", dialog()), "Bring the plan");
      await press("Save", dialog());
      await until(() => /changed or moved in the meantime/.test(dialog().textContent), "the person looks first");
      assert.equal(mine.refused, 2);
    });

    it("leaves an event alone that someone moved while another move was on its way", async t => {
      let answer;
      const change = t.mock.method(pageApi, "changeEvent", () => new Promise(resolve => { answer = resolve; }));
      await start(t, focus("mine", 0, "1"));
      await drag("12:00");
      await drag("12:15");
      assert.deepEqual(at(), ["12:30"]);
      await act(async () => answer(shows(focus("mine", 300, "9")).calendar));
      await until(() => app.getState().toasts.length === 2, "both are over");
      assert.equal(change.mock.callCount(), 1);
      assert.match(toast().text, /changed or moved in the meantime/);
      await until(() => at().join() === "5:00", "it stands where the calendar has it");
    });
  });

  it("deletes one only when that can't be taken back anymore", async t => {
    const change = t.mock.method(pageApi, "changeEvent", async () => pages(source("mac-calendar", [], { can })).calendar);
    await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", [own("Dentist")], { can })) });
    await until(() => button("Dentist"), "it is shown");
    await twice(button("Dentist"));
    await until(dialog, "its details are open");
    await press("Delete", dialog());
    assert.ok(!dialog() && !button("Dentist"), "it leaves the page at once");
    await press("Undo");
    assert.ok(button("Dentist"), "it is back");
    assert.equal(change.mock.callCount(), 0, "and the calendar never knew");
    await twice(button("Dentist"));
    await until(dialog, "its details are open");
    await press("Delete", dialog());
    await press("Dismiss");
    assert.equal(change.mock.calls[0].arguments[0].do, "delete");
    await until(() => !app.getState().pages.calendar.sources[0].events.length, "it is gone from the calendar");
  });

  it("asks which ones of a series a change is for", async t => {
    const change = t.mock.method(pageApi, "changeEvent", async () => pages(source("mac-calendar", [], { can })).calendar);
    const one = (id, more) => own(id, { title: "Standup", ref: { key: id, version: "1", start: "x", series: "s" }, repeats: "series", ...more });
    const list = [one("first"), one("second", { start: new Date(now + 3 * hour).toISOString() }), one("third", { repeats: "alone", title: "Standup with Ana" }), own("Dentist")];
    await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: pages(source("mac-calendar", list, { can })) });
    const open = async title => { await until(() => button(title), "it is shown"); await twice(button(title)); await until(dialog, "its details are open"); };
    const choice = name => all("[role=radio]", dialog()).find(node => node.textContent === name);
    await open("Standup");
    assert.equal(choice("Only this one").getAttribute("aria-checked"), "true", "the smaller change comes first");
    const start = labelled("Starts", dialog()), day = start.value;
    await type(start, `2031-05-06${day.slice(10)}`);
    assert.ok(choice("All of them").disabled && /Only one of them can move/.test(dialog().textContent));
    await type(start, day);
    await act(async () => choice("All of them").click());
    await type(labelled("Title", dialog()), "Daily");
    await press("Save", dialog());
    await until(() => change.mock.callCount(), "it is saved");
    assert.equal(plain(change.mock.calls[0].arguments[0]).which, "all");
    await act(async () => app.setState({ toasts: [], pages: pages(source("mac-calendar", list, { can })) }));
    await open("Standup with Ana");
    assert.ok(!choice("All of them") && /changed by itself/.test(dialog().textContent), "it no longer follows the others");
    await press("Cancel", dialog());
    await open("Standup");
    await act(async () => choice("All of them").click());
    await press("Delete all of them", dialog());
    assert.ok(!button("Standup") && button("Dentist"), "all of them leave the page");
    await press("Dismiss");
    assert.deepEqual([change.mock.calls[1].arguments[0].do, change.mock.calls[1].arguments[0].which], ["delete", "all"]);
  });

  it("says who may be told before anyone is", async t => {
    const change = t.mock.method(pageApi, "changeEvent", async () => pages(source("icloud-calendar", [], { can })).calendar);
    const guests = { count: 2, who: ["ana@example.test", "tom@example.test"] }, start = new Date(now);
    start.setHours(12, 0, 0, 0);
    const review = own("Review", { start: start.toISOString(), end: new Date(+start + hour).toISOString(), ref: { url: "https://calendar.example.test/one.ics", version: "1" }, guests });
    await calendar(t, { connections: connections({ "icloud-calendar": "ready" }), pages: pages(source("icloud-calendar", [review], { can })) });
    await until(() => button("Review"), "it is shown");
    const key = (name, more = {}) => act(async () => { button("Review").dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more })); });
    await key("ArrowDown", { altKey: true });
    await key("Enter");
    await until(dialog, "moving it opens it first");
    assert.match(dialog().textContent, /May be told about a change: ana@example\.test and tom@example\.test/);
    assert.match(labelled("Starts", dialog()).value, /T12:15$/);
    assert.equal(change.mock.callCount(), 0);
    await press("Save", dialog());
    const [sent] = plain(change.mock.calls[0].arguments);
    assert.deepEqual([sent.guests, sent.which, sent.only], [guests, undefined, ["start", "end"]]);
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
    for (const [fixed, words] of [["repeats", /It repeats/], ["guests", /doesn’t say who/], ["invited", /Someone else set this up/], ["calendar", /can only be looked at/]]) await t.test(fixed, async t => {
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
    const chip = () => here(".composer-about").textContent;
    await until(() => button("Dentist"), "it is shown");
    assert.match(chip(), /, 1 event$/);
    await act(async () => button("Dentist").click());
    assert.equal(chip(), "“Dentist”");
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

  it("shows only the person's mail, and its settings are the accounts", async t => {
    const copied = builtIn.map(tile => tile.id === "tile_inbox" ? { ...tile, updatedAt: now, updatedBy: "assistant", instructions: "Unread mail.", content: { type: "inbox", messages: [{ id: "x", from: "Bot", subject: "A copy" }] } } : tile);
    const update = t.mock.method(api, "refreshTile", async () => assert.fail("no assistant fills this page"));
    const { refresh } = await inbox(t, { connections: connections({ "imap-mail": "ready" }), pages: mail(box("imap-mail", [post("m1", "Ana", "Dinner on Friday?")])), tiles: copied });
    await until(() => main().includes("Dinner on Friday?"), "the mail is shown");
    assert.doesNotMatch(main(), /A copy|Filled by/);
    for (const name of ["Tile options", "Empty it"]) assert.ok(!named(name));
    await act(async () => all("#main button").find(node => node.textContent.startsWith("1 mail account")).click());
    await until(dialog, "the accounts are open");
    assert.match(dialog().textContent, /Your mail accounts/);
    assert.ok(dialog().querySelector('[role="switch"][aria-checked="true"]'));
    assert.equal(dialog().querySelector("textarea"), null, "there is nothing to instruct");
    await press("Check now", dialog());
    assert.deepEqual([update.mock.callCount(), refresh.mock.calls.at(-1).arguments[1].force], [0, true]);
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
    await until(() => editor() && !named("Send", dialog()).disabled, "the text is there");
    assert.match(editor().textContent, /Eight\?/);
    await act(async () => { editor().editor.commands.insertContentAt(1, "Yes."); });
    await press("Send", dialog());
    await until(() => !dialog(), "it is sent");
    const [sent] = plain(mailed.mock.calls[0].arguments);
    assert.deepEqual([sent.account, sent.to, sent.subject, sent.answers, sent.forwards], [known("imap-mail"), "ana@example.test, Bo <bo@example.test>", "Re: Dinner", "<one@example.test>", undefined]);
    assert.match(sent.text, /^Yes\.\n\n[^\n]*Ana[^\n]*\n> Eight\?$/);
    assert.match(sent.html, /<blockquote type="cite"><div>Eight\?<\/div><\/blockquote>/);
    await press("Forward");
    await until(dialog, "the copy is open");
    assert.ok(named("Send", dialog()).disabled, "it needs someone to go to");
    await type(labelled("To", dialog()), "cy@example.test");
    await until(() => !named("Send", dialog()).disabled, "the text is there");
    await press("Send", dialog());
    await until(() => mailed.mock.callCount() === 2, "it is sent");
    assert.deepEqual([mailed.mock.calls[1].arguments[0].forwards, mailed.mock.calls[1].arguments[0].subject], [first.ref, "Fwd: Dinner"]);
  });

  it("writes with formatting and files, keeps what was left behind, and says why it can't go", async t => {
    const mailed = t.mock.method(pageApi, "sendMail", async () => { throw Object.assign(new ApiError("x", 422)); });
    const files = [], given = t.mock.method(pageApi, "sendFile", async blob => { files.push(await blob.text()); });
    await mailbox(t, [at("write-1", "Ana", "Dinner")]);
    await until(() => named("New message"), "the list is shown");
    await press("New message");
    await until(() => editor(), "the window is open");
    assert.ok(named("Send", dialog()).disabled);
    await type(labelled("To", dialog()), "cy@example.test");
    await act(async () => { editor().editor.commands.setContent("<p>Here is <strong>the plan</strong></p><p></p><p>Alex</p>", { emitUpdate: true }); });
    const plan = new File(["Meet at eight."], "plan.txt", { type: "text/plain" });
    await choose(plan, plan, new File([], "empty.txt"));
    assert.match(dialog().textContent, /“empty\.txt” is empty/);
    assert.ok(named("Send", dialog()).disabled);
    await press("Remove empty.txt", dialog());
    await press("Close", dialog());
    await until(() => !dialog(), "it is put away");
    await press("New message");
    await until(() => editor()?.textContent.includes("the plan") && !named("Send", dialog()).disabled, "it is as it was left");
    assert.match(dialog().textContent, /plan\.txt/);
    await press("Send", dialog());
    await until(() => mailed.mock.callCount() === 1 && /password or key/.test(dialog().textContent), "the refusal is explained");
    const [sent] = plain(mailed.mock.calls[0].arguments);
    assert.equal(sent.text, "Here is the plan\n\nAlex");
    assert.match(sent.html, /<div>Here is <strong>the plan<\/strong><\/div><div><br><\/div><div>Alex<\/div>/);
    assert.deepEqual([sent.files, files], [[{ name: "plan.txt", type: "text/plain", bytes: 14, sha256: createHash("sha256").update("Meet at eight.").digest("hex") }], ["Meet at eight."]]);
    given.mock.mockImplementation(async () => { throw new Error("gone"); });
    await press("Send", dialog());
    await until(() => /can’t be read any more/.test(dialog().textContent), "a file that went missing is named as the reason");
    assert.equal(mailed.mock.callCount(), 1);
    await press("Discard", dialog());
  });

  const choose = (...list) => act(async () => { const input = $('[role="dialog"] input[type=file]'); Object.defineProperty(input, "files", { configurable: true, value: list }); input.dispatchEvent(new window.Event("change", { bubbles: true })); });
  const pick = (select, value) => act(async () => { Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set.call(select, value); select.dispatchEvent(new window.Event("change", { bubbles: true })); });
  /** A new message to someone, with a word in it. */
  const compose = async (to, words) => {
    await until(() => named("New message"), "the list is shown");
    await press("New message");
    await until(() => editor(), "the window is open");
    await type(labelled("To", dialog()), to);
    await act(async () => { editor().editor.commands.setContent(`<p>${words}</p>`, { emitUpdate: true }); });
  };

  it("sends a draft from the account it was written from, or asks again when that one is gone", async t => {
    const change = (name, more) => list => list.map(conn => conn.app === name ? { ...conn, ...more } : conn);
    const again = list => list.map(conn => conn.app === "imap-mail" ? { ...conn, accounts: conn.accounts.map(account => ({ ...account, connectedAt: 6 })) } : conn);
    const more = list => list.map(conn => conn.app === "imap-mail" ? { ...conn, accounts: [{ ...conn.accounts[0], id: "imap-mail-0", label: "desk@example.test" }, ...conn.accounts] } : conn);
    const imap = box("imap-mail", [at("from-1", "Ana", "Dinner")]), gmail = box("gmail", [post("from-2", "Bo", "Lunch")]);
    for (const [name, then, stays] of [
      ["one more before it", list => ({ connections: more(list), pages: mail({ ...imap, accountId: "imap-mail-0", messages: [] }, imap, gmail) }), true],
      ["read only", list => ({ connections: change("imap-mail", { access: "read" })(list) }), false],
      ["removed", list => ({ connections: change("imap-mail", { state: "not-connected", accounts: [] })(list), pages: mail(gmail) }), false],
      ["connected again", list => ({ connections: again(list), pages: mail({ ...imap, connectedAt: 6 }, gmail) }), false],
    ]) await t.test(name, async t => {
      const mailed = t.mock.method(pageApi, "sendMail", async () => ({ ok: true }));
      t.mock.method(pageApi, "sendFile", async () => {});
      const both = connections({ "imap-mail": "ready", gmail: "ready" });
      await inbox(t, { connections: both, pages: mail(imap, gmail) });
      await compose("cy@example.test", "The plan");
      await choose(new File(["Meet at eight."], "plan.txt", { type: "text/plain" }));
      const from = labelled("From", dialog());
      assert.match(from.selectedOptions[0].textContent, /alex@example\.test/);
      await press("Close", dialog());
      await act(async () => app.setState(then(both)));
      await press("New message");
      await until(() => editor()?.textContent.includes("The plan"), "the draft is there");
      assert.match(dialog().textContent, /plan\.txt/);
      if (!stays) {
        assert.ok(labelled("From", dialog()), "it asks, even with one account left");
        assert.equal(labelled("From", dialog()).value, "");
        assert.match(dialog().textContent, /can’t send any more/);
        assert.ok(named("Send", dialog()).disabled);
        const other = [...labelled("From", dialog()).options].find(option => option.textContent.includes("alex@work.example"));
        await pick(labelled("From", dialog()), other.value);
        assert.doesNotMatch(dialog().textContent, /can’t send any more/);
      }
      await press("Send", dialog());
      await until(() => mailed.mock.callCount() === 1, "it is sent");
      const [sent] = plain(mailed.mock.calls[0].arguments);
      assert.deepEqual([sent.account, sent.to, sent.text, sent.files.length], [known(stays ? "imap-mail" : "gmail"), "cy@example.test", "The plan", 1]);
    });
  });

  it("can't be changed while it is on its way, and stays when it didn't go", async t => {
    let upload, answer;
    t.mock.method(pageApi, "sendFile", () => new Promise(resolve => { upload = resolve; }));
    const mailed = t.mock.method(pageApi, "sendMail", () => new Promise((resolve, reject) => { answer = { resolve, reject }; }));
    await mailbox(t, [at("slow-1", "Ana", "Dinner")]);
    await compose("cy@example.test", "The plan");
    await choose(new File(["Meet at eight."], "plan.txt", { type: "text/plain" }));
    const locked = () => [labelled("To", dialog()), labelled("Subject", dialog()), named("Bold", dialog()), named("Attach files", dialog()), named("Remove plan.txt", dialog()), named("Discard", dialog())].map(node => node.matches(":disabled")).concat(editor().getAttribute("contenteditable") === "false");
    const all = value => Array(7).fill(value);
    assert.deepEqual(locked(), all(false));
    const { dictation } = await import("../src/lib/screenParts.ts"), voice = dictation();
    await press("Send", dialog());
    await until(() => upload, "the file is on its way");
    assert.deepEqual(locked(), all(true), "during the upload");
    await act(async () => { voice.add("Said too late."); voice.subject("Said too late"); });
    assert.deepEqual([editor().textContent, labelled("Subject", dialog()).value], ["The plan", ""], "words that were still on their way from the microphone");
    await act(async () => upload());
    await until(() => answer, "the message is on its way");
    assert.deepEqual(locked(), all(true), "during the sending");
    await act(async () => answer.reject(new ApiError("x", 422)));
    await until(() => /password or key/.test(dialog().textContent), "the refusal is explained");
    assert.deepEqual(locked(), all(false));
    await act(async () => { editor().editor.commands.insertContentAt(1, "Changed. "); });
    upload = answer = undefined;
    await press("Send", dialog());
    await until(() => upload, "the file is on its way again");
    await act(async () => upload());
    await until(() => answer, "the message is on its way again");
    await act(async () => answer.resolve({ ok: true }));
    await until(() => !dialog(), "it is sent");
    assert.equal(mailed.mock.calls[1].arguments[0].text, "Changed. The plan");
    await press("New message");
    await until(() => editor(), "the window is open");
    assert.equal(editor().textContent + labelled("To", dialog()).value, "", "nothing is left of what was sent");
    await press("Close", dialog());
  });

  it("names the field with an address that can't be sent to, before anything leaves", async t => {
    const upload = t.mock.method(pageApi, "sendFile", async () => {}), mailed = t.mock.method(pageApi, "sendMail", async () => ({ ok: true }));
    await mailbox(t, [at("wrong-1", "Ana", "Dinner")]);
    await compose("cy@example.test", "The plan");
    await choose(new File(["Meet at eight."], "plan.txt", { type: "text/plain" }));
    await press("Add Cc or Bcc", dialog());
    for (const name of ["To", "Cc", "Bcc"]) for (const [line, shown] of [["ana@example.test; bo@example.test", "ana@example.test; bo@example.test"], ['di@example.test, "Smith, Pat" <pat@example.test>', '"Smith, Pat" <pat@example.test>'], ["ana@", "ana@"]]) {
      const field = labelled(name, dialog()), before = field.value;
      await type(field, line);
      await press("Send", dialog());
      assert.equal($('[role="dialog"] [role="alert"]')?.textContent, `Check this address in ${name}: ${shown}`);
      await type(field, before);
    }
    await type(labelled("To", dialog()), " , ");
    assert.ok(named("Send", dialog()).disabled, "a comma is nobody");
    assert.deepEqual([upload.mock.callCount(), mailed.mock.callCount()], [0, 0]);
    await press("Discard", dialog());
  });

  it("says how many blind copies weren't delivered, without naming them or offering to send again", async t => {
    let answer;
    t.mock.method(pageApi, "sendMail", async () => answer);
    await mailbox(t, [at("blind-1", "Ana", "Dinner")]);
    for (const [result, text, kind] of [
      [{ ok: true }, "Message sent", "ok"],
      [{ ok: true, missed: ["bo@example.test"] }, "Sent, but not delivered to bo@example.test.", "bad"],
      [{ ok: true, missedBlind: 1 }, "Sent, but not delivered to 1 Bcc address.", "bad"],
      [{ ok: true, missed: ["bo@example.test"], missedBlind: 2 }, "Sent, but not delivered to bo@example.test and 2 Bcc addresses.", "bad"],
    ]) {
      answer = result;
      await compose("cy@example.test", "The plan");
      await press("Send", dialog());
      await until(() => !dialog(), "it is over");
      const toast = app.getState().toasts.at(-1);
      assert.deepEqual([toast.text, toast.tone, toast.action, toast.undo], [text, kind, undefined, undefined]);
    }
  });

  it("says why a message did not go out, and offers to send it again or keep it as a draft", async t => {
    let answer;
    const mailed = t.mock.method(pageApi, "sendMail", async () => { await wait(10); return answer; }), kept = t.mock.method(pageApi, "keepDraft", async () => { throw new ApiError("x", 409); }), files = t.mock.method(pageApi, "sendFile", async () => {});
    const reveal = t.mock.method(window.HTMLElement.prototype, "scrollIntoView", () => {});
    await mailbox(t, [at("unsent-1", "Ana", "Dinner")]);
    await compose("cy@example.test", "The plan");
    await choose(new File(["Meet at eight."], "plan.txt", { type: "text/plain" }));
    for (const [result, says, never, buttons] of [
      [{ failure: "blocked", code: "552 5.7.0" }, /Not sent.*blocked this message.*code: 552 5\.7\.0/, /twice/, ["Send", "Save as draft"]],
      [{ failure: "unconfirmed" }, /Not confirmed.*Look in Sent Mail.*sends it twice/, /Not sent/, ["Try again", "Save as draft"]],
      [{ failure: "interrupted" }, /Not sent.*ended before the whole message/, /twice|code:/, ["Try again", "Save as draft"]],
      [{ failure: "signIn" }, /Not sent.*refused the sign-in/, /twice/, ["Send"]],
      [{ failure: "missing" }, /Most likely not sent.*isn’t in Sent Mail.*twice/, /Not confirmed/, ["Try again", "Save as draft"]],
    ]) {
      answer = { ok: false, ...result };
      const before = mailed.mock.callCount(), shown = reveal.mock.callCount();
      await press(named("Try again", dialog()) ? "Try again" : "Send", dialog());
      await until(() => mailed.mock.callCount() > before && says.test(dialog().textContent), result.failure);
      assert.doesNotMatch(dialog().textContent, never);
      assert.ok(reveal.mock.calls.slice(shown).some(call => says.test(call.this.textContent)), "it comes into view, wherever the window was");
      for (const name of ["Send", "Try again", "Save as draft"]) assert.equal(!!named(name, dialog()), buttons.includes(name), `${result.failure}: ${name}`);
    }
    await press("Save as draft", dialog());
    await until(() => /Look in Drafts/.test(dialog().textContent), "a draft that may be there already is not called sent");
    assert.ok(named("Save as draft", dialog()), "it can be tried again");
    kept.mock.mockImplementation(async () => ({ ok: true }));
    const uploads = files.mock.callCount();
    await press("Save as draft", dialog());
    await until(() => !dialog(), "it is kept");
    assert.equal(app.getState().toasts.at(-1).text, "Saved in Drafts");
    assert.equal(files.mock.callCount(), uploads + 1, "with its file");
    assert.deepEqual(plain(kept.mock.calls.at(-1).arguments), plain(mailed.mock.calls.at(-1).arguments), "the same message");
    // Once it is changed, what was wrong before says nothing about it.
    answer = { ok: false, failure: "blocked" };
    await compose("cy@example.test", "The plan");
    await press("Send", dialog());
    await until(() => named("Save as draft", dialog()), "it didn't go");
    await type(labelled("Subject", dialog()), "Plan");
    assert.doesNotMatch(dialog().textContent, /Not sent/);
    assert.equal(named("Save as draft", dialog()), undefined);
    await press("Discard", dialog());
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
    assert.equal(here(".composer-about").textContent, "2 messages");
    await press("Delete");
    assert.deepEqual(plain(change.mock.calls[0].arguments), [{ account: known("imap-mail"), do: "trash", refs: [rows[0].ref, rows[2].ref] }]);
    assert.ok(!main().includes("Dinner") && main().includes("Lunch"));
    refresh.mock.mockImplementation(async page => before[page]);
    await act(async () => fail(Object.assign(new Error("x"), { status: 409 })));
    await until(() => main().includes("Dinner"), "they are back");
    assert.equal(app.getState().toasts.length, 1);
  });

  it("acts on one message from its row, and on the ticked ones with the Delete key", async t => {
    const change = t.mock.method(pageApi, "changeMail", async () => ({ ok: true }));
    const rows = [at("key-1", "Ana", "Dinner"), at("key-2", "Bo", "Lunch"), at("key-3", "Cy", "Tea"), at("key-4", "Di", "Cake")];
    await mailbox(t, rows);
    await until(() => main().includes("Cake"), "the list is shown");
    const row = name => all("#main .uc-inbox-list li").find(node => node.textContent.includes(name));
    const key = (node, name) => act(async () => { node.focus(); node.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
    await act(async () => named("Archive", row("Ana")).click());
    await key(row("Bo").querySelector("[data-message]"), "Delete");
    for (const name of ["Cy", "Di"]) await act(async () => row(name).querySelector("[role=checkbox]").click());
    await key(row("Di").querySelector("[role=checkbox]"), "Delete");
    const search = $('#main input[aria-label="Search mail"]');
    await key(search, "Delete");
    assert.deepEqual(change.mock.calls.map(({ arguments: [asked] }) => [asked.do, asked.refs.length]), [["archive", 1], ["trash", 1], ["trash", 2]], "a key typed in the search is only typing");
  });

  it("keeps the order and the previews the person chose, and goes on in that order after a change", async t => {
    const change = t.mock.method(pageApi, "changeMail", async () => ({ ok: true }));
    const rows = [at("order-1", "Cy", "Tea", { preview: "At four, by the lake." }), at("order-2", "Ana", "Dinner", { starred: true, files: 2 }), at("order-3", "Bo", "Lunch")];
    const shown = () => all("#main [data-message]").map(node => node.dataset.message);
    const look = () => window.localStorage.getItem("unswitch-tile-view:tile_inbox");
    await t.test("chosen", async t => {
      await mailbox(t, rows);
      await until(() => main().includes("Tea"), "the list is shown");
      assert.match(main(), /At four, by the lake\./);
      await press("Sort by: Newest first");
      const picker = $('[role="dialog"]');
      assert.deepEqual(all("button", picker).map(node => node.textContent), ["Newest first", "Oldest first", "Sender", "Subject", "Starred first", "With files first", "Off", "Short", "Long"], "nothing here is unread");
      await press("Off", picker);
      assert.doesNotMatch(main(), /At four/);
      await press("Sender", picker);
      assert.deepEqual([shown(), look()], [["order-2", "order-3", "order-1"], "sender off"]);
    });
    await t.test("the next time", async t => {
      // Storage is emptied before each part.
      window.localStorage.setItem("unswitch-tile-view:tile_inbox", "sender off");
      await mailbox(t, rows);
      await until(() => main().includes("Tea"), "the list is shown");
      assert.deepEqual(shown(), ["order-2", "order-3", "order-1"]);
      const first = $('#main [data-message="order-2"]');
      await act(async () => { first.focus(); first.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })); });
      await until(() => document.activeElement?.dataset.message === "order-3", "the next one on screen has the keyboard");
      assert.equal(change.mock.callCount(), 1);
    });
  });

  it("leaves out the ticked messages that can't be deleted, and says why", async t => {
    const change = t.mock.method(pageApi, "changeMail", async () => ({ ok: true }));
    const both = connections({ "imap-mail": "ready", gmail: "ready" }).map(conn => conn.app === "gmail" ? { ...conn, access: "read" } : conn);
    await inbox(t, { connections: both, pages: mail(box("imap-mail", [at("mix-1", "Ana", "Dinner")]), box("gmail", [post("mix-2", "Bo", "Lunch")])) });
    await until(() => main().includes("Lunch"), "both are shown");
    const tick = name => act(async () => all("#main .uc-inbox-list li").find(node => node.textContent.includes(name)).querySelector("[role=checkbox]").click());
    await tick("Ana");
    assert.ok(named("Delete", $(".uc-chosen")));
    assert.equal($(".uc-chosen .mail-why"), null);
    await tick("Bo");
    assert.match($(".uc-chosen .mail-why").textContent, /Skips mail in Gmail, which is set to read only/);
    await act(async () => named("Delete", $(".uc-chosen")).click());
    assert.deepEqual(plain(change.mock.calls.map(({ arguments: [asked] }) => [asked.account.app, asked.do, asked.refs.length])), [["imap-mail", "trash", 1]], "the rest goes");
    assert.ok(main().includes("Lunch") && !main().includes("Dinner"));
    await tick("Bo");
    assert.ok(!named("Delete", $(".uc-chosen")), "alone, nothing can be done with it");
    assert.match($(".uc-chosen .mail-why").textContent, /Gmail is set to read only in Connections/);
  });

  it("puts deleted messages back with a click of its own", async t => {
    const undo = [{ account: known("imap-mail"), do: "move", refs: [JSON.stringify(["Trash", 9, "3"])], to: "INBOX" }];
    const change = t.mock.method(pageApi, "changeMail", async ({ do: action }) => action === "trash" ? { ok: true, undo, revision: 1 } : { ok: true, revision: 1 });
    const { refresh } = await mailbox(t, [at("back-1", "Ana", "Dinner"), at("back-2", "Bo", "Lunch")]);
    await until(() => main().includes("Dinner"), "the list is shown");
    const before = app.getState().pages;
    await act(async () => all("#main [role=checkbox]").find(node => node.getAttribute("aria-label") === "Choose Ana, Dinner").click());
    await press("Delete");
    await until(() => named("Undo"), "it can be taken back");
    assert.ok(!main().includes("Dinner"));
    refresh.mock.mockImplementation(async page => ({ ...before[page], revision: 2 }));
    await press("Undo");
    await until(() => main().includes("Dinner"), "it is back");
    assert.deepEqual(plain(change.mock.calls[1].arguments), undo);
    assert.ok(!named("Undo"), "taking it back is the end of it");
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
    assert.deepEqual(plain(look.mock.calls.map(call => call.arguments)), [[known("imap-mail"), "Travel", { kept: true }], [known("imap-mail"), "Travel", null]]);
    assert.ok(!main().includes("Dinner"));
    assert.equal(here(".composer-about").textContent, "Travel, 1 message");
  });

  it("shows a known folder at once, and keeps it when the look behind it fails", async t => {
    t.mock.method(pageApi, "folders", async () => ({ folders: [{ ref: "Travel", name: "Travel" }] }));
    let answer, asked = 0;
    t.mock.method(pageApi, "folder", (_account, _folder, when) => { asked++; return when?.kept ? Promise.resolve({ messages: [at("far-1", "Air", "Itinerary")], checkedAt: Date.now() - 600_000 }) : new Promise((resolve, reject) => { answer = { resolve, reject }; }); });
    await mailbox(t, [at("near-1", "Ana", "Dinner")]);
    await until(() => main().includes("Dinner"), "the inbox is shown");
    const menu = all("#main button").find(node => node.textContent.startsWith("Folders"));
    await act(async () => menu.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0 })));
    const item = () => all('[role^="menuitem"]').find(node => node.textContent.includes("Travel"));
    await until(item, "the folders are listed");
    await act(async () => item().click());
    await until(() => main().includes("Itinerary") && answer, "last time's list is there while the account is asked");
    await act(async () => answer.reject(new Error("offline")));
    await until(() => main().includes("what it held last time"), "it says that the list is old");
    assert.ok(main().includes("Itinerary"));
    await press("Try again");
    await act(async () => answer.resolve({ messages: [at("far-2", "Air", "New gate")], checkedAt: Date.now() }));
    await until(() => main().includes("New gate"), "the new list replaces it");
    assert.ok(!main().includes("last time"));
    assert.equal(asked, 3);
  });

  it("narrows the list while typing, and looks further on Enter", async t => {
    const search = t.mock.method(pageApi, "search", async () => ({ found: [{ ...known("imap-mail"), messages: [at("old-1", "Bo", "Dinner in May")] }] }));
    t.mock.method(pageApi, "openMessage", async () => ({ text: "Eight?", links: [], files: [] }));
    const change = t.mock.method(pageApi, "changeMail", async () => ({ ok: true }));
    await mailbox(t, [at("near-1", "Ana", "Dinner"), at("near-2", "Rui", "Invoice")]);
    await until(() => main().includes("Invoice"), "the inbox is shown");
    const field = $('#main input[aria-label="Search mail"]');
    await type(field, " ana  dinn");
    assert.ok(main().includes("Dinner") && !main().includes("Invoice"));
    assert.equal(search.mock.callCount(), 0, "typing asks no account");
    assert.equal(here(".composer-about").textContent, "“ana  dinn”, 1 message");
    await type(field, "may");
    assert.ok(main().includes("Press Enter to look further back"));
    await act(async () => field.form.requestSubmit());
    await until(() => main().includes("Dinner in May"), "the result is shown");
    assert.deepEqual(plain(search.mock.calls[0].arguments), ["may", null]);
    assert.ok(main().includes("1 message found"));
    assert.ok(field.isConnected, "the field stays where it is");
    await openRow("Dinner in May");
    await press("Delete");
    assert.deepEqual(plain(change.mock.calls[0].arguments[0].refs), [JSON.stringify(["INBOX", "old-1", "7"])]);
    await until(() => !main().includes("Dinner in May"), "a result follows a change like any other row");
    await press("Clear the search");
    assert.ok(main().includes("Invoice"));
    search.mock.mockImplementation(async () => ({ found: [{ ...known("imap-mail"), messages: [], problem: true }] }));
    await type(field, "may");
    await act(async () => field.form.requestSubmit());
    await until(() => main().includes("Couldn’t search"), "an account that can't be searched is named");
    assert.ok(!main().includes("Nothing found"), "it doesn't claim there is nothing");
  });

  it("finds what is on this computer while typing, and keeps it when an account can't be asked", async t => {
    const kept = t.mock.method(pageApi, "searchKept", async query => ({ found: [{ ...known("imap-mail"), messages: "invoice".startsWith(query) ? [at("here-2", "Rui", "Invoice"), at("here-3", "Bo", "Your stay", { preview: "The invoice is attached." })] : [] }] }));
    const search = t.mock.method(pageApi, "search", async () => ({ found: [{ ...known("imap-mail"), messages: [], problem: true }] }));
    const change = t.mock.method(pageApi, "changeMail", async () => ({ ok: true }));
    await mailbox(t, [at("here-1", "Ana", "Dinner"), at("here-2", "Rui", "Invoice")]);
    await until(() => main().includes("Invoice"), "the inbox is shown");
    const field = $('#main input[aria-label="Search mail"]'), shown = () => all("#main [data-message]").map(node => node.dataset.message).sort();
    await type(field, "inv");
    assert.deepEqual(shown(), ["here-2"], "the list on screen follows each letter");
    await until(() => main().includes("Your stay"), "the rest comes a moment later");
    assert.deepEqual(shown(), ["here-2", "here-3"], "a message in both is there once");
    assert.ok(main().includes("2 found on this computer. Press Enter to look further back."));
    assert.equal(here(".composer-about").textContent, "“inv”, 2 messages");
    await type(field, "invoice");
    assert.deepEqual(shown(), ["here-2", "here-3"], "nothing jumps while the next letters are looked up");
    await until(() => kept.mock.calls.at(-1).arguments[0] === "invoice", "they are looked up too");
    assert.equal(search.mock.callCount(), 0, "no account was asked");
    await act(async () => field.form.requestSubmit());
    await until(() => main().includes("Couldn’t search"), "the account doesn't answer");
    assert.deepEqual([shown(), main().includes("2 messages found")], [["here-2", "here-3"], true], "what is here stays");
    await openRow("Your stay");
    await press("Delete", $("#main .uc-reader"));
    assert.deepEqual([plain(change.mock.calls[0].arguments[0].refs), shown()], [[JSON.stringify(["INBOX", "here-3", "7"])], ["here-2"]]);
    await type(field, "zebra");
    await until(() => main().includes("Nothing on this computer matches"), "it says so");
  });

  it("filters by unread through everything on this computer, not only the list", async t => {
    const old = Array.from({ length: 60 }, (_, index) => at(`spring-${index}`, "Bo", `From spring ${index}`, { unread: true, at: new Date(now - (index + 48) * hour).toISOString() }));
    let left = 7;
    const unread = t.mock.method(pageApi, "unread", async (query, limit) => ({ found: [{ ...known("imap-mail"), messages: query ? old.slice(0, 1) : limit ? old : [], more: query ? 0 : limit > 200 ? 0 : limit ? left : old.length + left }] }));
    const change = t.mock.method(pageApi, "changeMail", async () => ({ ok: true, revision: 1 }));
    await mailbox(t, [at("read-1", "Ana", "Dinner"), at("read-2", "Rui", "Invoice")]);
    const chip = () => all("#main button").find(node => /^Unread\d/.test(node.textContent)), shown = () => all("#main [data-message]").length;
    await until(() => chip()?.textContent === "Unread67", "the number is there although nothing in the list is unread");
    assert.deepEqual([shown(), unread.mock.calls.at(-1).arguments[1]], [2, 0], "the list itself stays as it was");
    await act(async () => chip().click());
    await until(() => shown() === 60, "the older ones come in");
    assert.deepEqual([chip().textContent, main().includes("Dinner")], ["Unread67", false]);
    assert.equal(here(".composer-about").textContent.includes("60 messages"), true, "a chat is about what is in view");
    await press("Show more of the other 7 unread");
    await until(() => unread.mock.calls.at(-1).arguments[1] === 400, "more can be asked for");
    left = 0;
    // One change takes fifty messages, so sixty are two.
    await act(async () => named("Choose all").click());
    await press("Mark read");
    assert.deepEqual(change.mock.calls.map(({ arguments: [{ do: action, refs }] }) => [action, refs.length]), [["read", 50], ["read", 10]]);
    await type($('#main input[aria-label="Search mail"]'), "spring");
    await until(() => unread.mock.calls.at(-1).arguments[0] === "spring", "the words narrow it too");
    await until(() => shown() === 1, "one is left");
    await act(async () => chip().click());
    await type($('#main input[aria-label="Search mail"]'), "");
    await until(() => main().includes("Dinner"), "the whole list is back");
    assert.equal(shown(), 2);
  });

  it("keeps a message that is only in the list when its account can't be searched, unless it is deleted meanwhile", async t => {
    let answer;
    t.mock.method(pageApi, "searchKept", async () => ({ found: [{ ...known("gmail"), messages: [] }] }));
    t.mock.method(pageApi, "search", () => new Promise(resolve => { answer = resolve; }));
    t.mock.method(pageApi, "changeMail", async () => ({ ok: true }));
    await inbox(t, { connections: connections({ gmail: "ready" }), pages: mail(box("gmail", [["Rui", "Invoice"], ["Bo", "Invoice again"], ["Ana", "Dinner"]].map(([from, subject], i) => post(`only-${i + 1}`, from, subject, { ref: `msg_fixture_000${i + 1}` })))) });
    await until(() => main().includes("Dinner"), "the inbox is shown");
    const field = $('#main input[aria-label="Search mail"]'), shown = () => all("#main [data-message]").map(node => node.dataset.message).sort();
    await type(field, "invoice");
    await act(async () => field.form.requestSubmit());
    assert.deepEqual(shown(), ["only-1", "only-2"], "both stay while the account is asked");
    const row = all("#main .uc-inbox-list li").find(node => node.textContent.includes("Invoice again"));
    await act(async () => named("Delete", row).click());
    assert.deepEqual(shown(), ["only-1"]);
    await act(async () => answer({ found: [{ ...known("gmail"), messages: [], problem: true }] }));
    await until(() => main().includes("Couldn’t search"), "the account doesn't answer");
    assert.deepEqual([shown(), main().includes("1 message found")], [["only-1"], true]);
  });

  it("sets how much mail of an account is kept here, and says what more of it costs", async t => {
    const gmail = { ...known("gmail"), amount: 50, count: 1, bytes: 0, done: true };
    let now = [{ ...known("imap-mail"), amount: 2_000, count: 1_234, bytes: 40_000_000 }, gmail];
    t.mock.method(pageApi, "kept", async () => ({ kept: now }));
    const keep = t.mock.method(pageApi, "keep", async (account, amount) => { now = now.map(item => item.app === account.app ? { ...item, amount, count: 500, done: true } : item); return { kept: now }; });
    await inbox(t, { connections: connections({ "imap-mail": "ready", gmail: "ready" }), pages: mail(box("imap-mail", [at("keep-1", "Ana", "Dinner")]), box("gmail", [post("keep-2", "Bo", "Lunch")])) });
    await until(() => main().includes("1,235 messages are kept on this computer."), "the end of the inbox says how much is here");
    await press("Keep more");
    const parts = () => all('button[aria-expanded]', dialog()).filter(node => node.textContent.includes("Keep on this computer"));
    await until(() => parts().length === 2, "each account has its own");
    assert.match(parts()[0].textContent, /1,234 messages here, 38\.1 MB\. More are on their way while Unswitch is open\./);
    await act(async () => parts()[1].click());
    const options = () => all('[role="radio"]', dialog());
    assert.deepEqual(options().map(node => [node.textContent, node.getAttribute("aria-checked")]), [
      ["Newest 50Only the list is kept, with the text of messages you opened.", "true"], ["Newest 500About 15.3 MB", "false"], ["Newest 2,000About 61.0 MB", "false"], ["Newest 10,000About 305.2 MB", "false"], ["EverythingUp to 100,000 messages", "false"]]);
    assert.match(dialog().textContent, /Every 10 messages take one request to Composio, which can count against your plan there\./);
    assert.match(dialog().textContent, /Encrypted, without attachments\./);
    await act(async () => options()[1].click());
    assert.deepEqual(plain(keep.mock.calls.map(call => call.arguments)), [[known("gmail"), 500]]);
    await until(() => options()[1].getAttribute("aria-checked") === "true", "the choice shows");
    keep.mock.mockImplementation(async () => { throw new Error("offline"); });
    await act(async () => options()[4].click());
    await until(() => dialog().textContent.includes("This couldn’t be changed. Try again."), "a failure is said");
    assert.equal(options()[1].getAttribute("aria-checked"), "true");
    await act(async () => parts()[1].click());
    await act(async () => parts()[0].click());
    assert.ok(!dialog().textContent.includes("Composio"), "a direct account costs nothing");
  });

  it("makes a task of an email, and leads from the task back to it", async t => {
    const mail = "<msg_fixture_0001@example.test>";
    t.mock.method(pageApi, "openMessage", async () => ({ text: "Shall we?", messageId: mail, links: [], files: [] }));
    const task = { id: "t", title: "Dinner on Friday", status: "todo", mail };
    const page = items => ({ provider: "folder", note: { path: "To-Do.md", name: "To-Do" }, items, notes: ["To-Do.md"] });
    const place = { id: "t", note: { path: "To-Do.md", folder: "f", version: "1" } };
    const add = t.mock.method(pageApi, "addTask", async () => ({ ...page([task]), task: place }));
    const drop = t.mock.method(pageApi, "deleteTask", async () => page([]));
    await mailbox(t, [at("task-1", "Ana", "RE: Fwd: Dinner on Friday")]);
    await until(() => main().includes("Dinner"), "the list is shown");
    await openRow("Dinner on Friday");
    await until(() => named("Make a task") && !named("Make a task").disabled, "the message can become a task");
    assert.ok(!named("Add to calendar"), "there is no calendar to add to");
    await press("Make a task");
    await until(dialog, "the form is open");
    assert.equal(labelled("Task", dialog()).value, "Dinner on Friday");
    await type(labelled("Due", dialog()), "2026-12-29");
    await press("Add task", dialog());
    await until(() => !dialog(), "it is saved");
    assert.deepEqual(plain(add.mock.calls[0].arguments), [{ title: "Dinner on Friday", due: "2026-12-29", mail }]);
    await press("Undo");
    assert.deepEqual(plain(drop.mock.calls[0].arguments), [place]);
  });

  const inboxOf = messages => mail(box("imap-mail", messages));
  it("opens the email behind a task, also when it is not in the list anymore", async t => {
    const id = "<msg_fixture_0001@example.test>";
    const linked = t.mock.method(pageApi, "linked", async () => ({ found: [{ ...known("imap-mail"), messages: [at("linked-1", "Bo", "Dinner in May")] }] }));
    t.mock.method(pageApi, "openMessage", async () => ({ text: "Eight o’clock.", messageId: id, links: [], files: [] }));
    t.mock.method(api, "tasksPage", async () => ({ provider: "folder", note: { path: "To-Do.md", name: "To-Do" }, items: [{ id: "a", title: "Answer Bo", status: "todo", mail: id }], notes: ["To-Do.md"] }));
    t.mock.method(api, "refreshPage", async page => app.getState().pages[page]);
    await open(t, { path: "/tasks", tasksPage: null, connections: connections({ "imap-mail": "ready" }), pages: inboxOf([at("near-1", "Ana", "Lunch")]) });
    const go = async () => {
      await until(() => named("Details of Answer Bo"), "the task is shown");
      await press("Details of Answer Bo");
      await until(dialog, "its details are open");
      await press("Open the email", dialog());
    };
    await go();
    await until(() => main().includes("Eight o’clock."), "the email is open on the Inbox page");
    assert.deepEqual(linked.mock.calls[0].arguments, [id]);
    assert.equal($("#main input[aria-label='Search mail']").value, "Dinner in May");
    assert.equal(here(".composer-about").textContent, "“Dinner in May”");
    assert.equal(dialog(), null, "nothing covers it");
    await act(async () => named("Clear the search").click());
    assert.ok(main().includes("Lunch"), "the inbox is one press away");
    // Once more, with the Inbox page there already beside the tasks.
    await act(async () => $('[data-tab="tile_tasks"]').click());
    await until(() => !here(".mail-search"), "the tasks are in front again");
    await go();
    await until(() => here(".composer-about")?.textContent === "“Dinner in May”" && here(".mail-search"), "it opens there too");
    assert.ok(main().includes("Eight o’clock."));
  });

  it("says so when the email is gone", async t => {
    t.mock.method(pageApi, "linked", async () => ({ found: [{ ...known("imap-mail"), messages: [] }] }));
    t.mock.method(api, "tasksPage", async () => ({ provider: "folder", note: { path: "To-Do.md", name: "To-Do" }, items: [{ id: "a", title: "Answer Bo", status: "todo", mail: "<gone@example.test>" }], notes: ["To-Do.md"] }));
    await open(t, { path: "/tasks", tasksPage: null });
    await until(() => named("Details of Answer Bo"), "the task is shown");
    await press("Details of Answer Bo");
    await until(dialog, "its details are open");
    await press("Open the email", dialog());
    await until(() => app.getState().toasts.length, "it says why nothing opens");
    assert.match(app.getState().toasts[0].text, /isn’t in the accounts/);
    assert.ok(dialog(), "the task stays open");
  });

  it("makes an event of an email, with the time its text names", async t => {
    const next = new Date(new Date().getFullYear() + 1, 4, 8, 15, 30), can = ["create"];
    t.mock.method(pageApi, "openMessage", async () => ({ text: `Shall we meet on 8 May ${next.getFullYear()} at 15:30?\nhttps://meet.google.com/abc-defg-hij`, messageId: "<msg_fixture_0001@example.test>", links: [], files: [] }));
    const change = t.mock.method(pageApi, "changeEvent", async () => pages(source("mac-calendar", [], { can })).calendar);
    const both = { calendar: { sources: [source("mac-calendar", [], { can })] }, inbox: mail(box("imap-mail", [at("event-1", "Ana", "Kick-off")])).inbox };
    await mailbox(t, [], { connections: connections({ "imap-mail": "ready", "mac-calendar": "ready" }), pages: both });
    await until(() => main().includes("Kick-off"), "the list is shown");
    await openRow("Kick-off");
    await until(() => named("Add to calendar") && !named("Add to calendar").disabled, "the message can become an event");
    await press("Add to calendar");
    await until(dialog, "the form is open");
    assert.match(dialog().textContent, /The email says “8 May \d{4} at 15:30”/);
    await press("Add event", dialog());
    const [{ event }] = plain(change.mock.calls[0].arguments);
    assert.deepEqual([event.title, event.start, Date.parse(event.end) - Date.parse(event.start), event.place], ["Kick-off", next.toISOString(), hour, "https://meet.google.com/abc-defg-hij"]);
    assert.match(event.notes, /^From: Ana.*\nmessage:\/\/%3Cmsg_fixture_0001%40example\.test%3E$/);
  });

  it("changes nothing in an account that is set to reading only", async t => {
    t.mock.method(pageApi, "openMessage", async () => ({ text: "Eight?", links: [], files: [] }));
    const only = connections({ "imap-mail": "ready" }).map(conn => conn.app === "imap-mail" ? { ...conn, access: "read" } : conn);
    await mailbox(t, [at("only-1", "Ana", "Dinner")], { connections: only });
    await until(() => main().includes("Dinner"), "the list is shown");
    await openRow("Dinner");
    await until(() => main().includes("is set to read only in Connections"), "it says why");
    for (const name of ["Reply", "Delete", "New message"]) assert.ok(!named(name));
    // A tick is for a skill there, and brings nothing else.
    await act(async () => $("#main .uc-tick").click());
    assert.deepEqual(all("#main .mail-acts button").map(node => node.textContent), ["Skills"]);
  });
});

describe("the Tasks page", () => {
  const row = (id, title, status = "todo") => ({ id, title, status });
  /** Where a task is, as the server says it. `version` changes with the list. */
  const place = (id, version = "1", path = "To-Do.md") => ({ id, note: { path, folder: "f", version } });
  const note = (items, more = {}) => ({ provider: "folder", note: { path: "To-Do.md", name: "To-Do", folder: "f", version: "1" }, items, notes: ["To-Do.md", "Work/Plan.md"], ...more });
  const box = title => all("#main button, #main input").find(node => (node.getAttribute("aria-label") ?? "").includes(title));
  const day = add => { const on = new Date(); on.setDate(on.getDate() + add); return [on.getFullYear(), on.getMonth() + 1, on.getDate()].map(part => String(part).padStart(2, "0")).join("-"); };
  const tasks = async (t, page, state) => {
    t.mock.method(api, "tasksPage", typeof page === "function" ? page : async () => page);
    await open(t, { path: "/tasks", tasksPage: null, ...state });
  };

  it("shows words as they look in the note, and names the task in one piece", async t => {
    const { said } = await import("../src/features/screen/controls.ts");
    const runs = [{ text: "Call " }, { text: "May", bold: true }, { text: "a" }, { text: " today", italic: true, color: "#c00" }];
    await tasks(t, note([{ ...row("a", "Call Maya today"), runs }, row("b", "Send *it*")]));
    await until(() => box("Call Maya today"), "the tasks are read");
    for (const view of ["List", "Board", "Days"]) {
      await press(view);
      const [call, send] = ["Call", "Send"].map(word => all(".uc-task-text").find(node => node.textContent.startsWith(word)));
      assert.deepEqual([call.querySelector("strong").textContent, call.querySelector("em").textContent, call.querySelector(".uc-dyed").style.getPropertyValue("--uc-dye")], ["May", " today", "#c00"], view);
      assert.equal(said(call), "Call Maya today");
      assert.equal(send.querySelector("bdi").innerHTML, "Send *it*");
    }
  });

  it("moves tasks that wait on the page into the note", async t => {
    const waiting = builtIn.map(tile => tile.id === "tile_tasks" ? { ...tile, content: { type: "tasks", items: [row("x", "call maya"), row("y", "Send the slides")] } } : tile);
    const move = t.mock.method(pageApi, "moveTasks", async () => { app.setState({ tiles: builtIn }); return note([row("b", "Send the slides"), row("a", "Call Maya")]); });
    await tasks(t, note([row("a", "Call Maya")]), { tiles: waiting });
    await until(() => main().includes("1 task on this page isn’t in your note yet."), "it counts the one that is missing there");
    await press("Move to note");
    await until(() => !named("Move to note"), "it is done");
    assert.equal(move.mock.callCount(), 1);
    assert.ok(main().includes("Send the slides"));
  });

  it("shows the person's note with what waits on the page, each task once", async t => {
    const filled = builtIn.map(tile => tile.id === "tile_tasks" ? { ...tile, content: { type: "tasks", items: [row("x", "call maya"), row("y", "Send the slides")] } } : tile);
    await tasks(t, note([row("a", "Call Maya")]), { tiles: filled });
    await until(() => main().includes("Call Maya"), "the note's task is shown");
    assert.ok(main().includes("Send the slides"));
    assert.ok(!main().includes("call maya"));
  });

  it("says when the note has a list but no checkboxes, and lets the message box know", async t => {
    await tasks(t, note([], { loose: 3 }));
    await until(() => main().includes("a list with 3 lines, but no checkboxes"), "it says why nothing is shown");
    assert.ok(here(".composer-about"), "the page goes along with what is typed");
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
    assert.deepEqual(set.mock.calls[0].arguments, [place("a"), status()]);
    await act(async () => fail(new Error("offline")));
    await until(() => status() === "todo", "the tick is taken back");
    assert.equal(update.mock.callCount(), 0);
    assert.equal(app.getState().toasts.length, 1);
  });

  it("adds to the note, and starts one when there is none", async t => {
    const add = t.mock.method(pageApi, "addTask", async ({ title, due }) => note([{ ...row("n", title), ...(due ? { due } : {}) }]));
    await tasks(t, note([], { note: null, notes: [] }));
    await until(() => main().includes("A new to-do note"), "it says where the task will go");
    const field = $('#main input[aria-label="Add a task"]');
    await type(field, "  Pack  ");
    await press("Add");
    await until(() => main().includes("Pack"), "the task is shown");
    assert.deepEqual(add.mock.calls[0].arguments, [{ title: "Pack" }]);
    assert.equal(field.value, "");
    assert.match(main(), /Kept in /, "and it says which note that was");
  });

  it("gives a new task the day that was chosen", async t => {
    const add = t.mock.method(pageApi, "addTask", async task => note([{ ...row("n", task.title), due: task.due }]));
    await tasks(t, note([]));
    await until(() => $('#main input[aria-label="Add a task"]'), "the field is there");
    await type($('#main input[aria-label="Add a task"]'), "Pack");
    await press("Day for Pack: No day");
    await act(async () => all(".uc-usual").find(node => node.textContent.startsWith("Tomorrow")).click());
    await press("Add");
    await until(() => main().includes("Pack"), "the task is shown");
    assert.deepEqual(add.mock.calls[0].arguments, [{ title: "Pack", due: day(1) }]);
    assert.ok(named("Day for new task: No day") ?? named("Day for the new task: No day"), "the next one starts without a day");
  });

  it("moves a task to another day, and takes that back", async t => {
    window.localStorage.clear();
    const items = [{ ...row("a", "Call Maya"), due: day(0) }, row("b", "Pay rent")];
    const edit = t.mock.method(pageApi, "editTask", async ({ id }, { due }) => ({ ...note(app.getState().tasksPage.items.map(({ due: was, ...item }) => ({ ...item, ...(item.id === id ? due ? { due } : {} : was ? { due: was } : {}) }))), task: place(id, "2") }));
    await tasks(t, note(items));
    await until(() => named("Days"), "the tasks are shown");
    await press("Days");
    const lane = title => all(".uc-task").find(node => node.textContent.includes(title)).closest("[data-lane]").dataset.lane;
    assert.deepEqual([lane("Call Maya"), lane("Pay rent")], [day(0), "none"]);
    await press("Day for Pay rent: No day");
    await act(async () => all(".uc-usual").find(node => node.textContent.startsWith("Tomorrow")).click());
    assert.equal(lane("Pay rent"), day(1), "it is there at once");
    await until(() => app.getState().toasts.length, "it says what happened");
    assert.deepEqual(edit.mock.calls[0].arguments, [place("b"), { due: day(1) }]);
    assert.match(document.body.textContent, /Due tomorrow: Pay rent/);
    await press("Undo");
    await until(() => lane("Pay rent") === "none", "it is back");
    assert.deepEqual(edit.mock.calls[1].arguments, [place("b", "2"), { due: null }]);
  });

  it("leaves a task where it was when its day can't be saved", async t => {
    window.localStorage.clear();
    t.mock.method(pageApi, "editTask", async () => { throw new Error("offline"); });
    await tasks(t, note([{ ...row("a", "Call Maya"), due: day(0) }]));
    await until(() => named("Day for Call Maya: Today"), "the task is shown");
    await press("Day for Call Maya: Today");
    await act(async () => all(".uc-usual").find(node => node.textContent === "No day").click());
    await until(() => named("Day for Call Maya: Today"), "its day is back");
    assert.equal(app.getState().toasts.length, 1);
  });

  it("opens a task to change it, and puts a deleted one back", async t => {
    const edit = t.mock.method(pageApi, "editTask", async () => ({ ...note([row("b", "Call Maya back")]), task: place("b", "2") }));
    const tick = t.mock.method(api, "setPageTask", async ({ id }, status) => ({ ...note([row(id, "Call Maya back", status)]), task: place(id, "3") }));
    const removed = { line: "- [ ] Call Maya back", below: 2, note: place("b", "3").note };
    const drop = t.mock.method(pageApi, "deleteTask", async () => ({ ...note([]), removed }));
    const back = t.mock.method(pageApi, "putTaskBack", async () => note([row("b", "Call Maya back")]));
    await tasks(t, note([row("a", "Call Maya")]));
    await until(() => named("Details of Call Maya"), "the task is shown");
    await press("Details of Call Maya");
    await until(dialog, "its details are open");
    await type(labelled("Task", dialog()), "Call Maya back");
    await act(async () => all("[role=radio]", dialog()).find(node => node.textContent === "Doing").click());
    await press("Save", dialog());
    await until(() => !dialog() && main().includes("Call Maya back"), "the list follows");
    assert.deepEqual(plain(edit.mock.calls[0].arguments), [place("a"), { title: "Call Maya back" }]);
    assert.deepEqual(tick.mock.calls[0].arguments, [place("b", "2"), "doing"], "the second change is to the note as the first one left it");
    // The Calendar beside it loads a moment later, with a message box of its own that comes first in the page.
    await until(() => $(".pivot-page[inert] .composer-about"), "the tab beside it is there too");
    assert.equal(here(".composer-about").textContent, "“Call Maya back”", "it is still the one the message is about");
    await press("Details of Call Maya back");
    await until(dialog, "its details are open");
    await press("Delete", dialog());
    await until(() => !main().includes("Call Maya back"), "it is gone");
    assert.deepEqual(drop.mock.calls[0].arguments, [place("b")]);
    await press("Undo");
    await until(() => main().includes("Call Maya back"), "it is back");
    assert.deepEqual(back.mock.calls[0].arguments, [removed]);
  });

  it("offers to untick a task, also where finished tasks leave the view", async t => {
    const set = t.mock.method(api, "setPageTask", async ({ id }, status) => ({ ...note([row(id, "Call Maya", status)]), task: place(id, "2") }));
    await tasks(t, note([row("a", "Call Maya", "doing")]));
    await until(() => box("Call Maya"), "the task is shown");
    await press("Days");
    await act(async () => box("Call Maya").click());
    await until(() => app.getState().toasts.some(toast => toast.text === "Done: Call Maya"), "it says so");
    assert.ok(main().includes("Call Maya"), "a finished task stays where it can be unticked");
    await press("Undo");
    await until(() => app.getState().tasksPage.items[0].status === "doing", "it is as far as it was");
    assert.deepEqual(set.mock.calls.map(call => call.arguments), [[place("a"), "done"], [place("a", "2"), "doing"]]);
    await press("Board");
  });

  it("takes a change back in the note it was made in, after another one was chosen", async t => {
    // The other note has a task with the same words, which gives it the same ID.
    const home = place("a", "2", "Home.md"), office = note([row("a", "Call Maya")], { note: { path: "Office.md", name: "Office", folder: "f", version: "9" } });
    const first = note([row("a", "Call Maya", "doing"), row("b", "Pay rent")], { note: { path: "Home.md", name: "Home", folder: "f", version: "1" } });
    const removed = { line: "- [ ] Call Maya", below: 0, note: home.note }, after = { ...first, task: home };
    const calls = [], asked = name => async (...sent) => { calls.push([name, ...sent]); return { ...(calls.length % 2 ? after : office), task: home, removed }; };
    t.mock.method(api, "setPageTask", asked("set"));
    for (const name of ["editTask", "deleteTask", "putTaskBack"]) t.mock.method(pageApi, name, asked(name));
    window.localStorage.clear();
    for (const [name, make, expected] of [
      ["a tick", () => act(async () => box("Call Maya").click()), [["set", place("a", "1", "Home.md"), "done"], ["set", home, "doing"]]],
      ["a day", async () => { await press("Day for Call Maya: No day"); await act(async () => all(".uc-usual").find(node => node.textContent.startsWith("Tomorrow")).click()); }, [["editTask", place("a", "1", "Home.md"), { due: day(1) }], ["editTask", home, { due: null }]]],
      ["a deletion", async () => { await press("Details of Call Maya"); await until(dialog, "its details are open"); await press("Delete", dialog()); }, [["deleteTask", place("a", "1", "Home.md")], ["putTaskBack", removed]]],
    ]) await t.test(name, async t => {
      calls.length = 0;
      await tasks(t, first);
      await until(() => box("Call Maya"), "the task is shown");
      await make();
      await until(() => app.getState().toasts.some(toast => toast.undo), "it can be taken back");
      await act(async () => app.setState({ tasksPage: office }));
      await until(() => main().includes("Kept in Office"), "another note is chosen");
      await press("Undo");
      await until(() => calls.length === 2, "it is taken back");
      assert.deepEqual(plain(calls), plain(expected));
      assert.deepEqual(app.getState().tasksPage.items, office.items, "the other note's task stays as it was");
    });
  });

  it("reads the note again when it no longer has the task as it was", async t => {
    let list = note([row("a", "Call Maya"), row("b", "Pay rent")]);
    t.mock.method(pageApi, "deleteTask", async () => { list = note([row("b", "Pay rent"), row("c", "Water the plants")]); throw new ApiError("That task is no longer in your note.", 404); });
    await tasks(t, async () => list);
    await until(() => named("Details of Call Maya"), "the task is shown");
    await press("Details of Call Maya");
    await until(dialog, "its details are open");
    await press("Delete", dialog());
    await until(() => main().includes("Water the plants") && !main().includes("Call Maya"), "the list is as the note is");
    assert.match(app.getState().toasts.at(-1).text, /no longer in your note/);
  });

  it("puts a task that waits on the page back as it is by then", async t => {
    const tile = builtIn.find(item => item.id === "tile_tasks");
    const saved = [];
    t.mock.method(api, "updateTile", async (_id, change) => { saved.push(change); return { ...tile, revision: tile.revision + saved.length, content: change.content }; });
    await tasks(t, note([], { note: null, notes: [] }), { tiles: builtIn.map(item => item.id === tile.id ? { ...tile, content: { type: "tasks", items: [row("x", "Book a room"), row("y", "Send the slides")] } } : item) });
    await until(() => named("Details of Book a room"), "the task is shown");
    await press("Details of Book a room");
    await until(dialog, "its details are open");
    await press("Delete", dialog());
    await until(() => !main().includes("Book a room"), "it is gone");
    await press("Undo");
    await until(() => main().includes("Book a room"), "it is back");
    assert.deepEqual(saved.at(-1).content.items.map(item => item.id), ["x", "y"]);
    assert.equal(saved.at(-1).revision, tile.revision + 1);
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
    t.mock.method(api, "setPageTask", async ({ id }, status) => ({ ...note([row(id, "Call Maya", status)]), task: place(id) }));
    await until(() => box("Call Maya"), "the task is shown");
    await act(async () => document.dispatchEvent(new window.Event("visibilitychange")));
    assert.ok(late, "coming back looks again");
    await act(async () => box("Call Maya").click());
    await act(async () => late(note([row("a", "Call Maya")])));
    assert.notEqual(app.getState().tasksPage.items[0].status, "todo");
  });
});

describe("after a lock", () => {
  const can = ["create", "edit", "delete"], noon = new Date(now);
  noon.setHours(12, 0, 0, 0);
  const at = (hours, version = "1") => ({ id: `d${hours}`, identity: "d", title: "Dentist", start: new Date(+noon + hours * hour).toISOString(), end: new Date(+noon + (hours + 1) * hour).toISOString(), ref: { key: "d", version, start: "x" } });
  const events = (...list) => pages(source("mac-calendar", list, { can }));
  const letter = { id: "lock-1", from: "Ana", address: "ana@example.test", subject: "Dinner", at: new Date(now).toISOString(), ref: JSON.stringify(["INBOX", "lock-1", "7"]) };
  const letters = (...list) => mail(source("imap-mail", undefined, { messages: list }));
  const row = title => all("#main .uc-event, #main button").find(node => node.textContent.includes(title));
  const toasts = () => app.getState().toasts;
  /** Locks the window, or signs out. The answer is how the person comes back, to the same accounts. */
  const lock = async how => {
    const before = app.getState();
    await act(async () => before.clearSensitiveState(how));
    assert.equal($("#main"), null, "the pages are gone");
    return more => act(async () => app.setState({ ...before, toasts: [], ...more }, true));
  };
  const ways = [["locked", { keepPairingError: true }], ["signed out", undefined]];

  it("keeps no opened mail and no text that was left behind", async t => {
    for (const [name, how] of ways) await t.test(name, async t => {
      const read = t.mock.method(pageApi, "openMessage", async () => ({ text: "Eight?", own: "alex@example.test", links: [], files: [] }));
      await inboxOf(t, letters(letter));
      const reply = async () => {
        if (!named("Reply")) await act(async () => row("Dinner").click());
        await until(() => named("Reply") && !named("Reply").disabled, "the message is open");
        await press("Reply");
        await until(() => editor(), "the answer is open");
      };
      await reply();
      await act(async () => { editor().editor.commands.insertContentAt(1, "Between us."); });
      await type(labelled("Subject", dialog()), "A secret");
      await press("Close", dialog());
      await until(() => !dialog(), "it is put away");
      await reply();
      assert.match(editor().textContent, /Between us\./, "it is kept while the person is signed in");
      const asked = read.mock.callCount(), back = await lock(how);
      assert.equal(read.mock.callCount(), asked, "nothing is asked for while it is locked");
      await back();
      await reply();
      assert.doesNotMatch(editor().textContent, /Between us/);
      assert.equal(labelled("Subject", dialog()).value, "Re: Dinner");
      assert.equal(read.mock.callCount(), asked + 1, "the message is read from its account again");
      await press("Discard", dialog());
    });
  });
  const inboxOf = async (t, pages) => {
    t.mock.method(api, "refreshPage", async page => app.getState().pages[page]);
    await open(t, { path: "/inbox", connections: connections({ "imap-mail": "ready" }), pages });
    await until(() => main().includes("Dinner"), "the list is shown");
  };

  it("forgets what was on its way, and shows the calendar as it is", async t => {
    const change = t.mock.method(pageApi, "changeEvent", () => new Promise(() => {}));
    await calendar(t, { connections: connections({ "mac-calendar": "ready" }), pages: events(at(0)) });
    await until(() => row("Dentist"), "it is shown");
    const begins = () => row("Dentist").getAttribute("aria-label");
    const first = begins(), key = (name, more) => act(async () => { row("Dentist").dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more })); });
    const move = async () => { await key("ArrowDown", { altKey: true }); await key("Enter"); };
    await move();
    await move();
    assert.notEqual(begins(), first);
    assert.equal(change.mock.callCount(), 1);
    await (await lock())();
    await until(() => row("Dentist"), "it is shown");
    assert.equal(begins(), first, "it is where the calendar has it");
    await move();
    assert.equal(change.mock.callCount(), 2, "a new move doesn't wait for an old answer");
    await (await lock())();
    await until(() => row("Dentist"), "it is shown");
    await twice(row("Dentist"));
    await until(dialog, "its details are open");
    await press("Delete", dialog());
    await until(() => !row("Dentist"), "it is on its way out");
    await (await lock())();
    await until(() => row("Dentist"), "it stays, because nothing was deleted yet");
    assert.equal(change.mock.callCount(), 2);
  });

  it("takes nothing from an answer that comes later", async t => {
    const task = { id: "a", title: "Call Maya", status: "todo" }, note = { path: "To-Do.md", name: "To-Do", folder: "f", version: "1" };
    const list = { provider: "folder", note, items: [task], notes: ["To-Do.md"] };
    const onCalendar = { path: "/calendar", connections: connections({ "mac-calendar": "ready" }), pages: events(at(0)) };
    const inInbox = { path: "/inbox", connections: connections({ "imap-mail": "ready" }), pages: letters(letter) };
    const onTasks = { path: "/tasks", tasksPage: null };
    const details = async () => { await until(() => row("Dentist"), "it is shown"); await twice(row("Dentist")); await until(dialog, "its details are open"); };
    const reading = async t => { t.mock.method(pageApi, "openMessage", async () => ({ text: "Hello", html: '<img data-picture="0">', pictures: ["https://news.example.com/a.png"], links: [], files: [] })); await until(() => row("Dinner"), "it is shown"); await act(async () => row("Dinner").click()); await until(() => named("Reply") && !named("Reply").disabled, "the message is open"); };
    for (const [name, page, owner, method, answer, begin] of [
      ["a look at an account", onCalendar, () => api, "refreshPage", events(at(3)).calendar, async () => undefined],
      ["a moved event", onCalendar, () => pageApi, "changeEvent", events(at(0.25, "2")).calendar, async () => { await until(() => row("Dentist"), "it is shown"); for (const [key, altKey] of [["ArrowDown", true], ["Enter", false]]) await act(async () => { row("Dentist").dispatchEvent(new window.KeyboardEvent("keydown", { key, altKey, bubbles: true, cancelable: true })); }); }],
      ["a changed event", onCalendar, () => pageApi, "changeEvent", events(at(0, "2")).calendar, async () => { await details(); await type(labelled("Title", dialog()), "Dentist at last"); await press("Save", dialog()); }],
      ["a deleted event", onCalendar, () => pageApi, "changeEvent", events(at(4)).calendar, async () => { await details(); await press("Delete", dialog()); await act(async () => app.getState().dismissToast(toasts().at(-1).id)); }],
      ["the tasks", onTasks, () => api, "tasksPage", list, async () => undefined],
      ["a ticked task", { ...onTasks, tasksPage: list }, () => api, "setPageTask", { ...list, task: { id: "a", note } }, async () => { await until(() => named("Details of Call Maya"), "it is shown"); await act(async () => all("#main button, #main input").find(node => (node.getAttribute("aria-label") ?? "").includes("Call Maya") && !node.getAttribute("aria-label").startsWith("Details") && !node.getAttribute("aria-label").startsWith("Day")).click()); }],
      ["a sent message", inInbox, () => pageApi, "sendMail", { ok: true, missed: ["bo@example.test"] }, async t => { await reading(t); await press("Reply"); await until(() => editor() && !named("Send", dialog()).disabled, "the answer is open"); await press("Send", dialog()); }],
      ["mail that was put away", inInbox, () => pageApi, "changeMail", { ok: true, revision: 9, undo: [] }, async t => { await reading(t); await press("Archive"); }],
      ["pictures", inInbox, () => pageApi, "pictures", { pictures: { "https://news.example.com/a.png": "data:image/png;base64,AAAA" } }, async t => { await reading(t); await press("Show pictures"); }],
      ["the email behind a task", { ...onTasks, connections: inInbox.connections, pages: inInbox.pages, tasksPage: { ...list, items: [{ ...task, mail: "<msg_fixture_0001@example.test>" }] } }, () => pageApi, "linked", { found: [{ ...known("imap-mail"), messages: [letter] }] }, async () => {
        await until(() => named("Details of Call Maya"), "it is shown"); await press("Details of Call Maya"); await until(dialog, "its details are open"); await press("Open the email", dialog()); }],
    ]) for (const [outcome, settle] of [["an answer", one => one.resolve(answer)], ["a refusal", one => one.reject(new ApiError("Not now", 503))]]) await t.test(`${name}: ${outcome}`, async t => {
      const waiting = Promise.withResolvers();
      waiting.promise.catch(() => {});
      for (const name of ["refreshPage", "tasksPage"]) if (method !== name) t.mock.method(api, name, () => new Promise(() => {}));
      const ask = t.mock.method(owner(), method, () => waiting.promise);
      await open(t, page);
      await begin(t);
      await until(() => ask.mock.callCount(), "it is on its way");
      await lock();
      const { pages: before, tasksPage } = app.getState(), requests = ["refreshPage", "tasksPage"].map(name => api[name].mock.callCount());
      assert.deepEqual([before.calendar.sources, before.inbox.sources, tasksPage, toasts()], [[], [], null, []]);
      await act(async () => { settle(waiting); await wait(5); });
      const after = app.getState();
      assert.deepEqual([after.pages.calendar.sources, after.pages.inbox.sources, after.tasksPage, toasts().map(({ text }) => text)], [[], [], null, []]);
      assert.deepEqual(["refreshPage", "tasksPage"].map(name => api[name].mock.callCount()), requests, "and nothing is asked for again");
    });
  });

  it("doesn't put the tasks back when reading them again fails", async t => {
    const waiting = Promise.withResolvers(), note = { path: "To-Do.md", name: "To-Do", folder: "f", version: "1" };
    await open(t, { path: "/tasks", tasksPage: { provider: "folder", note, items: [{ id: "a", title: "Call Maya", status: "todo" }], notes: ["To-Do.md"] } });
    t.mock.method(api, "setPageTask", async () => { throw new Error("offline"); });
    const read = t.mock.method(api, "tasksPage", () => waiting.promise);
    const tick = () => all("#main button, #main input").find(node => /Call Maya/.test(node.getAttribute("aria-label")) && !/^(?:Details|Day)/.test(node.getAttribute("aria-label")));
    await until(tick, "the task is shown");
    await act(async () => tick().click());
    await until(() => read.mock.callCount(), "the note is read again");
    await lock();
    await act(async () => { waiting.reject(new Error("offline")); await wait(5); });
    assert.equal(app.getState().tasksPage, null);
  });

  it("doesn't send a message whose files were still on their way", async t => {
    const waiting = Promise.withResolvers(), handed = t.mock.method(pageApi, "sendFile", () => waiting.promise), sent = t.mock.method(pageApi, "sendMail", async () => ({ ok: true }));
    await inboxOf(t, letters(letter));
    await press("New message");
    await until(() => editor(), "the window is open");
    await type(labelled("To", dialog()), "cy@example.test");
    await type(labelled("Subject", dialog()), "The plan");
    const picker = $('[role="dialog"] input[type="file"]');
    Object.defineProperty(picker, "files", { configurable: true, value: [new File(["Meet at eight."], "plan.txt", { type: "text/plain" })] });
    await act(async () => picker.dispatchEvent(new window.Event("change", { bubbles: true })));
    await until(() => !named("Send", dialog()).disabled, "it can go");
    await press("Send", dialog());
    await until(() => handed.mock.callCount(), "the file is on its way");
    await lock();
    await act(async () => { waiting.resolve(); await wait(20); });
    assert.equal(sent.mock.callCount(), 0);
  });
});

describe("opened messages", () => {
  const id = (name, index) => `kept-${name}-${index}`;
  it("keeps the ones read last, up to one size for all their words and pictures", async t => {
    const { loadPictures, picturesOf, readMessage } = await import("../src/features/pages/openMessages.ts");
    const big = "a".repeat(5_000_000), picture = "data:image/png;base64," + "A".repeat(20_000_000);
    const asked = [];
    t.mock.method(pageApi, "openMessage", async id => { asked.push(id); return { text: "", html: id.includes("words") ? big : "", links: [], files: [] }; });
    t.mock.method(pageApi, "pictures", async ([url]) => ({ pictures: { [url]: picture } }));
    const again = async id => { const before = asked.length; await readMessage(id); return asked.length > before; };
    for (let index = 0; index < 60; index++) await readMessage(id("short", index));
    assert.equal(await again(id("short", 0)), false, "short ones take next to nothing");
    for (let index = 0; index < 5; index++) await readMessage(id("words", index));
    await readMessage(id("words", 0));
    await readMessage(id("words", 5));
    assert.deepEqual([await again(id("words", 0)), await again(id("words", 5))], [false, false], "reading one again keeps it");
    assert.equal(await again(id("words", 1)), true, "the one that wasn't read for longest makes room");
    for (const index of [0, 1, 2]) { await readMessage(id("news", index)); await loadPictures(id("news", index), [`https://news.example.com/${index}.png`]); }
    assert.equal(await again(id("news", 0)), true);
    assert.deepEqual(Object.keys(picturesOf(id("news", 0))), [], "pictures count, and leave with their message");
    assert.deepEqual(Object.keys(picturesOf(id("news", 2))), ["https://news.example.com/2.png"]);
    await loadPictures(id("news", 2), ["https://news.example.com/3.png"]);
    await loadPictures(id("news", 2), ["https://news.example.com/4.png"]);
    assert.equal(await again(id("news", 2)), false, "the one that is open stays, whatever its size");
  });
});

it("finds the day and time an email names, and nothing where it is not certain", async () => {
  const { timeInMail } = await import("../src/features/pages/timeInMail.ts");
  // Wednesday 16 December 2026, at noon.
  const sent = new Date(2026, 11, 16, 12);
  const found = (text, subject = "") => {
    const time = timeInMail(subject, text, sent, sent);
    const clock = date => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}${time.whole ? "" : ` ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`}`;
    return time && [clock(time.start), ...(time.end ? [clock(time.end)] : []), time.words];
  };
  for (const [text, ...expected] of [
    ["Can we meet on Thursday, 24 December at 15:00?", "2026-12-24 15:00", "24 December at 15:00"],
    ["Dinner December 24th, 7.30 pm at ours.", "2026-12-24 19:30", "December 24th, 7.30 pm"],
    ["The call is Jan 8, 3 to 4 pm CET.", "2027-1-8 15:00", "2027-1-8 16:00", "Jan 8, 3 to 4 pm CET"],
    ["Join us 09:00-10:30 on 2027-02-01.", "2027-2-1 9:00", "2027-2-1 10:30", "09:00-10:30 on 2027-02-01"],
    ["Are you free tomorrow at 10am?", "2026-12-17 10:00", "tomorrow at 10am"],
    ["Let's talk Friday 14:00", "2026-12-18 14:00", "Friday 14:00"],
    ["A reunião é dia 22 de dezembro, das 10h às 11h30.", "2026-12-22 10:00", "2026-12-22 11:30", "22 de dezembro, das 10h às 11h30"],
    ["Pode ser quinta às 15h?", "2026-12-17 15:00", "quinta às 15h"],
    ["Срещата е на 22 декември от 10 до 11 ч.", "2026-12-22 10:00", "2026-12-22 11:00", "22 декември от 10 до 11 ч."],
    ["The invoice is due 31/12/2026.", "2026-12-31", "31/12/2026"],
    ["On 20 December we travel. The party is on 28 December at 18:00.", "2026-12-28 18:00", "28 December at 18:00"],
    ["See 24 November, 10:00. It was fun.", "2027-11-24 10:00", "24 November, 10:00"],
  ]) assert.deepEqual(found(text), expected, text);
  for (const text of ["We set 10 goals and I am out 2 days.", "Meet on 03/04/2027 maybe", "Your code is 4821, valid for 24h", "It cost 12.50 on 1 June 2026.", "You may 100% ignore this", "Maybe Thursday?", "On 31 February 2027",
    "Thanks!\n\nOn Mon, 21 Dec 2026 at 10:00, Ana wrote:\n> Lunch 22 December at 12:00?", "Ok\n\nFrom: Ana\nSent: 22 December 2026 10:00\nTo: Bo"]) assert.equal(found(text), undefined, text);
  assert.deepEqual(found("See you there", "Review on 21 December, 11:00"), ["2026-12-21 11:00", "21 December, 11:00"]);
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
  it("recommends IMAP for mail, and Mac Calendar or iCloud for the calendar", async t => {
    for (const [name, mac, first, last] of [["email", true, "IMAP / SMTP", "Outlook"], ["calendar", true, "Mac Calendar", "Outlook"], ["calendar", false, "iCloud Calendar", "Outlook"]]) {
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
