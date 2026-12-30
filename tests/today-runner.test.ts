import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { TodaySettings, TodayView } from "../shared/types.ts";
import { registerModelProvider, type ModelProviderAdapter } from "../server/core/providers.ts";
import { onRunCompleted } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { todayRoutes } from "../server/routes/today.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { activeRunCount, clearRunTimer, reserveScheduledSlot } from "../server/schedules/runner.ts";
import { LOCAL_USER as uid, resetUser, subscribe, user } from "../server/store/db.ts";
import { briefDue, nextCheck } from "../server/today/clock.ts";
import { acceptReport, refreshReminders } from "../server/today/feed.ts";
import { checkNow, reviewToday, tickToday } from "../server/today/runner.ts";
import { changeGoal, createGoal, emptyToday, recoverToday, setTodaySettings, todayView } from "../server/today/store.ts";

const fixed = new Date(2026, 11, 14, 8, 0).getTime();
const minute = 60_000;
const model = { provider: "today-fixture", id: "local", name: "Fixture" };
const settings = (override: Partial<TodaySettings> = {}) => ({
  ...emptyToday().settings, enabled: true, memory: true, notifications: true, ...override,
});
const request = (path: string, method: string, body: object) => todayRoutes.request("/today" + path, {
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
function completion() {
  return new Promise<void>(resolve => { const off = onRunCompleted(() => { off(); resolve(); }); });
}

function fakeModel(runTurn: ModelProviderAdapter["runTurn"]) {
  registerModelProvider({
    id: model.provider, displayName: model.name, localOnly: true, order: -99, runTurn,
    allModels: () => [model], modelInfo: () => model, completeOnce: async () => "", removeKey: async () => {},
    verify: async () => ({ ok: true }), listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "",
      routes: [], status: "ready", models: [model] }),
  });
  user(uid).settings.defaultModel = model;
}
beforeEach(() => resetUser(uid));

test("local slots cover selected days, custom intervals and only one morning brief per day", () => {
  const s = settings({ intervalMinutes: 30 });
  assert.equal(nextCheck(s, fixed - 1), fixed);
  assert.equal(nextCheck(s, fixed), fixed + 30 * minute);
  assert.equal(nextCheck(s, new Date(2026, 11, 11, 18).getTime()), fixed);
  assert.equal(nextCheck({ ...s, paused: true }, fixed), undefined);
  assert.ok(briefDue(s, undefined, fixed));
  assert.ok(!briefDue(s, fixed, fixed + 180 * minute));
  assert.ok(!briefDue(s, undefined, fixed - 1));
});

test("signed-route handlers reject stale settings, missing accounts and goal destinations", async () => {
  const get = async (): Promise<TodayView> => (await todayRoutes.request("/today")).json();
  assert.equal((await get()).summary.enabled, false);
  assert.equal((await request("/settings", "PATCH", { ...settings({ intervalMinutes: 1 }), expectedRevision: 0 })).status, 400);
  assert.equal((await request("/settings", "PATCH", { ...settings({ accounts: [{ app: "gmail", accountId: "missing" }] }), expectedRevision: 0 })).status, 400);
  const opts = settings({ paused: true });
  assert.equal((await request("/settings", "PATCH", { ...opts, expectedRevision: 0 })).status, 200);
  assert.equal((await request("/settings", "PATCH", { ...opts, expectedRevision: 0 })).status, 409);
  assert.equal((await request("/check", "POST", {})).status, 400);
  setTodaySettings(uid, settings(), (await get()).summary.revision);
  const data = await get();
  assert.equal((await request("/goals", "POST", {
    expectedRevision: data.summary.revision, objective: "Prepare an update", projectId: null, steps: [],
    action: { app: "gmail", kind: "send", target: "recipient@example.test", accountId: "missing" },
  })).status, 400);
  assert.equal(data.goals.length, 0);
  assert.ok(!Object.hasOwn(data, "assignments"));
});

test("settings drop stale saved sources but never substitute a reconnected account or accept an unknown one", async t => {
  t.mock.method(Date, "now", () => fixed + 12 * 60 * minute);
  const state = user(uid);
  const mail = { app: "imap-mail", accountId: "mail-work", connectedAt: 11 } as const;
  const calendar = { app: "mac-calendar", accountId: "calendar-work", connectedAt: 12 } as const;
  for (const a of [mail, calendar]) {
    const conn = state.connections.find(c => c.app === a.app)!;
    conn.state = "ready";
    conn.accounts = [{ id: a.accountId, label: "Work", status: "active", connectedAt: a.connectedAt }];
  }
  const opts = settings({ memory: false, accounts: [mail] });
  setTodaySettings(uid, opts, 0);
  const replacement = { ...mail, connectedAt: 22 };
  state.connections.find(c => c.app === mail.app)!.accounts![0].connectedAt = replacement.connectedAt;
  const save = (accounts: TodaySettings["accounts"]) => request("/settings", "PATCH", {
    ...opts, accounts, expectedRevision: state.today!.revision,
  });
  assert.equal((await save([mail])).status, 400, "an active check still requires a source");
  assert.equal((await save([calendar, { ...mail, connectedAt: 10 }])).status, 400);
  assert.equal((await save([calendar, calendar])).status, 400);
  assert.deepEqual(state.today!.settings.accounts, [mail]);
  assert.equal((await save([mail, calendar])).status, 200);
  assert.deepEqual(state.today!.settings.accounts, [calendar]);
  assert.equal((await save([replacement, calendar])).status, 200);
  assert.deepEqual(state.today!.settings.accounts, [replacement, calendar]);
  setScheduledAccess(state, mail.app, false);
  assert.equal((await save([replacement, calendar])).status, 200);
  assert.deepEqual(state.today!.settings.accounts, [calendar]);
  assert.equal((await save([replacement, calendar])).status, 400, "cannot add a blocked account");
});

