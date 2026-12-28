// Start inside the real app: when it opens, what always shows, and how tiles change. Settings are saved by the real route.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { readStart, START_TILES, STARTER_LAYOUT, writeStart } from "../shared/start-layout.ts";
import { $, api, app, applyServerEvent, chat, db, main, named, now, open, openStart, press, until, view, waitingChats, window } from "./helpers/app-ui.mjs";

const withJobs = { startLayout: writeStart({ ...STARTER_LAYOUT, tiles: [...STARTER_LAYOUT.tiles, { name: "goals", size: "medium" }, { name: "jobs", size: "wide" }] }) };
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

  it("uses Flat on a device that can't draw another theme, on every page, and says so once", async t => {
    const said = () => app.getState().toasts.filter(({ text }) => text.includes("uses Flat")).length;
    await open(t, { path: "/settings", settings: { startTheme: "daylight" } });
    await until(() => said() === 1, "the message is shown");
    assert.ok($("[data-wall=flat]") && !$(".scene") && !$("[data-light]"));
    assert.equal(document.documentElement.dataset.ground, "deep", "Flat has its own background, not the wall of Daylight");
    await press("Unswitch, Start");
    await until(() => $(".start-tile.uc-tile-live"), "Start is open");
    assert.ok(!$("[data-stage]") && $("[data-wall=flat]") && $(".start-foot textarea"));
    assert.deepEqual(tiles(), starter);
    assert.equal(said(), 1);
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
    const rows = () => document.querySelectorAll(".start-waiting li").length;
    assert.equal(document.querySelectorAll(".start-waiting .uc-tile").length, 1, "one tile holds the whole list");
    assert.equal(rows(), 3);
    assert.equal(named("Show all 5").getAttribute("aria-expanded"), "false");
    await press("Show all 5");
    assert.match($(".start-waiting").textContent, /Post the summaryNeeds approvalPick a venueToday$/);
    assert.ok(!$(".start-waiting").textContent.includes("Already answered"));
    await press("Show less");
    assert.equal(rows(), 3);
  });

  it("says how many wait as soon as one is left out", async t => {
    const waiting = count => ["a", "b", "c", "d"].slice(0, count).map(id => ({ ...chat, id, title: id, waiting: "approval" }));
    await openStart(t, { chats: waiting(3), today: { ...view, summary: { ...view.summary, needsYou: 0 } } });
    await act(async () => app.setState({ today: { ...view.summary, needsYou: 0 } }));
    assert.ok(!$(".start-waiting button"), "three fit");
    await act(async () => app.setState({ chats: waiting(4) }));
    assert.equal(document.querySelectorAll(".start-waiting li").length, 3);
    assert.ok(named("Show all 4"));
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
      await openStart(t, { settings: withJobs, today: async () => { if (fail) throw new Error("offline"); return view; } });
      await until(() => $('[data-tile="goals"]').textContent.includes("Couldn’t load"), "the tile says so");
      fail = false;
      await press("Try again");
      await until(() => tileText("goals").includes("Compare venues"), "the goals are shown");
    });
  });
});

