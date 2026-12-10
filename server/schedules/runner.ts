// Automatic and manual runs each get a dedicated chat, a time limit and a concurrency slot.

import {
  DEFAULT_SCHEDULE_TIMEOUT_MINUTES,
  resolveScheduleTimeoutMinutes,
  type Chat,
  type ChatMessage,
  type ScheduledTask,
} from "../../shared/types.ts";
import { sanitizeDiagnosticDetail } from "../models/stream-errors.ts";
import { type RunPhaseSnapshot } from "../engine/session.ts";
import { onChatRetry, onRunCompleted, sendMessage, stopRun } from "../engine/run.ts";
import { emit, isResetting, newId, user } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { computeNextRun } from "./cron.ts";
import { scheduleProvenance, publishSchedules } from "./store.ts";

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
export const SCHEDULED_RUN_TIMEOUT_MS = DEFAULT_SCHEDULE_TIMEOUT_MINUTES * 60_000;
export const MAX_CONCURRENT_SCHEDULED_RUNS = 2;

/** Builds a contextual timeout error from the run's live execution phase when the automatic deadline fires. */
export function buildScheduleTimeoutError(
  phase: RunPhaseSnapshot,
  effectiveTimeoutMs: number,
  locale: string,
  now = Date.now(),
): NonNullable<ChatMessage["error"]> {
  const pt = locale === "pt-BR";
  const limitLabel =
    effectiveTimeoutMs < 60_000
      ? `${Math.max(1, Math.round(effectiveTimeoutMs / 1000))} s`
      : `${Math.round(effectiveTimeoutMs / 60_000)} min`;
  const title = pt ? "A tarefa agendada atingiu o tempo limite" : "Scheduled task timed out";
  const stepLabel = phase.activeToolLabel || (phase.kind === "running-tool" ? phase.label : undefined);
  const stepMin = Math.round(Math.max(0, now - phase.startedAt) / 60_000);

  if (phase.stepsCompleted === 0 && !stepLabel && (phase.kind === "starting" || phase.kind === "loading-tools")) {
    return {
      title,
      stage: pt
        ? "Retida na inicialização · 0 etapas executadas"
        : "Held during startup · 0 steps ran",
      detail: pt
        ? `Esta execução automática parou ao atingir o tempo limite de ${limitLabel} antes de acessar seus aplicativos ou o modelo. Isso geralmente acontece quando o macOS aguarda uma janela de permissão (como Google Drive ou pastas), o computador dormiu ou um auxiliar não respondeu.`
        : `This automatic run stopped after reaching its ${limitLabel} time limit before contacting your apps or model. This usually means macOS was waiting on a permission popup (such as Google Drive or folder access), the computer was asleep, or a background helper stopped responding.`,
      hint: pt
        ? "Execute esta tarefa manualmente uma vez enquanto estiver no computador para ver e aprovar qualquer aviso do macOS ou de aplicativo."
        : "Run this task manually once while you’re at your computer so you can see and approve any macOS or app prompts.",
      action: "retry",
      secondaryAction: "schedules",
    };
  }

  const stepsNote = pt
    ? `${phase.stepsCompleted} etapa${phase.stepsCompleted === 1 ? "" : "s"} concluída${phase.stepsCompleted === 1 ? "" : "s"}`
    : `${phase.stepsCompleted} step${phase.stepsCompleted === 1 ? "" : "s"} completed`;

  if (stepLabel) {
    const durationNote =
      stepMin >= 1
        ? pt
          ? ` (${stepMin} min nesta etapa)`
          : ` (${stepMin} min on this step)`
        : "";
    return {
      title,
      stage: pt
        ? `Retida em: ${stepLabel}${durationNote} · ${stepsNote}`
        : `Held on: ${stepLabel}${durationNote} · ${stepsNote}`,
      detail: pt
        ? `Esta execução automática parou após atingir o tempo limite de ${limitLabel} enquanto “${stepLabel}” estava em andamento. Aumente o tempo limite em Tarefas agendadas se precisar de mais tempo.`
        : `This automatic run stopped after reaching its ${limitLabel} time limit while “${stepLabel}” was still running. Increase the task's timeout in Scheduled tasks if it needs more time.`,
      hint: pt
        ? "Execute manualmente uma vez para verificar se algum aviso apareceu, ou aumente o tempo limite em Tarefas agendadas."
        : "Run it manually once to watch for prompts, or increase the timeout in Scheduled tasks if this step normally takes longer.",
      action: "retry",
      secondaryAction: "schedules",
    };
  }

  const modelName = phase.label || (pt ? "o modelo" : "the model");
  return {
    title,
    stage: pt
      ? `Aguardando ${modelName} · ${stepsNote}`
      : `Waiting on ${phase.label || "model"} · ${stepsNote}`,
    detail: pt
      ? `Esta execução automática parou após atingir o tempo limite de ${limitLabel} enquanto aguardava ${modelName}. Aumente o tempo limite em Tarefas agendadas se precisar de mais tempo.`
      : `This automatic run stopped after reaching its ${limitLabel} time limit while waiting on ${modelName}. Increase the task's timeout in Scheduled tasks if it needs more time.`,
    hint: pt
      ? "Execute manualmente uma vez para conferir se há um pedido de aprovação ou reconexão, ou aumente o tempo limite em Tarefas agendadas."
      : "Run it manually once to check whether an approval or reconnect prompt appears, or increase the timeout in Scheduled tasks.",
    action: "retry",
    secondaryAction: "schedules",
  };
}

