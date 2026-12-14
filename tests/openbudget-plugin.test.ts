import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { beforeEach, test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Hono } from "hono";
import { openBudgetPlugin } from "../plugins/openbudget/server.ts";
import type { OpenBudgetStatus } from "../plugins/openbudget/types.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { isConnectorRequest } from "../server/broker/connector-requests.ts";
import { getExtensionDetail, mountPluginRoutes, registerPlugin, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { collectTools } from "../server/core/tools.ts";
import { modelToolResult } from "../server/engine/model-tool-result.ts";
import { decide, onRunCompleted, sendMessage, type RunCompletedInfo } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { _reloadFromDiskForTest, LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import { modelCategoriesForSource } from "../server/store/model-context.ts";
import { KEEP_KEYS_RESET_BLOBS, OPENBUDGET_VAULT_KEY } from "../server/store/vault-paths.ts";
import { SCHEDULE_DEFAULTS } from "../shared/scheduled-connectors.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { approvalPrompt, spokenDecision } from "../src/features/voice/voiceApproval.ts";
import { translate } from "../src/locales/index.ts";

registerPlugin(openBudgetPlugin);
const app = new Hono();
mountPluginRoutes(app);
const uid = LOCAL_USER;
const model = { provider: "fixture", id: "bank", name: "Test" };
const accounts = "openbudget_list_accounts";
const transactions = "openbudget_search_transactions";
const filters = { accountId: "fixture_household", startDate: "2026-11-01", endDate: "2026-11-30" };
const toggle = (enabled: boolean) => setExtensionEnabledAsync(uid, "openbudget", enabled);
const request = (path: string, method = "GET", body?: object) => app.request("/api/plugins/openbudget/" + path, {
  method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
});
const status = async () => (await (await request("status")).json()) as OpenBudgetStatus;
const policy = (readPolicy: string) => request("permissions", "PATCH", { readPolicy });
const sent: unknown[] = [];
let enrollment: string | undefined;
let finish: (() => void) | undefined;
let signInSignal: AbortSignal | undefined;
let attempt = 0;
const url = "https://api.openbudget.sh/api/openbudget/auth/mcp/authorize?state=fixture";
const thread = (): Chat => ({
  id: "bank", model, title: "Accounts", createdAt: 1, updatedAt: 1, projectId: null,
  pinned: false, memoryPaused: true, privateSources: [], running: false, waiting: null, preview: "",
});
async function session(t: TestContext, unattended = false) {
  const specs = await collectTools({ userId: uid, memoryOn: false });
  const run = new RunSession(uid, thread(), model, specs, { unattended });
  t.after(() => run.stop());
  return run;
}
async function connect() {
  const response = await request("oauth/start", "POST");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authorizeUrl: url });
  finish!();
  await tick();
  assert.deepEqual(await status(), { connected: true, readPolicy: "each", signIn: "idle" });
}

beforeEach(async t => {
  assert.ok("mock" in t);
  resetUser(uid);
  sent.length = 0;
  finish = undefined;
  enrollment = undefined;
  const client = new BrokerClient(new PassThrough());
  const previous = _setBrokerClientForTest(client);
  t.after(() => { _setBrokerClientForTest(previous); client.close(); });
  t.mock.method(client, "call", async (method: string, params: Record<string, unknown>, options?: {
    signal: AbortSignal; onEvent: (v: unknown) => void;
  }) => {
    if (method === "openbudget.status") return { signedIn: !!enrollment, enrollment };
    if (method === "openbudget.disconnect") { enrollment = undefined; return { ok: true }; }
    if (method === "openbudget.start") {
      signInSignal = options!.signal;
      options!.onEvent({ status: "waiting", url });
      return new Promise(resolve => {
        finish = () => {
          if (!options!.signal.aborted) enrollment = "enrollment-" + (++attempt);
          resolve({ ok: true });
        };
      });
    }
    if (method === "openbudget.callTool") {
      assert.equal(params.enrollment, enrollment);
      sent.push(params);
      return JSON.stringify(params.name === "list_accounts"
        ? { accounts: [{ id: "fixture_household", name: "Checking" }, { id: "fixture_reserve", name: "Savings" }] }
        : { transactions: [{ accountId: filters.accountId, merchant: "Example Grocer", amount: 12, currency: "USD" }] });
    }
    if (method === "disclosure.assess") return "low";
    throw new Error("Unexpected broker method " + method);
  });
  await toggle(true);
});

