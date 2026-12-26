// Today enrollment and assignments are permission-bearing state. A run can only narrow its original selection.
import type {
  BackgroundGoal, Chat, TodayGoalCommand, TodayGoalInput, TodayItem, TodayRun, TodayScope,
  TodaySettings, TodaySummary, TodayView,
} from "../../shared/types.ts";
import { classifyTodayInbox, todayItemState } from "../../shared/today-inbox.ts";
import { translator } from "../../shared/messages.ts";
import { chatDisclosureEvidence } from "../disclosure/model-transfer.ts";
import { matchingPrivateTokens } from "../disclosure/precheck.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { notificationKey, shouldSuppressNotification } from "../../shared/notification-dedup.ts";
import { getJobsView, syncJobDefinitions } from "../jobs/store.ts";
import { listTriggerSummaries } from "../triggers/store.ts";
import { deleteArchivedChat } from "../engine/context-archive.ts";
import { emit, flush, newId, save, user, type UserState } from "../store/db.ts";
import { briefSlot, localDay, nextCheck, withinHours } from "./clock.ts";
import { recoverBriefTopics } from "./brief-history.ts";
import { recoverTodayAssignments, recoverTodayHistory, settingsSchema, selectedAccount, selectedScope, validateGoal, validateSettings } from "./policy.ts";

interface ContextEvidence {
  tokens: string[];
  sources: string[];
  metadata: string[];
  incomplete: boolean;
  untrusted: boolean;
}

export interface TodaySourceState {
  lastSuccessAt: number;
  localRevision: number;
}

export interface TodayData {
  separateBriefTopics?: boolean;
  settings: TodaySettings;
  revision: number;
  lastCheckAt?: number;
  lastBriefAt?: number;
  nextCheckAt?: number;
  notificationId?: string;
  notesWorkspace?: string;
  sources: Record<string, TodaySourceState>;
  items: TodayItem[];
  runs: TodayRun[];
  goals: BackgroundGoal[];
  /** Selected inputs are pinned on confirmation. Later expansion never expands a goal. */
  assignments: Record<string, { scope: TodayScope; notesWorkspace?: string; evidence?: ContextEvidence }>;
  pending: { projectId: string | null; kind: "brief" | "check"; manual: boolean }[];
  active: Record<string, TodayScope>;
}

export function emptyToday(): TodayData {
  return {
    settings: {
      enabled: false, paused: false, accounts: [], projectIds: [], notes: false, memory: false,
      days: [1, 2, 3, 4, 5], startTime: "08:00", endTime: "18:00", briefTime: "08:00",
      intervalMinutes: 120, reminderMinutes: 15, notifications: false, model: null,
    },
    separateBriefTopics: true, revision: 0, items: [], runs: [], goals: [], sources: {}, assignments: {}, pending: [], active: {},
  };
}

export function todaySummary(state: UserState, now = Date.now()): TodaySummary {
  const data = state.today ?? emptyToday();
  const { enabled, paused, notifications } = data.settings;
  const lastSuccessfulCheckAt = Object.values(data.sources).reduce<number | undefined>(
    (best, s) => (best === undefined || s.lastSuccessAt > best ? s.lastSuccessAt : best),
    data.lastCheckAt,
  );
  const missedWorkCount =
    enabled && !paused && data.nextCheckAt !== undefined && now > data.nextCheckAt + data.settings.intervalMinutes * 60_000
      ? 1
      : 0;
  const suppressed = shouldSuppressNotification({ now, quietHours: data.settings.quietHours });
  const { needsYou } = classifyTodayInbox(data, now);
  return {
    enabled, paused, revision: data.revision,
    unread: enabled ? data.items.filter(i => !i.read && i.status === "open" && (i.snoozedUntil ?? 0) <= now).length : 0,
    needsYou: enabled ? needsYou.items.length + needsYou.goals.length : 0,
    running: data.runs.some(r => r.status === "running") || data.pending.length > 0,
    nextCheckAt: data.nextCheckAt, lastCheckAt: data.lastCheckAt,
    ...(lastSuccessfulCheckAt !== undefined ? { lastSuccessfulCheckAt } : {}),
    missedWorkCount,
    notificationId: enabled && !paused && notifications && !suppressed ? data.notificationId : undefined,
  };
}

