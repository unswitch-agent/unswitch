import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Hono } from "hono";
import { TelegramChat } from "../plugins/telegram/chat.ts";
import { telegramPlugin } from "../plugins/telegram/server.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { getExtensionDetail, mountPluginRoutes, registerPlugin, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { collectTools } from "../server/core/tools.ts";
import { decide, onRunCompleted, sendMessage } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER as uid, recoverExternalOrigin, resetUser, subscribe, user } from "../server/store/db.ts";
import type { TelegramBatch } from "../shared/telegram.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { approvalPrompt, spokenDecision } from "../src/features/voice/voiceApproval.ts";
import { translate } from "../src/locales/index.ts";
import { deferred } from "./helpers/deferred.ts";

registerPlugin(telegramPlugin);
const app = new Hono();
mountPluginRoutes(app);
const model = { provider: "fixture", id: "telegram-test", name: "Test" };
const owner = { enrollment: "example-enrollment", username: "ExampleBot", owner: 42 };
const request = (path: string, method = "GET", body?: object) => app.request("/api/plugins/telegram/" + path, {
  method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
});
const toggle = (on: boolean) => setExtensionEnabledAsync(uid, "telegram", on);
const collect = (reads: boolean) => request("connection", "PATCH", { reads });
const status = async () => (await request("status")).json();
const policy = async (readPolicy: string) => request("permissions", "PATCH", { readPolicy, readVersion: (await status()).readVersion });
const tools = () => collectTools({ userId: uid, memoryOn: false });

async function fixture(t: TestContext) {
  resetUser(uid);
  user(uid).settings.defaultModel = model;
  const client = new BrokerClient(new PassThrough());
  const previous = _setBrokerClientForTest(client);
  const replies: Record<string, unknown>[] = [];
  const next = deferred<TelegramBatch>();
  let disconnected = false;
  let pair = false;
  let loaded = false;
  let linked: typeof owner | null = owner;
  let checking: Promise<void> | undefined;
  t.mock.method(client, "call", async (method: string, data: Record<string, unknown>, opts?: {signal?: AbortSignal}) => {
    switch (method) {
      case "disclosure.assess": return "low";
      case "telegram.status": await checking; return linked;
      case "telegram.start": return { username: owner.username, start: "nonce", attempt: "fixture" };
      case "telegram.pair": return pair && data.attempt === "fixture" ? owner : null;
      case "telegram.disconnect": disconnected = true; return { ok: true };
      case "telegram.poll":
        if (data.readSince && !loaded) {
          loaded = true;
          return next.promise;
        }
        return new Promise((resolve, reject) => {
          if (!data.readSince) setImmediate(() => resolve({ prompts: [], posts: [] }));
          opts?.signal?.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
        });
      case "telegram.reply": replies.push(data); return { ok: true };
      default: throw new Error("Unexpected call to " + method);
    }
  });
  t.after(async () => {
    try { await toggle(false); }
    finally { _setBrokerClientForTest(previous); client.close(); }
  });
  await toggle(true);
  assert.equal(getExtensionDetail(uid, "telegram")?.needsSetup, true);
  assert.equal((await request("start", "POST", { token: "test", owner: 1 })).status, 400);
  assert.equal((await request("start", "POST", { token: "test" })).status, 200);
  const finish = () => request("pair", "POST", { attempt: "fixture" });
  assert.deepEqual(await (await finish()).json(), { reads: false, readPolicy: "each" });
  pair = true;
  assert.deepEqual(await (await finish()).json(), { account: { username: owner.username, owner: owner.owner }, reads: false, readPolicy: "each" });
  assert.equal(getExtensionDetail(uid, "telegram")?.needsSetup, false);
  assert.equal((await tools()).some(s => s.name.startsWith("telegram_")), false);
  return {
    replies, disconnected: () => disconnected, next, loaded: () => loaded,
    linked: (value: typeof owner | null) => { linked = value; },
    checking: (value?: Promise<void>) => { checking = value; },
  };
}

