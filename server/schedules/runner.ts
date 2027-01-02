import { createHash } from "node:crypto";
import { withScheduledDispatch } from "../broker/client.ts";
import { translator } from "../../shared/messages.ts";
// Automatic and manual runs each get a dedicated chat, a time limit and a concurrency slot.

import {
  resolveScheduleTimeoutMinutes,
  type Chat,
  type ChatMessage,
  type ModelRef,
  type ScheduledTask,
} from "../../shared/types.ts";
import { isLocalOnlyProvider } from "../core/providers.ts";
import { sanitizeDiagnosticDetail } from "../models/stream-errors.ts";
import { type RunPhaseSnapshot } from "../engine/session.ts";
import { hasActiveExtension } from "../core/plugins.ts";
import { notifyRunCompleted, onChatRetry, onRunCompleted, type RunCompletedInfo, sendMessage, stopRun } from "../engine/run.ts";
import { permissionRevision } from "../security/permission-revision.ts";
import { emit, isResetting, newId, user, type UserState } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { discardSchedulePermission, refreshScheduleDisclosureOffers } from "./consent.ts";
import { computeNextRun } from "./cron.ts";
import { forgetLastRun, publishRun, scheduleProvenance } from "./store.ts";

function sanitizeScheduleError(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? "");
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return "Run failed.";
  if (
    /\b(?:Provider finish_reason:|Stream ended without finish_reason|Provider stopped with:|Provider returned an error|meta\.raw|error_type:|native_finish_reason:|upstream:|Authorization:\s*Bearer)\b/i.test(
      trimmed,
    ) ||
    /\{[\s\S]*"(?:prompt|messages|authorization|apiKey|api_key)"/i.test(trimmed)
  ) {
    const safe = sanitizeDiagnosticDetail(trimmed);
    return safe ? `Provider request failed (${safe}).` : "Provider request failed.";
  }
  return scrubLogMessage(trimmed) || "Run failed.";
}

const TICK_MS = 15_000;
export const MAX_CONCURRENT_SCHEDULED_RUNS = 5;
export const MAX_CONCURRENT_LOCAL_SCHEDULED_RUNS = 2;

/** Builds a contextual timeout error from the run's live execution phase when the automatic deadline fires. */
export function buildScheduleTimeoutError(
  phase: RunPhaseSnapshot,
  effectiveTimeoutMs: number,
  locale: string,
  now = Date.now(),
): NonNullable<ChatMessage["error"]> {
  const t = translator(locale);
  const limitLabel =
    effectiveTimeoutMs < 60_000
      ? `${Math.max(1, Math.round(effectiveTimeoutMs / 1000))} s`
      : `${Math.round(effectiveTimeoutMs / 60_000)} min`;
  const title = t("timeout.title");
  const stepLabel = phase.activeToolLabel || (phase.kind === "running-tool" ? phase.label : undefined);
  const stepMin = Math.round(Math.max(0, now - phase.startedAt) / 60_000);

  if (phase.stepsCompleted === 0 && !stepLabel && (phase.kind === "starting" || phase.kind === "loading-tools")) {
    return {
      title,
      stage: t("timeout.startStage"),
      detail: t("timeout.startDetail", { limitLabel }),
      hint: t("timeout.startHint"),
      action: "retry",
      secondaryAction: "schedules",
    };
  }

  const stepsNote = t("timeout.steps", { count: phase.stepsCompleted });

  if (stepLabel) {
    const durationNote =
      stepMin >= 1
        ? t("timeout.duration", { stepMin })
        : "";
    return {
      title,
      stage: t("timeout.stepStage", { stepLabel, durationNote, stepsNote }),
      detail: t("timeout.stepDetail", { limitLabel, stepLabel }),
      hint: t("timeout.stepHint"),
      action: "retry",
      secondaryAction: "schedules",
    };
  }

  const modelName = phase.label || t("timeout.model");
  return {
    title,
    stage: t("timeout.modelStage", { modelName, stepsNote }),
    detail: t("timeout.modelDetail", { limitLabel, modelName }),
    hint: t("timeout.modelHint"),
    action: "retry",
    secondaryAction: "schedules",
  };
}

const activeRuns = new Map<string, { userId: string; local: boolean; timer?: NodeJS.Timeout }>();

function isLocalScheduledModel(userId: string, model?: ModelRef | null): boolean {
  const effective = model ?? user(userId).settings.defaultModel;
  return Boolean(effective && (effective.provider === "local" || isLocalOnlyProvider(effective.provider)));
}

export function activeRunCount(userId: string): number {
  return [...activeRuns.values()].filter(run => run.userId === userId).length;
}

function activeLocalRunCount(userId: string): number {
  return [...activeRuns.values()].filter(run => run.userId === userId && run.local).length;
}

