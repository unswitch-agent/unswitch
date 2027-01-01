// One rule for every card an automatic run leaves behind:
//   it offers Always allow, or it says why nothing can be saved, or the account needs connecting first
//   and saving that choice once is enough: the next automatic run gets past the same step
// Two processes can stop a run. The runtime checks Settings, and the vault checks its own signed rows. Each connector
// is stopped by each of them, saved with a signed click on the stopped card, and run again through the real vault.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { it, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { registerBuiltInPlugins, SERVER_PLUGINS } from "../plugins/index.ts";
import { getBrokerClient, withProviderDispatch } from "../server/broker/client.ts";
import { BrokerComposio } from "../server/broker/composio.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { BrokerOpenBudget } from "../server/broker/openbudget.ts";
import { ProviderProxies } from "../server/broker/provider-proxies.ts";
import { digest } from "../server/broker/read-scopes.ts";
import { callComposioTool } from "../server/connectors/composio/client.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { effectiveAccountScope } from "../server/connectors/composio/operations.ts";
import { registerHealthConnectionProbe, withHealthGate } from "../server/connectors/health-consent.ts";
import { reviewPluginRead } from "../server/connectors/plugin-consent.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { registerToolProvider, type ToolSpec } from "../server/core/tools.ts";
import { claudeCodeMcp, registerActiveRun, unregisterActiveRun } from "../server/engine/claude-code/mcp-server.ts";
import { onRunCompleted, retry, sendMessage, stopRun } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { runScheduledTaskNow } from "../server/schedules/runner.ts";
import { createSchedule } from "../server/schedules/store.ts";
import { PORT } from "../server/security/gate.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { CATALOG_READ_TOOLS } from "../shared/connector-policy-tables.mjs";
import { stopEvidence } from "../shared/schedule-stop.ts";
import { SCHEDULED_PERMISSIONS, scheduledPermission } from "../shared/scheduled-connectors.ts";
import type { ScheduleApproval, ScheduledTask } from "../shared/types.ts";
import { HEALTH_PROVIDERS } from "../shared/types/connections.ts";
import { APP_IDS, isDirectApp, type AppId } from "../shared/types/policy-primitives.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { pairedReadFixture } from "./helpers/paired-read.ts";

const uid = LOCAL_USER;
const model = { provider: "stop-law", id: "fixture", name: "Fixture model" };
const BATCH = "COMPOSIO_MULTI_EXECUTE_TOOL";
const DISPOSITIONS = ["remember", "refused", "oneTimeReason", "connect"] as const;

/** What the card shows. Exactly one of these, or the reader has nothing to do next. */
function disposition(stop: ScheduleApproval | undefined, where: string) {
  const found = DISPOSITIONS.filter(key => stop?.[key] !== undefined);
  assert.equal(found.length, 1, `${where}: ${JSON.stringify(stop)}`);
  return found[0];
}

interface Subject {
  id: string;
  spec: ToolSpec;
  /** Settings let automatic runs read. Nothing here reaches the vault. */
  settings: (allow: boolean) => void;
}