test("resuming clears only previously selected missing projects and retains the remaining settings", async t => {
  t.mock.method(Date, "now", () => fixed + 12 * 60 * minute);
  const state = user(uid);
  const opts = settings({ paused: true, projectIds: ["archived"] });
  setTodaySettings(uid, opts, 0);
  const resume = (projectIds: string[]) => request("/settings", "PATCH", {
    ...opts, paused: false, projectIds, expectedRevision: state.today!.revision,
  });
  assert.equal((await resume(["archived", "unknown"])).status, 400);
  assert.equal((await resume(["archived"])).status, 200);
  assert.deepEqual(state.today!.settings, { ...opts, paused: false, projectIds: [] });
});

test("enabling after hours waits for the next slot, including an explicit pre-work briefing", () => {
  const evening = fixed + 12 * 60 * minute;
  setTodaySettings(uid, settings({ briefTime: "07:30" }), 0, evening);
  const data = user(uid).today!;
  tickToday(uid, evening);
  assert.equal(data.runs.length, 0);
  assert.equal(data.nextCheckAt, fixed + (24 * 60 - 30) * minute);
});

test("a report without a read leaves the old cursor intact, including across recovery", { timeout: 10_000 }, async () => {
  fakeModel(async ({ session }) => {
    assert.ok(session instanceof RunSession);
    const result = await session.callTool("report", "today_report", { items: [] });
    assert.equal(result.isError, false);
    return { failure: null };
  });
  setTodaySettings(uid, settings(), 0, fixed);
  const data = user(uid).today!;
  data.sources.main = { lastSuccessAt: fixed - minute, localRevision: 0 };
  const complete = completion();
  tickToday(uid, fixed);
  await complete;
  assert.equal(data.runs[0].status, "done");
  assert.equal(data.items[0].kind, "attention");
  assert.ok(data.runs[0].error);
  recoverToday(uid);
  assert.equal(user(uid).today?.sources.main.lastSuccessAt, fixed - minute);
});

test("an assignment cannot follow a workspace switch or a revoked source into a new run", () => {
  const state = user(uid);
  setTodaySettings(uid, settings({ notes: true }), 0, fixed);
  const goal = createGoal(uid, { objective: "Prepare minutes", steps: [], projectId: null,
    action: { kind: "write", app: "notes", target: "Minutes.md" } });
  state.settings.notes = { provider: "obsidian", path: "/fixture/other" };
  setTodaySettings(uid, settings({ notes: true }), state.today!.revision, fixed);
  state.today!.nextCheckAt = Infinity;
  tickToday(uid);
  assert.equal(goal.status, "needs-input");
  assert.throws(() => changeGoal(uid, goal.id, "resume"));
  const second = createGoal(uid, { objective: "Prepare a report", steps: [], projectId: null });
  setScheduledAccess(state, "memory", false);
  tickToday(uid);
  assert.equal(second.status, "needs-input");
  assert.equal(state.today!.runs.length, 0);
});

test("structured reports use live memory evidence, coalesce missed checks and sync dismissals across sessions", { timeout: 10_000 }, async () => {
  const state = user(uid);
  const revisions: number[] = [];
  const off = subscribe(uid, e => { if (e.type === "today") revisions.push(e.today.revision); });
  state.memories.push({ id: "memo", sourceLabel: "Fixture", text: "Prepare the roadmap", kind: "task", origin: "stated", scope: "personal", createdAt: 1, updatedAt: 1 });
  let calls = 0;
  fakeModel(async ({ session }) => {
    calls++;
    assert.ok(session instanceof RunSession && session.scheduled && session.unattended);
    const read = await session.callTool("read", "recall", {});
    const source = /\[source: (s_\w+)\]/.exec(read.text)?.[1];
    assert.ok(source, read.text);
    const response = await session.callTool("report", "today_report", { items: [{
      kind: "decision", title: "Roadmap", detail: "Prioritize the roadmap?", sourceIds: [source],
    }] });
    assert.equal(response.isError, false, response.text);
    return { failure: null };
  });
  setTodaySettings(uid, settings(), 0, fixed - 5 * 86_400_000);
  const complete = completion();
  tickToday(uid, fixed);
  tickToday(uid, fixed);
  await complete;
  const data = state.today!;
  assert.equal(data.runs[0].status, "done");
  assert.equal(calls, 1);
  assert.equal(data.items[0].sources.length, 1);
  assert.equal(todayView(state).summary.unread, 1);
  assert.equal(activeRunCount(uid), 0);
  assert.equal((await request("/items/" + data.items[0].id, "POST", { command: "dismiss" })).status, 200);
  const second = completion();
  checkNow(uid);
  await second;
  assert.equal(data.items.length, 1);
  assert.equal(todayView(state).summary.unread, 0);
  assert.equal(data.items[0].status, "dismissed");
  assert.equal(data.runs.length, 2);
  assert.ok(revisions.length >= 4);
  off();
  const handoff = await request("/items/" + data.items[0].id, "POST", { command: "discuss" });
  const { chatId } = await handoff.json() as TodayView;
  const chat = state.chats.find(c => c.id === chatId);
  assert.ok(chat && !chat.todayRunId && !chat.scheduledTaskId && chat.untrustedContentRead);
  assert.ok(chat.privateSources?.includes("recall"));
});

