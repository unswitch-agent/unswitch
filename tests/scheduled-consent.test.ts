import assert from "node:assert/strict";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { composioSpecs, reviewComposioMetadata } from "../server/connectors/composio/index.ts";
import { composioDisclosureSettings } from "../server/connectors/composio/policy.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { registerToolProvider } from "../server/core/tools.ts";
import { onRunCompleted } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { scheduleRoutes } from "../server/routes/schedules.ts";
import { refreshScheduleDisclosureOffers } from "../server/schedules/consent.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { runScheduledTaskNow } from "../server/schedules/runner.ts";
import { createSchedule, updateSchedule } from "../server/schedules/store.ts";
import { _reloadFromDiskForTest, DATA_DIR, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { stopEvidence } from "../shared/schedule-stop.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { pairedReadFixture } from "./helpers/paired-read.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

const model = { provider: "scheduled-consent", id: "test", name: "Fixture" };
const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const discovery = "COMPOSIO_SEARCH_TOOLS";
const lookup = { queries: [{ use_case: "Update the title of a Google Slides presentation" }] };
const presentationId = "fixture-2026-Slides-01";
const slides = () => user(LOCAL_USER).connections.find(conn => conn.app === "google-slides")!;
const delivered: Record<string, unknown>[] = [];

beforeEach(() => {
  resetUser(LOCAL_USER);
  delivered.length = 0;
  Object.assign(slides(), {
    state: "ready", live: true, access: "read", readPolicy: "allow", disclosurePolicy: "ask",
    accounts: [
      { id: "work", composioId: "ca_slides_work", connectedAt: 10, status: "active", alias: "Work", label: "work@example.test" },
      { id: "home", composioId: "ca_slides_home", connectedAt: 20, status: "active", alias: "Home", label: "home@example.test" },
    ],
  });
  registerToolProvider({
    id: "scheduled-slides",
    tools: () => composioSpecs(LOCAL_USER, [
      { name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } },
      { name: discovery, inputSchema: { type: "object", properties: { queries: { type: "array" } } } },
    ], async (name, payload) => {
      delivered.push(payload);
      if (name === discovery) return { text: "OK", structured: { successful: true, data: {} } };
      return confirmedBatch(payload);
    }),
  });
  registerModelProvider({
    id: model.provider, displayName: model.name, order: -99,
    allModels: () => [model], modelInfo: () => model, completeOnce: async () => "", removeKey: async () => {},
    verify: async () => ({ ok: true }), listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "",
      routes: [], status: "ready", models: [model] }),
    runTurn: async ({ session }, mode) => {
      assert.ok(session instanceof RunSession && session.unattended);
      // A presentation ID from another private source triggers the real lookup disclosure check.
      session.recordPromptSource("notes", false, presentationId);
      if (mode.request.startsWith("Summarize ")) {
        return { failure: await session.reviewModelDisclosure({ note: presentationId }) };
      }
      if (mode.request.startsWith("Schedule ")) {
        const result = await session.callTool("create", "schedules_create", {
          name: "Review slides", prompt: "Review my slides", kind: "daily", time: "10:00",
        });
        return { failure: result.isError ? result.text : null };
      }
      if (mode.request.startsWith("Find tools ")) {
        const result = await session.callTool("discover", discovery, lookup);
        return { failure: result.isError ? result.text : null };
      }
      const account = mode.request.includes("Home") ? "Home" : "Work";
      const step = mode.request.startsWith("Edit ")
        ? { tool_slug: "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE", account, arguments: {
          presentationId, requests: [{ insertText: { objectId: "title", text: "Meeting", insertionIndex: 0 } }],
        } }
        : { tool_slug: "GOOGLESLIDES_PRESENTATIONS_GET", account, arguments: { presentationId } };
      const result = await session.callTool("slides", batch, { tools: [step] });
      return { failure: result.isError ? result.text : null };
    },
  });
});

const schedule = (account = "Work", action = "Look up") => createSchedule(LOCAL_USER, {
  name: "Daily slides", prompt: `${action} the ${account} presentation from my notes.`, model,
  schedule: { kind: "daily", time: "09:00" },
});

