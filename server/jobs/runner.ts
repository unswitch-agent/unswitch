// Phase 2 D2: Startup recovery (lease fencing, quarantine, never auto-restarting live media/desktop/temp)
// and shared admission tick coordinator reusing the scheduler's concurrency cap.

import type { ModelRef } from "../../shared/types.ts";
import { activeRunCount, clearRunTimer, hasScheduledCapacity, MAX_CONCURRENT_SCHEDULED_RUNS, reserveScheduledSlot } from "../schedules/runner.ts";
import { user } from "../store/db.ts";
import { applyJobTransition, isTerminalJobState } from "./state-machine.ts";
import { appendJobEvent, commitJobs, publishJobs, syncLegacyDefinitions } from "./store.ts";

export interface RecoveryReport {
  fenced: number;
  markedUncertain: number;
  requeued: number;
  quarantined: number;
  expired: number;
}

/**
 * Runs on startup AFTER vault/storage/policy/isolation verification.
 * Fences any previous worker via `leaseGeneration++`.
 * Never auto-restarts live media, desktop, temporary chat, or interactive browser jobs.
 */
export function recoverJobsOnStartup(
  userId: string,
  opts: { restoredFromBackup?: boolean; now?: number } = {},
): RecoveryReport {
  syncLegacyDefinitions(userId);
  const state = user(userId);
  const now = opts.now ?? Date.now();
  const report: RecoveryReport = { fenced: 0, markedUncertain: 0, requeued: 0, quarantined: 0, expired: 0 };

  commitJobs(userId, (nextJobs) => {
    for (const occ of nextJobs.occurrences) {
      if (isTerminalJobState(occ.state)) continue;
      occ.leaseGeneration++;
      report.fenced++;

      if (occ.deadlineAt !== undefined && occ.deadlineAt <= now) {
        if (occ.state === "uncertain" || nextJobs.effects.some(e => e.runId === occ.runId &&
          (e.state === "pending" || e.state === "uncertain"))) {
          if (occ.state !== "uncertain") {
            applyJobTransition(occ, "uncertain", now);
            occ.errorCode = "deadline-with-unresolved-effect";
            appendJobEvent(nextJobs, occ.runId, occ.revision, "deadline:uncertain", "system", occ.errorCode, undefined, now);
            report.markedUncertain++;
          }
          continue;
        }
        for (const review of nextJobs.reviews) {
          if (review.runId === occ.runId && review.state === "pending") review.state = "expired";
        }
        applyJobTransition(occ, "expired", now);
        occ.errorCode = "deadline-expired";
        appendJobEvent(nextJobs, occ.runId, occ.revision, "recovery:expired", "system", "deadline-expired", undefined, now);
        report.expired++;
        continue;
      }

      const hasPendingEffect = nextJobs.effects.some(
        (e) => e.runId === occ.runId && (e.state === "pending" || e.state === "uncertain"),
      );
      if (opts.restoredFromBackup) {
        occ.quarantined = true;
        const target = hasPendingEffect ? "uncertain" : "paused";
        applyJobTransition(occ, target, now);
        occ.errorCode = "restored-quarantine";
        appendJobEvent(nextJobs, occ.runId, occ.revision, `recovery:${target}`, "system", "restored-quarantine", undefined, now);
        report.quarantined++;
        continue;
      }

      if (occ.state === "running" || occ.state === "verifying") {
        if (hasPendingEffect || nextJobs.effects.some(e => e.runId === occ.runId && e.stepId === "today-send" && e.state === "verified")) {
          applyJobTransition(occ, "uncertain", now);
          occ.errorCode = "interrupted-after-dispatch";
          appendJobEvent(nextJobs, occ.runId, occ.revision, "recovery:uncertain", "system", "interrupted-after-dispatch", undefined, now);
          report.markedUncertain++;
        } else {
          const def = nextJobs.definitions.find((d) => d.jobId === occ.jobId);
          const sourceChat = occ.sourceChatId ? state.chats.find((c) => c.id === occ.sourceChatId) : undefined;
          const unsafeToRestart = Boolean(sourceChat?.temporary || def?.origin === "slack");
          if (unsafeToRestart) {
            applyJobTransition(occ, "paused", now);
            occ.errorCode = "manual-resume-required";
            appendJobEvent(nextJobs, occ.runId, occ.revision, "recovery:paused", "system", "manual-resume-required", undefined, now);
          } else {
            applyJobTransition(occ, "queued", now);
            occ.errorCode = "recovered-before-effect";
            appendJobEvent(nextJobs, occ.runId, occ.revision, "recovery:queued", "system", "recovered-before-effect", undefined, now);
            report.requeued++;
          }
        }
      }
    }
  });

  if (report.fenced > 0) publishJobs(userId);
  return report;
}

