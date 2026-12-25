// Start inside the real app: when it opens, what always shows, and how tiles change. Settings are saved by the real route.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { readStart, STARTER_LAYOUT, writeStart } from "../shared/start-layout.ts";
import { $, api, app, applyServerEvent, chat, db, main, named, now, open, openStart, press, until, view, waitingChats, window } from "./helpers/app-ui.mjs";

const withJobs = { startLayout: writeStart({ ...STARTER_LAYOUT, tiles: [...STARTER_LAYOUT.tiles, { name: "jobs", size: "wide" }] }) };
const tileText = name => $(`[data-tile="${name}"]`).textContent;
const starter = STARTER_LAYOUT.tiles.map(({ name, size }) => `${name} ${size}`);
const savedTiles = () => readStart(db.user().settings.startLayout ?? "")?.tiles.map(({ name, size }) => `${name} ${size}`);
const tiles = () => [...document.querySelectorAll(".start-tile")].map(({ dataset }) => `${dataset.tile} ${dataset.size}`);

describe("Start", () => {
  it("changes nothing while it is off", async t => {
    await open(t, { settings: { start: false } });
    await until(() => $("#main textarea"), "the new chat is open");
    assert.ok(!$(".start") && !$('a[href="/start"]') && !named("Unswitch, Start"));
    assert.ok(named("Open menu"), "the menu button has no count");
  });

  it("has no page while it is off", async t => {
    await open(t, { path: "/start", settings: { start: false } });
    await until(() => $("#main textarea"), "the new chat is open");
    assert.ok(!$(".start"));
  });

  it("opens first, and New chat still starts a chat", async t => {
    await openStart(t);
    assert.equal($("h1").textContent, "Start");
    await press("New chat", $("aside, nav") ?? document);
    await until(() => !$(".start"), "the new chat is open");
    assert.ok($("#main textarea"));
  });

  it("leaves a link to a new chat with a project alone", async t => {
    await open(t, { path: "/?project=p1" });
    await until(() => $("#main textarea"), "the new chat is open");
    assert.ok(!$(".start"));
  });

  it("shows what is waiting whatever the file says, and opens it where it was asked", async t => {
    for (const startLayout of [null, "```wall\n```", "not a Start file"]) await t.test(String(startLayout), async t => {
      await openStart(t, { settings: { startLayout } });
      const rows = [...document.querySelectorAll(".start-waiting a")].map(a => [a.getAttribute("href"), a.textContent]);
      assert.deepEqual(rows, [["/chat/c1", "Send the invoiceNeeds your OK"], ["/today", "Pick a venueToday"]]);
      assert.ok(named("Open menu, 2 waiting for you"));
    });
  });

  it("counts what it can't name yet, and names it when Today arrives", async t => {
    let arrive;
    await openStart(t, { today: () => new Promise(resolve => { arrive = resolve; }) });
    const last = () => [...document.querySelectorAll(".start-waiting a")].at(-1).textContent;
    assert.equal(last(), "1 decisionToday");
    await act(async () => arrive(view));
    await until(() => last() === "Pick a venueToday", "the decision has its name");
  });

  it("counts a chat with an open review once, and shows nothing when nothing waits", async t => {
    await openStart(t);
    const rows = () => [...document.querySelectorAll(".start-waiting a")].map(a => a.getAttribute("href"));
    await act(async () => app.setState({ pendingPermission: { chatId: "c1" } }));
    assert.deepEqual(rows(), ["/chat/c1", "/today"]);
    await act(async () => app.setState({ pendingPermission: { chatId: "c2" } }));
    assert.deepEqual(rows(), ["/chat/c1", "/chat/c2", "/today"], "a chat can wait before its own record says so");
    await act(async () => app.setState({ pendingPermission: null, chats: waitingChats.map(c => ({ ...c, waiting: null })), today: { ...view.summary, needsYou: 0 } }));
    assert.ok(!$(".start-waiting") && named("Open menu"));
  });

  it("lists every kind of decision, with the rest behind one button", async t => {
    const task = { prompt: "", model: null, projectId: null, schedule: { kind: "daily" }, enabled: true, createdAt: now, updatedAt: now, nextRunAt: null, lastRunAt: now, lastRunChatId: null, runCount: 1, lastRunStatus: "needs-approval" };
    await openStart(t, {
      chats: ["a", "b", "c"].map(id => ({ ...chat, id, title: id, waiting: "connection" })),
      schedules: [{ ...task, id: "s1", name: "Post the summary", stoppedFor: { title: "Post", fields: [] } }, { ...task, id: "s2", name: "Already answered", stoppedFor: { title: "Post", fields: [], savedConsent: true } }],
    });
    assert.equal(document.querySelectorAll(".start-waiting li").length, 3);
    await press("Show all 5");
    assert.match($(".start-waiting").textContent, /Post the summaryNeeds approvalPick a venueToday$/);
    assert.ok(!$(".start-waiting").textContent.includes("Already answered"));
  });

  it("fills live tiles from Today", async t => {
    await openStart(t, { settings: withJobs });
    await until(() => tileText("brief").includes("Two venues replied"), "the brief is shown");
    assert.match($('[data-tile="brief"]').textContent, /Garden room is free on Friday\..*Written by Unswitch/);
    assert.match(tileText("goals"), /Compare venues, 50%/);
    assert.match($('[data-tile="jobs"]').textContent, /Weekly update/);
  });

  it("updates the Jobs tile when only a job changed", async t => {
    let current = view;
    await openStart(t, { settings: withJobs, today: async () => current });
    await until(() => tileText("jobs").includes("Weekly update"), "the job is shown");
    const summary = { ...view.jobs.summary, revision: 2 };
    current = { ...view, jobs: { ...view.jobs, definitions: [{ jobId: "j", title: "Monthly update", origin: "chat" }], summary } };
    await act(async () => applyServerEvent({ type: "jobs", summary }, app.setState, app.getState));
    await until(() => tileText("jobs").includes("Monthly update"), "the new job is shown");
  });

  it("sends what is typed on Start as a new chat, and opens it", async t => {
    const send = t.mock.fn(async () => "c2");
    await openStart(t, { send, drafts: {}, messages: { c2: [] }, loaded: { c2: true }, openChat: async () => {} });
    const box = $(".start-foot textarea");
    assert.notEqual(document.activeElement, box, "opening the app does not raise a phone's keyboard");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(box, "Compare the two venues");
      box.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => box.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await until(() => send.mock.callCount() === 1 && !$(".start"), "the new chat is open");
    const [chatId, text, options] = send.mock.calls[0].arguments;
    assert.deepEqual([chatId, text, options.projectId], [null, "Compare the two venues", null]);
  });

  it("says when Today is off, and when it could not load", async t => {
    await t.test("off", async t => {
      await openStart(t, { settings: withJobs, today: { ...view, summary: { ...view.summary, enabled: false }, settings: { ...view.settings, enabled: false } } });
      await until(() => $('[data-tile="brief"]').textContent.includes("Turn on Today"), "the brief offers Today");
      assert.match($('[data-tile="jobs"]').textContent, /Weekly update/, "jobs run without Today");
    });
    await t.test("failed, then retried", async t => {
      let fail = true;
      await openStart(t, { today: async () => { if (fail) throw new Error("offline"); return view; } });
      await until(() => $('[data-tile="goals"]').textContent.includes("Couldn’t load"), "the tile says so");
      fail = false;
      await press("Try again");
      await until(() => tileText("goals").includes("Compare venues"), "the goals are shown");
    });
  });
});