test("goals wait for new information, retain progress and finish without competing for a third slot", { timeout: 10_000 }, async () => {
  let round = 0;
  fakeModel(async ({ session }, mode) => {
    assert.ok(session instanceof RunSession);
    if (round) assert.match(mode.request, /Awaiting reply/);
    const report = await session.callTool("report", "today_report", {
      items: [], outcome: round ? "completed" : "waiting", progress: round ? "Draft prepared" : "Awaiting reply", completedSteps: ++round,
    });
    assert.equal(report.isError, false, report.text);
    return { failure: null };
  });
  const state = user(uid);
  setTodaySettings(uid, settings(), 0);
  state.today!.nextCheckAt = Infinity;
  reserveScheduledSlot(uid, "job-one");
  reserveScheduledSlot(uid, "job-two");
  const goal = createGoal(uid, { objective: "Prepare a draft", steps: ["Check", "Draft"], projectId: null });
  await setImmediate();
  assert.equal(round, 0);
  clearRunTimer("job-one");
  const started = completion();
  tickToday(uid);
  await started;
  assert.equal(goal.status, "waiting");
  clearRunTimer("job-two");
  const done = completion();
  tickToday(uid, goal.nextRunAt!);
  await done;
  assert.equal(goal.status, "completed");
  assert.equal(goal.completedSteps, 2);
  assert.equal(round, 2);
  assert.equal(activeRunCount(uid), 0);
});

test("cloud Today model runs beyond the 2-slot local cap up to 5 concurrent slots", { timeout: 10_000 }, async () => {
  const cloud = { provider: "today-cloud-fixture", id: "cloud", name: "Cloud Fixture" };
  let runs = 0;
  registerModelProvider({
    id: cloud.provider,
    displayName: cloud.name,
    localOnly: false,
    order: -98,
    runTurn: async ({ session }) => {
      assert.ok(session instanceof RunSession);
      runs++;
      const report = await session.callTool("report", "today_report", {
        items: [], outcome: "completed", progress: "Done", completedSteps: 1,
      });
      assert.equal(report.isError, false, report.text);
      return { failure: null };
    },
    allModels: () => [cloud],
    modelInfo: () => cloud,
    completeOnce: async () => "",
    removeKey: async () => {},
    verify: async () => ({ ok: true }),
    listInfo: async () => ({
      id: cloud.provider,
      name: cloud.name,
      product: "",
      tagline: "",
      routes: [],
      status: "ready",
      models: [cloud],
    }),
  });
  const state = user(uid);
  state.settings.defaultModel = cloud;
  setTodaySettings(uid, settings({ model: cloud }), 0);
  state.today!.nextCheckAt = Infinity;

  const held = ["c-slot-1", "c-slot-2", "c-slot-3", "c-slot-4"];
  for (const id of held) reserveScheduledSlot(uid, id, undefined, cloud);
  try {
    // 4 cloud slots occupied -> 5th slot is still available for cloud Today
    const done = completion();
    const goal = createGoal(uid, { objective: "Draft summary", steps: ["Draft"], projectId: null });
    await done;
    assert.equal(runs, 1);
    assert.equal(goal.status, "completed");

    // 5 cloud slots occupied -> blocks a 6th
    reserveScheduledSlot(uid, "c-slot-5", undefined, cloud);
    createGoal(uid, { objective: "Queued draft", steps: ["Draft"], projectId: null });
    await setImmediate();
    assert.equal(runs, 1);
  } finally {
    for (const id of [...held, "c-slot-5"]) clearRunTimer(id);
  }
  assert.equal(activeRunCount(uid), 0);
});

test("recovery never retries uncertain writes, and expired assignments stop", async () => {
  setTodaySettings(uid, settings({ notes: true }), 0);
  const state = user(uid);
  state.today!.nextCheckAt = Infinity;
  const goal = createGoal(uid, {
    objective: "Update the plan", projectId: null, steps: [], action: { kind: "write", app: "notes", target: "Plan.md" },
  });
  goal.status = "working";
  goal.actionStatus = "pending";
  recoverToday(uid);
  assert.equal(goal.actionStatus, "uncertain");
  assert.equal(goal.status, "needs-input");
  assert.throws(() => changeGoal(uid, goal.id, "resume"));
  assert.throws(() => reviewToday(uid, goal.id));
  const due = createGoal(uid, { objective: "Review", projectId: null, steps: [], deadline: Date.now() + 60_000 });
  tickToday(uid, due.deadline! + 1);
  assert.equal(due.status, "overdue");
  await setImmediate();
  assert.equal(activeRunCount(uid), 0);
});

test("same-day topics keep their own sources and refresh the entire card without resetting reader choices", () => {
  const data = emptyToday();
  const run = { id: "run", chatId: "chat", projectId: null, startedAt: fixed, status: "done" as const, kind: "brief" as const };
  const sources = ["first", "second", "third"].map(id => ({ id, label: "Gmail", chatId: run.chatId }));
  const first = { kind: "brief" as const, title: "Review proposal", detail: "Changes requested", draft: "I will review", sourceIds: ["first", "third"] };
  const second = { kind: "brief" as const, title: "Travel", detail: "Route changed", sourceIds: ["second"] };
  assert.ok(acceptReport(data, run, { items: [first, second], sources }, fixed));
  assert.deepEqual(data.items.map(i => [i.title, i.detail, i.draft, i.sources.map(s => s.id)]), [
    [first.title, first.detail, first.draft, first.sourceIds], [second.title, second.detail, undefined, second.sourceIds],
  ]);
  data.items[0].read = true;
  data.items[0].status = "dismissed";
  const original = { ...data.items[0] };
  const next = { ...run, id: "again", chatId: "later" };
  const updated = { ...first, sourceIds: ["third", "first"], title: "New proposal", detail: "Approved", draft: undefined };
  const report = { items: [updated], sources: sources.map(s => ({ ...s, chatId: next.chatId })) };
  assert.equal(acceptReport(data, next, report, fixed + minute), false);
  assert.equal(data.items.length, 2);
  assert.deepEqual(data.items[0], {
    ...original, title: updated.title, detail: updated.detail, draft: undefined, chatId: next.chatId,
    sources: [report.sources[2], report.sources[0]], status: "dismissed", read: true, updatedAt: fixed + minute,
  });
  assert.equal(data.items[1].chatId, run.chatId);
  assert.ok(acceptReport(data, next, report, fixed + 86_400_000));
  assert.equal(data.items[0].read, false);
  assert.equal(data.items.length, 3);
});