async function run(taskId: string) {
  const finished = new Promise<void>(resolve => {
    const unsubscribe = onRunCompleted(() => { unsubscribe(); resolve(); });
  });
  const { task, chat } = runScheduledTaskNow(LOCAL_USER, taskId);
  await finished;
  assert.notEqual(task.lastRunStatus, "error", task.lastError);
  assert.deepEqual(user(LOCAL_USER).messages[chat.id].at(-1)?.stoppedFor, task.stoppedFor);
  return task;
}

async function stopped(taskId: string) {
  const task = await run(taskId);
  assert.equal(task.lastRunStatus, "needs-approval");
  assert.ok(task.lastRunChatId);
  assert.ok(task.stoppedFor?.permissionId, `Missing save action for ${JSON.stringify(task.stoppedFor?.remember)}`);
  return { chatId: task.lastRunChatId, permissionId: task.stoppedFor.permissionId, via: "click" };
}

const save = (id: string, body: object) => scheduleRoutes.request(`/schedules/${id}/permission`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

test("saving a stopped Slides lookup grants only destination trust, without replay, and survives a restart until revoked", async () => {
  const task = schedule();
  const click = await stopped(task.id);
  assert.deepEqual(task.stoppedFor?.remember, {
    kind: "disclosure-trust", target: { kind: "connection", app: "google-slides", label: "Google Slides" },
  });
  assert.equal(task.stoppedFor?.kind, "read");
  assert.ok(task.stoppedFor.fields.some(field => field.value.includes(presentationId)));
  const response = await save(task.id, click);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(task.runCount, 1);
  assert.equal(user(LOCAL_USER).messages[click.chatId].at(-1)?.stoppedFor?.savedConsent, true);
  assert.equal(task.stoppedFor.savedConsent, true);
  assert.equal(task.stoppedFor.permissionId, undefined);
  assert.equal(delivered.length, 0);
  assert.equal(slides().disclosurePolicy, "trust");
  assert.equal(slides().access, "read");
  assert.deepEqual(slides().standing, []);
  assert.deepEqual(slides().accountReadGrants ?? [], []);
  assert.equal((await save(task.id, click)).status, 409);

  _reloadFromDiskForTest();
  assert.equal(slides().disclosurePolicy, "trust");
  assert.equal((await run(task.id)).lastRunStatus, "ok");
  assert.equal(delivered.length, 1);
  const revoke = await connectionRoutes.request("/connections/google-slides", {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ disclosurePolicy: "ask" }),
  });
  assert.equal(revoke.status, 200);
  await stopped(task.id);
  assert.equal(delivered.length, 1);
  assert.equal((await save(task.id, click)).status, 409);
  assert.notEqual(slides().disclosurePolicy, "trust");
});

test("only a click on the latest permission for the matching task, chat and unchanged enrollment can save trust", async () => {
  const task = schedule();
  const previous = await stopped(task.id);
  const click = await stopped(task.id);
  assert.equal(user(LOCAL_USER).messages[previous.chatId].at(-1)?.stoppedFor?.permissionId, undefined);
  const other = schedule("Home");
  const otherClick = await stopped(other.id);
  for (const via of [undefined, "voice"]) {
    assert.equal((await save(task.id, { ...click, via })).status, 400);
  }
  const forged = { ...click, remember: { kind: "standing", app: "gmail" } };
  assert.equal((await save(task.id, forged)).status, 400);
  assert.equal((await save(task.id, previous)).status, 409);
  assert.equal((await save(other.id, click)).status, 409);
  assert.equal((await save(task.id, { ...click, chatId: otherClick.chatId })).status, 409);
  assert.equal((await save(task.id, { ...click, permissionId: otherClick.permissionId })).status, 409);
  slides().accounts![0].connectedAt = 11;
  assert.equal((await save(task.id, click)).status, 409);
  assert.notEqual(slides().disclosurePolicy, "trust");
  assert.equal(delivered.length, 0);
});

test("changing the task or revoking and re-enabling scheduled access invalidates the stopped permission", async () => {
  const task = schedule();
  const old = await stopped(task.id);
  updateSchedule(LOCAL_USER, task.id, { prompt: "Look up the Home presentation from my notes." });
  assert.equal((await save(task.id, old)).status, 409);
  const click = await stopped(task.id);
  setScheduledAccess(user(LOCAL_USER), "google-slides", false);
  setScheduledAccess(user(LOCAL_USER), "google-slides", true);
  assert.equal((await save(task.id, click)).status, 409);
  assert.notEqual(slides().disclosurePolicy, "trust");
});

