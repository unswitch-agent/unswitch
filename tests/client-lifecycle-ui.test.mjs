import assert from "node:assert/strict";
import { beforeEach, after, it } from "node:test";
import { JSDOM } from "jsdom";
import { MAX_CONNECTOR_FILE_BYTES } from "../shared/connector-files.ts";

const { window } = new JSDOM("", { url: "http://localhost/" });
for (const key of ["window", "document", "localStorage", "AbortController"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
const { useApp, createFreshSensitiveState, attempt, showChat } = await import("../src/lib/store.ts");
const { api, ApiError } = await import("../src/lib/api.ts");
const { toAttachment } = await import("../src/lib/attachments.ts");
const { applyServerEvent, connectEvents, disconnectEvents, receiveServerEvent } = await import("../src/lib/events.ts");
const { readDrafts } = await import("../src/lib/storage.ts");
const { getState: app, setState: set } = useApp;
const chat = { id: "chat_fixture", projectId: null, running: false };
const project = { id: "prj_fixture", name: "Example" };
const boot = (installId = "test_install") => ({ ...createFreshSensitiveState(), installId, chats: [chat], projects: [project] });
const emit = event => applyServerEvent(event, set, app);

beforeEach(() => {
  app().clearSensitiveState();
  app().applyBootstrap(boot());
});
after(() => {
  app().clearSensitiveState();
  window.close();
});

it("removal in another tab invalidates delayed chat loads, private draft restores and project drafts", async t => {
  const request = Promise.withResolvers();
  t.mock.method(api, "getChat", () => request.promise);
  app().setDraft("new", "keep this");
  app().setDraft("new:prj_fixture", "project text");
  app().setDraft(chat.id, "typed text");
  const pending = app().loadChat(chat.id);
  assert.equal(readDrafts()[chat.id], "typed text");
  emit({ type: "chat.removed", chatId: chat.id });
  emit({ type: "projects", projects: [] });
  request.resolve({ chat, messages: [{ id: "test_message", text: "old" }] });
  assert.equal(await pending, false);
  assert.deepEqual(app().chats, []);
  assert.deepEqual(app().loaded, {});
  assert.deepEqual(app().messages, {});
  assert.deepEqual(readDrafts(), { new: "keep this" });
  assert.deepEqual(app().drafts, readDrafts());

  app().applyBootstrap(boot());
  app().setDraft(chat.id, "private text", true);
  const restore = app().takeDraft(chat.id);
  app().removeChat(chat.id);
  restore();
  assert.equal(app().drafts[chat.id], undefined);
  assert.equal(readDrafts()[chat.id], undefined);
});

it("reconnect reconciles removed chats and their cached state even if the event was lost", () => {
  app().setDraft(chat.id, "unsent");
  set({ loaded: { [chat.id]: true }, messages: { [chat.id]: [{ text: "old" }] }, voiceFor: chat.id });
  app().applyBootstrap({ ...boot(), chats: [] });
  assert.deepEqual(app().loaded, {});
  assert.deepEqual(app().messages, {});
  assert.equal(app().voiceFor, null);
  assert.deepEqual(readDrafts(), {});
});

it("a reconnect keeps unsent text for tiles and docks that still exist", () => {
  const tile = id => ({ id, title: "Example", content: { type: "text", text: "Example" } });
  const kept = ["new", "new:prj_fixture", chat.id, "tile_inbox", "tile_00000000000000aa", "dock:dock_fixture"];
  const tiles = [tile("tile_inbox"), tile("tile_00000000000000aa")];
  const model = { provider: "provider_fixture", id: "model_fixture" };
  for (const key of [...kept, "tile_00000000000000bb", "new:prj_removed"]) app().setDraft(key, "typed on " + key);
  app().setPendingModel("tile_inbox", model);
  app().applyBootstrap({ ...boot(), tiles });
  const expected = Object.fromEntries(kept.map(key => [key, "typed on " + key]));
  assert.deepEqual(app().drafts, expected);
  assert.deepEqual(readDrafts(), expected);
  assert.deepEqual(app().pendingModels.tile_inbox, model);

  emit({ type: "dock.changed", dockId: "dock_fixture", revision: 2, layoutRevision: 1 });
  assert.equal(app().drafts["dock:dock_fixture"], "typed on dock:dock_fixture");
  emit({ type: "dock.changed", dockId: "dock_fixture", revision: 0, layoutRevision: 0 });
  assert.equal(app().drafts["dock:dock_fixture"], undefined, "a deleted dock takes its unsent text along");
  assert.equal(readDrafts()["dock:dock_fixture"], undefined);
  assert.equal(app().dockRevisions.dock_fixture, 0);
});

it("lock and installation reset invalidate response and rollback of profile changes", async t => {
  for (const lock of [true, false]) {
    app().applyBootstrap(boot());
    const settings = Promise.withResolvers(), personality = Promise.withResolvers();
    const edit = t.mock.method(api, "patchSettings", () => settings.promise);
    const change = t.mock.method(api, "putPersonality", () => personality.promise);
    set({ personality: { ...app().personality, instructions: "old" } });
    const saving = app().patchSettings({ profileName: "previous" });
    const pendingResult = attempt(() => settings.promise);
    const pendingError = attempt(() => personality.promise);
    const savingPersonality = app().savePersonality({ ...app().personality, instructions: "pending" });
    if (lock) app().clearSensitiveState();
    else app().applyBootstrap(boot("replacement_install"));
    settings.resolve({ ...app().settings, profileName: "previous" });
    personality.reject(new Error("old failure"));
    await Promise.all([saving, savingPersonality]);
    assert.equal(await pendingResult, undefined);
    assert.equal(await pendingError, undefined);
    assert.equal(app().settings.profileName, "");
    assert.equal(app().personality.instructions, "");
    assert.deepEqual(app().toasts, []);
    assert.equal(app().status, lock ? "locked" : "ready");
    edit.mock.restore();
    change.mock.restore();
  }
});

it("a late initial bootstrap cannot re-open a locked store", async t => {
  const start = Promise.withResolvers(), wait = Promise.withResolvers();
  t.mock.method(api, "bootstrap", () => { start.resolve(); return wait.promise; });
  const initializing = app().init();
  await start.promise;
  app().clearSensitiveState();
  wait.resolve(boot());
  await initializing;
  assert.equal(app().status, "locked");
  assert.deepEqual(app().chats, []);
});

it("resyncs on first stream open and ignores stale streams", async t => {
  t.mock.method(api, "eventsTicket", async () => ({ ticket: "ticket_fixture" }));
  let source;
  globalThis.EventSource = class {
    constructor() { source = this; }
    close() {}
  };
  let syncs = 0;
  connectEvents({ set, get: app, onResync: async () => { syncs++; }, onLocked: () => assert.fail() });
  await Promise.resolve();
  source.onopen();
  assert.equal(syncs, 1);
  disconnectEvents();
  source.onopen();
  assert.equal(syncs, 1);
});

it("groups streamed pieces, applies them before any other event and drops them on lock", async t => {
  t.mock.method(api, "eventsTicket", async () => ({ ticket: "ticket_fixture" }));
  let source;
  globalThis.EventSource = class {
    constructor() { source = this; }
    close() {}
  };
  connectEvents({ set, get: app, onResync: async () => {}, onLocked: () => assert.fail() });
  await Promise.resolve();
  const message = { id: "msg_fixture", chatId: chat.id, role: "assistant", createdAt: 1, status: "streaming", parts: [{ type: "text", id: "part_a", text: "" }, { type: "text", id: "part_b", text: "" }] };
  set({ messages: { [chat.id]: [message] } });
  const receive = event => source.onmessage({ data: JSON.stringify(event) });
  const lengths = {};
  const piece = (partId, delta) => {
    const at = lengths[partId] ?? 0;
    lengths[partId] = at + delta.length;
    receive({ type: "part.delta", chatId: chat.id, messageId: message.id, partId, at, delta });
  };
  const texts = () => app().messages[chat.id][0].parts.map(part => part.text);
  let changes = 0;
  t.after(useApp.subscribe(() => { changes++; }));

  for (const word of ["One ", "two ", "three"]) piece("part_a", word);
  piece("part_b", "Four");
  assert.deepEqual(texts(), ["", ""]);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(texts(), ["One two three", "Four"]);
  assert.equal(changes, 2, "one change for each block");

  piece("part_b", " five");
  receive({ type: "chat.upsert", chat: { ...chat, running: true } });
  assert.deepEqual(texts(), ["One two three", "Four five"], "a later event never overtakes the text");

  piece("part_b", " six");
  app().clearSensitiveState();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(app().messages, {});
});

const waitUntil = async ready => { for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5)); };
const receive = event => receiveServerEvent(event, set, app);
const reply = (id, text, more = {}) => ({ id: "msg_" + id, chatId: id, role: "assistant", createdAt: 1, status: "streaming", parts: [{ type: "text", id: "part_" + id, text }], ...more });
const piece = (id, at, delta) => receive({ type: "part.delta", chatId: id, messageId: "msg_" + id, partId: "part_" + id, at, delta });
const shownText = id => app().messages[id][0].parts[0].text;