describe("editing tiles", () => {
  const edit = async (t, options) => { await openStart(t, options); await press("Edit tiles"); };
  const options = async name => {
    await act(async () => { $(`#start-tile-${name}`).focus(); $(`#start-tile-${name}`).click(); });
    await until(() => $('[role="dialog"]'), "the options are open");
  };

  it("moves, resizes and removes a tile, saves each change and says what happened", async t => {
    await edit(t);
    assert.deepEqual(tiles(), starter);
    await options("projects");
    await press("Move earlier");
    await until(() => savedTiles()?.[6] === "projects small", "the move is saved");
    assert.match(document.body.textContent, /Projects is now tile 7 of 13/);
    assert.ok($('[role="dialog"]'), "the options stay open for the next step");
    await press("Medium");
    await until(() => savedTiles()?.[6] === "projects medium", "the size is saved");
    await press("Remove from Start");
    await until(() => savedTiles()?.length === 12, "the removal is saved");
    assert.deepEqual(tiles(), savedTiles());
    await until(() => document.activeElement?.id === "start-tile-schedules", "focus is on the next tile");
  });

  it("does nothing past either end", async t => {
    await edit(t);
    await options("brief");
    assert.equal(named("Move earlier").getAttribute("aria-disabled"), "true");
    await press("Move earlier");
    assert.deepEqual(tiles(), starter);
    assert.equal(db.user().settings.startLayout, undefined);
  });

  it("adds a tile, and resets to the original set", async t => {
    await edit(t, { settings: { startLayout: "```wall\nchat | small\n```" } });
    await press("Add a tile");
    await until(() => $('[role="dialog"]'), "the list is open");
    assert.ok(!named("New chat", $('[role="dialog"]')), "a tile already on Start is not offered");
    assert.ok(!named("Canvas", $('[role="dialog"]')), "nor one for something turned off");
    await press("Daily brief", $('[role="dialog"]'));
    await until(() => savedTiles()?.length === 2, "the tile is saved");
    await press("Tasks", $('[role="dialog"]'));
    await until(() => savedTiles()?.length === 3, "the second tile is saved");
    assert.deepEqual(savedTiles(), ["chat small", "brief large", "tile_tasks wide"], "each at the size it is made for");
    await press("Close", $('[role="dialog"]'));
    await until(() => !$('[role="dialog"]'), "the list is closed");
    await press("Reset Start");
    await press("Reset Start", $('[role="dialog"]'));
    await until(() => db.user().settings.startLayout === null, "the reset is saved");
    assert.deepEqual(tiles(), starter);
  });

  it("keeps the place of a tile for something turned off", async t => {
    await edit(t, { settings: { startLayout: "```wall\nchat | small\ncanvas | small\nfiles | small\n```" } });
    assert.deepEqual(tiles(), ["chat small", "files small"]);
    await options("files");
    await press("Move earlier");
    await until(() => savedTiles()?.[0] === "files small", "the move is saved");
    assert.deepEqual(savedTiles(), ["files small", "chat small", "canvas small"]);
    await act(async () => app.setState(s => ({ settings: { ...s.settings, canvas: true } })));
    assert.deepEqual(tiles(), ["files small", "chat small", "canvas small"]);
  });

  it("shows the original tiles for a damaged file and never saves over it without a reset", async t => {
    await openStart(t, { settings: { startLayout: "# Start\n\n```wall\nbrief | huge\n```\n" } });
    assert.match(main(), /Your tiles couldn’t be read/);
    assert.deepEqual(tiles(), starter);
    assert.ok(!named("Edit tiles"));
    await press("Reset Start");
    await press("Reset Start", $('[role="dialog"]'));
    await until(() => db.user().settings.startLayout === null, "the reset is saved");
    assert.ok(named("Edit tiles"));
  });

  it("offers a way back when the assistant arranged it", async t => {
    const before = writeStart(STARTER_LAYOUT), startLayout = writeStart({ tabs: ["start"], tiles: [{ name: "chat", size: "medium" }] });
    await openStart(t, { settings: { startLayout, startUndo: { layout: before } } });
    assert.ok(main().includes("Unswitch arranged this page"));
    await press("Undo");
    assert.equal(db.user().settings.startLayout, before);
    assert.equal(db.user().settings.startUndo, null);
    assert.ok(!main().includes("Unswitch arranged this page"));
  });

  it("puts a tile back when saving fails", async t => {
    await edit(t);
    t.mock.method(api, "patchSettings", async () => { throw new Error("offline"); });
    await options("projects");
    await press("Remove from Start");
    await until(() => app.getState().toasts.length, "the failure is shown");
    assert.deepEqual(tiles(), starter);
  });
});

describe("getting to Start", () => {
  it("is in search, which gives focus back when it closes", async t => {
    await openStart(t);
    const opener = named("Edit tiles");
    opener.focus();
    await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "k", metaKey: true, ctrlKey: true, bubbles: true })));
    await until(() => $('[role="dialog"] input'), "search is open");
    assert.ok([...document.querySelectorAll('[role="dialog"] [role="option"], [role="dialog"] button')].some(node => node.textContent.trim() === "Start"));
    await act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await until(() => !$('[role="dialog"]'), "search is closed");
    await until(() => document.activeElement === opener, "focus is back where it was");
  });
});
