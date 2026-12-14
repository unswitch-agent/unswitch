// The scheduler supplies both the heartbeat and the capacity budget. Calling this module never starts a second timer.
import { translator } from "../../shared/messages.ts";
import { DEFAULT_SCHEDULE_TIMEOUT_MINUTES, isDirectApp, type BackgroundGoal, type Chat, type TodayRun, type TodayScope } from "../../shared/types.ts";
import { resolveBackgroundModel } from "../engine/background-model.ts";
import { deleteArchivedChat } from "../engine/context-archive.ts";
import { isRunning, onRunCompleted, sendMessage, stopRun, type RunCompletedInfo } from "../engine/run.ts";
import { canScheduleConnector } from "../schedules/connectors.ts";
import { activeRunCount, clearRunTimer, MAX_CONCURRENT_SCHEDULED_RUNS, onSchedulerTick, reserveScheduledSlot } from "../schedules/runner.ts";
import { emit, flush, isResetting, newId, user, type UserState } from "../store/db.ts";
import { briefDue, briefSlot, nextCheck, withinHours } from "./clock.ts";
import { acceptReport, addAttention, refreshReminders, trimHistory } from "./feed.ts";
import { selectedAccount } from "./policy.ts";
import { todayPrompt } from "./prompt.ts";
import { coverageComplete, takeTodayReport } from "./sources.ts";
import {
  attachEvidence, forgetTodayEvidence, carryEvidence, liveTodayScope, onGoalChange, publishToday, requireToday,
  scopeCurrent, workspaceKey, type TodayData,
} from "./store.ts";

function localRevision(state: UserState, scope: TodayScope) {
  let latest = 0;
  if (scope.projectId) {
    latest = state.projects.find(p => p.id === scope.projectId)?.updatedAt ?? 0;
    for (const chat of state.chats) {
      if (chat.projectId === scope.projectId && !chat.todayRunId && !chat.memoryPaused) latest = Math.max(latest, chat.updatedAt);
    }
  }
  if (scope.memory) {
    for (const m of state.memories) {
      if (m.scope === "personal" || m.projectId === scope.projectId) latest = Math.max(latest, m.updatedAt);
    }
  }
  return latest;
}

function advanceGoal(state: UserState, goal: BackgroundGoal, run: TodayRun, now: number, report: ReturnType<typeof takeTodayReport>) {
  const data = requireToday(state);
  const assignment = data.assignments[goal.id];
  if (!assignment) return false;
  const t = translator(state.settings.locale);
  if (report?.progress) {
    goal.progress = report.progress;
    assignment.evidence = carryEvidence(state, run.chatId, goal.progress, assignment.evidence);
  }
  goal.completedSteps = Math.max(goal.completedSteps, Math.min(goal.steps.length, report?.completedSteps ?? 0));
  goal.updatedAt = now;
  goal.nextRunAt = undefined;
  if (goal.actionStatus === "pending") goal.actionStatus = "uncertain";
  if (goal.actionStatus === "uncertain") {
    goal.status = "needs-input";
    goal.progress = t("today.uncertain");
    addAttention(state, run, goal.progress, now);
  } else if (run.status === "needs-approval") goal.status = "needs-input";
  else if (run.status === "stopped") goal.status = "paused";
  else if (run.status !== "done") goal.status = "failed";
  else if (report?.outcome === "waiting") {
    goal.status = "waiting";
    goal.nextRunAt = nextCheck(data.settings, now);
  } else if (report?.outcome === "completed" && goal.action && goal.actionStatus !== "confirmed") {
    goal.status = "needs-input";
    addAttention(state, run, t("today.blocked"), now);
  } else {
    goal.status = report?.outcome ?? "review";
    if (goal.status === "completed") goal.completedSteps = goal.steps.length;
  }
  return !["waiting", "paused"].includes(goal.status);
}

function cleanupOrphans(uid: string, state: UserState, data: TodayData) {
  const keep = new Set(data.runs.map(r => r.chatId));
  for (const file of state.artifacts) keep.add(file.chatId);
  for (const chat of state.chats.filter(c => c.todayRunId)) {
    if (!chat.todayRunId || keep.has(chat.id) || chat.running) continue;
    deleteArchivedChat(chat.id);
    state.chats.splice(state.chats.indexOf(chat), 1);
    delete state.messages[chat.id];
    delete state.transcripts[chat.id];
    forgetTodayEvidence(state, chat.id);
    emit(uid, { type: "chat.removed", chatId: chat.id });
  }
}