export type JobExecutor = (userId: string, runId: string, leaseGeneration: number) => Promise<void> | void;
const executors = new Map<string, JobExecutor>();

export function registerJobExecutor(origin: string, executor: JobExecutor): () => void {
  executors.set(origin, executor);
  return () => {
    if (executors.get(origin) === executor) executors.delete(origin);
  };
}

/** Called from `onSchedulerTick` (no second background timer!). */
export async function tickJobs(userId: string, now = Date.now()): Promise<{ expired: number; woke: number; admitted: number }> {
  let publishNeeded = false;
  let expired = 0;
  let woke = 0;
  const toRun: { runId: string; origin: string; leaseGeneration: number; model: ModelRef | null }[] = [];

  const state = user(userId);
  const current = state.jobs;
  if (!current?.occurrences.some(o => !isTerminalJobState(o.state) && o.state !== "uncertain" &&
    ((o.deadlineAt ?? Infinity) <= now || (o.state === "backoff" && (o.nextEligibleAt ?? Infinity) <= now) ||
    (o.state === "queued" && current.definitions.some(d => d.jobId === o.jobId && d.enabled && executors.has(d.origin)))))) {
    return { expired, woke, admitted: 0 };
  }
  commitJobs(userId, (nextJobs) => {
    for (const occ of nextJobs.occurrences) {
      if (isTerminalJobState(occ.state)) continue;
      if (occ.deadlineAt !== undefined && occ.deadlineAt <= now) {
        if (occ.state === "uncertain" || nextJobs.effects.some(e => e.runId === occ.runId &&
          (e.state === "pending" || e.state === "uncertain"))) {
          if (occ.state !== "uncertain") {
            applyJobTransition(occ, "uncertain", now);
            occ.errorCode = "deadline-with-unresolved-effect";
            appendJobEvent(nextJobs, occ.runId, occ.revision, "deadline:uncertain", "system", occ.errorCode, undefined, now);
            publishNeeded = true;
          }
          continue;
        }
        for (const review of nextJobs.reviews) {
          if (review.runId === occ.runId && review.state === "pending") review.state = "expired";
        }
        applyJobTransition(occ, "expired", now);
        occ.errorCode = "deadline-expired";
        appendJobEvent(nextJobs, occ.runId, occ.revision, "tick:expired", "scheduler", "deadline-expired", undefined, now);
        expired++;
        continue;
      }
      if (occ.state === "backoff" && occ.nextEligibleAt !== undefined && occ.nextEligibleAt <= now) {
        applyJobTransition(occ, "queued", now);
        delete occ.nextEligibleAt;
        appendJobEvent(nextJobs, occ.runId, occ.revision, "tick:woke", "scheduler", "backoff-elapsed", undefined, now);
        woke++;
      }
      if (occ.state === "queued" && !occ.quarantined) {
        const def = nextJobs.definitions.find((d) => d.jobId === occ.jobId);
        if (def && def.enabled && executors.has(def.origin)) {
          const schedTask = def.trigger.scheduleId ? state.schedules.find((s) => s.id === def.trigger.scheduleId) : undefined;
          const sourceChat = occ.sourceChatId ? state.chats.find((c) => c.id === occ.sourceChatId) : undefined;
          const model = schedTask?.model ?? sourceChat?.model ?? (def.origin === "today-goal" ? state.today?.settings.model : null) ?? null;
          toRun.push({ runId: occ.runId, origin: def.origin, leaseGeneration: occ.leaseGeneration, model });
        }
      }
    }
  });

  if (publishNeeded || expired > 0 || woke > 0) publishJobs(userId);

  let admitted = 0;
  for (const item of toRun) {
    if (activeRunCount(userId) >= MAX_CONCURRENT_SCHEDULED_RUNS) break;
    if (!hasScheduledCapacity(userId, item.model)) continue;
    const slotId = `job:${item.runId}`;
    try {
      reserveScheduledSlot(userId, slotId, undefined, item.model);
    } catch {
      break;
    }
    admitted++;
    const exec = executors.get(item.origin);
    if (!exec) {
      clearRunTimer(slotId);
      continue;
    }
    try {
      await exec(userId, item.runId, item.leaseGeneration);
    } finally {
      clearRunTimer(slotId);
    }
  }
  return { expired, woke, admitted };
}