test("a failed permission write leaves the stopped lookup untrusted with no saved receipt", async () => {
  const task = schedule();
  const click = await stopped(task.id);
  flush();
  const restore = rejectReplacement(join(DATA_DIR, "state.json"));
  try {
    assert.equal((await save(task.id, click)).status, 500);
    assert.notEqual(slides().disclosurePolicy, "trust");
    assert.ok(!task.stoppedFor?.savedConsent);
    assert.ok(!user(LOCAL_USER).messages[click.chatId].at(-1)?.stoppedFor?.savedConsent);
    assert.equal(delivered.length, 0);
  } finally { restore(); }
  const fresh = await stopped(task.id);
  assert.equal((await save(task.id, fresh)).status, 200);
  assert.equal(slides().disclosurePolicy, "trust");
});

test("saving a scheduled read is account-specific and leaves the lookup disclosure review independent", async t => {
  const { broker, request } = await pairedReadFixture(t);
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  slides().readPolicy = "each";
  const work = schedule();
  const read = await stopped(work.id);
  assert.deepEqual(work.stoppedFor?.remember, { kind: "account-read-auto", app: "google-slides" });
  // The vault keeps its own copy of an account read, so an unsigned save or one that omits the account changes nothing.
  const evidence = stopEvidence(work.stoppedFor);
  assert.equal((await save(work.id, read)).status, 409);
  assert.equal((await save(work.id, { ...read, ...evidence })).status, 409);
  assert.deepEqual(slides().accountReadGrants ?? [], []);
  assert.equal((await request(`schedules/${work.id}/permission`, { ...read, ...evidence })).status, 200);
  assert.deepEqual(broker.broker["transactions"].grants.snapshot().saved.map(row => [row.app, row.accountReads, row.reach]), [["google-slides", true, "everywhere"]]);
  assert.deepEqual(slides().accountReadGrants, [{ accountId: "ca_slides_work", connectedAt: 10 }]);
  assert.equal(slides().readPolicy, "each");
  assert.notEqual(slides().disclosurePolicy, "trust");
  const disclosure = await stopped(work.id);
  assert.equal(work.stoppedFor?.remember?.kind, "disclosure-trust");
  assert.equal((await save(work.id, disclosure)).status, 200);
  assert.equal(delivered.length, 0);
  assert.equal((await run(work.id)).lastRunStatus, "ok");
  const home = schedule("Home");
  await stopped(home.id);
  assert.equal(home.stoppedFor?.remember?.kind, "account-read-auto");
  assert.equal(delivered.length, 1);
});

test("a stopped edit saves only the offered standing grant and never dispatches the original change", async t => {
  const { broker, request } = await pairedReadFixture(t);
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  const { grants } = broker.broker["transactions"];
  grants.changes.clear();
  Object.assign(slides(), { access: "ask", disclosurePolicy: "trust" });
  const work = schedule("Work", "Edit");
  const click = await stopped(work.id);
  assert.deepEqual(work.stoppedFor?.remember, { kind: "standing", app: "google-slides" });
  // Only a signed click can let an automatic run change an account.
  const signed = { ...click, ...stopEvidence(work.stoppedFor) };
  for (const unsigned of [click, signed]) assert.equal((await save(work.id, unsigned)).status, 409);
  assert.deepEqual([slides().standing ?? [], grants.snapshot().saved.filter(row => row.changes)], [[], []]);
  assert.equal((await request(`schedules/${work.id}/permission`, signed)).status, 200);
  assert.deepEqual(grants.snapshot().saved.filter(row => row.changes).map(row => [row.provider, row.reach, row.changes?.list]), [["google-slides", "everywhere", [{ kind: "write" }]]]);
  assert.equal(delivered.length, 0);
  assert.equal(slides().access, "ask");
  assert.deepEqual(slides().standing, [{ kind: "write", accountId: "ca_slides_work", connectedAt: 10 }]);
  assert.equal((await run(work.id)).lastRunStatus, "ok");
  await stopped(schedule("Home", "Edit").id);
  assert.equal(delivered.length, 1);
});