function finish(info: RunCompletedInfo, now = Date.now()) {
  const { userId: uid, chatId } = info;
  const report = takeTodayReport(chatId);
  const state = user(uid);
  const data = state.today;
  const run = data?.runs.find(r => r.chatId === chatId && r.status === "running");
  if (!data || !run) return;
  const t = translator(state.settings.locale);
  const chat = state.chats.find(c => c.id === chatId);
  const scope = chat && liveTodayScope(state, chat);
  const messages = state.messages[chatId] ?? [];
  const partial = run.error || (scope && report && !run.goalId && !coverageComplete(scope, report.covered)) ||
    messages.some(m => m.parts?.some(p => p.type === "activity" && (p.status === "error" || p.status === "blocked")));
  delete data.active[run.id];
  run.finishedAt = now;
  run.tokens = messages.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
  run.cost = messages.reduce((sum, m) => sum + (m.usage?.cost ?? 0), 0);
  run.status = !scope ? "stopped" : info.stoppedFor ? "needs-approval" :
    info.status === "done" && !report ? "error" : info.status;
  const goal = data.goals.find(g => g.id === run.goalId && g.lastChatId === chatId && g.status === "working");
  if (!scope) {
    if (goal) {
      goal.status = "paused";
      if (goal.actionStatus === "pending") goal.actionStatus = "uncertain";
    }
    publishToday(uid);
    return;
  }
  let notify = false;
  if (run.status === "done" && report) {
    notify = acceptReport(data, run, report, now);
    if (!partial && !goal) data.sources[run.projectId ?? "main"] = {
      lastSuccessAt: run.startedAt, localRevision: Math.min(run.startedAt, localRevision(state, scope)),
    };
    if (!goal) data.lastCheckAt = now;
  }
  if (run.status === "needs-approval") run.error = info.stoppedFor?.title || t("today.blocked");
  else if (run.status === "error") run.error = t("today.failed");
  else if (partial && run.status === "done") run.error = t("today.partial");
  if (run.error) notify = addAttention(state, run, run.error, now) || notify;
  else if (run.status === "done") {
    for (const i of data.items) {
      if (i.kind === "attention" && i.projectId === run.projectId && i.goalId === run.goalId && i.status === "open") i.status = "done";
    }
  }
  if (goal) notify = advanceGoal(state, goal, run, now, report) || notify;
  trimHistory(data, now);
  publishToday(uid, notify && (withinHours(data.settings, now) || run.kind === "brief"));
  cleanupOrphans(uid, state, data);
}

onRunCompleted(info => finish(info));

type Scan = TodayData["pending"][number];
function eligibleAccount(state: UserState, a: TodayScope["accounts"][number]) {
  return canScheduleConnector(state, a.app) && (isDirectApp(a.app) || canScheduleConnector(state, "composio"));
}

function canRunAssignment(state: UserState, scope: TodayScope) {
  return ((!scope.memory && !scope.projectId) || (state.settings.memoryEnabled && canScheduleConnector(state, "memory"))) &&
    (!scope.notes || canScheduleConnector(state, "notes")) && scope.accounts.every(a => eligibleAccount(state, a));
}

function scopeForScan(state: UserState, data: TodayData, projectId: string | null) {
  const s = data.settings;
  // Projects are processed separately. Their conversations are never copied into the general briefing.
  const accounts = projectId ? [] : s.accounts.filter(a => selectedAccount(state, a) && eligibleAccount(state, a));
  const memory = s.memory && state.settings.memoryEnabled && canScheduleConnector(state, "memory");
  const notes = !projectId && s.notes && data.notesWorkspace === workspaceKey(state) && canScheduleConnector(state, "notes");
  const scope: TodayScope = { accounts, projectId, memory, notes };
  const partial = (projectId ? !state.settings.memoryEnabled || !canScheduleConnector(state, "memory") :
    accounts.length !== s.accounts.length || s.notes !== notes) || s.memory !== memory;
  return { scope, partial };
}

