import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { beforeEach, test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Hono } from "hono";
import { openBudgetPlugin } from "../plugins/openbudget/server.ts";
import type { OpenBudgetStatus } from "../plugins/openbudget/types.ts";
import { BrokerClient, getBrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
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
const dateWindow = { startDate: "2026-12-10", limit: 100, endDate: "2026-12-15" };
const trustOffer = { kind: "disclosure-trust", target: { kind: "plugin", pluginId: "openbudget", label: "OpenBudget" } };
const toggle = (enabled: boolean) => setExtensionEnabledAsync(uid, "openbudget", enabled);
const request = (path: string, method = "GET", body?: object) => app.request("/api/plugins/openbudget/" + path, {
  method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
});
const status = async () => (await (await request("status")).json()) as OpenBudgetStatus;
const policy = async (readPolicy: string) => request("permissions", "PATCH", { readPolicy, readVersion: (await status()).readVersion });
const investmentPolicy = async (investmentReadPolicy: string) => request("permissions", "PATCH", { investmentReadPolicy, readVersion: (await status()).readVersion });
const trust = (readVersion?: string) => request("permissions", "PATCH", { disclosurePolicy: "trust", readVersion });
const revokeTrust = () => request("disclosure", "DELETE");
const sent: unknown[] = [];
let failAccountList = false;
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
  assert.deepEqual(saved, { connected: true, readVersion: saved.readVersion, readPolicy: "each", investmentReadPolicy: "each", disclosurePolicy: "ask", signIn: "idle" });
}