async function fixture(t: TestContext) {
  // Each state saves the vault several times. Surviving a power cut is not what this checks.
  t.mock.method(fs, "fsyncSync", () => {});
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const paired = await pairedReadFixture(t);
  const { broker } = paired;
  registerBuiltInPlugins();
  const state = user(uid);
  for (const id of Object.keys(SERVER_PLUGINS)) state.enabledExtensions[id] = true;
  for (const id of HEALTH_PROVIDERS) state.pluginSettings[id] = {};
  setScheduledAccess(state, "composio", true);
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  for (const op of ["directCaldavOp", "directMacCalendarOp", "directDropboxOp"] as const) t.mock.method(DirectAccounts.prototype, op, async () => ({}));
  // Providers answer only after the vault let the request through.
  for (const proxy of ["handleGarminProxy", "handleOuraProxy"] as const) t.mock.method(ProviderProxies.prototype, proxy, async () => ({ ok: true }));
  t.mock.method(BrokerComposio.prototype, "composioCallTool", async () => ({ text: "OK" }));
  t.mock.method(BrokerOpenBudget.prototype, "callTool", async () => "OK");

  let work: (session: RunSession) => Promise<string | null> = async () => assert.fail("No step to run");
  registerModelProvider({
    id: model.provider, displayName: model.name, order: -99,
    allModels: () => [model], modelInfo: () => model, completeOnce: async () => "", removeKey: async () => {},
    verify: async () => ({ ok: true }), listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "",
      routes: [], status: "ready", models: [model] }),
    runTurn: async ({ session }) => {
      assert.ok(session instanceof RunSession);
      return { failure: await work(session) };
    },
  });
  const specs: ToolSpec[] = [];
  registerToolProvider({ id: "stop-law", tools: () => specs });

  const run = async (task: ScheduledTask, step: typeof work, start: () => unknown = () => runScheduledTaskNow(uid, task.id)) => {
    work = step;
    const finished = new Promise<void>(resolve => { const off = onRunCompleted(() => { off(); resolve(); }); });
    start();
    await finished;
    return task;
  };
  const plan = (name: string) => createSchedule(uid, { name, prompt: "Summarize " + name, model, schedule: { kind: "daily", time: "09:00" } });
  const click = (task: ScheduledTask) => ({ chatId: task.lastRunChatId, permissionId: task.stoppedFor?.permissionId, via: "click",
    ...stopEvidence(task.stoppedFor ?? assert.fail("The run did not stop")) });
  const post = (task: ScheduledTask, body: object) => paired.request(`schedules/${task.id}/permission`, body);
  const { grants } = broker.broker["transactions"];
  // The tests in this file share one vault.
  grants["remove"]([]);
  grants.changes.clear();
  return { ...paired, state, specs, run, plan, click, post, grants };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Every connector with a scheduled read choice, each with one read that crosses the real vault boundary. */