const activeRuns = new Map<string, { userId: string; timer?: NodeJS.Timeout }>();

function activeRunCount(userId: string): number {
  return [...activeRuns.values()].filter(run => run.userId === userId).length;
}

function clearRunTimer(chatId: string): void {
  const handle = activeRuns.get(chatId);
  if (!handle) return;
  if (handle.timer) clearTimeout(handle.timer);
  activeRuns.delete(chatId);
}

/** Cancels all active scheduled-run timeout handles (called on app reset). */
export function clearScheduledRunTimers(): void {
  for (const run of activeRuns.values()) {
    if (run.timer) clearTimeout(run.timer);
  }
  activeRuns.clear();
}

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
  if (task.needsProjectSelection || (task.projectId && !state.projects.some(p => p.id === task.projectId))) throw new Error("Choose where this task should run first.");
  if (task.lastRunStatus === "running") {
    throw new Error("This scheduled task is already running.");
  }
  const runningCount = activeRunCount(userId);
  if (runningCount >= MAX_CONCURRENT_SCHEDULED_RUNS) {
    throw new Error(`Up to ${MAX_CONCURRENT_SCHEDULED_RUNS} scheduled tasks can run at once. Wait for one to finish first.`);
  }

  const evidence = scheduleProvenance(state, task);
  const chat: Chat = {
    id: newId("chat"),
    scheduledTaskId: task.id,
    untrustedContentRead: task.externalUntrustedRead === true,
    privateSources: evidence.sources?.slice() ?? (task.privateContext ? ["scheduled-task"] : []),
    modelMetadataSources: evidence.metadata?.slice(),
    title: task.name,
    projectId: task.projectId,
    model: task.model ? { ...task.model } : null,
    pinned: false,
    // Explicit memory tools follow normal chat controls. The scheduler never extracts memories automatically.
    memoryPaused: false,
    createdAt: now,
    updatedAt: now,
    preview: "",
    running: false,
    waiting: null,
  };
  // Prompt copies have no account-issued read receipt. Older tasks cannot establish provenance.
  const incomplete = evidence.incomplete;
  (state.disclosureEvidence ??= {})[chat.id] = { scheduleBound: true, tokens: (evidence?.tokens ?? []).map(token => [token, null]),
    results: [], overflow: incomplete, incomplete };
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
  let runTimer: NodeJS.Timeout | undefined;
  if (!opts.manual || opts.timeoutMs !== undefined) {
    const locale = state.settings.locale;
    runTimer = setTimeout(
      () => stopRun(chat.id, (phase) => buildScheduleTimeoutError(phase, effectiveTimeoutMs, locale)),
      effectiveTimeoutMs,
    );
    runTimer.unref();
  }
  activeRuns.set(chat.id, { userId, timer: runTimer });
  state.chats.unshift(chat);
  state.messages[chat.id] = [];
  emit(userId, { type: "chat.upsert", chat: { ...chat } });

  publishSchedules(userId);

  try {
    const started = sendMessage(userId, chat.id, { text: task.prompt }, {
      unattended: !opts.manual, approvedUrls: task.createdBy === "user" ? undefined : task.approvedUrls ?? [],
    });
    if (!started.ok) throw new Error(started.error);
  } catch (error) {
    clearRunTimer(chat.id);
    task.lastRunStatus = "error";
    task.lastError = sanitizeScheduleError(error);
    publishSchedules(userId);
  }

  return { task, chat };
}

