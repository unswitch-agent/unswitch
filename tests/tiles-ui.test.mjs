// Tile pages, and turning something from a chat into a tile, inside the real app.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { $, api, app, applyServerEvent, builtIn, chat, named, now, open, openStart, press, until, window } from "./helpers/app-ui.mjs";

const all = query => [...document.querySelectorAll(query)];
const id = "tile_00000000000000ab";
const tile = (content, more = {}) => ({ id, title: "Trip", content, createdAt: now, updatedAt: now, updatedBy: "assistant", revision: 2, ...more });
const tasks = { type: "tasks", items: [{ id: "a", title: "Call Maya", status: "todo" }, { id: "b", title: "Book the room", status: "doing" }] };
const type = async (box, value) => act(async () => {
  Object.getOwnPropertyDescriptor(box.constructor.prototype, "value").set.call(box, value);
  box.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const openTile = async (t, saved, options = {}) => {
  await open(t, { path: `/tile/${id}`, tiles: [...builtIn, saved], ...options });
  await until(() => $("h1")?.textContent === "Trip", "the tile is open");
};

describe("a tile's page", () => {
  it("shows tasks as a list, a board or days, and remembers which", async t => {
    window.localStorage.clear();
    await openTile(t, tile(tasks));
    await press("Board");
    assert.match($("#main").textContent, /To do ?1.*Doing ?1.*Done ?0/);
    assert.equal(window.localStorage.getItem(`unswitch-tile-view:${id}`), "board");
  });

  it("starts a phone with one list by date, and keeps its choice apart from a larger window's", async t => {
    window.localStorage.clear();
    window.localStorage.setItem(`unswitch-tile-view:${id}`, "board");
    const media = window.matchMedia;
    window.matchMedia = query => ({ matches: query === "(width < 48rem)", media: query, addEventListener() {}, removeEventListener() {} });
    const wide = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, "clientWidth");
    Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 358 });
    t.after(() => { window.matchMedia = media; if (wide) Object.defineProperty(window.HTMLElement.prototype, "clientWidth", wide); else delete window.HTMLElement.prototype.clientWidth; });
    await openTile(t, tile(tasks));
    await until(() => named("List")?.getAttribute("aria-pressed") === "true", "the list comes first");
    await press("Days");
    assert.deepEqual(["", ":phone"].map(end => window.localStorage.getItem(`unswitch-tile-view:${id}${end}`)), ["board", "days"]);
  });

  it("shows a tick at once, and takes it back when it can't be saved", async t => {
    window.localStorage.clear();
    let fail;
    t.mock.method(api, "updateTile", () => new Promise((_, reject) => { fail = reject; }));
    await openTile(t, tile(tasks));
    const box = () => all("#main button, #main input").find(node => (node.getAttribute("aria-label") ?? "").includes("Call Maya"));
    await act(async () => box().click());
    const status = () => app.getState().tiles.find(item => item.id === id).content.items[0].status;
    assert.notEqual(status(), "todo");
    assert.deepEqual(api.updateTile.mock.calls[0].arguments, [id, { item: { id: "a", status: status() } }]);
    await act(async () => fail(new Error("offline")));
    await until(() => status() === "todo", "the tick is taken back");
    assert.equal(app.getState().toasts.length, 1);
  });

  it("gives tasks of its own a day, one change after the other", async t => {
    window.localStorage.clear();
    let revision = 2, saved;
    const first = new Promise(resolve => { saved = resolve; });
    const update = t.mock.method(api, "updateTile", async (_, patch) => { assert.equal(patch.revision, revision); await first; return tile(patch.content, { revision: ++revision }); });
    await openTile(t, tile(tasks));
    const choose = async (name, label) => { await press(`Day for ${name}: No day`); await act(async () => all(".uc-usual").find(node => node.textContent.startsWith(label)).click()); };
    await choose("Call Maya", "Today");
    await choose("Book the room", "Tomorrow");
    assert.equal(update.mock.callCount(), 1, "the second waits for the first");
    assert.ok(named("Day for Book the room: Tomorrow"), "but shows at once");
    saved();
    await until(() => app.getState().tiles.find(item => item.id === id).revision === 4, "both are saved");
    assert.ok(named("Day for Book the room: Tomorrow"));
    assert.ok(named("Day for Call Maya: Today"));
    assert.deepEqual(app.getState().tiles.find(item => item.id === id).content.items.map(item => !!item.due), [true, true]);
  });

  it("adds a row, saying which version it was added to", async t => {
    const update = t.mock.method(api, "updateTile", async (_, patch) => tile(patch.content, { revision: 3 }));
    await openTile(t, tile(tasks));
    await type($('#main input[placeholder="Add a task"]'), "Pack");
    await press("Add");
    await until(() => $("#main").textContent.includes("Pack") && update.mock.callCount(), "the new task is shown and saved");
    const [, patch] = update.mock.calls[0].arguments;
    assert.equal(patch.revision, 2);
    assert.deepEqual(patch.content.items.map(item => item.title), ["Pack", "Call Maya", "Book the room"]);
  });

  it("brings itself up to date only when there are instructions, and says how that is going", async t => {
    await t.test("nothing to follow", async t => {
      await openTile(t, tile(tasks));
      assert.ok(!named("Update now"));
    });
    await t.test("following them", async t => {
      const saved = tile(tasks, { instructions: "Open tasks." });
      t.mock.method(api, "refreshTile", async () => ({ ...saved, updateChatId: "c2", revision: 3 }));
      await openTile(t, saved);
      await press("Update now");
      assert.deepEqual(api.refreshTile.mock.calls[0].arguments, [id]);
      const inChat = change => act(async () => app.setState(s => ({ chats: s.chats.map(item => item.id === "c2" ? { ...item, ...change } : item) })));
      await inChat({ running: true });
      assert.ok($('#main a[href="/chat/c2"]'), "it links to the conversation");
      assert.equal(named("Update now")?.disabled ?? true, true);
      await inChat({ running: false, waiting: "approval" });
      assert.match($('#main a[href="/chat/c2"]').textContent, /waiting|needs/i);
    });
  });

  it("changes when the assistant saves it, and says so when it is removed", async t => {
    await openTile(t, tile(tasks));
    await act(async () => applyServerEvent({ type: "tile", tile: tile({ type: "tasks", items: [{ id: "c", title: "Fly home", status: "todo" }] }, { revision: 3 }) }, app.setState, app.getState));
    assert.match($("#main").textContent, /Fly home/);
    await act(async () => applyServerEvent({ type: "tile.removed", id }, app.setState, app.getState));
    assert.doesNotMatch($("#main").textContent, /Fly home/);
  });

  const box = () => $('[role="dialog"]');
  const pick = (select, value) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set.call(select, value);
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  const labelled = words => { const label = [...box().querySelectorAll("label")].find(node => node.textContent === words); return label && document.getElementById(label.htmlFor); };
  const mocks = (t, saved) => {
    const done = [];
    t.mock.method(api, "updateTile", async (_, patch) => { done.push(patch); return tile(saved.content, { ...saved, ...patch }); });
    t.mock.method(api, "scheduleTile", async (_, refresh) => { done.push(refresh); return { schedule: null }; });
    t.mock.method(api, "refreshTile", async () => { done.push("again"); return saved; });
    return done;
  };

  it("lets any tile be kept up to date, and asks for a description only then", async t => {
    const saved = tile({ type: "chart", value: "81", label: "Score", points: [{ value: 80 }, { value: 81 }] });
    const done = mocks(t, saved);
    await openTile(t, saved);
    await press("Choose how it stays up to date");
    assert.deepEqual([labelled("Keep it up to date").disabled, labelled("Keep it up to date").value, labelled("Time")], [false, "manual", undefined]);
    assert.deepEqual([...labelled("Keep it up to date").options].map(option => option.value), ["manual", "hourly", "daily", "weekdays", "weekly"]);
    await pick(labelled("Keep it up to date"), "weekly");
    await type(labelled("Time"), "18:30");
    await pick(labelled("Day"), "5");
    await press("Save", box());
    assert.match(box().querySelector('[role="alert"]').textContent, /Say what it shows/);
    assert.equal(document.activeElement, labelled("What it shows"));
    assert.deepEqual(done, [], "nothing is half saved");
    await type(labelled("What it shows"), "My score each night.");
    await press("Save", box());
    await until(() => !box(), "the settings are saved");
    assert.deepEqual(done, [{ instructions: "My score each night." }, { every: "weekly", at: "18:30", on: 5 }]);
  });

  it("says how it is kept up to date, and keeps a schedule it can't show", async t => {
    const saved = tile(tasks, { instructions: "Open tasks." });
    const done = mocks(t, saved);
    const schedules = [{ id: "s1", name: "Trip", prompt: `Update ${id}.`, schedule: { kind: "weekly", time: "08:00", daysOfWeek: [1, 4] }, enabled: true, createdAt: now, updatedAt: now, nextRunAt: null, lastRunAt: null, lastRunStatus: "idle", lastRunChatId: null, runCount: 0, model: null, projectId: null }];
    await openTile(t, saved, { schedules });
    await press("Mon, Thu at 08:00");
    assert.equal(labelled("Keep it up to date").value, "custom");
    await type(labelled("Name"), "Lisbon");
    await press("Save", box());
    await until(() => !box(), "the settings are saved");
    assert.deepEqual(done, [{ title: "Lisbon" }], "only what was changed");
  });

  it("asks the person to check what the assistant wrote, and uses it once they save it", async t => {
    const saved = tile(tasks, { proposed: { instructions: "Open tasks from my notes.", private: true } });
    const done = mocks(t, saved);
    await openTile(t, saved);
    assert.ok(!named("Update now"), "nothing follows it yet");
    await press("Check it");
    assert.equal(labelled("What it shows").value, "Open tasks from my notes.");
    assert.match(box().textContent, /Check it before you save/);
    await press("Save", box());
    await until(() => !box(), "the settings are saved");
    assert.deepEqual(done, [{ instructions: "Open tasks from my notes." }]);
  });

  it("fills the tile again when the person picks another look, with the times that look allows", async t => {
    const saved = tile(tasks, { instructions: "Open tasks." });
    const done = mocks(t, saved);
    await openTile(t, saved);
    await press("Tile options");
    await pick(labelled("Keep it up to date"), "hourly");
    await pick(labelled("How it looks"), "today");
    assert.deepEqual([...labelled("Keep it up to date").options].map(option => option.value), ["manual", "daily", "weekdays"]);
    assert.equal(labelled("Keep it up to date").value, "daily");
    await press("Save", box());
    await until(() => !box(), "the settings are saved");
    assert.deepEqual(done, [{ look: "today" }, { every: "daily", at: "07:00" }, "again"]);
  });

  it("shows what the person asked for while there is nothing on it", async t => {
    await openTile(t, tile({ type: "list", items: [] }, { instructions: "Restaurants friends like", look: "list", updatedBy: "person" }));
    assert.match($("#main").textContent, /Nothing here yetRestaurants friends like/);
  });

  it("offers to collect tasks while there are none, and never shows made-up ones", async t => {
    const send = t.mock.fn(async () => "c2");
    await open(t, { path: "/tasks", send, messages: { c2: [] }, loaded: { c2: true }, openChat: async () => {} });
    await until(() => named("Find my open tasks"), "Tasks is open");
    assert.equal(all("#main .uc-task").length, 0);
    await press("Find my open tasks");
    const [chatId, text] = send.mock.calls[0].arguments;
    assert.equal(chatId, null);
    assert.match(text, /to-do note/, "they end up where the page looks");
  });

  it("sends along what is open, unless the person takes it out", async t => {
    const sent = [];
    const send = async (...args) => { sent.push(args); return null; };
    await openTile(t, tile({ type: "inbox", messages: [{ id: "1", from: "Maya", subject: "Runway", preview: "Before 11?", needsReply: true }, { id: "2", from: "Ana", subject: "Dinner" }] }), { send, drafts: {} });
    const chip = () => $(".composer-about");
    const ask = async words => { await type($(".composer textarea"), words); await act(async () => $(".composer textarea").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))); };
    assert.equal(named("Ask Unswitch about this"), undefined, "typing is enough");
    assert.equal(chip().textContent, "Trip, 2 messages");
    await act(async () => all("#main button").find(node => node.textContent.includes("Runway")).click());
    assert.equal(chip().textContent, "“Runway”");
    await ask("Say yes");
    assert.deepEqual([sent[0][1], JSON.parse(JSON.stringify(sent[0][2].about))], ["Say yes", { tile: id, label: "“Runway”", ids: ["1"] }], "the words stay as they were typed");
    await act(async () => chip().click());
    assert.equal(chip().getAttribute("aria-checked"), "false");
    await ask("What time is it?");
    assert.equal(sent[1][2].about, undefined);
    await act(async () => all("#main button").find(node => node.textContent.includes("Dinner")).click());
    assert.deepEqual([chip().textContent, chip().getAttribute("aria-checked")], ["“Dinner”", "true"], "the next one goes along again");
  });
});