test("recovery separates a previously collapsed report without inventing citations or reviving a dismissal", async () => {
  const state = user(uid);
  for (const id of ["one", "two"]) state.memories.push({ id, sourceLabel: "Fixture", text: "Example task " + id,
    kind: "task", origin: "stated", scope: "personal", createdAt: 1, updatedAt: 1 });
  fakeModel(async ({ session }) => {
    assert.ok(session instanceof RunSession);
    const read = await session.callTool("read", "recall", {});
    const tags = [...read.text.matchAll(/\[source: (s_\w+)\]/g)].map(match => match[1]);
    assert.equal(tags.length, 2);
    const result = await session.callTool("report", "today_report", { items: [
      { kind: "brief", title: "First", detail: "First summary", draft: "First draft", sourceIds: [tags[0]] },
      { kind: "brief", title: "Second", detail: "Second summary", sourceIds: [tags[1]] },
    ] });
    assert.equal(result.isError, false);
    return { failure: null };
  });
  setTodaySettings(uid, settings(), 0, fixed);
  const complete = completion();
  tickToday(uid, fixed);
  await complete;
  const data = state.today!;
  assert.equal(data.items.length, 2);
  const [first, last] = data.items;
  // A title alone cannot identify a missing row. An unmatched detail must be left alone.
  const unmatched = { ...first, detail: "An update from a different report", sources: last.sources };
  data.items = [unmatched];
  delete data.separateBriefTopics;
  recoverToday(uid);
  assert.deepEqual(data.items, [unmatched]);
  delete data.separateBriefTopics;
  data.items = [{ ...first, detail: last.detail, sources: last.sources, status: "dismissed", read: true }];
  recoverToday(uid);
  recoverToday(uid);
  assert.deepEqual(data.items.map(i => [i.title, i.detail, i.draft, i.sources]), [
    [first.title, first.detail, first.draft, []], [last.title, last.detail, undefined, last.sources],
  ]);
  assert.ok(data.items.every(i => i.status === "dismissed" && i.read && i.chatId === first.chatId));
  assert.equal(new Set(data.items.map(i => i.id)).size, 2);
});

test("local reminders fire once, skip stale events and respect snooze and dismissal", () => {
  const data = { ...emptyToday(), settings: settings() };
  const run = { id: "scan", chatId: "run", projectId: null, startedAt: fixed, status: "done" as const, kind: "check" as const };
  const report = {
    sources: [{ id: "a", label: "Calendar", chatId: "run" }],
    items: [{ kind: "meeting" as const, sourceIds: ["a"], title: "Sync", detail: "Budget", dueAt: fixed + 30 * minute }],
  };
  acceptReport(data, run, report, fixed);
  assert.equal(refreshReminders(data, fixed + 14 * minute).changed, false);
  assert.deepEqual(refreshReminders(data, fixed + 15 * minute), { changed: true, remind: true });
  assert.equal(refreshReminders(data, fixed + 20 * minute).changed, false);
  const item = data.items[0];
  item.status = "dismissed";
  acceptReport(data, run, report, fixed + 21 * minute);
  assert.equal(item.status, "dismissed");
  report.items[0].dueAt = fixed + 45 * minute;
  acceptReport(data, run, report, fixed + 22 * minute);
  assert.equal(data.items[0].status, "open");
  data.items[0].snoozedUntil = fixed + 36 * minute;
  assert.equal(refreshReminders(data, fixed + 34 * minute).changed, false);
  assert.equal(refreshReminders(data, fixed + 36 * minute).changed, true);
  refreshReminders(data, fixed + 50 * minute);
  assert.equal(data.items[0].status, "done");
});

test("completed batch-delete removes finished goals and items, preserves runs, and rejects active entries", async () => {
  setTodaySettings(uid, settings({ notes: true }), 0, fixed);
  const state = user(uid);
  state.today!.nextCheckAt = Infinity;
  const doneGoal = createGoal(uid, { objective: "Done goal", projectId: null, steps: [] });
  changeGoal(uid, doneGoal.id, "complete");
  const cancelledGoal = createGoal(uid, { objective: "Cancelled goal", projectId: null, steps: [] });
  changeGoal(uid, cancelledGoal.id, "cancel");
  const activeGoal = createGoal(uid, { objective: "Active goal", projectId: null, steps: [] });
  changeGoal(uid, activeGoal.id, "pause");
  const run = { id: "run-del", chatId: "chat-del", projectId: null, startedAt: fixed, status: "done" as const, kind: "check" as const };
  state.today!.runs.push(run);
  state.today!.items.push(
    { id: "item-done", chatId: run.chatId, projectId: null, kind: "follow-up", title: "Done follow-up", detail: "Finished", sources: [], createdAt: fixed, updatedAt: fixed, read: true, status: "done" },
    { id: "item-completed", chatId: run.chatId, projectId: null, kind: "completed", title: "Completed update", detail: "All set", sources: [], createdAt: fixed, updatedAt: fixed, read: false, status: "open" },
    { id: "item-open", chatId: run.chatId, projectId: null, kind: "decision", title: "Open decision", detail: "Pending", sources: [], createdAt: fixed, updatedAt: fixed, read: false, status: "open" },
  );

  // Validation errors
  assert.equal((await request("/completed/batch-delete", "POST", {})).status, 400);
  assert.equal((await request("/completed/batch-delete", "POST", { itemIds: [], goalIds: [] })).status, 400);
  assert.equal((await request("/completed/batch-delete", "POST", { itemIds: [""] })).status, 400);
  assert.equal((await request("/completed/batch-delete", "POST", { itemIds: Array.from({ length: 501 }, (_, i) => `i-${i}`) })).status, 400);
  assert.equal((await request("/completed/batch-delete", "POST", { itemIds: ["item-open"] })).status, 400);
  assert.equal((await request("/completed/batch-delete", "POST", { goalIds: [activeGoal.id] })).status, 400);
  assert.equal(state.today!.items.length, 3);
  assert.equal(state.today!.goals.length, 3);

  // Delete completed items and finished goals + idempotent missing ID
  const res = await request("/completed/batch-delete", "POST", {
    itemIds: ["item-done", "item-completed", "item-missing"],
    goalIds: [doneGoal.id, cancelledGoal.id],
  });
  assert.equal(res.status, 200);
  const body = await res.json() as TodayView & { deletedCount: number };
  assert.equal(body.deletedCount, 4);
  assert.deepEqual(state.today!.items.map(i => i.id), ["item-open"]);
  assert.deepEqual(state.today!.goals.map(g => g.id), [activeGoal.id]);
  assert.equal(state.today!.assignments[doneGoal.id], undefined);
  assert.equal(state.today!.assignments[cancelledGoal.id], undefined);
  assert.ok(state.today!.assignments[activeGoal.id]);
  assert.equal(state.today!.runs.length, 1);
});