it("opening a chat keeps text that arrives while it is being read, there and in other chats", async t => {
  t.after(disconnectEvents);
  const other = { ...chat, id: "chat_other" };
  const answer = Promise.withResolvers();
  t.mock.method(api, "getChat", () => answer.promise);
  set({ chats: [chat, other], messages: { [chat.id]: [reply(chat.id, "One ")], [other.id]: [reply(other.id, "Uno ")] } });

  const opening = app().loadChat(chat.id);
  piece(chat.id, 4, "two ");
  piece(other.id, 4, "dos ");
  answer.resolve({ chat, messages: [reply(chat.id, "One ")] });
  assert.equal(await opening, true);
  piece(chat.id, 8, "three");
  piece(other.id, 8, "tres");
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(shownText(chat.id), "One two three");
  assert.equal(shownText(other.id), "Uno dos tres");
});

it("a chat read while it changes shows the answer and what came after it, each piece once", async t => {
  t.after(disconnectEvents);
  const card = status => ({ type: "approval", id: "card_fixture", app: "browser", status });
  const old = reply("old", "Failed", { chatId: chat.id, status: "error" });
  const messages = (text, status) => [reply(chat.id, text, { parts: [{ type: "text", id: "part_" + chat.id, text }, card(status)] })];
  const answer = Promise.withResolvers();
  t.mock.method(api, "getChat", () => answer.promise);
  // The window was away: it misses "two ", still has a message that was removed, and shows the card undecided.
  set({ loaded: { [chat.id]: true }, messages: { [chat.id]: [...messages("One ", "pending"), old] } });
  const reading = app().loadChat(chat.id, new AbortController().signal);
  piece(chat.id, 8, "three ");
  piece(chat.id, 14, "four");
  receive({ type: "message.upsert", chatId: chat.id, message: reply("next", "", { chatId: chat.id }) });
  receive({ type: "chat.upsert", chat: { ...chat, running: true } });
  // The server answered after the first of those pieces.
  answer.resolve({ chat, messages: messages("One two three ", "approved") });
  assert.equal(await reading, true);
  assert.equal(shownText(chat.id), "One two three four");
  assert.equal(app().messages[chat.id][0].parts[1].status, "approved");
  assert.deepEqual(app().messages[chat.id].map(m => m.id), ["msg_" + chat.id, "msg_next"]);
  assert.equal(app().chats[0].running, true, "the chat started after the answer was made");
});