function start(uid: string, now: number, request: Scan | BackgroundGoal, attended = false) {
  const state = user(uid);
  const data = requireToday(state);
  const goal = "objective" in request ? request : undefined;
  const { projectId } = request;
  const assignment = goal && data.assignments[goal.id];
  const kind = "kind" in request ? request.kind : "goal";
  const { scope, partial } = assignment ? { scope: assignment.scope, partial: false } : scopeForScan(state, data, projectId);
  const t = translator(state.settings.locale);
  if ((goal && (!assignment || !canRunAssignment(state, scope))) || !scopeCurrent(state, scope, assignment) || (goal && (
    goal.actionStatus === "pending" || goal.actionStatus === "uncertain" || (goal.deadline && goal.deadline <= now)))) {
    if (goal) {
      goal.status = "needs-input";
      goal.progress ||= t(goal.actionStatus === "uncertain" ? "today.uncertain" : "today.missing");
      goal.updatedAt = now;
      goal.nextRunAt = undefined;
    }
    publishToday(uid, withinHours(data.settings, now));
    return;
  }
  const cursor = data.sources[projectId ?? "main"];
  if ("manual" in request && !request.manual && !partial && request.kind === "check" && !scope.accounts.length && !scope.notes &&
    cursor && localRevision(state, scope) <= cursor.localRevision) return;
  const id = newId("today");
  const chatId = newId("chat");
  const run: TodayRun = {
    id, kind, chatId, goalId: goal?.id, projectId, startedAt: now, status: "running",
    error: partial ? t("today.missing") : undefined,
  };
  const evidence = assignment?.evidence;
  const base = state.settings.defaultModel;
  const chat: Chat = {
    id: chatId, todayRunId: id, scheduledTaskId: id,
    title: goal?.objective.slice(0, 80) ?? t(kind === "brief" ? "today.brief" : "today.check"),
    projectId, createdAt: now, updatedAt: now, pinned: false, preview: "", running: false, waiting: null,
    model: data.settings.model ?? (base ? resolveBackgroundModel(state, base) : null),
    privateSources: evidence?.sources.slice() ?? [], modelMetadataSources: evidence?.metadata.slice(),
    untrustedContentRead: Boolean(evidence?.untrusted), memoryPaused: !scope.memory && !projectId,
  };
  reserveScheduledSlot(uid, chatId, attended ? undefined : Math.min(DEFAULT_SCHEDULE_TIMEOUT_MINUTES * 60_000, (goal?.deadline ?? Infinity) - now));
  data.runs.unshift(run);
  data.active[id] = scope;
  if (goal) {
    goal.lastChatId = chatId;
    goal.status = "working";
    goal.updatedAt = now;
    goal.nextRunAt = undefined;
  }
  state.chats.unshift(chat);
  state.messages[chatId] = [];
  attachEvidence(state, chat, evidence);
  emit(uid, { type: "chat.upsert", chat: { ...chat } });
  publishToday(uid);
  try {
    if (partial && !scope.accounts.length && !scope.notes && !scope.memory && (!projectId || !state.settings.memoryEnabled || !canScheduleConnector(state, "memory"))) {
      run.status = "error";
      run.finishedAt = now;
      delete data.active[id];
      clearRunTimer(chatId);
      const detail = t("today.missing");
      state.messages[chatId] = [{ id: newId("msg"), role: "assistant", chatId, createdAt: now, parts: [{ type: "text", text: detail, id: newId("part") }], status: "done" }];
      const notify = addAttention(state, run, detail, now);
      trimHistory(data, now);
      publishToday(uid, notify && withinHours(data.settings, now));
      cleanupOrphans(uid, state, data);
      return chatId;
    }
    const action = goal?.actionStatus ? undefined : goal?.action;
    const text = todayPrompt(run, { ...scope, action }, cursor?.lastSuccessAt, goal);
    flush();
    const result = sendMessage(uid, chatId, { text }, { todayStart: true, unattended: !attended, approvedUrls: [] });
    if (result.ok) return chatId;
  } catch {
    // No exception text or model payload belongs in a notification.
  }
  clearRunTimer(chatId);
  finish({ userId: uid, chatId, status: "error" }, now);
}