export function todayView(state: UserState, userId = "local"): TodayView {
  const { settings, items, goals, runs } = state.today ?? emptyToday();
  const summary = todaySummary(state);
  return {
    settings,
    items,
    goals,
    runs,
    summary,
    jobs: getJobsView(userId),
    triggers: listTriggerSummaries(userId),
    hostStatus: {
      awakeHostRequired: true,
      ...(summary.lastSuccessfulCheckAt !== undefined ? { lastSuccessfulCheckAt: summary.lastSuccessfulCheckAt } : {}),
      missedChecks: summary.missedWorkCount ?? 0,
    },
  };
}

export function publishToday(uid: string, notify = false) {
  const state = user(uid);
  const data = state.today;
  if (!data) return;
  data.revision++;
  if (notify && data.settings.notifications) {
    data.notificationId = notificationKey("today", "attention", data.revision);
  }
  save();
  emit(uid, { type: "today", today: todaySummary(state) });
}

export function workspaceKey(state: UserState) {
  const notes = state.settings.notes;
  return JSON.stringify([notes?.provider ?? "builtin", notes?.path ?? ""]);
}

export function setTodaySettings(uid: string, raw: unknown, revision: unknown, now = Date.now()) {
  const state = user(uid);
  const old = state.today ?? emptyToday();
  if (revision !== old.revision) throw new Error("Today changed. Refresh and try again.");
  const settings = validateSettings(state, raw);
  const changed = JSON.stringify([old.settings.accounts, old.settings.projectIds, old.settings.notes, old.settings.memory, old.notesWorkspace])
    !== JSON.stringify([settings.accounts, settings.projectIds, settings.notes, settings.memory, settings.notes ? workspaceKey(state) : undefined]);
  const data: TodayData = {
    ...old, settings, pending: [], active: {}, nextCheckAt: nextCheck(settings, now),
    notesWorkspace: settings.notes ? workspaceKey(state) : undefined,
    notificationId: undefined, sources: changed ? {} : old.sources,
  };
  if (settings.enabled && !settings.paused && (!old.settings.enabled || changed) &&
      (withinHours(settings, now) || briefSlot(settings, now))) {
    data.nextCheckAt = now;
  }
  invalidatePendingSends(old);
  commitPermission(state, { today: data }, { today: { ...old, settings: { ...old.settings, paused: true }, pending: [], active: {} } });
  publishToday(uid);
}

export function requireToday(state: UserState) {
  const data = state.today;
  if (!data?.settings.enabled || data.settings.paused) throw new Error("Enable or resume Today first.");
  return data;
}

export function scopeCurrent(state: UserState, scope: TodayScope, assignment?: TodayData["assignments"][string]) {
  const data = state.today;
  if (!data?.settings.enabled || data.settings.paused) return false;
  const current = data.settings;
  if (scope.projectId !== null && (!current.projectIds.includes(scope.projectId) ||
    !state.projects.some(p => p.id === scope.projectId))) return false;
  if (scope.notes && (!current.notes || data.notesWorkspace !== workspaceKey(state) ||
      (assignment && assignment.notesWorkspace !== data.notesWorkspace))) return false;
  if (scope.memory && !current.memory) return false;
  return scope.accounts.every(a => selectedAccount(state, a) && current.accounts.some(c =>
    c.app === a.app && c.accountId === a.accountId && c.connectedAt === a.connectedAt &&
    (!c.channels?.length || (a.channels?.length && a.channels.every(id => c.channels?.includes(id))))));
}

