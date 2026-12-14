import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { beforeEach, test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Hono } from "hono";
import { signalPlugin } from "../plugins/signal/server.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { isConnectorRequest } from "../server/broker/connector-requests.ts";
import { revokeChatReadGrant } from "../server/connectors/read-policy.ts";
import { getExtensionDetail, hasActiveExtension, mountPluginRoutes, registerPlugin, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { collectTools } from "../server/core/tools.ts";
import { modelToolResult } from "../server/engine/model-tool-result.ts";
import { decide, onRunCompleted, sendMessage, type RunCompletedInfo } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { _reloadFromDiskForTest, LOCAL_USER as uid, resetUser, subscribe, user } from "../server/store/db.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { approvalPrompt, spokenDecision } from "../src/features/voice/voiceApproval.ts";
import { translate } from "../src/locales/index.ts";
import { deferred } from "./helpers/deferred.ts";

registerPlugin(signalPlugin);
const app = new Hono();
mountPluginRoutes(app);
const model = { provider: "fixture", id: "signal", name: "Test" };
const chats = "signal_list_chats";
const messages = "signal_read_messages";
const filters = { query: "Lunch", chatId: "0123456789abcdef0123" };
const first = { id: "a".repeat(64), label: "Signal •••• 0101 · aaaaaaaa" };
const second = { id: "b".repeat(64), label: "Signal bbbbbbbb" };
const toggle = (enabled: boolean) => setExtensionEnabledAsync(uid, "signal", enabled);
const request = (path: string, method = "GET", body?: object) => app.request("/api/plugins/signal/" + path, {
  method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
});
const status = async () => (await request("status")).json();
const policy = async (readPolicy: string) => request("permissions", "PATCH", { readPolicy, readVersion: (await status()).readVersion });
async function select(account = first) {
  const res = await request("connection", "POST", { accountId: account.id });
  assert.equal(res.status, 200);
  const { readVersion, ...selected } = await res.json();
  assert.ok(typeof readVersion === "string" && readVersion.length > 0);
  assert.deepEqual(selected, { connected: true, accounts: [account], readPolicy: "each" });
  return readVersion;
}
const thread = (): Chat => ({
  id: "signal", model, title: "Plans", createdAt: 1, updatedAt: 1, projectId: null,
  pinned: false, memoryPaused: true, privateSources: [], running: false, waiting: null, preview: "",
});
async function session(t: TestContext, unattended = false, chat = thread()) {
  const specs = await collectTools({ userId: uid, memoryOn: false });
  const run = new RunSession(uid, chat, model, specs, { unattended });
  t.after(() => run.stop());
  return run;
}
async function cardFor(run: RunSession, duration: "once" | "chat" = "once") {
  await tick();
  const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(card);
  assert.equal(card.app, "signal");
  assert.equal(card.account, first.label);
  assert.equal(card.readDuration, duration);
  assert.equal(card.canAlways, true);
  assert.equal(card.remember?.kind, "plugin-read-auto");
  return card;
}

const sent: unknown[] = [];
let pendingDiscovery: Promise<void> | undefined;
let pendingRead: Promise<void> | undefined;
beforeEach(async t => {
  assert.ok("mock" in t);
  resetUser(uid);
  sent.length = 0;
  pendingDiscovery = pendingRead = undefined;
  const client = new BrokerClient(new PassThrough());
  const previous = _setBrokerClientForTest(client);
  t.after(() => { _setBrokerClientForTest(previous); client.close(); });
  t.mock.method(client, "call", async (method: string, params: Record<string, unknown>) => {
    if (method === "signal.link") return { ...first, enrollment: "signal_fixture_enrollment" };
    if (method === "signal.disconnect") return true;
    if (method === "http.signalAccounts") {
      await pendingDiscovery;
      return [first, second];
    }
    if (method === "http.signalRead") {
      sent.push(params);
      await pendingRead;
      return JSON.stringify({ items: [{ text: "Lunch at noon." }] });
    }
    if (method === "disclosure.assess") return "low";
    throw new Error("Unexpected broker method " + method);
  });
  await toggle(true);
});

test("Signal selection requires a linked account, persists only the chosen identity, and clears on disable", async t => {
  const disconnected = { connected: false, accounts: [], readPolicy: "each" };
  assert.deepEqual(await (await request("status")).json(), disconnected);
  assert.equal(getExtensionDetail(uid, "signal")?.needsSetup, true);
  assert.deepEqual(await (await request("discover", "POST", {})).json(), { accounts: [first, second] });
  for (const body of [{}, { accountId: 0 }, { accountId: first.id, url: "https://example.test" }]) {
    assert.equal((await request("connection", "POST", body)).status, 400);
  }
  assert.equal((await request("connection", "POST", { accountId: "c".repeat(64) })).status, 409);
  const initial = await select();
  _reloadFromDiskForTest();
  const { readVersion, ...reloaded } = await status();
  assert.notEqual(readVersion, initial);
  assert.deepEqual(reloaded, { connected: true, accounts: [first], readPolicy: "each" });
  assert.equal(getExtensionDetail(uid, "signal")?.needsSetup, false);
  assert.equal(isConnectorRequest("http.signalRead", {}), true);
  const run = await session(t);
  assert.deepEqual([...run.specs.keys()].filter(k => k.startsWith("signal_")).sort(), [chats, messages]);
  assert.ok((await run.callTool("invalid", messages, { ...filters, accountId: second.id })).isError);
  assert.deepEqual(sent, []);
  await toggle(false);
  assert.equal((await request("discover", "POST", {})).status, 403);
  await toggle(true);
  assert.deepEqual(await (await request("status")).json(), disconnected);
});

test("a pending Signal selection cannot restore a removed connection", async () => {
  await select();
  const { promise, resolve } = deferred();
  pendingDiscovery = promise;
  const pending = request("connection", "POST", { accountId: second.id });
  await tick();
  await request("connection", "DELETE");
  resolve();
  assert.equal((await pending).status, 409);
  assert.deepEqual(await status(), { connected: false, accounts: [], readPolicy: "each" });
});

test("Signal scopes chat grants and persistent approvals to the current selection and clears them on replacement", { timeout: 8000 }, async t => {
  assert.equal((await policy("allow")).status, 409);
  await select();
  for (const body of [{ readPolicy: "once" }, { readPolicy: true }, { readPolicy: "allow", accountId: second.id }]) {
    assert.equal((await request("permissions", "PATCH", body)).status, 400);
  }
  assert.equal((await (await policy("chat")).json()).readPolicy, "chat");
  const chat = thread(), other = { ...thread(), id: "second" };
  user(uid).chats.push(chat, other);
  const run = await session(t, false, chat);
  const pending = run.callTool("first", messages, filters, t.signal);
  const card = await cardFor(run, "chat");
  assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click" }));
  assert.equal((await pending).isError, false);
  assert.equal(chat.readGrants?.length, 1);
  assert.equal((await run.callTool("same-chat", chats, {}, t.signal)).isError, false);
  const secondRun = await session(t, false, other);
  const rejected = secondRun.callTool("second", messages, {}, t.signal);
  const denied = await cardFor(secondRun, "chat");
  assert.ok(secondRun.decide({ partId: denied.id, decision: "deny", via: "click" }));
  assert.ok((await rejected).isError);
  assert.equal((await policy("each")).status, 200);
  assert.equal(chat.readGrants?.length ?? 0, 0);
  const ask = run.callTool("remember", messages, filters, t.signal);
  const remember = await cardFor(run);
  assert.equal(run.decide({ partId: remember.id, decision: "approve", always: true, via: "voice" }), false);
  assert.equal((await status()).readPolicy, "each");
  assert.ok(run.decide({ partId: remember.id, decision: "approve", always: true, via: "click" }));
  const approved = await ask;
  assert.equal(approved.isError, false, approved.text);
  assert.equal((await status()).readPolicy, "allow");
  assert.equal((await secondRun.callTool("cross-chat", chats, {}, t.signal)).isError, false);
  assert.ok((await run.callTool("invalid", messages, { ...filters, method: "send" }, t.signal)).isError);
  await select(second);
  assert.equal((await status()).readPolicy, "each");
  assert.equal((await policy("allow")).status, 200);
  await request("connection", "DELETE");
  await select(second);
  assert.equal((await status()).readPolicy, "each");
});

test("an older Signal permission check cannot grant access to a newly selected account", async () => {
  await select();
  const checking = deferred();
  pendingDiscovery = checking.promise;
  const pending = policy("allow");
  await tick();
  pendingDiscovery = undefined;
  await select(second);
  checking.resolve();
  assert.equal((await pending).status, 409);
  assert.equal((await status()).readPolicy, "each");
});

test("Signal rejects Settings panels kept open across relinking the same phone or a permission change", async () => {
  const previous = await select();
  await request("connection", "DELETE");
  const current = await select();
  assert.notEqual(previous, current);
  for (const readPolicy of ["allow", "chat"]) {
    assert.equal((await request("permissions", "PATCH", { readPolicy })).status, 409);
    assert.equal((await request("permissions", "PATCH", { readPolicy, readVersion: previous })).status, 409);
  }
  assert.equal((await status()).readPolicy, "each");
  const change = await request("permissions", "PATCH", { readPolicy: "allow", readVersion: current });
  assert.equal(change.status, 200);
  assert.notEqual((await change.json()).readVersion, current);
  assert.equal((await request("permissions", "PATCH", { readPolicy: "each", readVersion: current })).status, 409);
  assert.equal((await request("permissions", "PATCH", { readPolicy: "each" })).status, 200);
  assert.equal((await status()).readPolicy, "each");
});

test("revoking a Signal chat grant or Always permission suppresses a late private read result", { timeout: 8000 }, async t => {
  await select();
  const chat = thread();
  user(uid).chats.push(chat);
  const run = await session(t, false, chat);
  for (const scope of ["chat", "allow"]) {
    assert.equal((await policy(scope)).status, 200);
    const reading = deferred();
    pendingRead = reading.promise;
    const result = run.callTool(scope, messages, filters, t.signal);
    if (scope === "chat") {
      const card = await cardFor(run, "chat");
      assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click" }));
    }
    await tick();
    assert.equal(sent.length, scope === "chat" ? 1 : 2);
    if (scope === "chat") {
      const grant = chat.readGrants?.[0];
      assert.ok(grant && revokeChatReadGrant(uid, chat.id, grant));
    } else {
      assert.equal((await policy("each")).status, 200);
    }
    reading.resolve();
    const reply = await result;
    assert.ok(reply.isError);
    assert.doesNotMatch(reply.text, /Lunch at noon/);
  }
});

test("Signal reads are never eligible for scheduled runs, even with a stale saved preference", async t => {
  await select();
  assert.equal((await policy("allow")).status, 200);
  setScheduledAccess(user(uid), "signal", true);
  assert.equal(hasActiveExtension(uid, "signal", { scheduled: true }), false);
  assert.ok((await (await session(t, true)).callTool("unattended", chats, {})).isError);
  assert.deepEqual(sent, []);
});

test("Signal reviews expire on replacement or reconnection and removed accounts cannot return pending results", async t => {
  for (const action of ["replace", "reconnect", "in-flight"]) {
    await select();
    const run = await session(t);
    const gate = run.gate(action, chats, {});
    const card = await cardFor(run);
    const decision = spokenDecision("Yes", approvalPrompt(card, (key, vars) => translate("en", key, vars)));
    assert.ok(decision);
    assert.ok(run.decide({ partId: card.id, decision, via: "voice" }));
    assert.equal(await gate, null);
    if (action === "in-flight") {
      const { promise, resolve } = deferred();
      pendingRead = promise;
      const pending = run.execute(action, chats, {});
      await tick();
      assert.equal(sent.length, 1);
      await request("connection", "DELETE");
      resolve();
      const result = await pending;
      assert.ok(result.isError);
      assert.doesNotMatch(result.text, /Lunch/);
    } else {
      await request("connection", "DELETE");
      await select(action === "replace" ? second : first);
      assert.ok((await run.execute(action, chats, {})).isError);
      assert.deepEqual(sent, []);
    }
  }
});

for (const [locale, yes, no] of [["en", "Yes", "No"], ["pt-BR", "Sim", "Não"], ["bg", "Да", "Не"]] as const) {
  test(`each Signal request shows its scope and accepts a single spoken decision in ${locale}`, async t => {
    await select();
    user(uid).settings.locale = locale;
    const run = await session(t);
    for (const [i, word] of [yes, no].entries()) {
      const pending = run.callTool("review-" + i, messages, filters, AbortSignal.timeout(4000));
      const card = await cardFor(run);
      assert.ok(card.fields.some(f => f.value.includes(filters.query)));
      assert.ok(card.fields.some(f => f.value.includes(filters.chatId)));
      const prompt = approvalPrompt(card, (key, vars) => translate(locale, key, vars), locale);
      assert.doesNotMatch(prompt.speech, /Lunch|abcdef|0101/);
      const decision = spokenDecision(word, prompt);
      assert.ok(decision);
      assert.ok(run.decide({ partId: card.id, decision, via: "voice" }));
      const result = await pending;
      assert.equal(result.isError, i === 1, result.text);
      if (!i) assert.match(result.text, /Lunch at noon/);
    }
    assert.deepEqual(sent, [{ name: "read_messages", args: filters, accountId: first.id }]);
  });
}

test("a spoken Signal question reads only the newly paired device and returns the approved answer in the same chat", { timeout: 8000 }, async t => {
  assert.equal((await request("setup", "POST", {})).status, 200);
  await tick();
  assert.equal((await (await request("status")).json()).managed, true);
  const state = user(uid);
  const chat = thread();
  state.chats.push(chat);
  const question = "What time is lunch according to my recent Signal messages?";
  const answer = "Lunch is at noon.";
  registerModelProvider({
    id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
    runTurn: async ({ session }, request) => {
      assert.equal(request.voice, true);
      assert.equal(request.content, question);
      const run = session as RunSession;
      const result = await run.callTool("recent", messages, { query: "Lunch" }, t.signal);
      const reply = await modelToolResult(run, messages, result, t.signal);
      assert.ok(reply.content.some(part => part.type === "text" && /Lunch at noon/.test(part.text)));
      run.textDelta(answer);
      return { failure: null };
    },
  });
  const reviewed = new Set<string>();
  t.after(subscribe(uid, event => {
    if (event.type !== "part.upsert" || event.chatId !== chat.id) return;
    const card = event.part;
    if (card.type !== "approval" || card.status !== "pending" || reviewed.has(card.id)) return;
    reviewed.add(card.id);
    setImmediate(() => {
      const decision = spokenDecision("Yes", approvalPrompt(card, (key, vars) => translate("en", key, vars)));
      assert.ok(decision);
      assert.ok(decide(chat.id, { partId: card.id, decision, via: "voice" }));
    });
  }));
  const done = new Promise<RunCompletedInfo>(resolve => {
    t.after(onRunCompleted(info => { if (info.chatId === chat.id) resolve(info); }));
  });
  assert.deepEqual(sendMessage(uid, chat.id, { text: question, viaVoice: true }), { ok: true });
  const completed = await done;
  assert.equal(completed.status, "done", completed.error);
  assert.ok(state.messages[chat.id].at(-1)?.parts?.some(p => p.type === "text" && p.text === answer));
  assert.deepEqual(sent, [{
    name: "read_messages", args: { query: "Lunch" }, accountId: first.id, enrollment: "signal_fixture_enrollment",
  }]);
  assert.ok(reviewed.size > 0);
  await request("connection", "DELETE");
});