it("a reply that is replaced while its chat is read stays gone, and text before the first answer is kept", async t => {
  t.after(disconnectEvents);
  const answer = Promise.withResolvers();
  t.mock.method(api, "getChat", () => answer.promise);
  const opening = app().loadChat(chat.id);
  receive({ type: "message.removed", chatId: chat.id, messageId: "msg_old" });
  receive({ type: "message.upsert", chatId: chat.id, message: reply(chat.id, "") });
  piece(chat.id, 0, "Hello");
  answer.resolve({ chat, messages: [reply("old", "Failed", { chatId: chat.id })] });
  await opening;
  assert.deepEqual(app().messages[chat.id].map(m => m.id), ["msg_" + chat.id]);
  assert.equal(shownText(chat.id), "Hello");

  const later = Promise.withResolvers();
  const other = "chat_cold";
  api.getChat.mock.mockImplementation(() => later.promise);
  const cold = app().loadChat(other);
  piece(other, 6, "world");
  later.resolve({ chat: { ...chat, id: other }, messages: [reply(other, "Hello ")] });
  await cold;
  assert.equal(shownText(other), "Hello world");
});

/** Opens the event stream on a store that starts with `boot()`, and gives its source. */
async function connected(t, bootstrap) {
  t.mock.method(api, "eventsTicket", async () => ({ ticket: "ticket_fixture" }));
  let source;
  globalThis.EventSource = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { source = this; }
    close() { this.readyState = 2; }
  };
  const read = t.mock.method(api, "bootstrap", async () => boot());
  const random = t.mock.method(crypto, "getRandomValues", () => { throw new Error("No browser data in this test."); });
  await app().init();
  random.mock.restore();
  t.after(disconnectEvents);
  await waitUntil(() => source);
  read.mock.mockImplementation(bootstrap);
  return { source, read };
}