test("earlier batch-delete removes earlier briefs, snoozed, and dismissed items, preserves runs, and survives recovery", async () => {
  setTodaySettings(uid, settings({ notes: true }), 0, fixed);
  const state = user(uid);
  const data = state.today!;
  data.nextCheckAt = Infinity;
  const now = Date.now();
  const yesterday = now - 86_400_000;
  const run = { id: "run-earlier", chatId: "chat-earlier", projectId: null, startedAt: yesterday, status: "done" as const, kind: "brief" as const };
  data.runs.push(run);
  data.items.push(
    { id: "brief-today", chatId: run.chatId, projectId: null, kind: "brief", title: "Today brief", detail: "Current", sources: [], createdAt: now, updatedAt: now, read: false, status: "open" },
    { id: "brief-old", chatId: run.chatId, projectId: null, kind: "brief", title: "Old brief", detail: "Earlier", sources: [], createdAt: yesterday, updatedAt: yesterday, read: true, status: "open" },
    { id: "snoozed-item", chatId: run.chatId, projectId: null, kind: "follow-up", title: "Snoozed", detail: "Later", sources: [], createdAt: now, updatedAt: now, read: true, status: "open", snoozedUntil: now + 3_600_000 },
    { id: "dismissed-item", chatId: run.chatId, projectId: null, kind: "decision", title: "Dismissed", detail: "Skipped", sources: [], createdAt: now, updatedAt: now, read: true, status: "dismissed" },
    { id: "open-decision", chatId: run.chatId, projectId: null, kind: "decision", title: "Open decision", detail: "Pending", sources: [], createdAt: now, updatedAt: now, read: false, status: "open" },
    { id: "open-completed", chatId: run.chatId, projectId: null, kind: "completed", title: "Open completed", detail: "Done card", sources: [], createdAt: now, updatedAt: now, read: false, status: "open" },
    { id: "done-item", chatId: run.chatId, projectId: null, kind: "follow-up", title: "Done item", detail: "Finished", sources: [], createdAt: now, updatedAt: now, read: true, status: "done" },
  );

  // Validation and revision errors
  assert.equal((await request("/earlier/batch-delete", "POST", {})).status, 400);
  assert.equal((await request("/earlier/batch-delete", "POST", { itemIds: [] })).status, 400);
  assert.equal((await request("/earlier/batch-delete", "POST", { itemIds: [""] })).status, 400);
  assert.equal((await request("/earlier/batch-delete", "POST", { itemIds: Array.from({ length: 501 }, (_, i) => `i-${i}`) })).status, 400);
  assert.equal((await request("/earlier/batch-delete", "POST", { itemIds: ["dismissed-item"], expectedRevision: data.revision + 99 })).status, 409);

  // Reject ineligible items without mutating state
  for (const ineligible of ["brief-today", "open-decision", "open-completed", "done-item"]) {
    assert.equal((await request("/earlier/batch-delete", "POST", { itemIds: [ineligible] })).status, 400, ineligible);
  }
  assert.equal(data.items.length, 7);

  // Delete eligible items + idempotent missing ID
  const res = await request("/earlier/batch-delete", "POST", {
    itemIds: ["brief-old", "snoozed-item", "dismissed-item", "item-missing"],
    expectedRevision: data.revision,
  });
  assert.equal(res.status, 200);
  const body = await res.json() as TodayView & { deletedCount: number };
  assert.equal(body.deletedCount, 3);
  assert.deepEqual(state.today!.items.map(i => i.id).sort(), ["brief-today", "done-item", "open-completed", "open-decision"]);
  assert.equal(state.today!.runs.length, 1);

  recoverToday(uid);
  assert.deepEqual(state.today!.items.map(i => i.id).sort(), ["brief-today", "done-item", "open-completed", "open-decision"]);
  assert.equal(state.today!.runs.length, 1);
});