function subjects({ broker, state }: Fixture): Subject[] {
  const vault = <T>(method: string, params: Record<string, unknown>) =>
    withProviderDispatch(() => {}, undefined, () => getBrokerClient().call<T>(method, params), () => "read");
  const spec = (id: string, extra: Partial<ToolSpec>, read: () => Promise<unknown>): ToolSpec => ({
    name: "law_" + id.replaceAll("-", "_"), label: "Read " + id, description: "Read fixture", parameters: {}, readsPrivateData: true, live: true,
    running: () => "Reading", run: async () => { await read(); return { text: "Read", summary: "Read" }; }, ...extra,
  });
  const enrolled: object[] = [];
  const app = (id: AppId): Subject => {
    const direct = isDirectApp(id), accountId = direct ? "local_primary" : "ca_fixture_primary", connectedAt = 128, email = "primary@example.test";
    const account = { app: id, id: "local_primary", connectedAt, email, status: "active" as const, label: "Primary", ...(direct ? {} : { composioId: accountId }) };
    const conn = state.connections.find(c => c.app === id)!;
    Object.assign(conn, { accounts: [account], state: "ready", connectedAt, userDisabled: false, live: true, disconnected: false,
      uninstalled: false, disclosurePolicy: "trust", readPolicy: "each", accountReadGrants: [] });
    const call = () => {
      // The files worker owns iCloud Drive's folder. It has no account call to the vault.
      if (id === "icloud-drive") return Promise.resolve();
      if (!direct) return vault("composio.callTool", { name: "COMPOSIO_MULTI_EXECUTE_TOOL",
        args: { tools: [{ tool_slug: CATALOG_READ_TOOLS[id][0]!, connected_account_id: accountId, arguments: {} }] } });
      if (id === "mac-calendar") return vault("direct.macCalendarOp", { app: id, accountId, connectedAt,
        mac: { op: "list", start: "2026-01-01T00:00:00Z", end: "2026-01-02T00:00:00Z" } });
      if (id === "dropbox") return vault("direct.dropboxOp", { accountId, connectedAt, op: "list", path: "" });
      return id.includes("calendar") ? vault("direct.caldavOp", { app: id, accountId, connectedAt, method: "PROPFIND", url: "https://caldav.icloud.com/" })
        : vault("direct.mailOp", { app: id, accountId, connectedAt, op: "search", args: { query: "fixture" } });
    };
    if (direct) enrolled.push({ ...account, password: "fixture-password", ...(id === "mac-calendar" ? { macCalendar: true, macCalendarId: "fixture-calendar" } : {}) });
    return {
      id, settings: allow => Object.assign(conn, { readPolicy: allow ? "allow" : "each", accountReadGrants: [] }),
      spec: spec(id, { app: id, accountReads: () => [{ app: id, accountId, connectedAt, providerScope: effectiveAccountScope(id, {}), label: email, operation: "read", args: {} }] }, call),
    };
  };
  const health = (id: (typeof HEALTH_PROVIDERS)[number]): Subject => {
    registerHealthConnectionProbe(id, async () => true);
    if (id === "garmin") broker.vault.writeBlob("garmin:auth", { apiKey: "law-device-key-fixture", region: "global" });
    else broker.vault.writeBlob("oura:oauth", { accessToken: "law-access-token-fixture", enrollment: "law-ring", expiresAt: Date.now() + 3_600_000 });
    return {
      id, settings: allow => { state.pluginSettings[id] = { ...state.pluginSettings[id], readPolicy: allow ? "allow" : "chat" }; },
      spec: withHealthGate(id, [spec(id, { pluginId: id }, () => getBrokerClient().call("http." + id, { path: "/sleep" }))])[0]!,
    };
  };
  const budget = (): Subject => {
    broker.vault.writeBlob("openbudget:oauth", { enrollment: "law-budget" });
    state.pluginSettings.openbudget = { enrollment: "law-budget" };
    return {
      id: "openbudget", settings: allow => { state.pluginSettings.openbudget = { enrollment: "law-budget", readPolicy: allow ? "allow" : "each" }; },
      spec: spec("openbudget", { app: "openbudget", pluginId: "openbudget", targetIdentity: () => "law-budget",
        review: (_args, ctx) => reviewPluginRead(ctx, "openbudget", { title: "Read", fields: [] }) },
      () => getBrokerClient().call("openbudget.callTool", { name: "list_accounts", args: {}, enrollment: "law-budget" })),
    };
  };
  const all = [...APP_IDS.map(app), ...HEALTH_PROVIDERS.map(health), budget()];
  broker.vault.writeBlob("direct:accounts", enrolled);
  return all;
}

it("one save on a stopped card is enough for every connector, whichever process stopped the run", { timeout: 120_000 }, async t => {
  const law = await fixture(t);
  const { state, specs, run, plan, click, post, grants } = law;
  const all = subjects(law);
  assert.deepEqual(all.map(s => s.id).sort(), Object.keys(SCHEDULED_PERMISSIONS).filter(id => scheduledPermission(id) === "reads").sort());
  specs.push(...all.map(s => s.spec));
  for (const { id, spec, settings } of all) {
    setScheduledAccess(state, id, true);
    const task = plan(id);
    const step = async (session: RunSession) => {
      const result = await session.callTool("read", spec.name, {});
      return result.isError ? result.text : null;
    };
    for (const stopper of ["runtime", "vault"] as const) {
      if (id === "icloud-drive" && stopper === "vault") continue;
      const where = `${id}, stopped by the ${stopper}`;
      grants["remove"]([]);
      settings(stopper === "vault");
      await run(task, step);
      assert.equal(task.lastRunStatus, "needs-approval", `${where}: ${task.lastError}`);
      assert.equal(disposition(task.stoppedFor, where), stopper === "vault" ? "refused" : "remember", where);
      assert.ok(task.stoppedFor?.permissionId, where + " cannot be saved");
      const saved = await post(task, click(task));
      assert.equal(saved.status, 200, `${where}: ${await saved.text()}`);
      assert.equal(task.stoppedFor?.savedConsent, true, where);
      await run(task, step);
      assert.equal(task.lastRunStatus, "ok", `${where} asked again after Always allow: ${task.lastError ?? JSON.stringify(task.stoppedFor)}`);
      // Saving covers this account's reads, and for health data, automatic runs only.
      for (const row of grants.snapshot().saved) {
        assert.equal(row.accountReads === true || row.provider === "OpenBudget", true, `${where}: ${JSON.stringify(row)}`);
        assert.equal(row.reach, HEALTH_PROVIDERS.some(p => p === id) ? "schedules" : "everywhere", where);
      }
      assert.equal(grants.snapshot().saved.length, id === "icloud-drive" ? 0 : 1, where);
    }
  }
});