it("a change during a reconnect does not keep the rest of an old list", async t => {
  const answer = Promise.withResolvers();
  const { source } = await connected(t, () => answer.promise);
  const [gone, renamed, fresh, made] = ["chat_gone", "chat_renamed", "chat_new", "chat_made"].map(id => ({ ...chat, id, title: "Before" }));
  const artifact = id => ({ id, chatId: chat.id, name: id + ".txt" });
  set({ chats: [chat, gone, renamed], artifacts: [artifact("art_gone")] });
  app().setDraft(made.id, "typed at once");
  for (const id of ["dock_kept", "dock_gone"]) app().setDraft("dock:" + id, "typed there");
  t.mock.method(api, "listDocks", async () => ({ docks: [{ id: "dock_kept" }] }));
  source.onopen();
  const send = event => source.onmessage({ data: JSON.stringify(event) });
  send({ type: "chat.upsert", chat: { ...renamed, title: "After" } });
  send({ type: "chat.upsert", chat: fresh });
  send({ type: "chat.removed", chatId: chat.id });
  send({ type: "artifact", artifact: artifact("art_new") });
  app().setDraft(fresh.id, "typed text");
  // Made in this window. Its event is still on the way.
  set(s => ({ chats: [made, ...s.chats] }));
  set({ setup: { ...app().setup, done: true } });
  const page = revision => ({ sources: [], revision });
  set({ pages: { calendar: page(3), inbox: page(1) } });
  answer.resolve({ ...boot(), chats: [chat, renamed], artifacts: [artifact("art_kept")], pages: { calendar: page(2), inbox: page(2) } });
  await waitUntil(() => !app().chats.some(c => c.id === gone.id));
  assert.deepEqual(app().chats.map(c => [c.id, c.title]), [[made.id, "Before"], [fresh.id, "Before"], [renamed.id, "After"]]);
  assert.deepEqual(app().artifacts.map(a => a.id), ["art_new", "art_kept"]);
  assert.equal(app().drafts[fresh.id], "typed text");
  assert.equal(app().drafts[made.id], "typed at once");
  await waitUntil(() => !app().drafts["dock:dock_gone"]);
  assert.equal(app().drafts["dock:dock_gone"], undefined, "a dock deleted meanwhile takes its unsent text along");
  assert.equal(app().drafts["dock:dock_kept"], "typed there");
  assert.deepEqual([app().pages.calendar.revision, app().pages.inbox.revision], [3, 2], "the newer one of each page");
  assert.equal(app().setup.done, true, "no event tells about the setup, so a change made here stays");
});

it("a failed read after reconnecting is tried again until it works, but not after a lock", async t => {
  const { source, read } = await connected(t, async () => { throw new TypeError("Failed to fetch"); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(window, "setTimeout", (...args) => setTimeout(...args));
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  const before = read.mock.callCount();
  const reads = () => read.mock.callCount() - before;
  source.onopen();
  await tick(0);
  assert.equal(app().status, "offline");
  assert.equal(reads(), 1);
  await tick(1000);
  assert.equal(reads(), 2);
  await tick(1000);
  assert.equal(reads(), 2, "the wait grows");
  read.mock.mockImplementation(async () => ({ ...boot(), chats: [] }));
  await tick(1000);
  assert.equal(app().status, "ready");
  assert.deepEqual(app().chats, []);
  await tick(60_000);
  assert.equal(reads(), 3);

  read.mock.mockImplementation(async () => { throw new TypeError("Failed to fetch"); });
  source.onopen();
  await tick(0);
  app().clearSensitiveState();
  await tick(60_000);
  assert.equal(reads(), 4);
  assert.equal(app().status, "locked");
});

it("a reconnect reads the chat on screen again in place and leaves the others for later", async t => {
  t.mock.method(api, "eventsTicket", async () => ({ ticket: "ticket_fixture" }));
  let source;
  globalThis.EventSource = class {
    constructor() { source = this; }
    close() {}
  };
  const other = { ...chat, id: "chat_hidden" };
  t.mock.method(api, "bootstrap", async () => ({ ...boot(), chats: [chat, other] }));
  const read = t.mock.method(api, "getChat", async id => ({ chat: { ...chat, id }, messages: [{ id: "msg_" + id, text: "new" }] }));
  // Without a paired session there is no encrypted browser data, and the app opens without it.
  const random = t.mock.method(crypto, "getRandomValues", () => { throw new Error("No browser data in this test."); });
  await app().init();
  random.mock.restore();
  const leave = showChat(chat.id);
  t.after(leave);
  set({ loaded: { [chat.id]: true, [other.id]: true }, messages: { [chat.id]: [{ id: "msg_old", text: "old" }], [other.id]: [{ id: "msg_old", text: "old" }] } });
  let blank = false;
  t.after(useApp.subscribe(state => { blank ||= !state.loaded[chat.id]; }));
  const until = async ready => { for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 1)); };
  await until(() => source);
  source.onopen();
  await until(() => app().messages[chat.id][0].text === "new");
  assert.equal(app().messages[chat.id][0].text, "new");
  assert.equal(blank, false, "the chat never goes back to its loading state, which would move the reader");
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), [chat.id]);
  assert.equal(app().loaded[other.id], undefined);
  assert.equal(await app().loadChat(other.id), true);
  assert.equal(app().messages[other.id][0].text, "new");
});