beforeEach(async t => {
  assert.ok("mock" in t);
  resetUser(uid);
  sent.length = 0;
  failAccountList = false;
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
          if (failAccountList) throw new Error("Fixture account list failed");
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
  assert.deepEqual(saved, { connected: true, readVersion: saved.readVersion, readPolicy: "each", investmentReadPolicy: "allow", disclosurePolicy: "ask", signIn: "idle" });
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
  assert.deepEqual(await status(), { connected: false, readPolicy: "each", investmentReadPolicy: "each", disclosurePolicy: "ask", signIn: "idle" });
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
  assert.deepEqual(await status(), { connected: false, readPolicy: "each", investmentReadPolicy: "each", disclosurePolicy: "ask", signIn: "idle" });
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

function recordLargePrivateSource(run: RunSession) {
  // Exercise the real evidence limit, including a private identifier beyond the retained prefix.
  run.recordPromptSource("notes", false, Array.from({ length: 4100 }, (_, i) => "fixture_" + (10000 + i)).join(" "));
  assert.equal(user(uid).disclosureEvidence?.[run.chat.id]?.overflow, true);
}

test("a long private conversation preserves the bank and investment read choices for empty OpenBudget lookups", async t => {
  await connect();
  const run = await session(t);
  recordLargePrivateSource(run);
  for (const [tool, policyKey] of [[accounts, "readPolicy"], [categories, "investmentReadPolicy"]] as const) {
    const pending = run.callTool("first-" + tool, tool, {}, AbortSignal.timeout(4000));
    await tick();
    const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.ok(card);
    assert.equal(card.kind, "read");
    assert.equal(card.oneTimeReason, undefined);
    assert.deepEqual(card.remember, { kind: "plugin-read-auto", target: { pluginId: "openbudget", policyKey, label: "OpenBudget" } });
    assert.ok(card.canAlways);
    assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click", always: true }));
    assert.equal((await pending).isError, false);
    assert.equal(card.savedConsent, true);
    assert.equal((await status())[policyKey], "allow");
    if (tool === accounts) assert.equal((await status()).investmentReadPolicy, "each");
  }
  assert.equal(sent.length, 2);
});

test("saved OpenBudget reads do not ask to send {} after private identifier overflow, including unattended runs", async t => {
  await connect();
  await policy("allow");
  await investmentPolicy("allow");
  setScheduledAccess(user(uid), "openbudget", true);
  const run = await session(t);
  recordLargePrivateSource(run);
  for (const tool of [accounts, transactions, holdings, activity, categories]) {
    const pending = run.callTool(tool, tool, {}, AbortSignal.timeout(4000));
    await tick();
    const card = run.current.parts?.find(p => p.type === "approval");
    assert.equal(card, undefined, tool + " has no outgoing filters");
    const result = await pending;
    assert.equal(result.isError, false, result.text);
  }
  const automatic = await session(t, true);
  assert.ok(user(uid).disclosureEvidence?.[automatic.chat.id]?.overflow);
  const result = await automatic.callTool("repeat", accounts, {});
  assert.equal(result.isError, false, result.text);
  assert.equal(automatic.current.stoppedFor, undefined);
  assert.equal(sent.length, 6);
  const accountId = "fixture_14099";
  assert.ok(!run.trackedPrivateTokens.includes(accountId));
  const blocked = await automatic.callTool("untracked-filter", transactions, { accountId });
  assert.equal(blocked.isError, true);
  assert.equal(automatic.stoppedFor?.app, "openbudget");
  assert.equal(sent.length, 6, "a non-empty filter still needs review when evidence is incomplete");
});

test("a failed account list followed by OpenBudget holdings and dated investment transactions uses saved reads", async t => {
  await connect();
  await policy("allow");
  await investmentPolicy("allow");
  const run = await session(t);
  recordLargePrivateSource(run);
  failAccountList = true;
  const failed = await run.callTool("list", accounts, {}, AbortSignal.timeout(4000));
  assert.equal(failed.isError, true);
  assert.deepEqual(sent, [{ name: "list_accounts", args: {}, enrollment }]);
  const lookup = run.callTool("holdings", holdings, { limit: 100 }, AbortSignal.timeout(4000));
  await tick();
  assert.equal(run.current.parts?.find(p => p.type === "approval"), undefined);
  const result = await lookup;
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /EXMP/);
  assert.deepEqual(sent[1], { name: "search_investment_holdings", args: { limit: 100 }, enrollment });
  const trades = run.callTool("trades", activity, dateWindow, AbortSignal.timeout(4000));
  await tick();
  assert.equal(run.current.parts?.find(p => p.type === "approval"), undefined);
  assert.equal((await trades).isError, false);
  assert.deepEqual(sent[2], { name: "search_investment_transactions", args: dateWindow, enrollment });
});

test("bounded OpenBudget controls keep the read opt-in and reuse it in chat and unattended runs", async t => {
  await connect();
  setScheduledAccess(user(uid), "openbudget", true);
  const run = await session(t);
  recordLargePrivateSource(run);
  const localize = translator(user(uid).settings.locale);
  for (const [tool, policyKey, controls] of [
    [transactions, "readPolicy", { startDate: dateWindow.startDate, limit: 1, offset: 0 }],
    [holdings, "investmentReadPolicy", { limit: 100, offset: 100, includeClosed: true }],
    [activity, "investmentReadPolicy", dateWindow],
  ] as const) {
    const name = tool.slice("openbudget_".length);
    const pending = run.callTool("ask-" + tool, tool, controls, AbortSignal.timeout(4000));
    await tick();
    const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.ok(card?.canAlways);
    assert.deepEqual(card.remember, { kind: "plugin-read-auto", target: { pluginId: "openbudget", policyKey, label: "OpenBudget" } });
    assert.deepEqual(JSON.parse(card.details ?? "{}"), { operation: name, arguments: controls });
    assert.ok(!card.fields.some(f => f.label === localize("disclosure.check")), tool + " has no private outgoing filters");
    const before = sent.length;
    assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click", always: true }));
    assert.equal((await pending).isError, false);
    assert.equal(card.savedConsent, true);
    const automatic = await session(t, true);
    const pages = [controls, { limit: 100 }, { offset: 0 }, { limit: 1, offset: 500 }, { offset: 1000000 },
      ...(tool === holdings ? [{ includeClosed: false }, { includeClosed: true, limit: 100 }] :
        [{ startDate: filters.startDate }, { endDate: filters.endDate }, dateWindow, { ...dateWindow, offset: 50 }])];
    for (const next of [run, automatic]) {
      for (const [index, args] of pages.entries()) {
        const result = await next.callTool("repeat-" + tool + index, tool, args, AbortSignal.timeout(4000));
        assert.equal(result.isError, false, result.text);
      }
      assert.equal(next.stoppedFor, undefined);
    }
    assert.deepEqual(sent.slice(before), [controls, ...pages, ...pages].map(args => ({ name, args, enrollment })));
    assert.equal((await request("permissions", "PATCH", { [policyKey]: "each" })).status, 200);
  }
});

test("every valid combination of OpenBudget read arguments either executes with saved reads or offers destination trust", async t => {
  await connect();
  await policy("allow");
  await investmentPolicy("allow");
  setScheduledAccess(user(uid), "openbudget", true);
  const run = await session(t);
  recordLargePrivateSource(run);
  const specs = [...run.specs.values()];
  const search = { accountId: "fixture_14099", cursor: "fixture_page", limit: 100, offset: 20 };
  const ticker = "EXMP";
  const fixtures = {
    [accounts]: {},
    [transactions]: { ...search, ...dateWindow },
    [holdings]: { ...search, ticker, includeClosed: true },
    [activity]: { ...search, ...dateWindow, ticker },
    [categories]: {},
  };
  assert.deepEqual(specs.map(s => s.name).filter(n => n.startsWith("openbudget_")).sort(), Object.keys(fixtures).sort());
  let cases = 0;
  for (const [tool, values] of Object.entries(fixtures)) {
    const schema = run.specs.get(tool)?.parameters;
    assert.ok(schema && "properties" in schema && schema.properties && typeof schema.properties === "object");
    assert.deepEqual(Object.keys(schema.properties).sort(), Object.keys(values).sort(), tool);
    const fields = Object.entries(values);
    for (let mask = 0; mask < 2 ** fields.length; mask++) {
      const args = Object.fromEntries(fields.filter((_, i) => mask & (1 << i)));
      if ("cursor" in args && "offset" in args) continue;
      const automatic = new RunSession(uid, thread(), model, specs, { unattended: true });
      const label = tool + " " + JSON.stringify(args);
      const before = sent.length;
      try {
        const result = await automatic.callTool("subset-" + cases++, tool, args);
        if ("accountId" in args || "ticker" in args || "cursor" in args) {
          assert.equal(result.isError, true, label);
          assert.deepEqual(automatic.stoppedFor?.remember, trustOffer, label);
          assert.equal(sent.length, before, label);
        } else {
          assert.equal(result.isError, false, label + " " + result.text);
          assert.equal(automatic.stoppedFor, undefined, label);
          assert.deepEqual(sent.slice(before), [{ name: tool.slice("openbudget_".length), args, enrollment }], label);
        }
      } finally { automatic.stop(); }
    }
  }
  assert.equal(cases, 194);
});

test("OpenBudget paging options never exempt private filters or permit invalid controls", async t => {
  await connect();
  await policy("allow");
  await investmentPolicy("allow");
  setScheduledAccess(user(uid), "openbudget", true);
  const run = await session(t);
  run.recordPromptSource("notes", false, "629831");
  const checkTrackedOffset = async () => {
    const automatic = await session(t, true);
    assert.ok(automatic.trackedPrivateTokens.includes("629831"));
    const result = await automatic.callTool("matched-offset", holdings, { limit: 100, offset: 629831 });
    assert.equal(result.isError, true);
    assert.ok(automatic.stoppedFor?.fields?.some(field => field.value.includes("629831")));
    assert.deepEqual(automatic.stoppedFor?.remember, trustOffer);
  };
  await checkTrackedOffset();
  recordLargePrivateSource(run);
  await checkTrackedOffset();
  const privateId = "fixture_14099";
  for (const [tool, args] of [
    [transactions, { limit: 100, accountId: privateId }],
    [transactions, { ...dateWindow, accountId: privateId }],
    [holdings, { includeClosed: false, limit: 100, ticker: privateId }],
    [activity, { limit: 100, cursor: privateId }],
    [activity, { ...dateWindow, offset: 10, ticker: privateId }],
  ] as const) {
    const automatic = await session(t, true);
    const result = await automatic.callTool("private", tool, args);
    assert.equal(result.isError, true, tool);
    assert.equal(automatic.stoppedFor?.app, "openbudget");
    assert.ok(automatic.stoppedFor.fields?.some(f => f.value.includes(privateId)), tool);
    assert.deepEqual(automatic.stoppedFor.remember, trustOffer);
  }
  for (const [tool, args] of [
    [accounts, { limit: 100 }], [categories, { offset: 0 }], [transactions, { limit: 101 }],
    [holdings, { limit: "100" }], [holdings, { includeClosed: "true" }], [activity, { offset: -1 }],
    [activity, { offset: 1000001 }], [activity, { offset: 0, cursor: privateId }],
    [holdings, dateWindow], [transactions, { startDate: "2026-02-30" }],
    [activity, { ...dateWindow, startDate: "2026-12-16" }], [activity, { endDate: "2026-12-15 " + privateId }],
  ] as const) {
    const result = await run.callTool("bad-" + JSON.stringify(args), tool, args, AbortSignal.timeout(4000));
    assert.equal(result.isError, true, tool);
  }
  assert.ok(!run.current.parts?.some(p => p.type === "approval"));
  assert.deepEqual(sent, []);
});

test("saved bank reads cannot silently send a private identifier from another source as an OpenBudget filter", async t => {
  await connect();
  const run = await session(t);
  const accountId = "fixture_13001";
  run.recordPromptSource("notes", false, accountId);
  assert.ok(run.trackedPrivateTokens.includes(accountId));
  const initial = run.callTool("first", transactions, { accountId }, AbortSignal.timeout(4000));
  await tick();
  const read = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(read?.canAlways);
  assert.deepEqual(read.remember, { kind: "plugin-read-auto", target: { pluginId: "openbudget", policyKey: "readPolicy", label: "OpenBudget" } });
  assert.equal(read.disclosureTrustTarget, undefined);
  assert.equal(read.account, accountId);
  assert.deepEqual(JSON.parse(read.details ?? "{}"), { operation: "search_transactions", arguments: { accountId } });
  const localize = translator(user(uid).settings.locale);
  assert.ok(read.fields.some(field => field.label === localize("disclosure.check") && field.value === localize("disclosure.readOnly")));
  assert.equal(sent.length, 0);
  assert.ok(run.decide({ partId: read.id, decision: "approve", via: "click", always: true }));
  const result = await initial;
  assert.equal(result.isError, false, result.text);
  assert.equal(read.savedConsent, true);
  assert.equal((await status()).readPolicy, "allow");
  assert.deepEqual(sent, [{ name: "search_transactions", args: { accountId }, enrollment }]);

  const pending = run.callTool("filtered", transactions, { accountId }, AbortSignal.timeout(4000));
  await tick();
  const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.equal(card?.reason, "read-disclosure");
  assert.deepEqual(card.remember, trustOffer);
  assert.ok(card.fields.some(field => field.value.includes(accountId)));
  assert.ok(run.decide({ partId: card.id, decision: "deny", via: "click" }));
  assert.equal((await pending).isError, true);
  assert.equal(sent.length, 1);
  assert.equal((await status()).readPolicy, "allow");
  assert.equal((await status()).disclosurePolicy, "ask");
});

async function disclosureCard(run: RunSession, id: string, args: Record<string, unknown>) {
  const pending = run.callTool(id, activity, args, AbortSignal.timeout(4000));
  await tick();
  const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(card?.canAlways, id);
  assert.equal(card.reason, "read-disclosure");
  assert.equal(card.oneTimeReason, undefined);
  assert.deepEqual(card.remember, trustOffer);
  assert.deepEqual(JSON.parse(card.details ?? "{}"), args);
  return { pending, card };
}

test("OpenBudget destination trust requires a click, survives restart, and grants no banking access", async t => {
  await connect();
  await investmentPolicy("allow");
  setScheduledAccess(user(uid), "openbudget", true);
  const args = { ...dateWindow, ticker: "EXMP", cursor: "fixture_page" };
  const run = await session(t);
  recordLargePrivateSource(run);
  const voice = await disclosureCard(run, "spoken", args);
  assert.equal(run.decide({ partId: voice.card.id, decision: "approve", via: "voice", always: true }), false);
  assert.ok(run.decide({ partId: voice.card.id, decision: "approve", via: "voice" }));
  assert.equal((await voice.pending).isError, false);
  assert.equal(voice.card.savedConsent, false);
  assert.equal((await status()).disclosurePolicy, "ask");
  const click = await disclosureCard(run, "save", args);
  assert.ok(run.decide({ partId: click.card.id, decision: "approve", via: "click", always: true }));
  const result = await click.pending;
  assert.equal(result.isError, false, result.text);
  assert.equal(click.card.savedConsent, true);
  assert.equal((await status()).disclosurePolicy, "trust");
  assert.equal((await status()).readPolicy, "each");
  assert.equal((await run.callTool("again", activity, args, AbortSignal.timeout(4000))).isError, false);
  run.stop();
  _reloadFromDiskForTest();
  await openBudgetPlugin.onBrokerReady!();
  const scheduled = await session(t, true);
  assert.equal((await scheduled.callTool("scheduled", activity, args)).isError, false);
  assert.equal((await scheduled.callTool("bank", accounts, {})).isError, true);
  assert.deepEqual(scheduled.stoppedFor?.remember, { kind: "plugin-read-auto", target: { pluginId: "openbudget", policyKey: "readPolicy", label: "OpenBudget" } });
  assert.equal((await revokeTrust()).status, 200);
  assert.equal((await status()).disclosurePolicy, "ask");
  assert.equal((await status()).investmentReadPolicy, "allow");
  const revoked = await session(t, true);
  assert.equal((await revoked.callTool("revoked", activity, args)).isError, true);
  assert.deepEqual(revoked.stoppedFor?.remember, trustOffer);
  assert.deepEqual(sent, Array.from({ length: 4 }, () => ({ name: "search_investment_transactions", args, enrollment })));
});

test("OpenBudget rejects stale settings, open cards and queued filters after revocation or account replacement", async t => {
  await connect();
  const initial = await status();
  assert.equal((await trust()).status, 409);
  await investmentPolicy("allow");
  assert.equal((await trust(initial.readVersion)).status, 409);
  const run = await session(t);
  const args = { ...dateWindow, accountId: "fixture_14099" };
  recordLargePrivateSource(run);
  const first = await disclosureCard(run, "pending", args);
  assert.equal((await revokeTrust()).status, 200);
  assert.ok(run.decide({ partId: first.card.id, decision: "approve", via: "click", always: true }));
  assert.equal((await first.pending).isError, true);
  assert.equal(first.card.status, "expired");
  assert.equal((await status()).disclosurePolicy, "ask");
  const current = await status();
  assert.equal((await trust(current.readVersion)).status, 200);
  assert.equal((await status()).disclosurePolicy, "trust");
  assert.equal(await run.gate("queued", activity, args, AbortSignal.timeout(4000)), null);
  assert.equal((await request("permissions", "PATCH", { disclosurePolicy: "ask" })).status, 200);
  assert.equal((await run.execute("queued", activity, args)).isError, true);
  assert.equal((await trust(current.readVersion)).status, 409);

  const stale = await disclosureCard(run, "replaced", args);
  const old = await status();
  enrollment = "replacement";
  assert.ok(run.decide({ partId: stale.card.id, decision: "approve", via: "click", always: true }));
  assert.equal((await stale.pending).isError, true);
  assert.equal(stale.card.status, "expired");
  assert.equal((await status()).connected, false);
  await connect();
  assert.equal((await trust(old.readVersion)).status, 409);
  assert.equal((await status()).disclosurePolicy, "ask");
  assert.deepEqual(sent, []);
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

test("a failed status lookup never reports a working OpenBudget sign-in as missing", async t => {
  await connect();
  await policy("allow");
  const run = await session(t);
  const client = getBrokerClient();
  const call = client.call.bind(client);
  let failing = true;
  t.mock.method(client, "call", (method: string, ...rest: [Record<string, unknown>?, object?]) =>
    failing && method === "openbudget.status" ? Promise.reject(new Error("The credential vault is locked.")) : call(method, ...rest));
  assert.equal((await status()).connected, true);
  assert.equal((await run.callTool("busy", accounts, {})).isError, false);
  // The app can start before the vault is unlocked. The saved sign-in and choices must survive that too.
  await openBudgetPlugin.onBrokerReady!();
  assert.equal(enrollment, "enrollment-" + attempt);
  assert.equal((await status()).readPolicy, "allow");
  assert.equal((await run.callTool("restarted", accounts, {})).isError, false);
  // An answer that the account is gone is still final.
  failing = false;
  enrollment = undefined;
  assert.equal((await status()).connected, false);
  assert.equal((await run.callTool("gone", accounts, {})).isError, true);
});

test("signing in again keeps the current OpenBudget account until the new sign-in is complete", async () => {
  await connect();
  await policy("allow");
  const first = enrollment;
  const again = () => request("oauth/start", "POST", { again: true });
  assert.equal((await request("oauth/start", "POST")).status, 409);
  assert.equal((await again()).status, 200);
  assert.deepEqual([(await status()).connected, (await status()).signIn, (await status()).readPolicy], [true, "waiting", "allow"]);
  await request("oauth/pending", "DELETE");
  finish!();
  await tick();
  assert.deepEqual([enrollment, (await status()).connected, (await status()).readPolicy], [first, true, "allow"]);
  assert.equal((await again()).status, 200);
  finish!();
  await tick();
  assert.notEqual(enrollment, first);
  // The new sign-in may be a different profile, so it starts without the earlier choices.
  assert.deepEqual([(await status()).connected, (await status()).signIn, (await status()).readPolicy], [true, "idle", "each"]);
});
