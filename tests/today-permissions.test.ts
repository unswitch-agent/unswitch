import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Hono } from "hono";
import type { TodaySettings } from "../shared/types.ts";
import type { DispatchPermission } from "../shared/dispatch-permissions.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { MacCalendar } from "../server/broker/mac-calendar.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { registerDirectConnectors, syncDirectAccountsFromBroker } from "../server/connectors/direct/index.ts";
import { onRunCompleted } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER as uid, resetUser, user } from "../server/store/db.ts";
import { reviewToday, tickToday } from "../server/today/runner.ts";
import { emptyToday, setTodaySettings } from "../server/today/store.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

registerDirectConnectors();

const model = { provider: "today-permission-fixture", id: "local", name: "Fixture" };
const calendar = { id: "1".repeat(64), title: "Work", source: "Fixture", writable: true };

const dates = { start: "2026-09-03T10:00:00Z", end: "2026-09-03T11:00:00Z" };

// The broker here is the real one. Every card it would show is counted, so a repeated
// prompt, a missing "always" or an unbound automatic run fails the test.
async function setup(t: TestContext, choice: { value: "always" | "once" | "deny" }) {
  resetUser(uid);
  const prompts: DispatchPermission[] = [];
  const harness = startTestBroker({ reviewPermissionForTest: async card => { prompts.push(card); return choice.value; } });
  t.after(harness.close);
  t.mock.method(MacCalendar.prototype, "available", () => true);
  const calendarReads = t.mock.fn();
  t.mock.method(MacCalendar.prototype, "run", async (request: { op: string }) => {
    if (request.op === "calendars") return { calendars: [calendar] };
    if (request.op !== "list") return { ok: true };
    calendarReads();
    return { events: [] };
  });
  const mail = t.mock.method(DirectAccounts.prototype, "directMailOp", async () => []);
  await harness.client.call("direct.upsertAccount", { app: "imap-mail",
    imapHost: "in.example.test", smtpHost: "out.example.test", email: "reader@example.test", password: "fixture-password" });
  const api = new Hono();
  api.use("/api/*", sameOriginOnly);
  api.use("/api/*", sessionOnly);
  api.route("/api", sessionRoutes);
  api.route("/api", connectionRoutes);
  const browser = await pairTestBrowser(api, "http://localhost:" + PORT, harness.broker.mintPairingToken());
  const post = async (path: string, body: object) => (await browser.request("/api/connections/mac-calendar/" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  await post("connect", { id: (await post("calendars", {})).calendars[0].id, alias: "Work" });
  assert.ok(await syncDirectAccountsFromBroker());
  const state = user(uid);
  const accounts: TodaySettings["accounts"] = [];
  for (const app of ["imap-mail", "mac-calendar"] as const) {
    const conn = state.connections.find(c => c.app === app)!;
    const rows = await harness.client.call<NonNullable<typeof conn.accounts>>("direct.listAccounts", { app });
    Object.assign(conn, { state: "ready", accounts: rows, readPolicy: "allow", disconnected: false, uninstalled: false });
    setScheduledAccess(state, app, true);
    accounts.push({ app, accountId: rows[0]!.id, connectedAt: rows[0]!.connectedAt! });
  }
  const results: { text: string; isError?: boolean }[] = [];
  const turn: { before?: () => Promise<unknown> } = {};
  registerModelProvider({
    id: model.provider, displayName: model.name, localOnly: true, order: -99,
    runTurn: async ({ session }) => {
      assert.ok(session instanceof RunSession);
      try {
        await turn.before?.();
      } catch (error) {
        return { failure: error instanceof Error ? error.message : "Unexpected failure" };
      }
      results.push(await session.callTool("mail", "imap_mail_search", { unread_only: true, account: accounts[0]!.accountId }));
      if (!results.at(-1)!.isError) results.push(await session.callTool("calendar", "mac_calendar_list_events", { ...dates, account: accounts[1]!.accountId }));
      if (!results.at(-1)!.isError) await session.callTool("report", "today_report", { items: [] });
      return { failure: null };
    },
    allModels: () => [model], modelInfo: () => model, completeOnce: async () => "", removeKey: async () => {},
    verify: async () => ({ ok: true }), listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "",
      routes: [], status: "ready", models: [model] }),
  });
  state.settings.defaultModel = model;
  setTodaySettings(uid, { ...emptyToday().settings, enabled: true, memory: true, accounts }, 0, Date.now());
  const data = state.today!;
  const finished = async (start: () => unknown) => {
    const done = new Promise<void>(resolve => { const off = onRunCompleted(() => { off(); resolve(); }); });
    await start();
    await done;
    return data.runs[0]!;
  };
  const automatic = () => finished(() => {
    data.pending = [{ projectId: null, kind: "check", manual: false }];
    tickToday(uid);
  });
  const review = (chatId: string) => finished(() => reviewToday(uid, undefined, chatId));
  return { prompts, mail, calendarReads, results, data, automatic, review, finished, harness, turn };
}