it("a chat on screen that could not be read again after a reconnect is read until that works", async t => {
  const { source, read } = await connected(t, async () => ({ ...boot(), chats: [chat, other] }));
  const other = { ...chat, id: "chat_fine" };
  const calls = [];
  let down = true;
  t.mock.method(api, "getChat", async id => {
    calls.push(id);
    if (down && id === chat.id) throw new TypeError("Failed to fetch");
    return { chat: { ...chat, id }, messages: [reply(id, "new")] };
  });
  for (const id of [chat.id, other.id]) t.after(showChat(id));
  set({ chats: [chat, other], toasts: [], loaded: { [chat.id]: true, [other.id]: true }, messages: { [chat.id]: [reply(chat.id, "old")], [other.id]: [reply(other.id, "old")] } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(window, "setTimeout", (...args) => setTimeout(...args));
  const tick = async ms => { t.mock.timers.tick(ms); for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  const before = read.mock.callCount();
  source.onopen();
  await tick(0);
  assert.deepEqual([shownText(chat.id), shownText(other.id), app().loaded[chat.id]], ["old", "new", true], "what was there stays in view");
  assert.equal(app().toasts.length, 1);
  await tick(1000);
  await tick(2000);
  assert.deepEqual(calls, [chat.id, other.id, chat.id, chat.id], "only the one that failed, and the wait grows");
  assert.equal(app().toasts.length, 1, "and nobody is told again and again");
  down = false;
  await tick(4000);
  assert.equal(shownText(chat.id), "new");
  await tick(60_000);
  assert.equal(calls.length, 5);
  assert.equal(read.mock.callCount() - before, 1, "the rest of the app is not read again for it");

  down = true;
  source.onopen();
  await tick(0);
  app().clearSensitiveState();
  calls.length = 0;
  await tick(60_000);
  assert.deepEqual(calls, [], "nothing is read after a lock");
});

it("a chat that was left before it could be read again is read when it is opened", async t => {
  const get = t.mock.method(api, "getChat", async () => { throw new TypeError("Failed to fetch"); });
  set({ loaded: { [chat.id]: true }, messages: { [chat.id]: [reply(chat.id, "old")] } });
  app().setDraft(chat.id, "typed text");
  assert.equal(await app().loadChat(chat.id, new AbortController().signal), true);
  assert.equal(shownText(chat.id), "old");
  get.mock.mockImplementation(async () => ({ chat, messages: [reply(chat.id, "new")] }));
  assert.equal(await app().loadChat(chat.id), true);
  assert.equal(shownText(chat.id), "new");
  assert.equal(app().drafts[chat.id], "typed text");
  await app().loadChat(chat.id);
  assert.equal(get.mock.callCount(), 2, "and only once");
});

it("the answer that was asked for last stays, whichever comes first", async t => {
  const answers = [];
  t.mock.method(api, "getChat", () => { const answer = Promise.withResolvers(); answers.push(answer); return answer.promise; });
  const { signal } = new AbortController();
  const ask = () => { answers.length = 0; return [app().loadChat(chat.id, signal), app().loadChat(chat.id, signal)]; };
  const says = text => ({ chat, messages: [reply(chat.id, text)] });
  set({ loaded: { [chat.id]: true } });

  let [first, second] = ask();
  answers[0].resolve(says("older"));
  await first;
  assert.equal(shownText(chat.id), "older");
  answers[1].resolve(says("newer"));
  await second;
  assert.equal(shownText(chat.id), "newer");

  for (const late of [answer => answer.resolve(says("older")), answer => answer.reject(new TypeError("Failed to fetch")), answer => answer.reject(new ApiError("Gone", 404))]) {
    [first, second] = ask();
    answers[1].resolve(says("newest"));
    await second;
    set({ toasts: [] });
    late(answers[0]);
    assert.equal(await first, true);
    assert.deepEqual([shownText(chat.id), app().toasts.length], ["newest", 0]);
  }

  // The later one failed, so the earlier answer is shown and the chat is still read again.
  [first, second] = ask();
  answers[1].reject(new TypeError("Failed to fetch"));
  await second;
  answers[0].resolve(says("older"));
  await first;
  assert.equal(shownText(chat.id), "older");
  answers.length = 0;
  const opened = app().loadChat(chat.id);
  assert.equal(answers.length, 1);
  answers[0].resolve(says("current"));
  await opened;
  assert.equal(shownText(chat.id), "current");

  // An import can bring a chat with the same ID back.
  [first, second] = ask();
  app().removeChat(chat.id);
  set({ chats: [chat] });
  const [, late] = answers, again = app().loadChat(chat.id);
  answers.at(-1).resolve(says("imported"));
  await again;
  late.resolve(says("before the import"));
  assert.equal(await second, false);
  assert.equal(shownText(chat.id), "imported");
});

it("a long session forgets the oldest chats it no longer shows, and reads them again when they are opened", async t => {
  const ids = ["old", "running", "spoken", "small", "recent", "shown", "opened"].map(name => `chat_${name}`);
  const [old, running, spoken, small, recent, shown, opened] = ids;
  const text = id => (id === small ? "a few words" : "x".repeat(4_000_000)) + id;
  const reads = [];
  t.mock.method(api, "getChat", async id => { reads.push(id); return { chat: { id, projectId: null, running: id === running }, messages: [{ id: `msg_${id}`, chatId: id, role: "user", text: text(id) }] }; });
  app().applyBootstrap({ ...boot(), chats: ids.map(id => ({ id, projectId: null, running: id === running })) });
  app().setDraft(old, "unsent");
  for (const id of ids.slice(0, 5)) {
    const leave = showChat(id);
    await app().loadChat(id);
    leave();
  }
  set({ voiceFor: spoken });
  const kept = () => ids.filter(id => app().loaded[id]);
  assert.deepEqual(kept(), ids.slice(0, 5), "below the limit everything stays");
  t.after([showChat(shown), showChat(opened)].reduce((a, b) => () => { a(); b(); }));
  await app().loadChat(shown);
  assert.deepEqual(kept(), ids.slice(0, 6));
  // Left, but only a moment ago.
  for (const id of [old, recent]) showChat(id)();
  set(s => ({ voiceFor: null, messages: { ...s.messages, [spoken]: [...s.messages[spoken], { id: "msg_reply", text: "spoken since" }] } }));
  await app().loadChat(opened);
  assert.deepEqual(kept(), [old, running, small, recent, shown, opened], "the chat that was left first goes, and one with a turn in progress stays");
  assert.equal(app().messages[spoken], undefined);
  assert.ok(app().chats.some(({ id }) => id === spoken), "it is still in the list");
  assert.equal(app().drafts[old], "unsent");

  // What arrives for it now is not mistaken for the whole chat.
  emit({ type: "message.upsert", chatId: spoken, message: { id: "msg_new", chatId: spoken, role: "user", text: "from elsewhere" } });
  assert.ok(!app().loaded[spoken]);
  reads.length = 0;
  await app().loadChat(spoken);
  assert.deepEqual(reads, [spoken]);
  assert.deepEqual(app().messages[spoken].map(({ id }) => id), [`msg_${spoken}`]);
});

it("reserves room for the live browser and control requests when several chat windows are open", async t => {
  const ticket = t.mock.method(api, "eventsTicket", async () => ({ ticket: "ticket_fixture" }));
  let focused = false;
  let closed = false;
  let stolen;
  let syncs = 0;
  const calls = [];
  t.mock.method(document, "hasFocus", () => focused);
  Object.defineProperty(window.navigator, "locks", { configurable: true, value: {
    request(name, options, enter) {
      calls.push([name, !!options.steal]);
      if (!options.steal) return enter(null);
      stolen = Promise.withResolvers();
      return Promise.race([stolen.promise, enter({ name })]);
    },
  } });
  t.after(() => { disconnectEvents(); delete window.navigator.locks; });
  let source;
  globalThis.EventSource = class {
    constructor() { source = this; }
    close() { closed = true; }
  };
  connectEvents({ set, get: app, onResync: async () => { syncs++; }, onLocked: () => assert.fail() });
  await Promise.resolve();
  assert.equal(calls.length, 4);
  assert.equal(ticket.mock.callCount(), 0, "a waiting window cannot consume another connection");
  focused = true;
  window.dispatchEvent(new window.Event("focus"));
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), ["unswitch-events:4", true]);
  assert.equal(ticket.mock.callCount(), 1);
  source.onopen();
  assert.equal(syncs, 1);
  focused = false;
  stolen.reject(new DOMException("Preview moved", "AbortError"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, true);
  source.onopen();
  assert.equal(syncs, 1, "the displaced source cannot update this window");
  disconnectEvents();
  window.dispatchEvent(new window.Event("focus"));
  assert.equal(ticket.mock.callCount(), 1);
});

it("reconciles a missed browser approval event without posting the decision twice", async t => {
  const { sendApproval } = await import("../src/lib/disclosureDecision.ts");
  const card = { type: "approval", app: "browser", id: "card_fixture", status: "pending" };
  const messages = state => [{ id: "test_message", parts: [{ ...card, status: state }] }];
  set({ loaded: { [chat.id]: true }, messages: { [chat.id]: messages("pending") } });
  const post = t.mock.method(api, "decide", async (_chatId, _request, signal) => {
    assert.ok(signal && !signal.aborted);
    return { ok: true };
  });
  const read = t.mock.method(api, "getChat", async () => ({ chat, messages: messages("approved") }));
  await sendApproval(chat.id, card, { decision: "approve", via: "click" });
  assert.equal(post.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(app().messages[chat.id][0].parts[0].status, "approved");
});

it("validates every picked file before creating a chat or uploading", async t => {
  const create = t.mock.method(api, "createChat", async () => chat);
  const upload = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "art_fixture" }));
  const small = new File(["sample"], "small.txt");
  const large = new File([], "large.bin");
  Object.defineProperty(large, "size", { value: MAX_CONNECTOR_FILE_BYTES + 1 });
  const attachments = await Promise.all([small, large].map(toAttachment));
  for (const id of [null, chat.id]) assert.equal(await app().send(id, "test", { attachments }), null);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(upload.mock.callCount(), 0);
});