test("OpenBudget uses one sign-in, two allowlisted tools, and no custom server configuration", async t => {
  assert.equal(getExtensionDetail(uid, "openbudget")?.needsSetup, true);
  assert.equal((await policy("allow")).status, 409);
  await connect();
  assert.equal(getExtensionDetail(uid, "openbudget")?.needsSetup, false);
  assert.equal(user(uid).mcpServers.length, 0);
  assert.deepEqual(modelCategoriesForSource("openbudget"), ["tools"]);
  assert.equal(isConnectorRequest("openbudget.callTool", {}), true);
  assert.ok(KEEP_KEYS_RESET_BLOBS.includes(OPENBUDGET_VAULT_KEY));
  for (const bad of [{ readPolicy: "chat" }, { readPolicy: "allow", access: "write" }, { readPolicy: true }]) {
    assert.equal((await request("permissions", "PATCH", bad)).status, 400);
    assert.equal((await status()).readPolicy, "each");
  }
  assert.equal((await policy("allow")).status, 200);
  _reloadFromDiskForTest();
  assert.equal((await status()).readPolicy, "allow");
  const run = await session(t);
  assert.deepEqual([...run.specs.keys()].filter(k => k.startsWith("openbudget_")).sort(), [accounts, transactions]);
  const result = await run.callTool("list", accounts, {}, AbortSignal.timeout(2500));
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /Checking.*Savings/);
  assert.match(result.text, /external information/);
  const filtered = await run.callTool("history", transactions, filters, AbortSignal.timeout(2500));
  assert.equal(filtered.isError, false, filtered.text);
  assert.match(filtered.text, /Example Grocer/);
  assert.deepEqual(sent, [{ name: "list_accounts", args: {}, enrollment }, { name: "search_transactions", args: filters, enrollment }]);
  const bad = await run.callTool("invalid", transactions, { ...filters, tool: "create_transaction" });
  assert.ok(bad.isError);
  assert.equal(sent.length, 2);
});

test("startup restores only a matching sign-in and clears an orphan after lost settings", async () => {
  await connect();
  await policy("allow");
  await openBudgetPlugin.onBrokerReady!();
  assert.equal((await status()).readPolicy, "allow");
  delete user(uid).pluginSettings.openbudget;
  await openBudgetPlugin.onBrokerReady!();
  assert.equal(enrollment, undefined);
  assert.deepEqual(await status(), { connected: false, readPolicy: "each", signIn: "idle" });
  await connect();
  await policy("allow");
  user(uid).enabledExtensions.openbudget = false;
  await openBudgetPlugin.onBrokerReady!();
  assert.equal(enrollment, undefined);
  await toggle(true);
  assert.equal((await status()).connected, false);
});

test("pending authorization stops on cancellation, removal or reset, including late callbacks", async () => {
  await request("oauth/start", "POST");
  assert.equal((await status()).signIn, "waiting");
  assert.equal((await request("oauth/start", "POST")).status, 409);
  await request("oauth/pending", "DELETE");
  assert.equal(signInSignal?.aborted, true);
  finish!();
  await tick();
  assert.equal((await status()).connected, false);
  await request("oauth/start", "POST");
  await toggle(false);
  finish!();
  await tick();
  assert.equal((await request("oauth/start", "POST")).status, 403);
  assert.equal((await policy("allow")).status, 403);
  await toggle(true);
  await connect();
  await policy("allow");
  await openBudgetPlugin.onReset!({ forgetKeys: false });
  assert.equal(enrollment, undefined);
  assert.deepEqual(await status(), { connected: false, readPolicy: "each", signIn: "idle" });
});