test("runs batch-delete removes finished runs, linked items and orphan chats, preserves artifacts and cursors, and rejects active runs", async () => {
  setTodaySettings(uid, settings({ notes: true }), 0, fixed);
  const state = user(uid);
  const data = state.today!;
  data.nextCheckAt = Infinity;
  data.lastBriefAt = fixed;
  data.lastCheckAt = fixed + minute;
  data.sources.main = { lastSuccessAt: fixed, localRevision: fixed };

  const removedChats: string[] = [];
  const off = subscribe(uid, e => { if (e.type === "chat.removed") removedChats.push(e.chatId); });

  const makeChat = (id: string, running = false) => ({
    id, todayRunId: `r-${id}`, scheduledTaskId: `r-${id}`, projectId: null, title: id,
    model: null, preview: "", memoryPaused: false, running, waiting: null, pinned: false, createdAt: fixed, updatedAt: fixed,
  });
  state.chats.push(
    makeChat("chat-done"),
    makeChat("chat-error"),
    makeChat("chat-stopped"),
    makeChat("chat-artifact"),
    makeChat("chat-running-flag", true),
    makeChat("chat-active-run"),
    makeChat("chat-working-goal"),
    makeChat("chat-pending-goal"),
    makeChat("chat-running-status"),
  );
  state.messages["chat-done"] = [];
  state.transcripts["chat-done"] = [];
  state.artifacts.push({ id: "art-keep", chatId: "chat-artifact", projectId: null, title: "Report", kind: "document", createdAt: fixed });

  const goalDone = createGoal(uid, { objective: "Finished goal", projectId: null, steps: [] });
  changeGoal(uid, goalDone.id, "complete");
  state.today!.goals.find(g => g.id === goalDone.id)!.lastChatId = "chat-done";

  const goalWorking = createGoal(uid, { objective: "Working goal", projectId: null, steps: [] });
  const liveWorking = state.today!.goals.find(g => g.id === goalWorking.id)!;
  liveWorking.status = "working";
  liveWorking.lastChatId = "chat-working-goal";

  const goalPending = createGoal(uid, { objective: "Pending action goal", projectId: null, steps: [], action: { kind: "write", app: "notes", target: "Out.md" } });
  const livePending = state.today!.goals.find(g => g.id === goalPending.id)!;
  livePending.status = "paused";
  livePending.actionStatus = "pending";
  livePending.lastChatId = "chat-pending-goal";

  const live = state.today!;
  live.runs.push(
    { id: "run-done", chatId: "chat-done", projectId: null, startedAt: fixed, status: "done", kind: "check" },
    { id: "run-error", chatId: "chat-error", projectId: null, startedAt: fixed, status: "error", kind: "check", error: "Failed" },
    { id: "run-stopped", chatId: "chat-stopped", projectId: null, startedAt: fixed, status: "stopped", kind: "brief" },
    { id: "run-artifact", chatId: "chat-artifact", projectId: null, startedAt: fixed, status: "done", kind: "check" },
    { id: "run-running-status", chatId: "chat-running-status", projectId: null, startedAt: fixed, status: "running", kind: "check" },
    { id: "run-active", chatId: "chat-active-run", projectId: null, startedAt: fixed, status: "done", kind: "check" },
    { id: "run-chat-running", chatId: "chat-running-flag", projectId: null, startedAt: fixed, status: "done", kind: "check" },
    { id: "run-working-goal", chatId: "chat-working-goal", projectId: null, startedAt: fixed, status: "done", kind: "goal" },
    { id: "run-pending-goal", chatId: "chat-pending-goal", projectId: null, startedAt: fixed, status: "done", kind: "goal" },
  );
  live.active["run-active"] = { accounts: [], notes: true, memory: false, projectId: null };

  live.items.push(
    { id: "item-linked-done", chatId: "chat-done", projectId: null, kind: "follow-up", title: "Linked", detail: "Will be removed", sources: [], createdAt: fixed, updatedAt: fixed, read: false, status: "open" },
    { id: "item-linked-stopped", chatId: "chat-stopped", projectId: null, kind: "brief", title: "Old brief", detail: "Will be removed", sources: [], createdAt: fixed, updatedAt: fixed, read: true, status: "open" },
    { id: "item-keep", chatId: "chat-running-status", projectId: null, kind: "decision", title: "Keep", detail: "Survives", sources: [], createdAt: fixed, updatedAt: fixed, read: false, status: "open" },
  );

  // Validation and revision errors
  assert.equal((await request("/runs/batch-delete", "POST", {})).status, 400);
  assert.equal((await request("/runs/batch-delete", "POST", { runIds: [] })).status, 400);
  assert.equal((await request("/runs/batch-delete", "POST", { runIds: [""] })).status, 400);
  assert.equal((await request("/runs/batch-delete", "POST", { runIds: Array.from({ length: 501 }, (_, i) => `r-${i}`) })).status, 400);
  assert.equal((await request("/runs/batch-delete", "POST", { runIds: ["run-done"], expectedRevision: live.revision + 99 })).status, 409);

  // Reject ineligible runs without mutating state
  for (const ineligible of ["run-running-status", "run-active", "run-chat-running", "run-working-goal", "run-pending-goal"]) {
    assert.equal((await request("/runs/batch-delete", "POST", { runIds: [ineligible] })).status, 400, ineligible);
  }
  assert.equal(live.runs.length, 9);

  // Delete finished runs + idempotent missing ID
  const res = await request("/runs/batch-delete", "POST", {
    runIds: ["run-done", "run-error", "run-stopped", "run-artifact", "run-missing"],
    expectedRevision: live.revision,
  });
  assert.equal(res.status, 200);
  const body = await res.json() as TodayView & { deletedCount: number; deletedItemCount: number };
  assert.equal(body.deletedCount, 4);
  assert.equal(body.deletedItemCount, 2);
  off();

  assert.deepEqual(state.today!.items.map(i => i.id), ["item-keep"]);
  assert.equal(state.today!.goals.find(g => g.id === goalDone.id)?.lastChatId, undefined);
  assert.ok(state.today!.goals.find(g => g.id === goalDone.id));
  assert.deepEqual(removedChats.sort(), ["chat-done", "chat-error", "chat-stopped"]);
  assert.ok(state.chats.some(c => c.id === "chat-artifact"), "artifact-linked chat must be preserved");
  assert.equal(state.messages["chat-done"], undefined);
  assert.equal(state.transcripts["chat-done"], undefined);
  assert.equal(state.today!.lastBriefAt, fixed);
  assert.equal(state.today!.lastCheckAt, fixed + minute);
  assert.deepEqual(state.today!.sources.main, { lastSuccessAt: fixed, localRevision: fixed });

  // Recovery stays clean
  recoverToday(uid);
  assert.deepEqual(state.today!.items.map(i => i.id), ["item-keep"]);
  assert.equal(state.today!.goals.length, 3);
  assert.equal(state.today!.runs.length, 5);
});