it("a model or voice the vault refuses can be saved from the card too", async t => {
  const { broker, run, plan, click, post, grants } = await fixture(t);
  const pi = broker.broker["piModels"];
  t.mock.method(pi, "getModel", (provider: string, id: string) => ({ provider, id }));
  t.mock.method(pi, "completeSimple", async () => ({ role: "assistant", content: [], stopReason: "stop" }));
  t.mock.method(ProviderProxies.prototype, "handleElevenLabsProxy", async () => ({ ok: true }));
  await broker.vault.writeSecret("google", "synthetic-model-key");
  await broker.vault.writeSecret("elevenlabs", "synthetic-voice-key");
  const steps: Record<string, (session: RunSession) => Promise<unknown>> = {
    model: session => session.runModel(() => getBrokerClient().call("llm.completeSimple", { providerId: "google", modelId: "fixture-model",
      context: { messages: [{ role: "user", content: "Summarize the fixture", timestamp: 1 }] } })),
    voice: session => session.runModel(() => getBrokerClient().call("http.elevenlabs", { path: "/v1/text-to-speech/fixture", body: { text: "Fixture" } })),
  };
  for (const [name, work] of Object.entries(steps)) {
    const task = plan(name);
    const step = async (session: RunSession) => { await work(session); return null; };
    await run(task, step);
    assert.equal(disposition(task.stoppedFor, name), "refused");
    const saved = await post(task, click(task));
    assert.equal(saved.status, 200, `${name}: ${await saved.text()}`);
    assert.equal((await run(task, step)).lastRunStatus, "ok", `${name}: ${task.lastError ?? JSON.stringify(task.stoppedFor)}`);
  }
  assert.deepEqual(grants.snapshot().saved.map(row => row.provider).sort(), ["ElevenLabs", "google"]);
});