export function hasScheduledCapacity(userId: string, model?: ModelRef | null): boolean {
  if (activeRunCount(userId) >= MAX_CONCURRENT_SCHEDULED_RUNS) return false;
  if (isLocalScheduledModel(userId, model) && activeLocalRunCount(userId) >= MAX_CONCURRENT_LOCAL_SCHEDULED_RUNS) {
    return false;
  }
  return true;
}

function checkCapacity(userId: string, model?: ModelRef | null): void {
  if (activeRunCount(userId) >= MAX_CONCURRENT_SCHEDULED_RUNS) {
    throw new Error(`Up to ${MAX_CONCURRENT_SCHEDULED_RUNS} scheduled tasks can run at once. Wait for one to finish first.`);
  }
  if (isLocalScheduledModel(userId, model) && activeLocalRunCount(userId) >= MAX_CONCURRENT_LOCAL_SCHEDULED_RUNS) {
    throw new Error(`Up to ${MAX_CONCURRENT_LOCAL_SCHEDULED_RUNS} local-model scheduled tasks can run at once. Wait for one to finish first.`);
  }
}

export function clearRunTimer(chatId: string): void {
  const handle = activeRuns.get(chatId);
  if (!handle) return;
  if (handle.timer) clearTimeout(handle.timer);
  activeRuns.delete(chatId);
}

/** One shared admission and timeout mechanism for schedules and Today. */
export function reserveScheduledSlot(userId: string, chatId: string, timeoutMs?: number, model?: ModelRef | null) {
  checkCapacity(userId, model);
  const local = isLocalScheduledModel(userId, model);
  const locale = user(userId).settings.locale;
  const timer = timeoutMs === undefined ? undefined : setTimeout(
    () => stopRun(chatId, phase => buildScheduleTimeoutError(phase, timeoutMs, locale)),
    timeoutMs,
  );
  timer?.unref();
  activeRuns.set(chatId, { userId, local, timer });
}

/** Cancels all active scheduled-run timeout handles (called on app reset). */
export function clearScheduledRunTimers(): void {
  for (const run of activeRuns.values()) {
    if (run.timer) clearTimeout(run.timer);
  }
  activeRuns.clear();
}

/** Names the task in every request to the vault, which then uses the permissions saved for scheduled tasks. */
function permissionTask(task: ScheduledTask) {
  return task.id + "." + createHash("sha256").update(JSON.stringify([...(task.plugin ? [task.plugin] : []), task.prompt, task.schedule, task.model, task.projectId, task.approvedUrls])).digest("hex");
}

/** What a plugin does for its own scheduled tasks. Its calls go through the run's chat, like those of every other task. */
export interface TaskWork {
  /** False while there is nothing to run, such as for a paused app. The task then waits for its next time. */
  ready(userId: string, item: string): boolean;
  /** Where the words that the plugin works with came from. */
  evidence(userId: string, item: string): ReturnType<typeof scheduleProvenance>;
  /** `current` is false once the task was changed, turned off or removed, its plugin has nothing to run, or its time is up. Ask it after every wait. */
  run(userId: string, item: string, chat: Chat, { unattended, current }: { unattended: boolean; current: () => boolean }): Promise<Pick<RunCompletedInfo, "status" | "error" | "stoppedFor">>;
}
const taskWork = new Map<string, TaskWork>();
export function registerTaskWork(pluginId: string, work: TaskWork) { taskWork.set(pluginId, work); }

/** The work of a plugin's task, while that plugin is on and has something to do. */
function workOf(userId: string, { plugin }: ScheduledTask): TaskWork | undefined {
  const work = plugin && hasActiveExtension(userId, plugin.id) ? taskWork.get(plugin.id) : undefined;
  return work?.ready(userId, plugin?.item ?? "") ? work : undefined;
}

/** The only addresses a run may open without asking. The prompt of a task that the person wrote names its own. */
const addressesFor = (task: ScheduledTask) => task.createdBy === "user" ? undefined : task.approvedUrls ?? [];

const needsPlace = (state: UserState, task: ScheduledTask) =>
  task.needsProjectSelection || (task.projectId && !state.projects.some(p => p.id === task.projectId));

/**
 * Triggers a scheduled task right away (used by both the background tick loop and the UI "Run now" button).
 * Automatic memory extraction stays off. Manual runs can wait for review.
 */