it("reuses the draft chat and completed uploads after a partial batch failure, including voice retries", async t => {
  const create = t.mock.method(api, "createChat", async () => ({ ...chat, id: "new_chat" }));
  const send = t.mock.method(api, "send", async () => ({ ok: true }));
  const files = [new File(["a"], "one.txt"), new File(["b"], "two.txt")];
  const uploads = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    uploads.push(url);
    return uploads.length === 2 ? new Response("", { status: 429 }) : Response.json({ id: "art_fixture_" + uploads.length });
  });
  const run = async () => app().send(null, "send", { attachments: await Promise.all(files.map(toAttachment)), viaVoice: true });
  assert.equal(await run(), null);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(await run(), "new_chat");
  assert.equal(create.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(uploads.length, 3);
  assert.equal(uploads[1], uploads[2]);
  assert.deepEqual(send.mock.calls[0].arguments[1].attachments.map(a => a.id), ["art_fixture_1", "art_fixture_3"]);
});

it("cancelling during upload stops the remaining batch and keeps the first receipt for retry", async t => {
  const controller = new AbortController();
  const files = [new File(["a"], "first.txt"), new File(["b"], "second.txt")];
  const attachments = await Promise.all(files.map(toAttachment));
  const send = t.mock.method(api, "send", async () => ({ ok: true }));
  let uploads = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++uploads === 1) controller.abort();
    return Response.json({ id: "art_fixture_" + uploads });
  });
  assert.equal(await app().send(chat.id, "test", { signal: controller.signal, attachments }), null);
  assert.equal(uploads, 1);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(await app().send(chat.id, "retry", { attachments }), chat.id);
  assert.equal(uploads, 2);
  assert.equal(send.mock.callCount(), 1);
});