// The same rule for every kind of change, on every connector, is in connector-permission-coverage.test.ts. This one goes through the
// real route and signature, because an automatic run then acts for the person with nobody watching.
it("an automatic run changes an account only after that exact change was saved for scheduled tasks", { timeout: 30_000 }, async t => {
  const law = await fixture(t);
  const { state, specs, run, plan, click, post, sign, grants } = law;
  subjects(law);
  const gmail = state.connections.find(c => c.app === "gmail")!;
  Object.assign(gmail, { readPolicy: "allow", access: "ask", standing: [], name: "Gmail" });
  for (const id of ["composio", "gmail"]) setScheduledAccess(state, id, true);
  const sent: unknown[] = [];
  t.mock.method(BrokerComposio.prototype, "composioCallTool", async (_name: string, args: Record<string, unknown>) => { sent.push(args); return confirmedBatch(args); });
  specs.push(...composioSpecs(uid, [{ name: BATCH, inputSchema: { type: "object" as const, properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }], callComposioTool));
  const mail = (to: string) => async (session: RunSession) => {
    const result = await session.callTool("send", BATCH, { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", account: "ca_fixture_primary",
      arguments: { recipient_email: to, subject: "Planning", body: "Hello", include_signature: false } }] });
    return result.isError ? result.text : null;
  };
  const friend = mail("friend@example.test"), stranger = mail("stranger@example.test");
  const task = plan("mail");
  const stops = async (step: typeof friend, kind: (typeof DISPOSITIONS)[number], where: string) => {
    sent.length = 0;
    await run(task, step);
    assert.equal(task.lastRunStatus, "needs-approval", `${where}: ${task.lastError}`);
    assert.deepEqual([disposition(task.stoppedFor, where), sent.length], [kind, 0], where);
  };
  const runs = async (where: string) => {
    sent.length = 0;
    await run(task, friend);
    assert.deepEqual([task.lastRunStatus, sent.length], ["ok", 1], `${where}: ${task.lastError ?? JSON.stringify(task.stoppedFor)}`);
  };

  await stops(friend, "remember", "nothing is allowed by default");
  const { changeAccess } = task.stoppedFor ?? {};
  assert.ok(changeAccess);
  assert.deepEqual([changeAccess.schedules, changeAccess.changes], [true, [{ kind: "send", sensitive: { effect: "sendMail", target: "friend@example.test" } }]]);
  for (const [name, change] of Object.entries({
    "chats only": { ...changeAccess, schedules: undefined }, "another account": { ...changeAccess, fingerprint: "0".repeat(64) },
    "another recipient": { ...changeAccess, changes: [{ kind: "send", sensitive: { effect: "sendMail", target: "stranger@example.test" } }] },
    "any recipient": { ...changeAccess, changes: [{ kind: "send", sensitive: { effect: "sendMail", target: null } }] }, "nothing": undefined,
  })) {
    assert.equal((await post(task, { ...click(task), changeAccess: change })).status, 409, name);
    assert.deepEqual([grants.snapshot().saved, gmail.standing], [[], []], name);
  }
  assert.equal((await post(task, click(task))).status, 200);
  assert.deepEqual(grants.snapshot().saved.map(row => [row.provider, row.reach, row.changes?.list]), [["gmail", "everywhere", changeAccess.changes]]);
  await runs("saved from the runtime's card");
  await stops(stranger, "remember", "another recipient");

  await sign("permissions/dispatch", { action: "revoke", permission: grants.snapshot().saved[0] });
  assert.deepEqual(gmail.standing, []);
  await stops(friend, "remember", "revoked");

  // Allowed in a chat. Settings knows about it, and only the vault remembers that it was never meant for automatic runs.
  const { schedules: _schedules, ...chatOnly } = changeAccess;
  await sign("chats/first/decisions", { partId: "part", decision: "approve", always: true, via: "click", changeAccess: chatOnly });
  gmail.standing = [{ kind: "send", accountId: "ca_fixture_primary", connectedAt: 128, sensitive: { effect: "sendMail", target: "friend@example.test" } }];
  await stops(friend, "refused", "saved in a chat");
  assert.deepEqual([task.stoppedFor?.refused?.changes?.list, task.stoppedFor?.kind, task.stoppedFor?.account], [changeAccess.changes, "send", "Primary"]);
  assert.equal((await post(task, click(task))).status, 200);
  assert.deepEqual(grants.snapshot().saved.map(row => row.reach), ["everywhere"], "one row, which now covers both");
  await runs("saved from the vault's card");
});

