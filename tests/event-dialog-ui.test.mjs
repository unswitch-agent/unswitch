// An open event inside the real app: what else its account tells about it, and how it repeats. What the server reads is in
// event-details.test.ts, and what a rule does to a calendar in event-repeat.test.ts.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, db, named, open, press, until, window } from "./helpers/app-ui.mjs";
import { readEventChange } from "../shared/page-changes.ts";
import { WEEKDAYS, weekdayOf } from "../shared/repeat.ts";

let pageApi;
before(async () => { ({ pageApi } = await import("../src/features/pages/pageApi.ts")); });
beforeEach(() => window.localStorage.clear());

const all = (query, root = document) => [...root.querySelectorAll(query)], plain = value => JSON.parse(JSON.stringify(value));
const dialog = () => $('[role="dialog"]'), words = () => dialog().textContent;
const labelled = name => { const label = all("label", dialog()).find(node => node.textContent.trim() === name); return label && document.getElementById(label.htmlFor); };
const enter = (input, value) => act(async () => {
  Object.getOwnPropertyDescriptor(input.constructor.prototype, "value").set.call(input, value);
  input.dispatchEvent(new window.Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
});
const button = title => all("#main .uc-event").find(node => node.textContent.includes(title));
const choice = name => all("[role=radio]", dialog()).find(node => node.textContent === name);
const twice = node => act(async () => { for (const [name, detail] of [["click", 1], ["click", 2], ["dblclick", 2]]) node.dispatchEvent(new window.MouseEvent(name, { bubbles: true, detail })); });

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone, account = { app: "mac-calendar", accountId: "mac-calendar-1", connectedAt: 5 };
const two = value => String(value).padStart(2, "0"), dayOf = date => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
/** A day of this week that has one before and one after it. */
const today = new Date(), wednesday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (today.getDay() + 6) % 7 + 2, 10);
const later = days => { const date = new Date(wednesday); date.setDate(date.getDate() + days); return date; };
const day = (days = 0) => dayOf(later(days)), can = ["create", "edit", "delete", "repeat"];
const event = (title, more = {}) => ({ id: title, identity: title, title, start: wednesday.toISOString(), end: new Date(+wednesday + 3_600_000).toISOString(), ref: { key: title, version: "1", start: wednesday.toISOString() }, ...more });
const series = (title, more = {}) => event(title, { repeats: "series", ref: { key: title, version: "1", start: wednesday.toISOString(), series: "s" }, ...more });

/** Opens the Calendar page with this event, and the event itself. `rest`: what its account says about it. */
async function opened(t, shown, rest, more = {}) {
  const answer = { sources: [{ ...account, checkedAt: Date.now(), can, events: shown ? [shown] : [], ...more }] };
  t.mock.method(api, "macCalendarStatus", async () => ({ available: true }));
  t.mock.method(api, "refreshPage", async page => app.getState().pages[page]);
  const asked = t.mock.method(pageApi, "eventDetails", typeof rest === "function" ? rest : async () => rest ?? {});
  const change = t.mock.method(pageApi, "changeEvent", async () => ({ sources: [{ ...answer.sources[0], events: [] }] }));
  const connections = db.resetUser(db.LOCAL_USER).connections.map(conn => conn.app === "mac-calendar" ? { ...conn, state: "ready", accounts: [{ id: account.accountId, label: "Family", status: "active", connectedAt: 5 }] } : conn);
  await open(t, { path: "/calendar", connections, pages: { calendar: answer, inbox: { sources: [] } } });
  if (shown) { await until(() => button(shown.title), "it is shown"); await twice(button(shown.title)); } else { await until(() => named("New event"), "there is room for one"); await press("New event"); }
  await until(dialog, "its window is open");
  /** What the click says, which the vault has to accept. */
  const sent = () => { const [body] = plain(change.mock.calls.at(-1).arguments); assert.ok(readEventChange(body), "the vault can read it"); return body; };
  return { asked, change, sent };
}