export function liveTodayScope(state: UserState, chat: Chat): TodayScope | undefined {
  const data = state.today;
  if (!data || !chat.todayRunId || chat.scheduledTaskId !== chat.todayRunId) return;
  const run = data.runs.find(r => r.id === chat.todayRunId && r.chatId === chat.id && r.status === "running");
  const scope = data.active[chat.todayRunId];
  const assignment = run?.goalId ? data.assignments[run.goalId] : undefined;
  if (!run || !scope || scope.projectId !== chat.projectId || !state.chats.includes(chat) || !scopeCurrent(state, scope, assignment)) return;
  if (run.goalId) {
    const goal = data.goals.find(g => g.id === run.goalId && g.status === "working" && g.lastChatId === chat.id);
    if (!goal || !assignment || (goal.deadline && goal.deadline <= Date.now())) return;
    return { ...scope, action: goal.actionStatus ? undefined : goal.action };
  }
  return scope;
}

function workingGoal(state: UserState, chat: Chat) {
  return state.today?.goals.find(g => g.lastChatId === chat.id);
}

/** Write ahead of dispatch. An unknown result is never an invitation to send again. */
export function beginTodayAction(state: UserState, chat: Chat) {
  const goal = workingGoal(state, chat);
  if (!goal || goal.actionStatus || !liveTodayScope(state, chat)?.action) throw new Error("No pending action is assigned.");
  goal.actionStatus = "pending";
  flush();
}

export function settleTodayAction(state: UserState, chat: Chat, confirmed: boolean) {
  const goal = workingGoal(state, chat);
  if (goal?.actionStatus !== "pending") return;
  goal.actionStatus = confirmed ? "confirmed" : "uncertain";
  flush();
}

export function carryEvidence(state: UserState, chatId: string, text: string, prior?: ContextEvidence): ContextEvidence {
  const chat = state.chats.find(c => c.id === chatId);
  if (!chat) throw new Error("Source conversation no longer available.");
  const evidence = chatDisclosureEvidence(state, chat, true);
  const tokens = [...new Set([...(prior?.tokens ?? []), ...matchingPrivateTokens([text], evidence.privateTokens ?? [])])];
  return {
    sources: [...new Set([...(prior?.sources ?? []), ...(chat.privateSources ?? [])])],
    metadata: [...new Set([...(prior?.metadata ?? []), ...(chat.modelMetadataSources ?? [])])],
    tokens: tokens.slice(0, 512), incomplete: tokens.length > 512 || !evidence.allowed() || Boolean(prior?.incomplete),
    untrusted: Boolean(prior?.untrusted || chat.untrustedContentRead),
  };
}

export function attachEvidence(state: UserState, chat: Chat, evidence?: ContextEvidence) {
  const incomplete = evidence?.incomplete ?? false;
  (state.disclosureEvidence ??= {})[chat.id] = {
    scheduleBound: true, tokens: (evidence?.tokens ?? []).map(token => [token, null]), results: [], overflow: incomplete, incomplete,
  };
}

type Wake = (uid: string, cancel?: string) => void;
let wake: Wake | undefined;
export function onGoalChange(listener: Wake) { wake = listener; }