test("saving scheduled Composio discovery keeps interactive lookups and Slides disclosure on Ask", async () => {
  const task = schedule("Work", "Find tools to edit");
  const click = await stopped(task.id);
  assert.deepEqual(task.stoppedFor?.remember, {
    kind: "disclosure-trust", target: { kind: "composio", label: "Composio", scheduled: true },
  });
  assert.equal((await save(task.id, click)).status, 200);
  assert.equal(delivered.length, 0);
  assert.deepEqual(composioDisclosureSettings(LOCAL_USER), { policy: "ask", scheduledPolicy: "trust" });
  assert.equal(reviewComposioMetadata(discovery, lookup, { userId: LOCAL_USER, scheduled: false }).outcome, "ask");
  assert.equal(slides().disclosurePolicy, "ask");
  assert.equal((await run(task.id)).lastRunStatus, "ok");
  assert.deepEqual(delivered, [lookup]);
});

test("a stopped model transfer saves only the offered category and keeps the separate sensitive check", async () => {
  const task = schedule("Work", "Summarize");
  const click = await stopped(task.id);
  assert.deepEqual(task.stoppedFor?.remember, { kind: "model-disclosure", scope: ["files"] });
  assert.equal((await save(task.id, click)).status, 200);
  assert.deepEqual(user(LOCAL_USER).settings.modelDisclosure, { files: "allow" });
  assert.equal(user(LOCAL_USER).settings.modelDisclosureProvider, model.provider);
  await stopped(task.id);
  assert.deepEqual(task.stoppedFor?.remember, { kind: "model-disclosure", scope: "sensitive" });
});

test("a scheduled task mutation stays one-time even with a real permission ID from another stop", async () => {
  setScheduledAccess(user(LOCAL_USER), "schedules", true);
  const click = await stopped(schedule().id);
  const task = await run(schedule("Work", "Schedule a review of").id);
  assert.equal(task.stoppedFor?.oneTimeReason, "schedule-mutation");
  assert.equal(task.stoppedFor.permissionId, undefined);
  assert.equal((await save(task.id, { ...click, chatId: task.lastRunChatId })).status, 409);
  assert.equal(user(LOCAL_USER).schedules.length, 2);
  assert.equal(slides().disclosurePolicy, "ask");
});

test("startup can offer the current app setting on an existing Slides stop without reviving old clicks or account grants", async () => {
  const task = schedule();
  const click = await stopped(task.id);
  slides().readPolicy = "each";
  const read = schedule();
  const readClick = await stopped(read.id);
  flush();
  _reloadFromDiskForTest();
  const state = user(LOCAL_USER);
  const latest = state.schedules.find(t => t.id === task.id)!;
  assert.equal(latest.stoppedFor?.permissionId, undefined);
  refreshScheduleDisclosureOffers(LOCAL_USER);
  const fresh = latest.stoppedFor?.permissionId;
  assert.ok(fresh);
  assert.notEqual(fresh, click.permissionId);
  assert.equal(state.messages[click.chatId].at(-1)?.stoppedFor?.permissionId, fresh);
  assert.equal(state.messages[readClick.chatId].at(-1)?.stoppedFor?.permissionId, undefined);
  assert.equal((await save(read.id, readClick)).status, 409);
  assert.equal((await save(task.id, click)).status, 409);
  assert.notEqual(slides().disclosurePolicy, "trust");
  assert.equal((await save(task.id, { ...click, permissionId: fresh })).status, 200);
  assert.equal(slides().disclosurePolicy, "trust");
  assert.deepEqual(slides().accountReadGrants ?? [], []);
  assert.equal(delivered.length, 0);
});

test("startup with a replacement account leaves the old approval read-only even if its label matches", async () => {
  const task = schedule();
  const click = await stopped(task.id);
  slides().accounts![0].connectedAt = task.lastRunAt! + 1;
  flush();
  _reloadFromDiskForTest();
  refreshScheduleDisclosureOffers(LOCAL_USER);
  assert.equal(user(LOCAL_USER).messages[click.chatId].at(-1)?.stoppedFor?.permissionId, undefined);
  assert.equal((await save(task.id, click)).status, 409);
  assert.notEqual(slides().disclosurePolicy, "trust");
});