function queueChecks(data: TodayData, now: number, manual: boolean) {
  const s = data.settings;
  const kind = briefDue(s, data.lastBriefAt, now) ? "brief" : "check";
  if (kind === "brief") data.lastBriefAt = now;
  const projects: (string | null)[] = [...s.projectIds];
  if (s.accounts.length || s.memory || s.notes) projects.unshift(null);
  data.pending = projects.map(projectId => ({ projectId, kind, manual }));
  data.nextCheckAt = nextCheck(s, now);
}

function busy(data: TodayData) {
  return data.pending.length || data.runs.some(r => r.status === "running" && r.kind !== "goal");
}

export function checkNow(uid: string) {
  const data = requireToday(user(uid));
  if (busy(data)) throw new Error("A check is already in progress.");
  queueChecks(data, Date.now(), true);
  publishToday(uid);
  tickToday(uid);
}

export function reviewToday(uid: string, goalId?: string, runChatId?: string) {
  const data = requireToday(user(uid));
  const goal = goalId && data.goals.find(g => g.id === goalId);
  const run = runChatId && data.runs.find(r => r.chatId === runChatId);
  if (goal) {
    if (!["needs-input", "failed", "waiting", "review"].includes(goal.status) ||
      goal.actionStatus === "uncertain" || goal.actionStatus === "pending" ||
      (runChatId && runChatId !== goal.lastChatId)) throw new Error("This goal is unavailable.");
    return start(uid, Date.now(), goal, true);
  }
  if (!goalId && run && run.kind !== "goal" && run.status !== "running" && !busy(data)) {
    return start(uid, Date.now(), { projectId: run.projectId, kind: run.kind, manual: true }, true);
  }
  throw new Error("This review is no longer available.");
}

export function tickToday(uid: string, now = Date.now()) {
  if (isResetting()) return;
  const state = user(uid);
  const data = state.today;
  if (!data?.settings.enabled || data.settings.paused) return;
  let changed = refreshReminders(data, now);
  let notify = false;
  for (const goal of data.goals) {
    if (!goal.deadline || goal.deadline > now || ["completed", "cancelled", "overdue"].includes(goal.status)) continue;
    goal.status = "overdue";
    goal.updatedAt = now;
    goal.nextRunAt = undefined;
    if (goal.lastChatId) stopRun(goal.lastChatId);
    if (!goal.progress) goal.progress = translator(state.settings.locale)("today.expired");
    changed = notify = true;
  }
  if ((data.nextCheckAt ?? 0) <= now && !busy(data)) {
    if (withinHours(data.settings, now) || (briefDue(data.settings, data.lastBriefAt, now) &&
        briefSlot(data.settings, now))) queueChecks(data, now, false);
    else data.nextCheckAt = nextCheck(data.settings, now);
    changed = true;
  }
  for (const goal of [...data.goals].reverse()) {
    if (activeRunCount(uid) >= MAX_CONCURRENT_SCHEDULED_RUNS) break;
    if (goal.status !== "queued" && !(goal.status === "waiting" && (goal.nextRunAt ?? Infinity) <= now && withinHours(data.settings, now))) continue;
    if (goal.lastChatId && isRunning(goal.lastChatId)) continue;
    start(uid, now, goal);
  }
  while (data.pending.length && activeRunCount(uid) < MAX_CONCURRENT_SCHEDULED_RUNS) {
    const request = data.pending.shift();
    if (request) start(uid, now, request);
    changed = true;
  }
  if (changed) publishToday(uid, notify && withinHours(data.settings, now));
}

export function stopTodayRuns(uid: string) {
  for (const r of user(uid).today?.runs ?? []) if (r.status === "running") stopRun(r.chatId);
}

function safeTick(uid: string) {
  try { tickToday(uid); }
  catch { console.error("[today] Could not start a check. Review Today settings and local storage."); }
}

onSchedulerTick(safeTick);
onGoalChange((uid, cancel) => {
  if (cancel) stopRun(cancel);
  queueMicrotask(() => safeTick(uid));
});