// Claude Code sends each tool call on a request of its own, and a retry starts from the chat. Both must still reach the vault as the task.
const outsideTheRun = AsyncLocalStorage.snapshot();
async function throughClaude(session: RunSession, name: string, args: object) {
  const token = randomBytes(32).toString("hex"), host = `127.0.0.1:${PORT}`;
  registerActiveRun(token, { session, abort: new AbortController(), queue: Promise.resolve(), calls: new Map() });
  try {
    const answer = await outsideTheRun(() => claudeCodeMcp.request(`http://${host}/${token}`, { method: "POST", headers: { host, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    await answer.json();
  } finally { unregisterActiveRun(token); }
}

it("a permission that covers a task covers it on every engine and however it was started", { timeout: 60_000 }, async t => {
  const law = await fixture(t);
  const { state, specs, run, plan, grants, prompts } = law;
  const garmin = subjects(law).find(s => s.id === "garmin")!;
  const missed: string[] = [];
  let sent = 0;
  t.mock.method(ProviderProxies.prototype, "handleGarminProxy", async () => { sent++; return { ok: true }; });
  t.mock.method(BrokerComposio.prototype, "composioCallTool", async (_name: string, args: Record<string, unknown>) => { sent++; return confirmedBatch(args); });
  specs.push(garmin.spec, ...composioSpecs(uid, [{ name: BATCH, inputSchema: { type: "object" as const, properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }], callComposioTool));
  for (const id of ["composio", "gmail", "garmin"]) setScheduledAccess(state, id, true);
  Object.assign(state.connections.find(c => c.app === "gmail")!, { readPolicy: "allow", access: "write", standing: [], name: "Gmail" });
  // Sharing a result with the chat model is a choice of its own.
  state.settings.modelDisclosure = { memory: "allow", files: "allow", tools: "allow", sensitive: "trust" };
  // Each choice as the vault keeps it. Neither belongs to one chat.
  const choices = {
    "a read allowed for scheduled tasks only": { tool: garmin.spec.name, args: {}, save: () => {
      state.pluginSettings.garmin = { readPolicy: "chat", scheduledReadPolicy: "allow" };
      grants.scheduledSettings("garmin", "allow", undefined, () => true)?.();
    } },
    "a routine edit saved before the vault marked them for tasks": { tool: BATCH,
      args: { tools: [{ tool_slug: "GMAIL_ADD_LABEL_TO_EMAIL", account: "ca_fixture_primary", arguments: { message_id: "msg_fixture_0001", add_label_ids: ["Label_1"] } }] },
      save: () => grants.changes.save({ app: "gmail", fingerprint: digest("ca_fixture_primary"), connectedAt: 128, changes: [{ kind: "write" }] }) },
  };
  for (const [name, { tool, args, save }] of Object.entries(choices)) {
    grants["remove"]([]);
    grants.changes.clear();
    save();
    const saved = grants.snapshot().saved.length;
    assert.equal(saved, 1, name);
    const task = plan(tool);
    for (const engine of ["direct", "claude"] as const) {
      const step = async (session: RunSession) => {
        if (engine === "claude") await throughClaude(session, tool, args);
        else await session.callTool("step", tool, args);
        return null;
      };
      for (const [how, start] of Object.entries({
        "by itself": () => runScheduledTaskNow(uid, task.id),
        "with Run now": () => runScheduledTaskNow(uid, task.id, { manual: true }),
        "with a retry": () => assert.deepEqual(retry(uid, task.lastRunChatId!), { ok: true }),
      })) {
        const where = `${name}, ${engine}, started ${how}`;
        sent = 0;
        prompts.length = 0;
        // A run that waits for a person has failed here too. Stop it, so the list below names it.
        const waiting = setTimeout(() => stopRun(task.lastRunChatId!), 2000);
        try { await run(task, step, start); } finally { clearTimeout(waiting); }
        if (sent !== 1 || prompts.length || task.stoppedFor) missed.push(`${where}: sent ${sent}, asked ${prompts.length}, ${task.stoppedFor?.title}`);
      }
    }
  }
  assert.deepEqual(missed, []);

  // What a person types into the task's chat later is a chat message, and so is its retry. Neither borrows the task's own permissions.
  const { tool, args, save } = choices["a read allowed for scheduled tasks only"];
  grants["remove"]([]);
  save();
  const task = plan("follow-up");
  const step = async (session: RunSession) => { await session.callTool("step", tool, args); return null; };
  await run(task, step);
  const chatId = task.lastRunChatId!;
  let cards = 0;
  const answer = async (session: RunSession) => {
    let ended = false;
    const call = session.callTool("step", tool, args).finally(() => { ended = true; });
    for (; !ended; await nextTurn()) {
      const card = session.current.parts?.find(part => part.type === "approval" && part.status === "pending");
      if (card && session.decide({ partId: card.id, decision: "approve", via: "click" })) cards++;
    }
    await call;
    return null;
  };
  for (const start of [() => sendMessage(uid, chatId, { text: "And the week before?" }), () => retry(uid, chatId)]) {
    sent = prompts.length = 0;
    await run(task, answer, () => assert.deepEqual(start(), { ok: true }));
    assert.equal(cards, 1, "the app asks once, as in any other chat");
    assert.deepEqual([sent, prompts.length], [0, 1], "the vault asks the person");
  }
});

it("a request the vault reviews every time says so and offers nothing to save", async t => {
  const law = await fixture(t);
  const { state, specs, run, plan, post, grants } = law;
  subjects(law);
  setScheduledAccess(state, "gmail", true);
  specs.push({ name: "law_accounts", app: "gmail", label: "Change accounts", description: "Change fixture", parameters: {}, live: true, running: () => "Changing",
    run: async () => { await getBrokerClient().call("composio.callTool", { name: "COMPOSIO_MANAGE_CONNECTIONS", args: { toolkits: ["gmail"] } }); return { text: "Changed", summary: "Changed" }; } });
  const task = plan("accounts");
  await run(task, async session => (await session.callTool("change", "law_accounts", {})).text);
  assert.deepEqual([disposition(task.stoppedFor, "accounts"), task.stoppedFor?.oneTimeReason, task.stoppedFor?.permissionId], ["oneTimeReason", "ungrantable-action", undefined]);
  assert.equal((await post(task, { chatId: task.lastRunChatId, permissionId: "permission_forged", via: "click" })).status, 409);
  assert.deepEqual(grants.snapshot().saved, []);
});

it("only a click on the latest card saves, and only what that card shows", async t => {
  const law = await fixture(t);
  const { broker, state, specs, run, plan, click, post, grants } = law;
  const garmin = subjects(law).find(s => s.id === "garmin")!;
  specs.push(garmin.spec);
  setScheduledAccess(state, "garmin", true);
  garmin.settings(true);
  const step = async (session: RunSession) => (await session.callTool("read", garmin.spec.name, {})).isError ? "Stopped" : null;
  const task = plan("sleep"), other = plan("another");
  await run(task, step);
  const old = click(task);
  await run(task, step);
  const shown = click(task);
  const refused = task.stoppedFor?.refused ?? assert.fail("The vault did not stop this run");
  await run(other, step);
  const rejected: [string, ScheduledTask, object, number][] = [
    ["an earlier card", task, old, 409],
    ["the card of another task", other, shown, 409],
    ["another chat", task, { ...shown, chatId: other.lastRunChatId }, 409],
    ["speech", task, { ...shown, via: "voice" }, 400],
    ["no evidence", task, { chatId: shown.chatId, permissionId: shown.permissionId, via: "click" }, 409],
    ["a wider reach", task, { ...shown, refused: { ...refused, reach: "everywhere" } }, 409],
    ["another provider", task, { ...shown, refused: { ...refused, provider: "oura" } }, 409],
    ["an extra read", task, { ...shown, readAccess: { app: "oura", duration: "chat", scheduled: true } }, 409],
    ["a different kind of evidence", task, { chatId: shown.chatId, permissionId: shown.permissionId, via: "click", budgetRead: "readPolicy" }, 409],
  ];
  for (const [name, target, body, status] of rejected) {
    assert.equal((await post(target, body)).status, status, name);
    assert.deepEqual(grants.snapshot().saved, [], name);
    assert.ok(!target.stoppedFor?.savedConsent, name);
  }
  // A new sign-in is another account. The old card cannot speak for it.
  const enrolled = broker.vault.readBlob("garmin:auth");
  broker.vault.writeBlob("garmin:auth", { apiKey: "another-device-key-fixture", region: "global" });
  assert.equal((await post(task, shown)).status, 409);
  broker.vault.writeBlob("garmin:auth", enrolled);
  // Turning scheduled access off and on again needs a fresh look.
  setScheduledAccess(state, "garmin", false);
  setScheduledAccess(state, "garmin", true);
  assert.equal((await post(task, shown)).status, 409);
  assert.deepEqual(grants.snapshot().saved, []);
  await run(task, step);
  const latest = click(task);
  assert.equal((await post(task, latest)).status, 200);
  assert.equal((await post(task, latest)).status, 409, "one card saves once");
  // Health data keeps separate choices. Saving one for automatic runs leaves chats asking.
  assert.deepEqual(grants.snapshot().saved.map(row => [row.provider, row.reach]), [["http.garmin", "schedules"]]);
  assert.equal((await run(task, step)).lastRunStatus, "ok");
});