test("Telegram owner texts start separate memory-paused chats, with a fixed reply and no steering from the browser", { timeout: 6000 }, async t => {
  const f = await fixture(t);
  const chats: string[] = [];
  const errors: string[] = [];
  const approvals: ApprovalPart[] = [];
  t.after(onRunCompleted(info => { if (info.status !== "done") errors.push(info.error ?? info.status); }));
  t.after(subscribe(uid, event => {
    if (event.type !== "part.upsert" || event.part.type !== "approval" || event.part.status !== "pending") return;
    const card = event.part;
    approvals.push(card);
    setImmediate(() => decide(event.chatId, { partId: card.id, decision: "approve" }));
  }));
  registerModelProvider({
    id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
    runTurn: async ({ session, setSteer }, request) => {
      const run = session as RunSession;
      chats.push(run.chatId);
      setSteer(async () => { errors.push("steered"); return true; });
      assert.equal(sendMessage(uid, run.chatId, { text: "local prompt" }).ok, false);
      assert.equal(run.specs.has("telegram_owner_reply"), false);
      assert.equal([...run.specs.values()].some(s => s.app === "desktop"), false);
      run.textDelta("Hello " + request.content);
      return { failure: null };
    },
  });
  const chat = new TelegramChat(owner, () => true, () => errors.push("delivery"));
  const prompt = (ticket: string, text: string) => chat.enqueue({ ticket, text, date: Math.floor(Date.now() / 1000) });
  await prompt("ticket-1", "there");
  assert.deepEqual(errors, []);
  assert.deepEqual(approvals.map(c => c.title), []);
  assert.deepEqual([...f.replies], [{ enrollment: owner.enrollment, ticket: "ticket-1", text: "Hello there" }]);
  const conversation = user(uid).chats.find(c => c.id === chats[0]);
  assert.equal(conversation?.memoryPaused, true);
  assert.equal(conversation.externalOrigin, "telegram");
  const legacy = { ...conversation, title: "Renamed conversation", externalOrigin: undefined };
  assert.ok(recoverExternalOrigin(legacy, user(uid).messages[conversation.id]));
  assert.equal(legacy.externalOrigin, "telegram");
  await prompt("ticket-2", "again");
  assert.equal(chats[0], chats[1]);
  await prompt("ticket-3", "/new");
  await prompt("ticket-4", "new thread");
  assert.notEqual(chats[1], chats[2]);
  assert.equal(f.replies.length, 4);
  assert.deepEqual(errors, []);
  assert.deepEqual(approvals.map(c => c.title), []);
  await chat.enqueue({ ticket: "stale", text: "stale command", date: 1 });
  assert.equal(chats.length, 3);
  assert.equal(f.replies.at(-1)?.notice, "expired");
  chat.stop();
  assert.equal((await request("connection", "DELETE")).status, 200);
  assert.equal(f.disconnected(), true);
  assert.equal(user(uid).pluginSettings.telegram?.enrollment, undefined);
});