export function createGoal(uid: string, input: TodayGoalInput, sourceChatId?: string): BackgroundGoal {
  const state = user(uid);
  const data = requireToday(state);
  const now = Date.now();
  const parsed = validateGoal(input, data.settings, now);
  const draft = parsed.action?.reviewedDraft;
  if (draft) {
    const run = state.jobs?.occurrences.find(o => o.runId === draft.runId);
    const checkpoint = state.jobs?.checkpoints[draft.runId];
    const source = state.chats.find(c => c.id === run?.sourceChatId);
    if (sourceChatId || !source || source.temporary || source.externalOrigin || source.projectId !== parsed.projectId ||
        run?.state !== "completed" || run.quarantined || !checkpoint?.completedStepIds.includes("weekly-private-review") ||
        checkpoint.validatedArtifacts[0]?.preview !== draft.body ||
        data.goals.some(g => g.action?.reviewedDraft?.runId === draft.runId && (g.status !== "cancelled" || g.actionStatus))) {
      throw new Error("Review the original draft and its project before assigning delivery.");
    }
    sourceChatId = source.id;
  }
  const scope = selectedScope(data.settings, parsed.projectId);
  if (!scopeCurrent(state, scope)) throw new Error("Review the selected sources.");
  if (data.goals.filter(g => !["completed", "cancelled"].includes(g.status)).length >= 100) throw new Error("Too many active goals.");
  const goal: BackgroundGoal = {
    ...parsed, id: newId("goal"), status: "queued", createdAt: now, updatedAt: now,
    nextRunAt: now, completedSteps: 0, progress: "",
  };
  const evidence = sourceChatId ? carryEvidence(state, sourceChatId, JSON.stringify(parsed)) : undefined;
  const assignment = { scope, evidence, notesWorkspace: data.notesWorkspace };
  const next = { ...data, goals: [goal, ...data.goals], assignments: { ...data.assignments, [goal.id]: assignment } };
  commitPermission(state, { today: next });
  publishToday(uid);
  wake?.(uid);
  return goal;
}

export function changeGoal(uid: string, id: string, command: Exclude<TodayGoalCommand, "review">, instruction?: string, sourceChatId?: string): BackgroundGoal {
  const state = user(uid);
  const data = state.today;
  const previous = data?.goals.find(g => g.id === id);
  const assignment = data?.assignments[id];
  if (!previous || !data || !assignment || previous.status === "cancelled" || previous.status === "completed") throw new Error("Goal is inactive.");
  const now = Date.now();
  const goal: BackgroundGoal = { ...previous, updatedAt: now, nextRunAt: undefined };
  let evidence = assignment.evidence;
  switch (command) {
    case "pause": goal.status = "paused"; break;
    case "cancel": goal.status = "cancelled"; break;
    case "complete": goal.status = "completed"; break;
    case "steer":
    case "resume": {
      if (!scopeCurrent(state, assignment.scope, assignment) || (goal.deadline && now >= goal.deadline)
        || goal.actionStatus === "uncertain" || goal.actionStatus === "pending") throw new Error("Review this goal and its permissions.");
      if (command === "steer") {
        if (!instruction?.trim()) throw new Error("Include instructions.");
        goal.objective += "\n" + instruction.trim();
        if (goal.objective.length > 4000) throw new Error("Shorten your instructions.");
        if (sourceChatId) evidence = carryEvidence(state, sourceChatId, instruction, evidence);
      } else if (goal.status === "working" || goal.status === "queued") throw new Error("Already working.");
      goal.status = "queued";
      goal.nextRunAt = now;
      break;
    }
    default: throw new Error("Unknown goal command.");
  }
  invalidatePendingSends(previous);
  const next = {
    ...data, goals: data.goals.map(g => g === previous ? goal : g),
    assignments: { ...data.assignments, [id]: { ...assignment, evidence } },
  };
  commitPermission(state, { today: next }, { today: { ...data, goals: data.goals.map(g => g === previous ? { ...g, status: "paused" as const } : g) } });
  publishToday(uid);
  wake?.(uid, previous.status === "working" ? previous.lastChatId : undefined);
  return goal;
}

export function forgetTodayEvidence(state: UserState, chatId: string) {
  if (state.disclosureEvidence) delete state.disclosureEvidence[chatId];
}

export function forgetTodayChat(uid: string, chatId: string) {
  const data = user(uid).today;
  if (!data?.runs.some(r => r.chatId === chatId)) return;
  data.items = data.items.filter(i => i.chatId !== chatId);
  for (const run of data.runs) if (run.chatId === chatId) delete data.active[run.id];
  data.runs = data.runs.filter(r => r.chatId !== chatId);
  for (const goal of data.goals) if (goal.lastChatId === chatId) {
    if (goal.actionStatus === "pending") goal.actionStatus = "uncertain";
    if (!["cancelled", "completed"].includes(goal.status)) goal.status = "paused";
    delete goal.lastChatId;
  }
  publishToday(uid);
}

