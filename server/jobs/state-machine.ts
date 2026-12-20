// Phase 2 D2: Pure durable job state machine, timing accounting (activeMs vs waitingMs),
// and bounded backoff calculation for retryable reads.

import type { JobOccurrence, JobState } from "../../shared/types/jobs.ts";

export const TERMINAL_JOB_STATES: ReadonlySet<JobState> = new Set([
  "completed",
  "cancelled",
  "expired",
  "failed",
]);

export const WAITING_JOB_STATES: ReadonlySet<JobState> = new Set([
  "waiting-input",
  "waiting-approval",
  "backoff",
  "paused",
  "uncertain",
  "blocked",
]);

export const ACTIVE_WORKER_STATES: ReadonlySet<JobState> = new Set([
  "running",
  "verifying",
]);

const ALLOWED_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  queued: ["running", "waiting-input", "waiting-approval", "backoff", "paused", "blocked", "cancelled", "expired", "failed", "uncertain"],
  running: ["waiting-input", "waiting-approval", "backoff", "paused", "verifying", "uncertain", "completed", "cancelled", "expired", "blocked", "failed", "queued"],
  "waiting-input": ["uncertain", "queued", "paused", "cancelled", "expired", "blocked", "failed"],
  "waiting-approval": ["uncertain", "queued", "paused", "cancelled", "expired", "blocked", "failed"],
  backoff: ["uncertain", "queued", "running", "paused", "cancelled", "expired", "blocked", "failed"],
  paused: ["queued", "cancelled", "expired", "blocked", "uncertain"],
  verifying: ["completed", "uncertain", "waiting-approval", "waiting-input", "failed", "paused", "cancelled", "expired", "queued"],
  uncertain: ["verifying", "completed", "paused", "cancelled", "failed", "blocked"],
  blocked: ["uncertain", "queued", "paused", "cancelled", "expired", "failed"],
  completed: [],
  cancelled: [],
  expired: [],
  failed: [],
};

export function isTerminalJobState(state: JobState): boolean {
  return TERMINAL_JOB_STATES.has(state);
}

export function consumesWorkerSlot(state: JobState): boolean {
  return ACTIVE_WORKER_STATES.has(state);
}

export function canTransitionJobState(from: JobState, to: JobState): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export class InvalidJobTransitionError extends Error {
  constructor(from: JobState, to: JobState) {
    super(`Illegal job transition from "${from}" to "${to}".`);
  }
}

/** Applies a validated state transition and updates activeMs vs waitingMs counters deterministically. */
export function applyJobTransition(occ: JobOccurrence, nextState: JobState, now = Date.now()): void {
  if (!canTransitionJobState(occ.state, nextState)) {
    throw new InvalidJobTransitionError(occ.state, nextState);
  }
  const prevState = occ.state;
  if (ACTIVE_WORKER_STATES.has(prevState) && occ.activeSince !== undefined) {
    const delta = Math.max(0, now - occ.activeSince);
    occ.activeMs += delta;
    occ.budgetUsed.activeMs += delta;
    delete occ.activeSince;
  }
  if (WAITING_JOB_STATES.has(prevState) && occ.waitingSince !== undefined) {
    const delta = Math.max(0, now - occ.waitingSince);
    occ.waitingMs += delta;
    occ.budgetUsed.waitingMs += delta;
    delete occ.waitingSince;
  }

  occ.state = nextState;
  occ.revision++;
  occ.updatedAt = now;

  if (ACTIVE_WORKER_STATES.has(nextState)) {
    occ.activeSince = now;
  } else if (WAITING_JOB_STATES.has(nextState)) {
    occ.waitingSince = now;
  } else if (isTerminalJobState(nextState)) {
    occ.completedAt = now;
  }
}

export const MAX_RETRYABLE_READ_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 10_000;
const MAX_BACKOFF_MS = 15 * 60_000;

/** Computes bounded exponential backoff honoring optional provider retry-after hints. */
export function computeRetryBackoffMs(attempt: number, retryAfterMs?: number): number {
  const safeAttempt = Math.max(1, Math.min(attempt, MAX_RETRYABLE_READ_ATTEMPTS));
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(3, safeAttempt - 1));
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(MAX_BACKOFF_MS, Math.max(exp, Math.round(retryAfterMs)));
  }
  return exp;
}