test("Telegram collection is opt-in, asks before each read by default and is immediately revocable", { timeout: 6000 }, async t => {
  const f = await fixture(t);
  assert.equal((await collect(true)).status, 200);
  const date = Math.ceil(Date.now() / 1000);
  f.next.resolve({ prompts: [], posts: [{ chatId: -17, messageId: 1, date, title: "News", text: "Example post" },
    { chatId: -19, messageId: 2, date, title: "Finance", text: "Other group" }] });
  while (!f.loaded()) await new Promise(resolve => setTimeout(resolve, 10));
  await tick();
  const run = new RunSession(uid, {
    id: "test", model, title: "Example", createdAt: 1, updatedAt: 1, projectId: null,
    pinned: false, memoryPaused: true, privateSources: [], running: false, waiting: null, preview: "",
  }, model, await tools());
  t.after(() => run.stop());
  assert.deepEqual([...run.specs.keys()].filter(s => s.startsWith("telegram_")).sort(), ["telegram_list_chats", "telegram_read_messages"]);
  assert.equal((await run.callTool("invalid", "telegram_read_messages", { chatId: "-10" })).isError, true);
  for (const [i, word] of ["Yes", "No", "Yes"].entries()) {
    const pending = run.callTool("read-" + i, "telegram_read_messages", { chatId: "-17" }, AbortSignal.timeout(2500));
    await tick();
    const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.ok(card);
    assert.equal(card.account, "@ExampleBot");
    assert.equal(card.canAlways, true);
    assert.equal(card.remember?.kind, "plugin-read-auto");
    assert.equal(card.readDuration, "once");
    assert.ok(card.fields.some(field => field.value.includes("News")));
    const prompt = approvalPrompt(card, (key, vars) => translate("en", key, vars), "en");
    assert.doesNotMatch(prompt.speech, /-17|Example post|Other group/);
    const decision = spokenDecision(word, prompt);
    assert.ok(decision);
    if (i === 0) assert.equal(run.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
    if (i === 2) assert.equal((await collect(false)).status, 200);
    run.decide({ partId: card.id, decision, via: "voice" });
    const result = await pending;
    assert.equal(result.isError, i !== 0, result.text);
    if (i === 0) assert.match(result.text, /Example post/);
    assert.doesNotMatch(result.text, /Other group/);
    assert.equal((await status()).readPolicy, "each");
  }
  assert.equal((await tools()).some(s => s.name.startsWith("telegram_")), false);
  await toggle(false);
  assert.equal(f.disconnected(), true);
  assert.equal((await collect(true)).status, 403);
});

test("Telegram reusable approval covers reads only, stays in its conversation until explicitly widened and clears with collection", { timeout: 8000 }, async t => {
  const f = await fixture(t);
  assert.equal((await policy("allow")).status, 409);
  await collect(true);
  f.next.resolve({ prompts: [], posts: [
    { chatId: -17, messageId: 1, date: Math.ceil(Date.now() / 1000), title: "News", text: "Example post" },
  ] });
  while (!f.loaded()) await tick();
  await tick();
  for (const body of [{ readPolicy: true }, { readPolicy: "once" }, { readPolicy: "allow", reads: true }]) {
    assert.equal((await request("permissions", "PATCH", body)).status, 400);
  }
  const session = async (id: string) => {
    const chat: Chat = {
      id, model, title: "Example", createdAt: 1, updatedAt: 1, projectId: null, pinned: false,
      memoryPaused: true, privateSources: [], running: false, waiting: null, preview: "",
    };
    user(uid).chats.push(chat);
    const run = new RunSession(uid, chat, model, await tools());
    t.after(() => run.stop());
    return { run, chat };
  };
  const first = await session("first"), second = await session("second");
  const approve = async (run: RunSession, always: boolean) => {
    const pending = run.callTool("approve", "telegram_list_chats", {}, t.signal);
    await tick();
    const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.equal(card?.remember?.kind, "plugin-read-auto");
    assert.equal(card?.readDuration, "chat");
    assert.ok(card && run.decide({ partId: card.id, decision: "approve", via: "click", always }));
    const result = await pending;
    assert.equal(result.isError, false, result.text);
  };
  const read = (run: RunSession, callId: string) => run.callTool(callId, "telegram_read_messages", { chatId: "-17" }, t.signal);
  assert.equal((await (await policy("chat")).json()).readPolicy, "chat");
  await approve(first.run, false);
  assert.match((await read(first.run, "same")).text, /Example post/);
  assert.equal(first.chat.readGrants?.length, 1);
  assert.equal((await status()).readPolicy, "chat");
  await approve(second.run, true);
  assert.equal((await status()).readPolicy, "allow");
  assert.match((await read((await session("third")).run, "another")).text, /Example post/);
  assert.equal((await first.run.callTool("invalid", "telegram_read_messages", { chatId: "-50" }, t.signal)).isError, true);
  assert.deepEqual(f.replies, []);
  assert.equal((await first.run.gate("queued", "telegram_list_chats", {})), null);
  await collect(false);
  assert.ok((await first.run.execute("queued", "telegram_list_chats", {})).isError);
  assert.equal(first.chat.readGrants?.length ?? 0, 0);
  assert.equal(second.chat.readGrants?.length ?? 0, 0);
  assert.equal((await (await collect(true)).json()).readPolicy, "each");
  assert.equal((await policy("allow")).status, 200);
  await toggle(false);
  assert.equal((await status()).readPolicy, "each");
  assert.notEqual(user(uid).pluginSettings.telegram?.readPolicy, "allow");
});

test("Telegram refuses stale enrollment and queued permission changes after collection stops", async t => {
  const f = await fixture(t);
  await collect(true);
  f.linked({ ...owner, enrollment: "replacement" });
  assert.equal((await policy("allow")).status, 409);
  f.linked(null);
  assert.equal((await policy("chat")).status, 409);
  f.linked(owner);
  const pending = deferred();
  f.checking(pending.promise);
  const grant = policy("allow");
  await tick();
  await collect(false);
  await collect(true);
  pending.resolve();
  assert.equal((await grant).status, 409);
  assert.equal((await status()).readPolicy, "each");
});

test("Telegram rejects stale Settings panels even when the same bot and owner pair again", async t => {
  await fixture(t);
  const previous = await (await collect(true)).json();
  assert.ok(typeof previous.readVersion === "string" && previous.readVersion.length > 0);
  const removed = await (await request("connection", "DELETE")).json();
  assert.equal(removed.readVersion, undefined);
  assert.equal((await request("start", "POST", { token: "test" })).status, 200);
  assert.equal((await request("pair", "POST", { attempt: "fixture" })).status, 200);
  const current = await (await collect(true)).json();
  assert.deepEqual(current.account, previous.account);
  assert.notEqual(current.readVersion, previous.readVersion);
  for (const readPolicy of ["allow", "chat"]) {
    assert.equal((await request("permissions", "PATCH", { readPolicy })).status, 409);
    assert.equal((await request("permissions", "PATCH", { readPolicy, readVersion: previous.readVersion })).status, 409);
  }
  assert.equal((await status()).readPolicy, "each");
  const change = await request("permissions", "PATCH", { readPolicy: "allow", readVersion: current.readVersion });
  assert.equal(change.status, 200);
  assert.notEqual((await change.json()).readVersion, current.readVersion);
  assert.equal((await request("permissions", "PATCH", { readPolicy: "each", readVersion: current.readVersion })).status, 409);
  assert.equal((await request("permissions", "PATCH", { readPolicy: "each" })).status, 200);
  assert.equal((await status()).readPolicy, "each");
});

test("Telegram keeps polling during review, never accepts approvals by DM and delivers only reviewed private replies", { timeout: 10000 }, async t => {
  resetUser(uid);
  user(uid).settings.defaultModel = model;
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const harness = startTestBroker();
  t.after(async () => { try { await toggle(false); } finally { harness.close(); } });
  const token = "123456:" + "B".repeat(35);
  const direct = (id: number, value: string) => ({
    update_id: id, message: { chat: { type: "private", id: 42 }, from: { id: 42, is_bot: false },
      text: value, message_id: id, date: Math.floor(Date.now() / 1000) },
  });
  let start: string;
  const pending = deferred();
  const notices = [deferred(), deferred()];
  const sent: string[] = [];
  const prompts: string[] = [];
  const cards: { chatId: string; card: ApprovalPart }[] = [];
  const completed = deferred();
  let finishes = 0;
  t.after(onRunCompleted(() => { if (++finishes === 2) completed.resolve(); }));
  t.after(subscribe(uid, event => {
    if (event.type !== "part.upsert" || event.part.type !== "approval" || event.part.status !== "pending") return;
    if (!cards.some(c => c.card.id === event.part.id)) cards.push({ chatId: event.chatId, card: event.part });
  }));
  registerModelProvider({
    id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
    runTurn: async ({ session }, request) => {
      const run = session as RunSession;
      prompts.push(String(request.content));
      run.recordPromptSource("notes", true, "private");
      run.textDelta("Private answer " + prompts.length);
      return { failure: null };
    },
  });
  harness.setProviderFetch(async (input, init) => {
    const req = new Request(input, init);
    const args = await req.json();
    const result = (data: unknown) => Response.json({ ok: true, result: data });
    switch (req.url.split("/").at(-1)) {
      case "getMe": return result({ id: 123456, username: owner.username, first_name: "Example", is_bot: true });
      case "getWebhookInfo": return result({ url: "", has_custom_certificate: false, pending_update_count: 0 });
      case "getUpdates":
        if (args.offset === undefined) return result([direct(12, "/start " + start)]);
        if (args.offset === 13) return result([direct(13, "What is in my notes?")]);
        if (args.offset === 14) {
          await notices[0].promise;
          return result([direct(14, "Yes")]);
        }
        pending.resolve();
        return new Promise((_resolve, reject) => {
          req.signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true });
        });
      case "sendMessage":
        assert.equal(args.chat_id, 42);
        sent.push(args.text);
        notices[sent.length - 1]?.resolve();
        return result({ message_id: 42, chat: { id: 42 } });
      default: throw new Error("Unexpected provider request");
    }
  });
  await toggle(true);
  const setup = await (await request("start", "POST", { token })).json();
  start = setup.start;
  assert.equal(JSON.stringify(setup).includes(token), false);
  const pair = await request("pair", "POST", { attempt: setup.attempt });
  assert.equal(pair.status, 200);
  await pending.promise;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].card.canAlways, false);
  assert.deepEqual(prompts, ["What is in my notes?"]);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /review/i);
  assert.ok(decide(cards[0].chatId, { partId: cards[0].card.id, decision: "deny" }));
  await notices[1].promise;
  assert.deepEqual(prompts, ["What is in my notes?", "Yes"]);
  assert.equal(cards.length, 2);
  assert.match(sent[1], /review/i);
  assert.ok(decide(cards[1].chatId, { partId: cards[1].card.id, decision: "approve" }));
  await completed.promise;
  assert.equal(sent.length, 3);
  assert.equal(sent[2], "Private answer 2");
  assert.doesNotMatch(JSON.stringify(user(uid).messages), /123456:B{20}/);
});