/** Checks every enabled task and triggers any whose `nextRunAt` has passed, up to the concurrency cap. */
export function tickSchedules(userId: string, now = Date.now()): number {
  if (isResetting()) return 0;
  const state = user(userId);
  let runningCount = activeRunCount(userId);
  let fired = 0;
  let changed = false;

  for (const task of state.schedules) {
    if (!task.enabled || task.needsProjectSelection) continue;
    if (task.lastRunStatus === "running") continue;

    if (task.nextRunAt === null) {
      task.nextRunAt = computeNextRun(task.schedule, now);
      if (task.nextRunAt === null && task.schedule.kind === "once") {
        task.enabled = false;
      }
      changed = true;
      continue;
    }

    if (task.nextRunAt <= now) {
      if (runningCount >= MAX_CONCURRENT_SCHEDULED_RUNS) break;
      try {
        runScheduledTaskNow(userId, task.id, { manual: false, now });
        runningCount++;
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

  if (changed && fired === 0) publishSchedules(userId);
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
  publishSchedules(userId);
});

onChatRetry(({ userId, chatId }) => {
  const state = user(userId);
  const task = state.schedules.find((t) => t.lastRunChatId === chatId && t.lastRunStatus !== "running");
  if (!task) return;
  task.stoppedFor = undefined;
  task.lastError = undefined;
  task.lastRunStatus = "running";
  task.updatedAt = Date.now();
  publishSchedules(userId);
});

let timer: NodeJS.Timeout | null = null;

/** Resets any stale persisted `running` task statuses left behind by an earlier crash/restart. */
export function recoverInterruptedSchedules(userId: string, now = Date.now()): number {
  const state = user(userId);
  let recovered = 0;
  for (const task of state.schedules) {
    if (task.lastRunStatus === "running") {
      task.lastRunStatus = "error";
      task.lastError = "Interrupted by runtime restart.";
      task.updatedAt = now;
      recovered++;
    }
  }
  if (recovered > 0) publishSchedules(userId);
  return recovered;
}

/** Starts the background local scheduler tick loop (idempotent). */
export function startScheduler(userId: string): void {
  if (timer) return;
  const now = Date.now();
  recoverInterruptedSchedules(userId, now);
  const state = user(userId);
  let normalized = false;
  for (const task of state.schedules) {
    if (task.enabled && (task.nextRunAt === null || task.nextRunAt < now - 5 * 60_000)) {
      const next = computeNextRun(task.schedule, now);
      task.nextRunAt = next;
      if (next === null && task.schedule.kind === "once") task.enabled = false;
      normalized = true;
    }
  }
  if (normalized) publishSchedules(userId);

  timer = setInterval(() => {
    tickSchedules(userId);
  }, TICK_MS);
  timer.unref();
}