describe("the app's own tiles", () => {
  const at = 86_400_000, all = START_TILES.filter(name => name !== "canvas");
  const wall = (names, size) => ({ startLayout: writeStart({ ...STARTER_LAYOUT, tiles: names.map(name => ({ name, size })) }) });
  const files = ["Guest list.csv", "Plan.md"].map((title, index) => ({ id: `f${index}`, title, kind: "document", projectId: "p1", chatId: "c2", createdAt: now - at }));
  const filled = {
    artifacts: files, projects: [{ id: "p1", name: "Garden", description: "The spring plan", color: 1, createdAt: now, updatedAt: now }],
    memories: [{ id: "m1", text: "Maya can't eat nuts", createdAt: now, updatedAt: now }], memorySuggestions: [],
    connections: [{ app: "notion", name: "Notion", state: "ready", lastUsedAt: now }, { app: "slack", name: "Slack", state: "needs-attention", attention: "Sign in again" }],
    plugins: [{ id: "weather", name: "Weather", description: "The next days", state: "included", examples: ["Will it rain on Friday?"] }],
    schedules: [{ id: "s1", name: "Week in review", prompt: "", model: null, projectId: null, schedule: { kind: "daily" }, enabled: true, createdAt: now, updatedAt: now, nextRunAt: now + at, lastRunAt: null, lastRunChatId: null, runCount: 0, lastRunStatus: null }],
  };
  const front = name => $(`[data-tile="${name}"] .uc-face[data-now]`)?.textContent ?? "";

  for (const size of ["medium", "wide", "large"]) it(`say something real at ${size}`, async t => {
    await openStart(t, { settings: { ...wall(all, size), memoryEnabled: true }, ...filled });
    await until(() => front("brief").includes("Two venues replied"), "Today is here");
    const said = { brief: /Two venues replied/, today: /Pick a venue/, goals: /Compare venues/, jobs: /Weekly update/, schedules: /Week in review/, chat: /New chat.*Send the invoice|New chat.*Garden ideas/, projects: /Garden/, files: /Guest list/, memory: /Maya can't eat nuts/, connections: size === "medium" ? /^1to fixSlack/ : /^1to fix.*Slack.*Sign in again/, skills: /Will it rain on Friday\?You can ask|Weather/ };
    for (const [name, words] of Object.entries(said)) assert.match(front(name), words, name);
    for (const tile of document.querySelectorAll(".start-tile")) {
      const faces = [...tile.querySelectorAll(".uc-face")];
      assert.ok(faces.length > 0 && faces.length <= 2, `${tile.dataset.tile} has one back at most`);
      for (const face of faces) assert.ok(face.querySelector(".uc-called > i svg") && face.querySelector(".uc-called > span").textContent, `${tile.dataset.tile} shows what it is on each side`);
    }
  });

  it("count only what needs the person, and the same at every size", async t => {
    await openStart(t, { settings: { ...wall(all, "small"), memoryEnabled: true }, ...filled });
    const count = name => $(`[data-tile="${name}"] .uc-face:not([data-back]) :is(.uc-count, .uc-big)`)?.textContent;
    await until(() => count("today"), "Today is here");
    assert.deepEqual(["files", "projects", "schedules", "memory", "skills", "chat", "notes", "today", "connections"].map(count), [undefined, undefined, undefined, undefined, undefined, undefined, undefined, "1", "1"]);
    assert.ok(named("Open Connections, 1 connection to fix", $(".start")) ?? [...document.querySelectorAll(".start a")].find(node => /Connections.*fix/.test(node.getAttribute("aria-label") ?? "")), "the link says it in words");
  });

  it("ask to review what may be remembered", async t => {
    const memorySuggestions = ["Prefers mornings", "Orders clay each month"].map((text, index) => ({ id: `s${index}`, text }));
    for (const size of ["small", "medium", "wide", "large"]) await t.test(size, async t => {
      await openStart(t, { settings: { ...wall(["memory"], size), memoryEnabled: true }, ...filled, memorySuggestions });
      assert.equal($('[data-tile="memory"] .uc-face:not([data-back]) :is(.uc-count, .uc-big)')?.textContent, "2");
    });
  });

  it("say what to do while there is nothing yet", async t => {
    await openStart(t, { settings: { ...wall(all, "medium"), memoryEnabled: true }, chats: [], memories: [], memorySuggestions: [] });
    for (const name of ["files", "projects", "schedules", "memory", "skills", "connections"]) assert.ok(front(name).length > name.length + 12, `${name}: ${front(name)}`);
  });

  it("open what a row names, and the tile's own page anywhere else", async t => {
    await openStart(t, { settings: wall(["chat"], "wide"), openChat: async () => {}, messages: { c2: [] }, loaded: { c2: true } });
    const row = $('[data-tile="chat"] a.uc-row-link[href="/chat/c2"]');
    assert.equal(row.textContent || row.getAttribute("aria-label"), "Garden ideas");
    await act(async () => row.click());
    await until(() => !$(".start"), "the chat is open");
  });

  it("stay still once that is turned off", async t => {
    await openStart(t, { settings: wall(["chat"], "medium") });
    await act(async () => app.getState().patchSettings({ tilesTurn: false }));
    assert.equal(db.user().settings.tilesTurn, false);
    await act(async () => app.getState().patchSettings({ tilesTurn: true }));
    assert.equal(db.user().settings.tilesTurn, true);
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
    await options("notes");
    await press("Move earlier");
    await until(() => savedTiles()?.[5] === "notes medium", "the move is saved");
    assert.match(document.body.textContent, /Notes is now tile 6 of 8/);
    assert.ok($('[role="dialog"]'), "the options stay open for the next step");
    await press("Wide");
    await until(() => savedTiles()?.[5] === "notes wide", "the size is saved");
    await press("Remove from Start");
    await until(() => savedTiles()?.length === 7, "the removal is saved");
    assert.deepEqual(tiles(), savedTiles());
    await until(() => document.activeElement?.id === "start-tile-files", "focus is on the next tile");
  });

  it("offers the same without editing first, from a right click", async t => {
    await openStart(t);
    const tile = $('.start-tile[data-tile="notes"]');
    let event;
    await act(async () => { event = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }); tile.querySelector("a").dispatchEvent(event); });
    await until(() => $('[role="dialog"]'), "the options are open");
    assert.ok(event.defaultPrevented, "the browser's own menu stays closed");
    assert.ok(named("Edit tiles"), "nothing else is being edited");
    await press("Wide", $('[role="dialog"]'));
    await until(() => savedTiles()?.includes("notes wide"), "the size is saved");
    await press("Remove from Start", $('[role="dialog"]'));
    await until(() => savedTiles()?.length === 7, "the removal is saved");
    await until(() => !$('[role="dialog"]') && document.activeElement?.closest(".start-tile"), "the keyboard is on another tile");
  });

  it("lets one tile stay still or turn, whatever Settings says", async t => {
    const sides = name => $(`.start-tile[data-tile="${name}"] .uc-sides`).dataset.sides;
    const line = name => (db.user().settings.startLayout ?? "").split("\n").find(line => line.startsWith(`${name} |`));
    const rightClick = async name => {
      await act(async () => $(`.start-tile[data-tile="${name}"]`).dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      await until(() => $('[role="dialog"]'), "the options are open");
    };
    const checked = () => $('[role="radiogroup"][aria-label="Live or static"] [aria-checked="true"]').textContent;
    await openStart(t, { chats: waitingChats.map(chat => ({ ...chat, preview: "The clay is here." })), artifacts: ["Plan.md", "Guests.csv", "Map.pdf", "Menu.md", "Budget.csv", "Notes.md"].map((title, index) => ({ id: `f${index}`, title, kind: "document", projectId: null, chatId: "c2", createdAt: now })) });
    await until(() => sides("chat") === "2", "the chats have a back");
    const others = [...document.querySelectorAll(".start-tile .uc-sides[data-sides='2']")].length;
    await rightClick("chat");
    assert.equal(checked(), "Live");
    await press("Static", $('[role="dialog"]'));
    await until(() => line("chat") === "chat | medium | static", "the choice is saved");
    assert.equal(checked(), "Static");
    assert.match($('[role="dialog"]').textContent, /Always shows its front/);
    assert.equal(sides("chat"), "1", "it has nothing to turn to");
    assert.equal([...document.querySelectorAll(".start-tile .uc-sides[data-sides='2']")].length, others - 1, "the others still turn");
    // Another change to the tile keeps the choice.
    await press("Wide", $('[role="dialog"]'));
    await until(() => line("chat") === "chat | wide | static", "the size is saved with it");
    await press("Move earlier", $('[role="dialog"]'));
    await until(() => savedTiles()?.[2] === "chat wide", "the move is saved");
    assert.equal(line("chat"), "chat | wide | static");
    await press("Live", $('[role="dialog"]'));
    await until(() => line("chat") === "chat | wide", "it follows Settings again");
    assert.equal(sides("chat"), "2");
    // With Live tiles off, all stay still but the ones chosen to turn.
    await act(async () => app.getState().patchSettings({ tilesTurn: false }));
    assert.ok(!$(".start-tile .uc-sides[data-sides='2']"), "none of them turns");
    assert.equal(checked(), "Static");
    await press("Live", $('[role="dialog"]'));
    await until(() => line("chat") === "chat | wide | live", "the choice is saved");
    assert.deepEqual([...document.querySelectorAll(".start-tile .uc-sides[data-sides='2']")].map(node => node.closest(".start-tile").dataset.tile), ["chat"]);
  });

  it("offers the options for the first tile on an empty Start too", async t => {
    await openStart(t, { settings: { startLayout: "```wall\n```" } });
    assert.equal(tiles().length, 0);
    await act(async () => app.setState(s => ({ settings: { ...s.settings, startLayout: "```wall\nchat | small\n```" } })));
    await act(async () => $('.start-tile[data-tile="chat"]').dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    await until(() => $('[role="dialog"]'), "the options are open");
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
    assert.deepEqual(savedTiles(), ["chat small", "brief wide", "tile_tasks wide"], "each at the size it is made for");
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
    await options("notes");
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