test("one Always allow while reviewing Today covers every later automatic run", { timeout: 8_000 }, async t => {
  const choice: { value: "always" | "once" | "deny" } = { value: "always" };
  const f = await setup(t, choice);
  const first = await f.automatic();
  assert.equal(first.status, "needs-approval", JSON.stringify([first, f.results]));
  assert.equal(f.mail.mock.callCount(), 0);
  assert.equal(f.prompts.length, 0, "an automatic run never opens a card");
  assert.ok(f.data.items.some(item => item.kind === "attention"));

  assert.equal((await f.review(first.chatId)).status, "done", JSON.stringify(f.results));
  assert.equal(f.prompts.length, 2, "one card for each account");
  for (const card of f.prompts) {
    assert.equal(card.task, "today");
    assert.ok(!card.onceOnly, "the card offers Always allow");
  }
  for (let i = 0; i < 3; i++) assert.equal((await f.automatic()).status, "done", JSON.stringify(f.results.at(-1)));
  assert.equal(f.prompts.length, 2, "the saved choice is never asked again");
  assert.equal(f.mail.mock.callCount(), 4);
  assert.equal(f.calendarReads.mock.callCount(), 4);

  // The permission belongs to the account. Changing what else Today checks does not ask about it again.
  f.data.settings.notes = true;
  assert.equal((await f.automatic()).status, "done", JSON.stringify(f.results.at(-1)));
  assert.equal(f.prompts.length, 2);
});

test("the button on a stopped Today run starts the review that asks", { timeout: 8_000 }, async t => {
  const f = await setup(t, { value: "always" });
  const stopped = await f.automatic();
  let body: { chatId?: string } = {};
  const retry = (id: string) => chatRoutes.request("/chats/" + id + "/retry", { method: "POST" });
  const reviewed = await f.finished(async () => {
    const response = await retry(stopped.chatId);
    assert.equal(response.status, 202, "the card can be answered");
    body = await response.json();
    assert.notEqual(body.chatId, stopped.chatId, "a review runs in a new chat");
  });
  assert.equal(reviewed.status, "done", JSON.stringify(f.results));
  assert.equal(body.chatId, reviewed.chatId, "the browser is told where the card is");
  assert.equal(f.prompts.length, 2, "one card for each account, each with Always allow");
  assert.equal((await f.automatic()).status, "done");
  assert.equal(f.prompts.length, 2);
  assert.equal((await retry(reviewed.chatId)).status, 409, "a finished run has nothing to approve");
});

test("a denied model request in Today says so and can be tried again from its card", { timeout: 8_000 }, async t => {
  const choice: { value: "always" | "once" | "deny" } = { value: "deny" };
  const f = await setup(t, choice);
  await f.harness.vault.writeSecret("openrouter", "synthetic-model-key");
  const reply = { role: "assistant", content: [{ type: "text", text: "ready" }], stopReason: "stop" };
  const sent = t.mock.method(f.harness.broker["piModels"], "streamSimple", () => ({
    async *[Symbol.asyncIterator]() { yield { type: "text_delta", delta: "ready" }; }, async result() { return reply; } }));
  // The turn asks the real vault process for the model, as an online model does.
  f.turn.before = () => f.harness.client.call("llm.streamSimple", { providerId: "openrouter", modelId: "google/gemini-4-neon",
    context: { messages: [{ role: "user", content: "Fixture", timestamp: 1 }] } });
  const stopped = await f.automatic();
  assert.equal(stopped.status, "needs-approval");
  const denied = await f.review(stopped.chatId);
  assert.equal(denied.status, "error");
  const card = user(uid).messages[denied.chatId]!.find(m => m.error)!.error!;
  assert.equal(card.title, "This request was not approved");
  assert.doesNotMatch(card.title + card.detail, /denied access/);
  assert.equal(sent.mock.callCount(), 0);

  choice.value = "always";
  const again = await f.finished(async () => {
    const response = await chatRoutes.request("/chats/" + denied.chatId + "/retry", { method: "POST" });
    assert.equal(response.status, 202, "a failed run can be tried again");
    assert.equal((await chatRoutes.request("/chats/" + denied.chatId + "/retry", { method: "POST" })).status, 409, "one run at a time");
  });
  assert.equal(again.status, "done", JSON.stringify(f.results));
  assert.equal(sent.mock.callCount(), 1);
  const asked = f.prompts.length;
  assert.equal((await f.automatic()).status, "done");
  assert.equal(f.prompts.length, asked, "Always allow covers the next automatic run");
});

test("allowing Today once does not cover the next automatic run", { timeout: 8_000 }, async t => {
  const f = await setup(t, { value: "once" });
  const first = await f.automatic();
  assert.equal((await f.review(first.chatId)).status, "done", JSON.stringify(f.results));
  assert.equal((await f.automatic()).status, "needs-approval");
  assert.equal(f.mail.mock.callCount(), 1);
});

test("every automatic chat run is started under a task the user can approve", () => {
  const starters: string[] = [];
  for (const file of globSync(["server/**/*.ts", "plugins/**/*.ts"], { exclude: ["server/disclosure/build/**"] })) {
    const source = readFileSync(file, "utf8");
    for (const { index } of source.matchAll(/\bsendMessage\(/g)) {
      const call = source.slice(index, source.indexOf(";", index));
      if (!/\bunattended\b/.test(call) || source.slice(0, index).endsWith("export function ")) continue;
      starters.push(file.replaceAll("\\", "/"));
      assert.match(source.slice(Math.max(0, index - 200), index), /withScheduledDispatch\([^;]*$/, file);
    }
  }
  assert.deepEqual(starters.sort(), ["server/schedules/runner.ts", "server/today/runner.ts"]);
});