describe("keeping something from a chat", () => {
  const model = { ref: { provider: "local", id: "demo" }, name: "Demo" };
  const message = (more) => ({ chatId: "c2", createdAt: now, status: "done", model, ...more });
  const messages = { c2: [
    message({ id: "m1", role: "user", text: "How did I sleep?", parts: [{ type: "text", id: "t0", text: "How did I sleep?" }] }),
    message({ id: "m2", role: "assistant", parts: [{ type: "text", id: "t1", text: "Seven hours a night." }, { type: "artifact", id: "p1", artifactId: "a1", kind: "document", title: "Sleep.md", subtitle: "Document" }] }),
  ] };
  const artifact = { id: "a1", chatId: "c2", projectId: null, kind: "document", title: "Sleep.md", createdAt: now, markdown: "# Sleep\n\nSeven hours a night." };
  const openChat = async (t, options) => {
    await open(t, { path: "/chat/c2", chats: [{ ...chat, id: "c2", title: "Sleep" }], messages, loaded: { c2: true }, openChat: async () => {}, artifacts: [artifact], ...options });
    await until(() => named("Keep on Start") || $('#main a[href^="/tile/"]') || $("#main").textContent.includes("Seven hours"), "the chat is open");
  };
  const keepButtons = () => all("#main button").filter(node => (node.getAttribute("aria-label") ?? node.textContent).trim() === "Keep on Start");
  const dialog = () => $('[role="dialog"]');

  it("shows every size first, and saves the file it came from", async t => {
    const create = t.mock.method(api, "createTile", async input => tile({ type: "note", text: "Seven hours a night." }, { title: input.title, artifactId: "a1" }));
    const schedule = t.mock.method(api, "scheduleTile", async () => ({ schedule: null }));
    await openChat(t);
    assert.equal(keepButtons().length, 2, "one for the file and one for the answer");
    await act(async () => keepButtons()[0].click());
    await until(dialog, "the dialog is open");
    assert.equal(dialog().querySelector("input").value, "Sleep");
    assert.deepEqual([...dialog().querySelectorAll(".uc-tile")].map(node => node.dataset.size), ["small", "medium", "wide", "large"]);
    await press("Keep on Start", dialog());
    await until(() => !dialog(), "the dialog is closed");
    assert.deepEqual(create.mock.calls[0].arguments, [{ title: "Sleep", size: "medium", source: { artifactId: "a1" } }]);
    assert.equal(schedule.mock.callCount(), 0, "as it is now means nothing repeats");
    await until(() => $(`#main a[href="/tile/${id}"]`), "the button now opens the tile");
  });

  it("keeps it up to date with the words the person used", async t => {
    const create = t.mock.method(api, "createTile", async input => tile({ type: "note", text: "x" }, { title: input.title }));
    const schedule = t.mock.method(api, "scheduleTile", async () => ({ schedule: null }));
    await openChat(t);
    await act(async () => keepButtons()[1].click());
    await until(dialog, "the dialog is open");
    await act(async () => [...dialog().querySelectorAll('input[type="radio"], [role="radio"]')].at(1).click());
    const words = dialog().querySelector("textarea");
    assert.equal(words.value, "How did I sleep?");
    await type(words, "Last night's sleep.");
    await press("Keep on Start", dialog());
    await until(() => schedule.mock.callCount() === 1, "the schedule is saved");
    const [input] = create.mock.calls[0].arguments;
    assert.deepEqual([input.instructions, input.source], ["Last night's sleep.", { chatId: "c2", messageId: "m2" }]);
    assert.deepEqual(schedule.mock.calls[0].arguments, [id, { every: "daily", at: "07:00" }]);
  });

  it("is not offered while Start is off, for a file that is gone, or on an approval", async t => {
    await t.test("Start is off", async t => { await openChat(t, { settings: { start: false } }); assert.equal(keepButtons().length, 0); });
    await t.test("the file is gone", async t => { await openChat(t, { artifacts: [] }); assert.equal(keepButtons().length, 1); });
    await t.test("an approval", async t => {
      const approval = { type: "approval", id: "ap", app: "gmail", kind: "send", title: "Send an email", fields: [], body: "Hello", status: "pending", canAlways: false, oneTimeReason: "ungrantable-action" };
      await openChat(t, { messages: { c2: [messages.c2[0], message({ id: "m3", role: "assistant", status: "streaming", parts: [{ type: "text", id: "t9", text: "Seven hours, to send." }, approval] })] } });
      assert.equal(keepButtons().length, 0);
    });
  });

  it("links to the tile the assistant made", async t => {
    const made = { type: "activity", id: "ac", tool: "tile_save", label: "Save a tile", status: "done", tileId: id, startedAt: now, completedAt: now };
    await openChat(t, { tiles: [...builtIn, tile(tasks)], messages: { c2: [messages.c2[0], message({ id: "m4", role: "assistant", parts: [made, { type: "text", id: "t2", text: "Seven hours. It is on Start." }] })] } });
    assert.ok($(`#main a[href="/tile/${id}"]`));
  });
});