export function cleanupOrphanTodayChats(uid: string, state: UserState, data: TodayData) {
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

export function isCompletedTodayItem(item: TodayItem, now = Date.now()): boolean {
  const state = todayItemState(item, now);
  return state === "done" || state === "reported";
}

export function isEarlierTodayItem(item: TodayItem, allItems: readonly TodayItem[], now = Date.now()): boolean {
  const state = todayItemState(item, now);
  if (state === "deferred") return true;
  if (item.kind === "brief" && state === "active") {
    let latestBriefAt = -Infinity;
    for (const other of allItems) {
      if (other.kind === "brief" && todayItemState(other, now) === "active") {
        if (other.createdAt > latestBriefAt) latestBriefAt = other.createdAt;
      }
    }
    return Number.isFinite(latestBriefAt) && localDay(item.createdAt) !== localDay(latestBriefAt);
  }
  return false;
}

export function isDeletableTodayRun(state: UserState, data: TodayData, run: TodayRun): boolean {
  if (run.status === "running") return false;
  if (Object.hasOwn(data.active, run.id)) return false;
  if (state.chats.some(c => c.id === run.chatId && c.running)) return false;
  if (data.goals.some(g => g.lastChatId === run.chatId && (g.status === "working" || g.actionStatus === "pending"))) return false;
  return true;
}

export function isFinishedTodayGoal(goal: BackgroundGoal): boolean {
  return goal.status === "completed" || goal.status === "cancelled";
}

export function deleteCompletedToday(
  uid: string,
  input: { itemIds?: string[]; goalIds?: string[] },
  now = Date.now(),
): { deletedCount: number } {
  const state = user(uid);
  const data = state.today;
  if (!data) return { deletedCount: 0 };
  const itemIds = new Set(input.itemIds ?? []);
  const goalIds = new Set(input.goalIds ?? []);

  for (const id of itemIds) {
    const item = data.items.find(i => i.id === id);
    if (item && !isCompletedTodayItem(item, now)) {
      throw new Error("Only completed items can be deleted.");
    }
  }
  for (const id of goalIds) {
    const goal = data.goals.find(g => g.id === id);
    if (goal && !isFinishedTodayGoal(goal)) {
      throw new Error("Only completed or cancelled goals can be deleted.");
    }
  }

  const items = data.items.filter(i => !itemIds.has(i.id));
  const goals = data.goals.filter(g => !goalIds.has(g.id));
  const deletedItems = data.items.length - items.length;
  const deletedGoals = data.goals.length - goals.length;
  const deletedCount = deletedItems + deletedGoals;
  if (deletedCount === 0) return { deletedCount: 0 };

  const assignments = { ...data.assignments };
  for (const id of goalIds) delete assignments[id];
  const next: TodayData = { ...data, items, goals, assignments };
  commitPermission(state, { today: next });
  if (deletedGoals) syncJobDefinitions(uid);
  publishToday(uid);
  return { deletedCount };
}

export function deleteEarlierToday(
  uid: string,
  input: { itemIds?: string[] },
  now = Date.now(),
): { deletedCount: number } {
  const state = user(uid);
  const data = state.today;
  if (!data) return { deletedCount: 0 };
  const itemIds = new Set(input.itemIds ?? []);

  for (const id of itemIds) {
    const item = data.items.find(i => i.id === id);
    if (item && !isEarlierTodayItem(item, data.items, now)) {
      throw new Error("Only earlier briefs, snoozed, or dismissed items can be deleted.");
    }
  }

  const items = data.items.filter(i => !itemIds.has(i.id));
  const deletedCount = data.items.length - items.length;
  if (deletedCount === 0) return { deletedCount: 0 };

  const next: TodayData = { ...data, items };
  commitPermission(state, { today: next });
  publishToday(uid);
  return { deletedCount };
}

export function deleteTodayRuns(
  uid: string,
  input: { runIds?: string[] },
): { deletedCount: number; deletedItemCount: number } {
  const state = user(uid);
  const data = state.today;
  if (!data) return { deletedCount: 0, deletedItemCount: 0 };
  const runIds = new Set(input.runIds ?? []);

  for (const id of runIds) {
    const run = data.runs.find(r => r.id === id);
    if (run && !isDeletableTodayRun(state, data, run)) {
      throw new Error("Running activity entries cannot be deleted.");
    }
  }

  const runs = data.runs.filter(r => !runIds.has(r.id));
  const deletedCount = data.runs.length - runs.length;
  if (deletedCount === 0) return { deletedCount: 0, deletedItemCount: 0 };

  const survivingChatIds = new Set(runs.map(r => r.chatId));
  const removedChatIds = new Set(
    data.runs
      .filter(r => runIds.has(r.id) && !survivingChatIds.has(r.chatId))
      .map(r => r.chatId),
  );
  const items = data.items.filter(i => !removedChatIds.has(i.chatId));
  const deletedItemCount = data.items.length - items.length;
  const goals = data.goals.map(g => {
    if (g.lastChatId && removedChatIds.has(g.lastChatId)) {
      const copy: BackgroundGoal = { ...g };
      delete copy.lastChatId;
      return copy;
    }
    return g;
  });

  const next: TodayData = { ...data, runs, items, goals };
  commitPermission(state, { today: next });
  cleanupOrphanTodayChats(uid, state, next);
  publishToday(uid);
  return { deletedCount, deletedItemCount };
}

export function forgetTodayProject(uid: string, id: string) {
  const state = user(uid);
  const data = state.today;
  if (!data) return;
  const settings = { ...data.settings, projectIds: data.settings.projectIds.filter(project => project !== id) };
  if (!settings.accounts.length && !settings.memory && !settings.notes && !settings.projectIds.length) settings.enabled = false;
  const next = { ...data, settings, pending: data.pending.filter(p => p.projectId !== id), items: data.items.filter(i => i.projectId !== id) };
  for (const goal of data.goals) if (goal.projectId === id && !["cancelled", "completed"].includes(goal.status)) {
    goal.status = "paused";
    invalidatePendingSends(goal);
  }
  delete data.sources[id];
  commitPermission(state, { today: next }, { today: next });
  publishToday(uid);
}

/** Never reload live authority for an interrupted run or assume an in-flight operation failed. */
export function recoverToday(uid: string, now = Date.now()) {
  const state = user(uid);
  const data = state.today;
  if (!data) return;
  if (!settingsSchema.safeParse(data.settings).success || !Array.isArray(data.goals) || !Array.isArray(data.items)
    || !Array.isArray(data.runs) || !data.assignments || !data.sources || !Number.isSafeInteger(data.revision)) {
    commitPermission(state, { today: emptyToday() }, { today: emptyToday() });
    return;
  }
  data.active = {};
  data.pending = [];
  recoverTodayAssignments(data);
  recoverTodayHistory(data);
  if (!data.separateBriefTopics) {
    data.items = recoverBriefTopics(state, data);
    data.separateBriefTopics = true;
  }
  const t = translator(state.settings.locale);
  for (const r of data.runs) if (r.status === "running") {
    r.status = "stopped";
    r.finishedAt = now;
    r.error = t("today.interrupted");
  }
  for (const g of data.goals) {
    if (g.actionStatus === "pending") g.actionStatus = "uncertain";
    if (g.status === "working" || !data.assignments[g.id]) {
      g.status = g.actionStatus === "uncertain" ? "needs-input" : "paused";
      g.progress = g.actionStatus === "uncertain" ? t("today.uncertain") : g.progress || t("today.interrupted");
      g.updatedAt = now;
    }
  }
  publishToday(uid);
}