describe("an open event", () => {
  const people = [{ name: "Ana Sousa", address: "ana@example.test", answer: "yes", organizer: true }, { address: "me@example.test", answer: "none", you: true }, { name: "Tom", answer: "maybe" }, { name: "Eva", answer: "no" }];

  it("shows its notes, who takes part and where to join", async t => {
    const { asked, change, sent } = await opened(t, event("Review", { guests: { count: 3 } }), { notes: "Bring the plan.", people, join: "https://meet.google.com/abc-defg-hij", url: "https://plans.example.test/q4" });
    await until(() => labelled("Notes"), "the rest has arrived");
    assert.deepEqual(plain(asked.mock.calls[0].arguments), [account, "Review"]);
    assert.equal(labelled("Notes").value, "Bring the plan.");
    const pieces = node => node.childNodes.length ? [...node.childNodes].flatMap(pieces) : node.textContent ? [node.textContent] : [];
    assert.deepEqual(all("section li", dialog()).map(row => pieces(row).filter(text => text !== " · ")),
      [["Ana Sousa", "Organizer", "ana@example.test", "Accepted"], ["me@example.test", "You", "No answer yet"], ["Tom", "Maybe"], ["Eva", "Declined"]]);
    const links = all("a", dialog()).map(link => [link.textContent, link.href, link.rel]);
    assert.deepEqual(links, [["Join the meeting", "https://meet.google.com/abc-defg-hij", "noopener noreferrer"], ["https://plans.example.test/q4", "https://plans.example.test/q4", "noopener noreferrer"]]);
    assert.ok(named("Save", dialog()).disabled, "nothing is different yet");
    await enter(labelled("Notes"), "Bring the plan and the budget.");
    await press("Save", dialog());
    await until(() => change.mock.callCount(), "it is saved");
    assert.deepEqual([sent().only, sent().event.notes], [["notes"], "Bring the plan and the budget."]);
  });

  it("keeps what was filled in while the rest was on its way, and never empties notes", async t => {
    let arrive;
    const { change, sent } = await opened(t, event("Review"), () => new Promise(resolve => { arrive = resolve; }));
    assert.match(words(), /Reading the rest/);
    assert.equal(labelled("Notes"), undefined, "nobody knows them yet");
    await enter(labelled("Starts"), `${day(1)}T11:00`);
    await act(async () => arrive({ notes: "Bring the plan." }));
    assert.deepEqual([labelled("Starts").value, labelled("Notes").value], [`${day(1)}T11:00`, "Bring the plan."]);
    await press("Save", dialog());
    await until(() => change.mock.callCount(), "it is saved");
    assert.deepEqual(sent().only, ["start", "end"]);
  });

  it("folds a long list, and leaves out what isn't there", async t => {
    const crowd = Array.from({ length: 40 }, (_, index) => ({ name: `Guest ${index + 1}`, answer: "yes" }));
    await opened(t, event("Fair"), { people: crowd, others: 12 });
    await until(() => named("Show all 40 people", dialog()), "the list is folded");
    assert.deepEqual([all("section li", dialog()).length, all("a", dialog()).length], [6, 0]);
    await press("Show all 40 people", dialog());
    assert.equal(all("section li", dialog()).length, 40);
    assert.match(words(), /And 12 more/);
  });

  it("shows the same for an event that can only be looked at", async t => {
    const { asked } = await opened(t, event("Offsite", { ref: undefined, fixed: "invited", kept: { key: "x", version: "1", start: "x" } }),
      { notes: "Pack for rain.", people, repeat: { every: "month", by: 1, nth: -1, on: ["FR"], since: day(), day: day() } });
    await until(() => words().includes("Pack for rain."), "the rest has arrived");
    assert.match(words(), /Every month on the last Friday/);
    assert.match(words(), /Ana Sousa · Organizer/);
    assert.ok(!named("Save", dialog()) && asked.mock.callCount() === 1);
  });

  it("says when the rest can't be read, and tries again", async t => {
    let turn = 0;
    await opened(t, event("Review"), async () => { if (!turn++) throw new Error("offline"); return { notes: "Bring the plan." }; });
    await until(() => named("Try again", dialog()), "it says so");
    assert.ok(labelled("Title"), "the event can still be changed");
    await press("Try again", dialog());
    await until(() => labelled("Notes")?.value === "Bring the plan.", "it is there now");
  });

  it("works as before with a Mac app that can't tell more", async t => {
    const { change, sent } = await opened(t, event("Review"), { outdated: true }, { can: ["create", "edit", "delete"] });
    await until(() => /Update Unswitch on your Mac/.test(words()), "it says what would help");
    assert.ok(!labelled("Notes") && !labelled("Repeats"));
    await enter(labelled("Title"), "Budget review");
    await press("Save", dialog());
    await until(() => change.mock.callCount(), "it is saved");
    assert.deepEqual(sent().only, ["title"]);
  });

  it("shows notes that are too long without letting them be cut", async t => {
    const { change, sent } = await opened(t, event("Review"), { notes: "x".repeat(10_000), cut: true });
    await until(() => labelled("Notes")?.readOnly, "they can only be read");
    assert.match(words(), /too long/);
    await enter(labelled("Title"), "Budget review");
    await press("Save", dialog());
    await until(() => change.mock.callCount(), "it is saved");
    assert.deepEqual([sent().only, sent().event.notes], [["title"], undefined]);
  });
});