describe("making a new tile", () => {
  it("makes it at once with the person's words, look and times, and opens the chat that fills it", async t => {
    const made = tile({ type: "list", items: [] }, { title: "Steps this week", instructions: "Steps this week", look: "chart", updateChatId: "c2" });
    const create = t.mock.method(api, "createTile", async () => made);
    await openStart(t, { chats: [{ ...chat, id: "c2", title: "Steps this week" }], messages: { c2: [] }, loaded: { c2: true }, openChat: async () => {} });
    await press("Edit tiles");
    await press("Add a tile");
    await until(() => $('[role="dialog"] textarea'), "the dialog is open");
    const dialog = $('[role="dialog"]'), often = () => dialog.querySelector("select");
    assert.equal(named("Make this tile", dialog).disabled, true);
    await type(dialog.querySelector("textarea"), "Steps this week");
    const kind = name => act(async () => [...dialog.querySelectorAll(".tile-types button")].find(node => node.textContent.trim().endsWith(name)).click());
    await kind("Note");
    assert.equal(often().value, "manual", "each kind starts with what suits it");
    await kind("Chart");
    assert.equal(often().value, "daily");
    await type(dialog.querySelector('input[type="time"]'), "21:00");
    await press("Make this tile", dialog);
    await until(() => !$('[role="dialog"]') && !$(".start") && $("#main").textContent.includes("Steps this week"), "the chat is open");
    assert.deepEqual(create.mock.calls[0].arguments, [{ ask: "Steps this week", look: "chart", refresh: { every: "daily", at: "21:00" } }]);
  });
});
