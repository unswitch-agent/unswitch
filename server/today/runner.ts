// The scheduler supplies both the heartbeat and the capacity budget. Calling this module never starts a second timer.
import { createHash } from "node:crypto";
import { translator } from "../../shared/messages.ts";
import { DEFAULT_SCHEDULE_TIMEOUT_MINUTES, isDirectApp, type BackgroundGoal, type Chat, type ModelRef, type TodayRun, type TodayScope } from "../../shared/types.ts";
import { withScheduledDispatch } from "../broker/client.ts";
import { sourceForAccount } from "../connectors/access.ts";
import { resolveBackgroundModel } from "../engine/background-model.ts";
import { isRunning, onRunCompleted, sendMessage, stopRun, type RunCompletedInfo } from "../engine/run.ts";
import { syncJobDefinitions } from "../jobs/store.ts";
import { NoteRefused } from "../memory/guard.ts";
import { addMemorySuggestion } from "../memory/store.ts";
import { canScheduleConnector } from "../schedules/connectors.ts";
import { clearRunTimer, hasScheduledCapacity, onSchedulerTick, reserveScheduledSlot } from "../schedules/runner.ts";
import { emit, flush, isResetting, newId, user, type UserState } from "../store/db.ts";
import { briefDue, briefSlot, nextCheck, withinHours } from "./clock.ts";
import { acceptReport, addAttention, refreshReminders, trimHistory } from "./feed.ts";
import { selectedAccount } from "./policy.ts";
import { todayPrompt } from "./prompt.ts";
import { coverageComplete, takeTodayReport } from "./sources.ts";
import {
  attachEvidence, carryEvidence, cleanupOrphanTodayChats, liveTodayScope, onGoalChange, publishToday, requireToday,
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
    if (report.nextStep) {
      goal.nextStep = report.nextStep.replace(/\s+/g, " ").trim().slice(0, 240);
      assignment.evidence = carryEvidence(state, run.chatId, goal.nextStep, assignment.evidence);
    } else {
      delete goal.nextStep;
    }
  } else if (report?.nextStep) {
    goal.nextStep = report.nextStep.replace(/\s+/g, " ").trim().slice(0, 240);
    assignment.evidence = carryEvidence(state, run.chatId, goal.nextStep, assignment.evidence);
  }
  if (report?.sourceIds?.length) {
    const byId = new Map(report.sources.filter(s => s.chatId === run.chatId).map(s => [s.id, s]));
    const resolved = report.sourceIds.flatMap(id => byId.get(id) ?? []).slice(0, 12);
    if (resolved.length) goal.sources = resolved;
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
    if (state.settings.memoryEnabled && scope.notes && report.resolvedSuggestions?.length) {
      for (const sug of report.resolvedSuggestions.slice(0, 3)) {
        try {
          addMemorySuggestion(uid, {
            author: { by: "model", ownWords: "" },
            text: sug.text,
            scope: run.projectId ? "project" : "personal",
            projectId: run.projectId,
            kind: sug.kind,
            origin: "inferred",
            fromExternalContext: true,
            sourceChatId: run.chatId,
            sourceLabel: `${t("todayTool.notes")} · ${sug.notePath}`,
            sourceNotePath: sug.notePath,
          });
        } catch (err) {
          if (!(err instanceof NoteRefused)) throw err;
        }
      }
    }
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
  const goalsExpired = trimHistory(data, now);
  publishToday(uid, notify && (withinHours(data.settings, now) || run.kind === "brief"));
  if (goalsExpired) syncJobDefinitions(uid);
  cleanupOrphanTodayChats(uid, state, data);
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

function existingTodayContext(state: UserState, data: TodayData, scope: TodayScope, now: number) {
  const allowedAccounts = new Set<string>();
  for (const a of scope.accounts) {
    allowedAccounts.add(sourceForAccount(a.app, a.accountId));
    const acc = selectedAccount(state, a);
    if (acc?.composioId) allowedAccounts.add(sourceForAccount(a.app, acc.composioId));
  }
  const sourceAllowed = (source: string): boolean => {
    if (source === "today") return true;
    if (source === "notes") return scope.notes;
    if (source === "memory" || source === "recall") return scope.memory;
    if (source === "search_chats" || source === "search_saved_files") return scope.projectId !== null;
    return allowedAccounts.has(source);
  };

  const recentCutoff = now - 7 * 86_400_000;
  const activeGoals = data.goals
    .filter(g => {
      if (g.projectId !== scope.projectId || ["completed", "cancelled"].includes(g.status)) return false;
      const assignment = data.assignments[g.id];
      if (!assignment) return false;
      if (assignment.scope.projectId !== scope.projectId) return false;
      return (assignment.evidence?.sources ?? []).every(sourceAllowed);
    })
    .slice(0, 15);

  const relevantItems = data.items
    .filter(item => {
      if (item.projectId !== scope.projectId || item.kind === "attention") return false;
      if (item.status !== "open" && item.updatedAt < recentCutoff) return false;
      const itemChat = state.chats.find(c => c.id === item.chatId && c.projectId === scope.projectId);
      if (!itemChat) return false;
      return (itemChat.privateSources ?? []).every(sourceAllowed);
    })
    .slice(0, 25);

  if (!activeGoals.length && !relevantItems.length) return undefined;

  const summary = JSON.stringify({
    goals: activeGoals.map(g => ({
      status: g.status,
      objective: g.objective.slice(0, 140),
      ...(g.deadline ? { deadline: new Date(g.deadline).toISOString() } : {}),
    })),
    items: relevantItems.map(item => ({
      kind: item.kind,
      status: (item.snoozedUntil ?? 0) > now ? "snoozed" : item.status,
      title: item.title.slice(0, 120),
      ...(item.dueAt ? { dueAt: new Date(item.dueAt).toISOString() } : {}),
    })),
  });

  type Ev = NonNullable<TodayData["assignments"][string]["evidence"]>;
  const sources = new Set<string>(["today"]);
  const metadata = new Set<string>();
  const tokens = new Set<string>();
  let incomplete = false;
  let untrusted = true;

  for (const g of activeGoals) {
    const ev = data.assignments[g.id]?.evidence;
    if (!ev) continue;
    for (const s of ev.sources) sources.add(s);
    for (const m of ev.metadata) metadata.add(m);
    for (const tok of ev.tokens) tokens.add(tok);
    if (ev.incomplete) incomplete = true;
    if (ev.untrusted) untrusted = true;
  }

  let evidence: Ev = {
    sources: [...sources],
    metadata: [...metadata],
    tokens: [...tokens].slice(0, 512),
    incomplete: tokens.size > 512 || incomplete,
    untrusted,
  };

  const carriedChats = new Set<string>();
  for (const item of relevantItems) {
    if (carriedChats.has(item.chatId)) continue;
    carriedChats.add(item.chatId);
    evidence = carryEvidence(state, item.chatId, summary, evidence);
  }

  return { summary, evidence };
}

function todayRunModel(state: UserState, data: TodayData): ModelRef | null {
  const base = state.settings.defaultModel;
  return data.settings.model ?? (base ? resolveBackgroundModel(state, base) : null);
}

/** Saved permissions belong to what the user selected for Today, not to one run. Another
 * account, source, project or model needs a new choice. An unavailable account does not. */
function permissionTask(data: TodayData, projectId: string | null, model: ModelRef | null, assigned?: TodayScope) {
  const { accounts, memory, notes } = assigned ?? data.settings;
  const selected = projectId ? [] : accounts.map(a => JSON.stringify([a.app, a.accountId, a.connectedAt, [...(a.channels ?? [])].sort()])).sort();
  return "today." + createHash("sha256").update(JSON.stringify([projectId, model?.provider, model?.id, selected, memory, !projectId && notes])).digest("hex");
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
  const existing = !goal ? existingTodayContext(state, data, scope, now) : undefined;
  const evidence = goal ? assignment?.evidence : existing?.evidence;
  const model = todayRunModel(state, data);
  const chat: Chat = {
    id: chatId, todayRunId: id, scheduledTaskId: id,
    title: goal?.objective.slice(0, 80) ?? t(kind === "brief" ? "today.brief" : "today.check"),
    projectId, createdAt: now, updatedAt: now, pinned: false, preview: "", running: false, waiting: null,
    model,
    privateSources: evidence?.sources.slice() ?? [], modelMetadataSources: evidence?.metadata.slice(),
    untrustedContentRead: Boolean(evidence?.untrusted), memoryPaused: !scope.memory && !projectId,
  };
  reserveScheduledSlot(uid, chatId, attended ? undefined : Math.min(DEFAULT_SCHEDULE_TIMEOUT_MINUTES * 60_000, (goal?.deadline ?? Infinity) - now), model);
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
      const goalsExpired = trimHistory(data, now);
      publishToday(uid, notify && withinHours(data.settings, now));
      if (goalsExpired) syncJobDefinitions(uid);
      cleanupOrphanTodayChats(uid, state, data);
      return chatId;
    }
    const action = goal?.actionStatus ? undefined : goal?.action;
    const text = todayPrompt(run, { ...scope, action }, cursor?.lastSuccessAt, goal, existing?.summary);
    flush();
    const result = withScheduledDispatch(permissionTask(data, projectId, model, assignment ? scope : undefined), !attended, () =>
      sendMessage(uid, chatId, { text }, { todayStart: true, unattended: !attended, approvedUrls: [] }));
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
  const model = todayRunModel(state, data);
  for (const goal of [...data.goals].reverse()) {
    if (!hasScheduledCapacity(uid, model)) break;
    if (goal.status !== "queued" && !(goal.status === "waiting" && (goal.nextRunAt ?? Infinity) <= now && withinHours(data.settings, now))) continue;
    if (goal.lastChatId && isRunning(goal.lastChatId)) continue;
    start(uid, now, goal);
  }
  while (data.pending.length && hasScheduledCapacity(uid, model)) {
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