describe("how an event repeats", () => {
  const weekly = { every: "week", by: 1, on: ["WE"], since: day(-28), day: day() };
  const options = name => all("option", labelled(name)).map(option => option.textContent);
  const save = async (change, name = "Save") => { const before = change.mock.callCount(); await press(name, dialog()); await until(() => change.mock.callCount() > before, "it is saved"); };

  it("is chosen for a new event", async t => {
    const { change, sent } = await opened(t);
    await enter(labelled("Title"), "Standup");
    await enter(labelled("Starts"), `${day()}T10:00`);
    assert.deepEqual(options("Repeats").slice(0, 4), ["Never", "Every day", "Every weekday", "Every week on Wednesday"]);
    assert.equal(labelled("Stops repeating"), undefined, "one question at a time");
    await enter(labelled("Repeats"), "week");
    await enter(labelled("Stops repeating"), "after");
    await enter(labelled("How many times"), "");
    assert.ok(named("Add event", dialog()).disabled && /from 2 to 999/.test(words()));
    await enter(labelled("How many times"), "6");
    // The rule goes along with the event.
    await enter(labelled("Starts"), `${day(1)}T10:00`);
    assert.equal(labelled("Repeats").selectedOptions[0].textContent, "Every week on Thursday");
    await save(change, "Add event");
    assert.deepEqual(sent().event.repeat, { every: "week", by: 1, on: ["TH"], times: 6, zone });
  });

  it("can be a rule of the person's own", async t => {
    const { change, sent } = await opened(t, event("Training"));
    await until(() => labelled("Repeats"), "there is a choice");
    await enter(labelled("Repeats"), "custom");
    await enter(labelled("Every"), "2");
    await press("Friday", dialog());
    // The event starts on a day that its rule has.
    await press("Wednesday", dialog());
    assert.equal(labelled("Starts").value, `${day(2)}T10:00`);
    assert.ok(named("Friday", dialog()).disabled, "one day has to stay");
    await enter(labelled("Stops repeating"), "on");
    await enter(labelled("Last day"), day(1));
    assert.ok(named("Save", dialog()).disabled && /or a later one/.test(words()));
    await enter(labelled("Last day"), day(30));
    await save(change);
    assert.deepEqual([sent().only, sent().which, sent().event.repeat], [["start", "end", "repeat"], undefined, { every: "week", by: 2, on: ["FR"], until: day(30), zone }]);
  });

  it("isn't saved with a number that makes no sense", async t => {
    await opened(t, event("Training"));
    await enter(labelled("Repeats"), "custom");
    for (const [value, wrong] of [["0", true], ["100", true], ["", true], ["3", false]]) {
      await enter(labelled("Every"), value);
      assert.equal(named("Save", dialog()).disabled, wrong, value);
    }
  });

  it("changes for all of a series, and only then", async t => {
    const { change, sent } = await opened(t, series("Standup"), { repeat: weekly });
    await until(() => /Every week on Wednesday/.test(words()), "it says how");
    assert.ok(!labelled("Repeats") && /Choose “All of them” to change/.test(words()));
    await act(async () => choice("All of them").click());
    assert.equal(labelled("Repeats").value, "week");
    assert.ok(named("Save", dialog()).disabled, "nothing is different yet");
    await enter(labelled("Repeats"), "weekday");
    assert.match(words(), /may become like the others again/);
    await act(async () => choice("Only this one").click());
    assert.ok(named("Save", dialog()).disabled, "one of them has no rule of its own");
    await act(async () => choice("All of them").click());
    await save(change);
    assert.deepEqual([sent().only, sent().which, sent().event.repeat], [["repeat"], "all", { every: "week", by: 1, on: ["MO", "TU", "WE", "TH", "FR"], zone, first: day(-28) }]);
  });

  it("moves all of a series to another day, with the first one", async t => {
    for (const [by, name, first] of [[1, "TH", day(-27)], [-1, "TU", day(-29)]]) await t.test(name, async t => {
      const { change, sent } = await opened(t, series("Standup"), { repeat: weekly });
      await until(() => /Every week on Wednesday/.test(words()), "it says how");
      await enter(labelled("Starts"), `${day(by)}T10:00`);
      assert.equal(choice("Only this one").getAttribute("aria-checked"), "true");
      await act(async () => choice("All of them").click());
      await save(change);
      assert.deepEqual([sent().only, sent().event.repeat], [["start", "end", "repeat"], { every: "week", by: 1, on: [name], zone, first }]);
    });
  });

  it("stops, after saying what goes", async t => {
    const { change, sent } = await opened(t, series("Standup"), { repeat: { ...weekly, times: 9 } });
    await until(() => /Every week on Wednesday, 9 times/.test(words()), "it says how");
    await act(async () => choice("All of them").click());
    await enter(labelled("How many times"), "4");
    assert.ok(named("Save", dialog()).disabled && /from 5 to 999/.test(words()), "this one is the fifth");
    await enter(labelled("Repeats"), "never");
    assert.match(words(), /Only this event stays/);
    await save(change);
    assert.deepEqual([sent().only, sent().event.repeat], [["repeat"], null]);
  });

  it("stays in words, and as it is, when the page can't set one like it", async t => {
    for (const [repeat, said] of [[{ every: "month", by: 2, nth: 1, on: ["WE"] }, /Every 2 months on the first Wednesday/], [{ every: "week", by: 1, on: ["WE"], more: true }, /Every week\. Only your calendar shows the rest/], [{ more: true }, /only your calendar can show/],
      // On the clock of the series it is another day.
      [{ ...weekly, day: day(1) }, /Every week on Wednesday/]]) await t.test(String(said), async t => {
      const { change, sent } = await opened(t, series("Standup"), { repeat: { since: day(-28), day: day(), ...repeat } });
      await until(() => said.test(words()), "it says how");
      await act(async () => choice("All of them").click());
      assert.ok(!labelled("Repeats") && /only be changed in your calendar app/.test(words()));
      await enter(labelled("Title"), "Daily");
      await save(change);
      assert.deepEqual([sent().only, sent().event.repeat], [["title"], undefined]);
    });
  });

  it("keeps a move for the one event when the rule only arrives after it", async t => {
    let arrive;
    const { change, sent } = await opened(t, series("Standup"), () => new Promise(resolve => { arrive = resolve; }));
    await act(async () => choice("All of them").click());
    await enter(labelled("Starts"), `${day(1)}T10:00`);
    assert.match(words(), /Only one of them can move/);
    await act(async () => arrive({ repeat: weekly }));
    assert.equal(choice("Only this one").getAttribute("aria-checked"), "true");
    await save(change);
    assert.deepEqual([sent().which, sent().only], ["one", ["start", "end"]]);
  });

  it("reads well for every rule a calendar can have", async t => {
    assert.equal(weekdayOf(day()), WEEKDAYS[2]);
    const year = new Date().getFullYear() + 2;
    for (const [repeat, said] of [[{ every: "day", by: 1 }, "Every day"], [{ every: "day", by: 3, until: `${year}-03-03` }, `Every 3 days until March 3, ${year}`], [{ every: "week", by: 1, on: ["MO", "TU", "WE", "TH", "FR"] }, "Every weekday"],
      [{ every: "week", by: 2, on: ["TU", "TH", "SU"], times: 12 }, "Every 2 weeks on Tuesday, Thursday, and Sunday, 12 times"], [{ every: "month", by: 1, day: "2026-12-31" }, "Every month on day 31"], [{ every: "year", by: 1, day: "2026-10-06" }, "Every year on October 6"]]) await t.test(said, async t => {
      await opened(t, event("Offsite", { ref: undefined, fixed: "calendar", kept: { id: "one" } }), { repeat });
      await until(() => all("bdi", dialog()).some(node => node.textContent === said), said);
    });
  });
});
