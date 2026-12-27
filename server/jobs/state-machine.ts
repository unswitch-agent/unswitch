// Phase 2 D2: Pure durable job state machine and timing accounting (activeMs vs waitingMs).

import type { JobOccurrence, JobState } from "../../shared/types/jobs.ts";

export const TERMINAL_JOB_STATES: ReadonlySet<JobState> = new Set([
  "completed",
  "cancelled",
  "expired",
  "failed",
]);

export const WAITING_JOB_STATES: ReadonlySet<JobState> = new Set([
  "waiting-approval",
  "paused",
  "uncertain",
  "blocked",
]);

const ALLOWED_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  queued: ["running", "waiting-approval", "paused", "blocked", "cancelled", "expired", "failed", "uncertain"],
  running: ["waiting-approval", "paused", "uncertain", "completed", "cancelled", "expired", "blocked", "failed", "queued"],
  "waiting-approval": ["uncertain", "queued", "paused", "cancelled", "expired", "blocked", "failed"],
  paused: ["queued", "cancelled", "expired", "blocked", "uncertain"],
  uncertain: ["completed", "paused", "cancelled", "failed", "blocked"],
  blocked: ["uncertain", "queued", "paused", "cancelled", "expired", "failed"],
  completed: [],
  cancelled: [],
  expired: [],
  failed: [],
};

export function isTerminalJobState(state: JobState): boolean {
  return TERMINAL_JOB_STATES.has(state);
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
  if (prevState === "running" && occ.activeSince !== undefined) {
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

  if (nextState === "running") {
    occ.activeSince = now;
  } else if (WAITING_JOB_STATES.has(nextState)) {
    occ.waitingSince = now;
  } else if (isTerminalJobState(nextState)) {
    occ.completedAt = now;
  }
}