export function runScheduledTaskNow(
  userId: string,
  id: string,
  opts: { manual?: boolean; now?: number; timeoutMs?: number } = {},
): { task: ScheduledTask; chat: Chat } {
  if (isResetting()) throw new Error("Reset is in progress.");
  const now = opts.now ?? Date.now();
  const state = user(userId);
  const task = state.schedules.find((t) => t.id === id);
  if (!task) throw new Error("That scheduled task was not found.");
  if (task.needsImportReview) throw new Error("Review and save this imported task before running it.");
  if (needsPlace(state, task)) throw new Error("Choose where this task should run first.");
  if (task.lastRunStatus === "running") {
    throw new Error("This scheduled task is already running.");
  }
  const work = workOf(userId, task);
  if (task.plugin && !work) throw new Error("There is nothing to run now. The app may be paused or turned off.");
  checkCapacity(userId, task.model);

  const evidence = task.plugin && work ? work.evidence(userId, task.plugin.item) : scheduleProvenance(state, task);
  const before = { status: task.lastRunStatus, chat: forgetLastRun(userId, task) };
  const chat: Chat = {
    id: newId("chat"),
    scheduledTaskId: task.id,
    untrustedContentRead: !!work || task.externalUntrustedRead === true,
    privateSources: evidence.sources?.slice() ?? (task.privateContext ? ["scheduled-task"] : []),
    modelMetadataSources: evidence.metadata?.slice(),
    title: task.name,
    projectId: task.projectId,
    model: task.model ? { ...task.model } : null,
    pinned: false,
    // Explicit memory tools follow normal chat controls. The scheduler never extracts memories automatically.
    memoryPaused: false,
    createdAt: now,
    // A plugin's run keeps the place of the one before it in the list, unless the person is asked something.
    updatedAt: before.chat?.updatedAt ?? now,
    preview: "",
    running: false,
    waiting: null,
  };
  // Prompt copies have no account-issued read receipt. Older tasks cannot establish provenance.
  const incomplete = evidence.incomplete;
  (state.disclosureEvidence ??= {})[chat.id] = { scheduleBound: true, tokens: (evidence?.tokens ?? []).map(token => [token, null]),
    results: [], overflow: incomplete, incomplete };
  discardSchedulePermission(task);
  task.lastRunAt = now;
  task.lastRunChatId = chat.id;
  task.lastRunStatus = "running";
  task.lastError = undefined;
  task.stoppedFor = undefined;
  task.runCount += 1;
  task.updatedAt = now;

  if (!opts.manual) {
    if (task.schedule.kind === "once") {
      task.enabled = false;
      task.nextRunAt = null;
    } else if (task.enabled) {
      task.nextRunAt = computeNextRun(task.schedule, now);
    }
  }
  // Manual runs can pause on human approval cards without auto-timeout (`F234`).
  const timeoutMinutes = resolveScheduleTimeoutMinutes(task);
  const effectiveTimeoutMs = opts.timeoutMs ?? timeoutMinutes * 60_000;
  reserveScheduledSlot(userId, chat.id, !opts.manual || opts.timeoutMs !== undefined ? effectiveTimeoutMs : undefined, task.model);
  state.chats.unshift(chat);
  state.messages[chat.id] = [];
  emit(userId, { type: "chat.upsert", chat: { ...chat } });

  publishRun(userId);

  if (task.plugin && work) {
    const { item } = task.plugin, done = (info: Awaited<ReturnType<TaskWork["run"]>>) => {
      const again = before.status === (info.stoppedFor ? "needs-approval" : "error");
      notifyRunCompleted({ userId, chatId: chat.id, ...info, again });
    };
    // A run can wait for others before it starts, so what was true at its time may not be when it gets its turn.
    const revision = permissionRevision(task), until = opts.manual ? Infinity : Date.now() + effectiveTimeoutMs;
    const current = () => !isResetting() && user(userId).schedules.includes(task) && permissionRevision(task) === revision && task.lastRunChatId === chat.id &&
      Date.now() < until && !!workOf(userId, task);
    withScheduledDispatch(permissionTask(task), !opts.manual, () => work.run(userId, item, chat, { unattended: !opts.manual, current }))
      .then(done, (error: unknown) => done({ status: "error", error: sanitizeScheduleError(error) }));
    return { task, chat };
  }

  try {
    const started = withScheduledDispatch(permissionTask(task), !opts.manual, () => sendMessage(userId, chat.id, { text: task.prompt }, {
      unattended: !opts.manual, approvedUrls: addressesFor(task),
    }));
    if (!started.ok) throw new Error(started.error);
  } catch (error) {
    clearRunTimer(chat.id);
    task.lastRunStatus = "error";
    task.lastError = sanitizeScheduleError(error);
    publishRun(userId);
  }

  return { task, chat };
}

/** Works out when a task runs next. Returns false if that changed nothing, as for a date that never comes. */
function planNextRun(task: ScheduledTask, now: number): boolean {
  const next = computeNextRun(task.schedule, now);
  const finished = next === null && task.schedule.kind === "once";
  if (next === task.nextRunAt && !finished) return false;
  task.nextRunAt = next;
  if (finished) task.enabled = false;
  return true;
}

