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
  assert.equal(refreshReminders(data, fixed + 14 * minute), false);
  assert.equal(refreshReminders(data, fixed + 15 * minute), true);
  assert.ok(data.notificationId);
  assert.equal(refreshReminders(data, fixed + 20 * minute), false);
  const item = data.items[0];
  item.status = "dismissed";
  acceptReport(data, run, report, fixed + 21 * minute);
  assert.equal(item.status, "dismissed");
  report.items[0].dueAt = fixed + 45 * minute;
  acceptReport(data, run, report, fixed + 22 * minute);
  assert.equal(data.items[0].status, "open");
  data.items[0].snoozedUntil = fixed + 36 * minute;
  assert.equal(refreshReminders(data, fixed + 34 * minute), false);
  assert.equal(refreshReminders(data, fixed + 36 * minute), true);
  refreshReminders(data, fixed + 50 * minute);
  assert.equal(data.items[0].status, "done");
});