test("acceptReport deduplicates repeated tasks, merges sources, keeps distinct Notes tasks separate, and preserves done/dismissed", () => {
  const data = emptyToday();
  const run = { id: "r1", chatId: "c1", projectId: null, startedAt: fixed, status: "done" as const, kind: "check" as const };
  const mail1 = { id: "m1", label: "Gmail", chatId: "c1", gmail: { messageId: "msg_fixture_1", accountId: "a1", subject: "Invoice" } };
  const mail2 = { id: "m2", label: "Gmail", chatId: "c1", gmail: { messageId: "msg_fixture_2", accountId: "a1", subject: "Re: Invoice" } };
  const note = { id: "n1", label: "Notes", chatId: "c1" };

  // Same normalized title emitted twice in one report (decision + follow-up) collapses to highest-priority item
  acceptReport(data, run, {
    sources: [mail1, mail2],
    items: [
      { kind: "decision", title: "Pay invoice!", detail: "Confirm payment", sourceIds: ["m1"] },
      { kind: "follow-up", title: "  pay invoice  ", detail: "Check receipt", sourceIds: ["m2"] },
    ],
  }, fixed);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].title, "Pay invoice!");
  assert.deepEqual(data.items[0].sources.map(s => s.id).sort(), ["m1", "m2"]);

  // Overlapping Gmail source with different title merges instead of duplicating
  const run2 = { ...run, id: "r2", chatId: "c2" };
  assert.equal(acceptReport(data, run2, {
    sources: [{ ...mail1, chatId: "c2" }],
    items: [{ kind: "follow-up", title: "Follow up on billing thread", detail: "Updated detail", sourceIds: ["m1"] }],
  }, fixed + minute), false);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].detail, "Updated detail");
  assert.deepEqual(data.items[0].sources.map(s => s.id).sort(), ["m1", "m2"]);

  // Done/dismissed task is never resurrected by a duplicate report
  data.items[0].status = "done";
  assert.equal(acceptReport(data, run2, {
    sources: [{ ...mail1, chatId: "c2" }],
    items: [{ kind: "decision", title: "Follow up on billing thread", detail: "Again", sourceIds: ["m1"] }],
  }, fixed + 2 * minute), false);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].status, "done");

  // Two distinct items from the same Notes source with different titles and kinds stay separate
  acceptReport(data, run, {
    sources: [note],
    items: [
      { kind: "decision", title: "Pick offsite venue", detail: "Option A vs B", sourceIds: ["n1"] },
      { kind: "follow-up", title: "Renew domain", detail: "Check registrar", sourceIds: ["n1"] },
    ],
  }, fixed + 3 * minute);
  assert.equal(data.items.length, 3);

  // Duplicate meeting with same normalized title and dueAt from different sources collapses; rescheduled reopens
  const cal1 = { id: "cal1", label: "Calendar", chatId: "c1" };
  const cal2 = { id: "cal2", label: "Gmail", chatId: "c2" };
  const meetingTime = fixed + 60 * minute;
  acceptReport(data, run, {
    sources: [cal1],
    items: [{ kind: "meeting", title: "Weekly Sync", detail: "Agenda", dueAt: meetingTime, sourceIds: ["cal1"] }],
  }, fixed + 4 * minute);
  assert.equal(acceptReport(data, run2, {
    sources: [cal2],
    items: [{ kind: "meeting", title: "weekly sync!", detail: "Updated agenda", dueAt: meetingTime, sourceIds: ["cal2"] }],
  }, fixed + 5 * minute), false);
  assert.equal(data.items.filter(i => i.kind === "meeting").length, 1);
  const meeting = data.items.find(i => i.kind === "meeting")!;
  meeting.status = "dismissed";
  assert.equal(acceptReport(data, run2, {
    sources: [cal2],
    items: [{ kind: "meeting", title: "Weekly Sync", detail: "Moved", dueAt: meetingTime + 30 * minute, sourceIds: ["cal2"] }],
  }, fixed + 6 * minute), false);
  const updatedMeeting = data.items.find(i => i.kind === "meeting")!;
  assert.equal(updatedMeeting.status, "open");
  assert.equal(updatedMeeting.dueAt, meetingTime + 30 * minute);
});

