import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { beforeEach, test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Hono } from "hono";
import { openBudgetPlugin } from "../plugins/openbudget/server.ts";
import type { OpenBudgetStatus } from "../plugins/openbudget/types.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { isConnectorRequest } from "../server/broker/connector-requests.ts";
import { activePluginInstructions, getExtensionDetail, mountPluginRoutes, registerPlugin, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { collectTools } from "../server/core/tools.ts";
import { modelToolResult } from "../server/engine/model-tool-result.ts";
import { decide, onRunCompleted, sendMessage, type RunCompletedInfo } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { _reloadFromDiskForTest, LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import { modelCategoriesForSource } from "../server/store/model-context.ts";
import { KEEP_KEYS_RESET_BLOBS, OPENBUDGET_VAULT_KEY } from "../server/store/vault-paths.ts";
import { translator } from "../shared/messages.ts";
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
const holdings = "openbudget_search_investment_holdings";
const activity = "openbudget_search_investment_transactions";
const categories = "openbudget_list_available_investment_categories";
const filters = { accountId: "fixture_household", startDate: "2026-11-01", endDate: "2026-11-30" };
const position = { accountId: "fixture_brokerage", ticker: "EXMP" };
const activityFilters = { ...filters, ...position };
const toggle = (enabled: boolean) => setExtensionEnabledAsync(uid, "openbudget", enabled);
const request = (path: string, method = "GET", body?: object) => app.request("/api/plugins/openbudget/" + path, {
  method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
});
const status = async () => (await (await request("status")).json()) as OpenBudgetStatus;
const policy = async (readPolicy: string) => request("permissions", "PATCH", { readPolicy, readVersion: (await status()).readVersion });
const investmentPolicy = async (investmentReadPolicy: string) => request("permissions", "PATCH", { investmentReadPolicy, readVersion: (await status()).readVersion });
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
  const saved = await status();
  assert.ok(saved.readVersion);
  assert.deepEqual(saved, { connected: true, readVersion: saved.readVersion, readPolicy: "each", investmentReadPolicy: "each", signIn: "idle" });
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
      switch (params.name) {
        case "list_accounts":
          return JSON.stringify({ accounts: [
            { id: "fixture_household", name: "Checking" }, { id: "fixture_reserve", name: "Savings" },
            { id: "fixture_brokerage", name: "Brokerage" },
          ] });
        case "search_transactions":
          return JSON.stringify({ transactions: [{ accountId: filters.accountId, merchant: "Example Grocer", amount: 12, currency: "USD" }] });
        case "search_investment_holdings":
          return JSON.stringify({ holdings: [{ ...position, quantity: 5, price: 20, asOf: "2026-11-30" }] });
        case "search_investment_transactions":
          return JSON.stringify({ transactions: [{ ...position, type: "buy", quantity: 5, date: "2026-11-04" }] });
        case "list_available_investment_categories":
          return JSON.stringify({ holdings: ["equity"], transactions: ["buy", "sell"] });
      }
    }
    if (method === "disclosure.assess") return "low";
    throw new Error("Unexpected broker method " + method);
  });
  await toggle(true);
});