test("reviews bind to one enrollment and the current permission until dispatch", async t => {
  await connect();
  await policy("allow");
  const run = await session(t);
  for (const action of ["permission", "vault", "disconnect", "remove"]) {
    assert.equal(await run.gate(action, accounts, {}), null);
    if (action === "permission") await policy("each");
    if (action === "vault") {
      enrollment = "replacement";
      assert.equal((await policy("allow")).status, 409);
      assert.equal((await status()).connected, false);
      await connect();
    }
    if (action === "disconnect" || action === "remove") {
      if (action === "disconnect") await request("connection", "DELETE");
      else { await toggle(false); await toggle(true); }
      assert.equal(enrollment, undefined);
      await connect();
    }
    assert.equal((await status()).readPolicy, "each");
    await policy("allow");
    assert.ok((await run.execute(action, accounts, {})).isError);
  }
  assert.deepEqual(sent, []);
});

test("unattended reads require both OpenBudget scheduled access and Always allow", async t => {
  await connect();
  assert.equal(SCHEDULE_DEFAULTS.openbudget, false);
  setScheduledAccess(user(uid), "openbudget", true);
  const denied = await session(t, true);
  assert.ok((await denied.callTool("ask", accounts, {})).isError);
  assert.ok(denied.stoppedFor);
  await policy("allow");
  const allowed = await session(t, true);
  const result = await allowed.callTool("allowed", accounts, {});
  assert.equal(result.isError, false, result.text);
  await request("connection", "DELETE");
  await connect();
  await policy("allow");
  assert.ok((await (await session(t, true)).callTool("off", accounts, {})).isError);
  assert.equal(sent.length, 1);
});

for (const [locale, yes, no] of [["en", "Yes", "No"], ["pt-BR", "Sim", "Não"], ["bg", "Да", "Не"]] as const) {
  test(`each OpenBudget read has its own voice approval in ${locale}`, async t => {
    await connect();
    user(uid).settings.locale = locale;
    const run = await session(t);
    for (const [i, word] of [yes, no].entries()) {
      const pending = run.callTool("review-" + i, transactions, filters, AbortSignal.timeout(4000));
      await tick();
      const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
      assert.ok(card);
      assert.equal(card.app, "openbudget");
      assert.equal(card.account, filters.accountId);
      assert.equal(card.readDuration, "once");
      assert.equal(card.canAlways, false);
      assert.ok(card.fields.some(f => f.value.includes(filters.endDate)));
      const prompt = approvalPrompt(card, (key, vars) => translate(locale, key, vars), locale);
      assert.doesNotMatch(prompt.speech, /fixture_|2026|Example Grocer/);
      const decision = spokenDecision(word, prompt);
      assert.ok(decision);
      assert.ok(run.decide({ partId: card.id, decision, via: "voice" }));
      assert.equal((await pending).isError, i === 1);
    }
    assert.equal(sent.length, 1);
    assert.equal((await status()).readPolicy, "each");
  });
}

test("a spoken question reaches OpenBudget through approval and returns the answer to the same chat", { timeout: 8000 }, async t => {
  await connect();
  const state = user(uid);
  const chat = thread();
  state.chats.push(chat);
  const question = "Which accounts have I linked?";
  const answer = "You linked Checking and Savings.";
  registerModelProvider({
    id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
    runTurn: async ({ session }, request) => {
      assert.equal(request.voice, true);
      assert.equal(request.content, question);
      const run = session as RunSession;
      const result = await run.callTool("bank", accounts, {}, t.signal);
      const reply = await modelToolResult(run, accounts, result, t.signal);
      assert.ok(reply.content.some(part => part.type === "text" && /Checking.*Savings/.test(part.text)));
      run.textDelta(answer);
      return { failure: null };
    },
  });
  const cards = new Set<string>();
  t.after(subscribe(uid, event => {
    if (event.type !== "part.upsert" || event.chatId !== chat.id) return;
    const card = event.part;
    if (card.type !== "approval" || card.status !== "pending" || cards.has(card.id)) return;
    cards.add(card.id);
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
  assert.equal(sent.length, 1);
  assert.ok(cards.size > 0);
});