test("background check prompts include scoped existing Today items/goals and goal runs warn against duplicating the goal", { timeout: 10_000 }, async () => {
  const state = user(uid);
  state.projects.push({ id: "other", name: "Other", description: "", instructions: "", personality: null, createdAt: 1, updatedAt: 1, tint: "sage" });
  const prompts: string[] = [];
  fakeModel(async ({ session }, mode) => {
    prompts.push(mode.request);
    assert.ok(session instanceof RunSession);
    const isGoal = mode.request.includes("Work on this confirmed assignment.");
    const res = await session.callTool("report", "today_report", isGoal
      ? { items: [], progress: "Done", completedSteps: 0, outcome: "completed" }
      : { items: [] });
    assert.equal(res.isError, false, res.text);
    return { failure: null };
  });

  setTodaySettings(uid, settings({ notes: true, memory: true, projectIds: ["other"] }), 0, fixed);
  const data = state.today!;
  data.nextCheckAt = Infinity;
  createGoal(uid, { objective: "Track Mercury payment", projectId: null, steps: [] });
  createGoal(uid, { objective: "Hidden project goal", projectId: "other", steps: [] });
  state.chats.push(
    { id: "chat-main-ok", title: "Run", projectId: null, model: null, createdAt: fixed, updatedAt: fixed, pinned: false, preview: "", running: false, waiting: null, memoryPaused: false, privateSources: ["notes"] },
    { id: "chat-main-revoked", title: "Run", projectId: null, model: null, createdAt: fixed, updatedAt: fixed, pinned: false, preview: "", running: false, waiting: null, memoryPaused: false, privateSources: ["gmail:ca_gmail_primary"] },
    { id: "chat-other", title: "Run", projectId: "other", model: null, createdAt: fixed, updatedAt: fixed, pinned: false, preview: "", running: false, waiting: null, memoryPaused: false, privateSources: ["memory"] },
  );
  data.items.push(
    { id: "i-ok", chatId: "chat-main-ok", projectId: null, kind: "follow-up", title: "Verify invoice", detail: "Waiting", sources: [], createdAt: fixed, updatedAt: fixed, read: false, status: "open" },
    { id: "i-revoked", chatId: "chat-main-revoked", projectId: null, kind: "follow-up", title: "Secret revoked item", detail: "Hidden", sources: [], createdAt: fixed, updatedAt: fixed, read: false, status: "open" },
    { id: "i-other", chatId: "chat-other", projectId: "other", kind: "follow-up", title: "Other project item", detail: "Hidden", sources: [], createdAt: fixed, updatedAt: fixed, read: false, status: "open" },
  );

  // First run the queued goal
  const goalDone = completion();
  tickToday(uid, fixed);
  await goalDone;
  const goalPrompt = prompts.find(p => p.includes("Work on this confirmed assignment."));
  assert.ok(goalPrompt);
  assert.match(goalPrompt, /never duplicate the goal itself/i);

  // Now trigger a main check run
  const checkDone = completion();
  checkNow(uid);
  await checkDone;
  const checkPrompt = prompts.find(p => p.includes("Avoid duplicate tasks.") && !p.includes("Other project item") && p.includes("Verify invoice"));
  assert.ok(checkPrompt, prompts.join("\n---\n"));
  assert.doesNotMatch(checkPrompt, /Secret revoked item|Hidden project goal|Other project item/);
});

test("goal runs persist nextStep/note sources and queue note memorySuggestions without silently saving memories", { timeout: 10_000 }, async (t) => {
  const { recordTodaySource } = await import("../server/today/sources.ts");
  const state = user(uid);
  const noteTool = {
    name: "notes_read", label: "Read note", description: "Read note", app: "notes" as const, parameters: {},
    running: () => "Reading", readsPrivateData: true, readsUntrustedExternal: true,
    run: () => ({ text: "Lease renews June 1.", summary: "Read" }),
  };

  fakeModel(async ({ session }) => {
    assert.ok(session instanceof RunSession);
    const issued = recordTodaySource(
      { state, chat: session.chat, ctx: session.ctx },
      noteTool,
      { path: "Info/Apartment.md" },
      {
        text: "Lease renews June 1.",
        summary: "Read Info/Apartment.md",
        citationKeys: ["Info/Apartment.md"],
        noteCitations: new Map([[0, { path: "Info/Apartment.md" }]]),
        notePaths: ["Info/Apartment.md"],
      },
    );
    const noteToken = /\[source: (s_[0-9a-f]+)\]/.exec(issued ?? "")?.[1];
    assert.ok(noteToken, issued);
    const res = await session.callTool("report", "today_report", {
      items: [],
      progress: "Read Info/Apartment.md.\nFound lease renewal date June 1.",
      nextStep: "Send renewal question via email",
      sourceIds: [noteToken],
      memorySuggestions: [{ text: "Prefers email over phone calls for apartment matters.", kind: "preference", sourceId: noteToken }],
      completedSteps: 1,
      outcome: "review",
    });
    assert.equal(res.isError, false, res.text);
    return { failure: null };
  });

  const beforeMemories = state.memories.length;
  setTodaySettings(uid, settings({ notes: true, memory: true }), 0, fixed);
  state.today!.nextCheckAt = Infinity;
  const goal = createGoal(uid, { objective: "Prepare apartment renewal", steps: ["Check note", "Draft note"], projectId: null });
  const done = completion();
  tickToday(uid, fixed);
  await done;
  void t;

  assert.equal(goal.nextStep, "Send renewal question via email");
  assert.equal(goal.sources?.[0]?.note?.path, "Info/Apartment.md");
  assert.equal(state.memories.length, beforeMemories, "must not silently duplicate note preferences into Memory");
  const sug = state.memorySuggestions.find(s => s.sourceNotePath === "Info/Apartment.md");
  assert.ok(sug, "expected pending memory suggestion with sourceNotePath");
  assert.equal(sug.fromExternalContext, true);
  assert.equal(sug.sourceChatId, goal.lastChatId);

  // Recovery preserves nextStep and note sources.
  recoverToday(uid, fixed + 1);
  const recovered = state.today!.goals.find(g => g.id === goal.id);
  assert.ok(recovered);
  assert.equal(recovered.nextStep, "Send renewal question via email");
  assert.equal(recovered.sources?.[0]?.note?.path, "Info/Apartment.md");
});