test("OpenBudget uses one sign-in, five allowlisted reads, and no custom server configuration", async t => {
  assert.equal(getExtensionDetail(uid, "openbudget")?.needsSetup, true);
  assert.equal((await policy("allow")).status, 409);
  assert.equal((await investmentPolicy("allow")).status, 409);
  await connect();
  assert.equal(getExtensionDetail(uid, "openbudget")?.needsSetup, false);
  assert.equal(user(uid).mcpServers.length, 0);
  assert.deepEqual(modelCategoriesForSource("openbudget"), ["tools"]);
  assert.equal(isConnectorRequest("openbudget.callTool", {}), true);
  assert.ok(KEEP_KEYS_RESET_BLOBS.includes(OPENBUDGET_VAULT_KEY));
  for (const bad of [
    {}, { readPolicy: "chat" }, { readPolicy: "allow", access: "write" }, { readPolicy: true },
    { investmentReadPolicy: "chat" }, { investmentReadPolicy: true }, { investmentReadPolicy: "allow", readPolicy: "allow" },
  ]) {
    assert.equal((await request("permissions", "PATCH", bad)).status, 400);
    assert.equal((await status()).readPolicy, "each");
    assert.equal((await status()).investmentReadPolicy, "each");
  }
  assert.equal((await policy("allow")).status, 200);
  _reloadFromDiskForTest();
  assert.equal((await status()).readPolicy, "allow");
  const run = await session(t);
  const tools = [...run.specs.keys()].filter(k => k.startsWith("openbudget_"));
  assert.deepEqual(tools.sort(), [accounts, transactions, holdings, activity, categories].sort());
  const instructions = activePluginInstructions(uid).join("\n");
  for (const name of tools) assert.ok(instructions.includes(name), `Missing OpenBudget guidance for ${name}`);
  assert.ok(run.specs.get(transactions)?.description.includes(activity), "bank searches should direct trade queries to Investor");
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

test("investment reads keep filters, return separate results and honor only the investment permission", async t => {
  await connect();
  assert.equal((await investmentPolicy("allow")).status, 200);
  _reloadFromDiskForTest();
  const saved = await status();
  assert.ok(saved.readVersion);
  assert.deepEqual(saved, { connected: true, readVersion: saved.readVersion, readPolicy: "each", investmentReadPolicy: "allow", signIn: "idle" });
  const run = await session(t);
  const page = { ...position, includeClosed: true, limit: 20, offset: 20 };
  const history = { ...activityFilters, cursor: "fixture_page" };
  for (const [tool, args, expected] of [
    [holdings, page, /EXMP.*quantity.*asOf/], [activity, history, /EXMP.*buy/], [categories, {}, /equity.*buy.*sell/],
  ] as const) {
    const result = await run.callTool(tool, tool, args, t.signal);
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, expected);
    assert.match(result.text, /external information/);
  }
  assert.ok((await run.callTool("invalid", holdings, { ...position, tool: "create_investment_holding" })).isError);
  assert.equal(await run.gate("before", activity, activityFilters), null);
  await investmentPolicy("each");
  assert.ok((await run.execute("before", activity, activityFilters)).isError);
  assert.deepEqual(sent, [
    { name: "search_investment_holdings", args: page, enrollment },
    { name: "search_investment_transactions", args: history, enrollment },
    { name: "list_available_investment_categories", args: {}, enrollment },
  ]);
});

test("startup restores only a matching sign-in and clears an orphan after lost settings", async () => {
  await connect();
  await policy("allow");
  await openBudgetPlugin.onBrokerReady!();
  assert.equal((await status()).readPolicy, "allow");
  delete user(uid).pluginSettings.openbudget;
  await openBudgetPlugin.onBrokerReady!();
  assert.equal(enrollment, undefined);
  assert.deepEqual(await status(), { connected: false, readPolicy: "each", investmentReadPolicy: "each", signIn: "idle" });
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
  await investmentPolicy("allow");
  await openBudgetPlugin.onReset!({ forgetKeys: false });
  assert.equal(enrollment, undefined);
  assert.deepEqual(await status(), { connected: false, readPolicy: "each", investmentReadPolicy: "each", signIn: "idle" });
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

test("scheduled access requires a grant for the requested data, including for legacy banking permissions", async t => {
  await connect();
  assert.equal(SCHEDULE_DEFAULTS.openbudget, false);
  setScheduledAccess(user(uid), "openbudget", true);
  const denied = await session(t, true);
  assert.ok((await denied.callTool("ask", accounts, {})).isError);
  assert.ok(denied.stoppedFor);
  await policy("allow");
  delete user(uid).pluginSettings.openbudget.investmentReadPolicy;
  await openBudgetPlugin.onBrokerReady!();
  assert.equal((await status()).investmentReadPolicy, "each");
  const allowed = await session(t, true);
  const result = await allowed.callTool("allowed", accounts, {});
  assert.equal(result.isError, false, result.text);
  for (const tool of [holdings, activity, categories]) {
    const blocked = await session(t, true);
    assert.ok((await blocked.callTool("legacy", tool, {})).isError);
    assert.ok(blocked.stoppedFor);
  }
  await investmentPolicy("allow");
  await policy("each");
  assert.ok((await (await session(t, true)).callTool("bank", transactions, {})).isError);
  const portfolio = await (await session(t, true)).callTool("portfolio", holdings, {});
  assert.equal(portfolio.isError, false, portfolio.text);
  await request("connection", "DELETE");
  await connect();
  await policy("allow");
  await investmentPolicy("allow");
  assert.ok((await (await session(t, true)).callTool("off", accounts, {})).isError);
  assert.ok((await (await session(t, true)).callTool("off", holdings, {})).isError);
  assert.equal(sent.length, 2);
});

for (const [locale, yes, no] of [["en", "Yes", "No"], ["pt-BR", "Sim", "Não"], ["bg", "Да", "Не"]] as const) {
  test(`each OpenBudget read has its own voice approval in ${locale}`, async t => {
    await connect();
    user(uid).settings.locale = locale;
    const run = await session(t);
    const localize = translator(locale);
    for (const [tool, args, label, word] of [
      [transactions, filters, "connector.openbudget.transactions", yes],
      [holdings, { ...position, includeClosed: true }, "connector.openbudget.holdingsClosed", yes],
      [categories, {}, "connector.openbudget.investmentCategories", yes],
      [activity, activityFilters, "connector.openbudget.investmentTransactions", no],
    ] as const) {
      const pending = run.callTool("review-" + tool, tool, args, AbortSignal.timeout(4000));
      await tick();
      const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
      assert.ok(card);
      assert.equal(card.app, "openbudget");
      assert.equal(card.account, "accountId" in args ? args.accountId : undefined);
      assert.equal(card.readDuration, "once");
      assert.equal(card.canAlways, true);
      assert.equal(card.remember?.kind, "plugin-read-auto");
      assert.ok(card.fields.some(f => f.value === localize(label)));
      if ("endDate" in args) assert.ok(card.fields.some(f => f.value.includes(filters.endDate)));
      if ("ticker" in args) assert.ok(card.fields.some(f => f.value === position.ticker));
      assert.deepEqual(JSON.parse(card.details ?? "{}"), { operation: tool.slice("openbudget_".length), arguments: args });
      const prompt = approvalPrompt(card, (key, vars) => translate(locale, key, vars), locale);
      assert.doesNotMatch(prompt.speech, /fixture_|2026|Example Grocer|EXMP|includeClosed/);
      const decision = spokenDecision(word, prompt);
      assert.ok(decision);
      assert.ok(run.decide({ partId: card.id, decision, via: "voice" }));
      assert.equal((await pending).isError, word === no);
    }
    assert.equal(sent.length, 3);
    assert.equal((await status()).readPolicy, "each");
    assert.equal((await status()).investmentReadPolicy, "each");
  });
}

test("a spoken brokerage question reaches the account and investment reads and returns the answer to the same chat", { timeout: 8000 }, async t => {
  await connect();
  const state = user(uid);
  const chat = thread();
  state.chats.push(chat);
  const question = "What do I hold in EXMP in my brokerage account and what trades did I make in November 2026?";
  const answer = "You bought five EXMP shares on November 4 and held five as of November 30.";
  registerModelProvider({
    id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
    runTurn: async ({ session }, request) => {
      assert.equal(request.voice, true);
      assert.equal(request.content, question);
      const run = session as RunSession;
      for (const [tool, args, expected] of [
        [accounts, {}, /Checking.*Savings.*Brokerage/],
        [holdings, position, /EXMP.*2026-11-30/],
        [activity, activityFilters, /EXMP.*buy.*2026-11-04/],
      ] as const) {
        const result = await run.callTool(tool, tool, args, t.signal);
        const reply = await modelToolResult(run, tool, result, t.signal);
        assert.ok(reply.content.some(part => part.type === "text" && expected.test(part.text)));
      }
      run.textDelta(answer);
      return { failure: null };
    },
  });
  const cards = new Set<string>();
  const reviewed: string[] = [];
  t.after(subscribe(uid, event => {
    if (event.type !== "part.upsert" || event.chatId !== chat.id) return;
    const card = event.part;
    if (card.type !== "approval" || card.status !== "pending" || cards.has(card.id)) return;
    cards.add(card.id);
    if (card.app === "openbudget" && card.readDuration === "once") reviewed.push(JSON.parse(card.details ?? "{}").operation);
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
  assert.equal(sent.length, 3);
  assert.deepEqual(reviewed, ["list_accounts", "search_investment_holdings", "search_investment_transactions"]);
});

test("Run now can save the exact read permission that stopped an unattended task", async t => {
  await connect();
  setScheduledAccess(user(uid), "openbudget", true);
  const first = await session(t, true);
  assert.ok((await first.callTool("paused", holdings, position)).isError);
  const offer = { kind: "plugin-read-auto", target: { pluginId: "openbudget", policyKey: "investmentReadPolicy", label: "OpenBudget" } };
  assert.deepEqual(first.stoppedFor?.remember, offer);
  assert.equal(sent.length, 0);
  const manual = new RunSession(uid, { ...thread(), scheduledTaskId: "fixture" }, model, [...first.specs.values()]);
  t.after(() => manual.stop());
  const pending = manual.callTool("manual", holdings, position, AbortSignal.timeout(4000));
  await tick();
  const card = manual.current.parts?.find((p): p is ApprovalPart => p.type === "approval");
  assert.ok(card?.scheduled && card.canAlways);
  assert.deepEqual(card.remember, offer);
  assert.equal(manual.decide({ partId: card.id, decision: "approve", via: "voice", always: true }), false);
  assert.ok(manual.decide({ partId: card.id, decision: "approve", via: "click", always: true }));
  assert.equal((await pending).isError, false);
  assert.equal(card.savedConsent, true);
  assert.equal((await status()).readPolicy, "each");
  assert.equal((await (await session(t, true)).callTool("automatic", holdings, position)).isError, false);
  assert.equal((await investmentPolicy("each")).status, 200);
  assert.ok((await (await session(t, true)).callTool("revoked", holdings, position)).isError);
  assert.equal(sent.length, 2);
});

test("remembering a read by click affects only the reviewed OpenBudget scope and can be revoked", async t => {
  await connect();
  const run = await session(t);
  for (const [tool, args, key] of [[holdings, position, "investmentReadPolicy"], [accounts, {}, "readPolicy"]] as const) {
    const pending = run.callTool("grant-" + tool, tool, args, AbortSignal.timeout(4000));
    await tick();
    const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.ok(card);
    assert.deepEqual(card.remember, { kind: "plugin-read-auto", target: { pluginId: "openbudget", policyKey: key, label: "OpenBudget" } });
    assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click", always: true }));
    assert.equal((await pending).isError, false);
    const saved = await status();
    assert.equal(saved[key], "allow");
    assert.equal(saved[key === "readPolicy" ? "investmentReadPolicy" : "readPolicy"], "each");
    assert.equal((await run.callTool("reuse-" + tool, tool, args, AbortSignal.timeout(4000))).isError, false);
    assert.equal((await request("permissions", "PATCH", { [key]: "each" })).status, 200);
    assert.equal((await status())[key], "each");
  }
  assert.equal(sent.length, 4);
});

test("revoking while an OpenBudget approval is open prevents an old card from granting access", async t => {
  await connect();
  const run = await session(t);
  const pending = run.callTool("stale", accounts, {}, AbortSignal.timeout(4000));
  await tick();
  const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(card);
  await policy("each");
  assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click", always: true }));
  assert.equal((await pending).isError, true);
  assert.equal((await status()).readPolicy, "each");
  assert.equal(sent.length, 0);
});

test("a stale Settings view cannot widen either OpenBudget scope after a reconnect or a later edit", async () => {
  await connect();
  const { readVersion } = await status();
  assert.ok(readVersion);
  assert.equal((await request("permissions", "PATCH", { readPolicy: "allow" })).status, 409);
  await policy("each");
  assert.equal((await request("permissions", "PATCH", { readVersion, readPolicy: "allow" })).status, 409);
  const before = await status();
  await request("connection", "DELETE");
  await connect();
  assert.equal((await request("permissions", "PATCH", { readVersion: before.readVersion, investmentReadPolicy: "allow" })).status, 409);
  assert.equal((await status()).investmentReadPolicy, "each");
});