test("Telegram trust follows the enrolled collection while pending reads stay bound to the exact posts", async t => {
  const f = await fixture(t);
  await collect(true);
  f.next.resolve({ prompts: [], posts: [
    { chatId: -17, messageId: 1, date: Math.ceil(Date.now() / 1000), title: "News", text: "Example post" },
    { chatId: -18, messageId: 2, date: Math.ceil(Date.now() / 1000), title: "Travel", text: "Example update" },
  ] });
  while (!f.loaded()) await tick();
  await tick();
  const { lookupDisclosureGranted, setLookupDisclosure } = await import("../server/core/plugins.ts");
  const run = new RunSession(uid, { id: "fixture", model, title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null,
    pinned: false, memoryPaused: true, privateSources: [], running: false, waiting: null, preview: "" }, model, await tools());
  t.after(() => run.stop());
  const read = run.specs.get("telegram_read_messages")!;
  const target = (chatId: string) => read.targetIdentity!({ chatId }, run.ctx);
  const a = await target("-17"), b = await target("-18");
  assert.ok(a && b && a !== b);
  setLookupDisclosure(uid, "telegram", a);
  assert.ok(lookupDisclosureGranted(user(uid), "telegram", b), "the result digest must not be the permanent trust identity");
  await collect(false);
  assert.equal(lookupDisclosureGranted(user(uid), "telegram", a), false);
});
