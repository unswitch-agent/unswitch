import assert from "node:assert/strict";
import { beforeEach, after, it } from "node:test";
import { JSDOM } from "jsdom";
import { MAX_CONNECTOR_FILE_BYTES } from "../shared/connector-files.ts";

const { window } = new JSDOM("", { url: "http://localhost/" });
for (const key of ["window", "document", "localStorage", "AbortController"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
const { useApp, createFreshSensitiveState, attempt } = await import("../src/lib/store.ts");
const { api } = await import("../src/lib/api.ts");
const { toAttachment } = await import("../src/lib/attachments.ts");
const { applyServerEvent, connectEvents, disconnectEvents } = await import("../src/lib/events.ts");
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