/** Checks every enabled task and triggers any whose `nextRunAt` has passed, up to the concurrency cap. */
export function tickSchedules(userId: string, now = Date.now()): number {
  if (isResetting()) return 0;
  const state = user(userId);
  let fired = 0;
  let changed = false;

  for (const task of state.schedules) {
    if (!task.enabled || task.needsImportReview || task.needsProjectSelection) continue;
    if (task.lastRunStatus === "running") continue;

    if (task.nextRunAt === null) {
      if (planNextRun(task, now)) changed = true;
      continue;
    }

    if (task.nextRunAt <= now && task.plugin && !workOf(userId, task)) {
      if (planNextRun(task, now)) changed = true;
      continue;
    }

    if (task.nextRunAt <= now) {
      if (activeRunCount(userId) >= MAX_CONCURRENT_SCHEDULED_RUNS) break;
      if (!hasScheduledCapacity(userId, task.model)) continue;
      try {
        runScheduledTaskNow(userId, task.id, { manual: false, now });
        fired++;
      } catch (err) {
        task.lastRunStatus = "error";
        task.lastError = sanitizeScheduleError(err);
        task.nextRunAt = task.schedule.kind === "once" ? null : computeNextRun(task.schedule, now);
        if (task.schedule.kind === "once") task.enabled = false;
        changed = true;
      }
    }
  }

  if (changed && fired === 0) publishRun(userId);
  return fired;
}

// Keep task statuses synchronized when scheduled runs finish in the chat engine.
onRunCompleted(({ userId, chatId, status, error, stoppedFor }) => {
  clearRunTimer(chatId);
  const state = user(userId);
  const task = state.schedules.find((t) => t.lastRunChatId === chatId && t.lastRunStatus === "running");
  if (!task) return;
  task.stoppedFor = stoppedFor;
  task.lastRunStatus = stoppedFor ? "needs-approval" : status === "done" ? "ok" : "error";
  task.lastError =
    stoppedFor || status === "done"
      ? undefined
      : error
        ? sanitizeScheduleError(error)
        : status === "stopped"
          ? "Stopped before finishing (timed out or cancelled)."
          : "Run failed.";
  task.updatedAt = Date.now();
  publishRun(userId);
});

onChatRetry(({ userId, chatId }) => {
  const state = user(userId);
  const chat = state.chats.find(c => c.id === chatId);
  if (!chat?.scheduledTaskId) return;
  // An older run asks the same of its task as the latest one. The task's permissions are for what it says now.
  const task = state.schedules.find(t => t.id === chat.scheduledTaskId);
  if (!task) throw new Error("That scheduled task was not found.");
  if (task.needsImportReview || needsPlace(state, task)) throw new Error("Review this task in Schedules before retrying.");
  if (task.projectId !== chat.projectId || state.messages[chatId]?.find(m => m.role === "user")?.text !== task.prompt) {
    throw new Error("This task changed after this run. Run it again from Schedules.");
  }
  const latest = task.lastRunChatId === chatId;
  if (latest && task.lastRunStatus === "running") throw new Error("This scheduled task is already running.");
  // Retries are attended, like Run now. Completion releases the slot even for an older run.
  reserveScheduledSlot(userId, chatId, undefined, chat.model ?? task.model ?? null);
  const asTask: ReturnType<Parameters<typeof onChatRetry>[0]> = {
    approvedUrls: addressesFor(task),
    run: work => withScheduledDispatch(permissionTask(task), false, work),
  };
  // An older run has no status to update.
  if (!latest) return asTask;
  discardSchedulePermission(task);
  task.stoppedFor = undefined;
  task.lastError = undefined;
  task.lastRunStatus = "running";
  task.updatedAt = Date.now();
  publishRun(userId);
  return asTask;
});

let timer: NodeJS.Timeout | null = null;
const tickListeners: ((uid: string) => void)[] = [];
export function onSchedulerTick(listener: (uid: string) => void) { tickListeners.push(listener); }

/** Starts the background local scheduler tick loop (idempotent). */
export function startScheduler(userId: string): void {
  if (timer) return;
  refreshScheduleDisclosureOffers(userId);
  const now = Date.now();
  const state = user(userId);
  let normalized = false;
  for (const task of state.schedules) {
    if (task.enabled && (task.nextRunAt === null || task.nextRunAt < now - 5 * 60_000)) {
      if (planNextRun(task, now)) normalized = true;
    }
  }
  if (normalized) publishRun(userId);

  timer = setInterval(() => {
    tickSchedules(userId);
    for (const listener of tickListeners) listener(userId);
  }, TICK_MS);
  timer.unref();
}
