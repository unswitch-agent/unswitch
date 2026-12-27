// Canonical permission owner for UserState.jobs (Phase 2: D1-D5).
// Single-writer lock, optimistic concurrency on (revision, leaseGeneration),
// durable flush BEFORE SSE emission, request idempotency, and legacy migration.

import {
  emptyJobBudgetUsage,
  emptyJobsState,
  type JobBudgetLimits,
  type JobCheckpoint,
  type JobDefinition,
  type JobDetail,
  type JobEvent,
  type JobInboxSummary,
  type JobOccurrence,
  type JobOrigin,
  type JobState,
  type JobStep,
  type JobTriggerBinding,
  type JobsState,
  type JobsView,
} from "../../shared/types/jobs.ts";
import { emit, newId, user, type UserState } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { applyJobTransition, isTerminalJobState } from "./state-machine.ts";

const MAX_COMPLETED_OCCURRENCES = 200;
const MAX_EVENTS = 1000;
const MAX_HANDLED_REQUESTS = 500;

/** The ID follows from the goal, so a later delivery finds the same definition. */
export const goalJobId = (goalId: string) => `job_goal_${goalId}`;

let inboxRevisionCounter = 0;

export const DEFAULT_JOB_BUDGET: JobBudgetLimits = {
  maxRequests: 40,
  maxEffects: 20,
  maxActiveMs: 10 * 60_000,
  maxWallMs: 24 * 60 * 60_000,
  hardCap: true,
};

// Serialized per-user async lock so overlapping route/scheduler calls never interleave writes.
const userLocks = new Map<string, Promise<unknown>>();
export async function withJobsLock<T>(userId: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = userLocks.get(userId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  userLocks.set(
    userId,
    next.catch(() => {
      // Keep lock chain intact after caller failure.
    }),
  );
  return next;
}

export function ensureJobsState(state: UserState): JobsState {
  if (!state.jobs) state.jobs = emptyJobsState();
  return state.jobs;
}

const copied = <T extends object>(records: T[]): T[] => records.map((record) => ({ ...record }));

/**
 * Saves one change to the jobs. `mutate` gets copies, which replace the records only once they are on disk.
 * A record found before the change still belongs to the saved state: look it up again in `jobs` before editing it.
 */
export function commitJobs<T>(userId: string, mutate: (jobs: JobsState, state: UserState) => T, invalidate = false): T {
  const state = user(userId);
  const prev = ensureJobsState(state);
  const next: JobsState = {
    definitions: copied(prev.definitions),
    occurrences: prev.occurrences.map((occ) => ({ ...occ, budgetUsed: { ...occ.budgetUsed } })),
    steps: { ...prev.steps },
    checkpoints: { ...prev.checkpoints },
    reviews: copied(prev.reviews),
    effects: copied(prev.effects),
    events: [...prev.events],
    handledRequests: { ...prev.handledRequests },
    nextEventSeq: prev.nextEventSeq,
  };
  const result = mutate(next, state);
  commitPermission(state, { jobs: next });
  if (invalidate) invalidatePendingSends(state);
  return result;
}

/** The occurrence to edit inside a change that has already checked it exists. */
export function occurrenceIn(jobs: JobsState, runId: string): JobOccurrence {
  const occ = jobs.occurrences.find((o) => o.runId === runId);
  if (!occ) throw new Error("Job occurrence was not found.");
  return occ;
}

export function appendJobEvent(
  jobs: JobsState,
  runId: string,
  runRevision: number,
  transition: string,
  actorClass: JobEvent["actorClass"],
  reasonCode: string,
  detail?: string,
  now = Date.now(),
): JobEvent {
  const ev: JobEvent = {
    seq: jobs.nextEventSeq++,
    runId,
    runRevision,
    transition,
    actorClass,
    reasonCode,
    ...(detail ? { detail: detail.slice(0, 400) } : {}),
    at: now,
  };
  jobs.events.push(ev);
  if (jobs.events.length > MAX_EVENTS) {
    jobs.events.splice(0, jobs.events.length - MAX_EVENTS);
  }
  return ev;
}

export function computeJobInboxSummary(state: UserState, notificationId?: string): JobInboxSummary {
  const jobs = state.jobs;
  if (!jobs) {
    return {
      needsYou: 0,
      working: 0,
      waiting: 0,
      ready: 0,
      completed: 0,
      uncertain: 0,
      pendingReviews: 0,
      revision: inboxRevisionCounter,
      ...(notificationId ? { notificationId } : {}),
    };
  }
  let needsYou = 0;
  let working = 0;
  let waiting = 0;
  let ready = 0;
  let completed = 0;
  let uncertain = 0;
  const pendingReviews = jobs.reviews.filter((r) => r.state === "pending").length;
  for (const occ of jobs.occurrences) {
    const cp = jobs.checkpoints[occ.runId];
    if (occ.state === "uncertain") {
      uncertain++;
      needsYou++;
    } else if (occ.state === "waiting-approval" || occ.state === "blocked" || occ.state === "failed") {
      needsYou++;
    } else if (occ.state === "queued" || occ.state === "running") {
      working++;
    } else if (occ.state === "paused") {
      waiting++;
    } else if (occ.state === "completed") {
      if (cp?.validatedArtifacts.length) ready++;
      completed++;
    } else {
      completed++;
    }
  }
  return {
    needsYou,
    working,
    waiting,
    ready,
    completed,
    uncertain,
    pendingReviews,
    revision: inboxRevisionCounter,
    ...(notificationId ? { notificationId } : {}),
  };
}

/** Emits SSE ONLY after durable state has already been flushed via `commitPermission`. */
export function publishJobs(userId: string, notificationId?: string): JobInboxSummary {
  inboxRevisionCounter++;
  const summary = computeJobInboxSummary(user(userId), notificationId);
  emit(userId, { type: "jobs", summary });
  return summary;
}

export function trimJobsHistory(jobs: JobsState): void {
  const unresolvedRuns = new Set(
    jobs.effects.filter((e) => e.state === "pending" || e.state === "uncertain").map((e) => e.runId),
  );
  const activeRunIds = new Set(unresolvedRuns);
  const completed: JobOccurrence[] = [];
  for (const occ of jobs.occurrences) {
    if (!isTerminalJobState(occ.state) || unresolvedRuns.has(occ.runId)) {
      activeRunIds.add(occ.runId);
    } else {
      completed.push(occ);
    }
  }
  if (completed.length > MAX_COMPLETED_OCCURRENCES) {
    completed.sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt));
    const keepCompleted = completed.slice(0, MAX_COMPLETED_OCCURRENCES);
    const keepIds = new Set([...activeRunIds, ...keepCompleted.map((o) => o.runId)]);
    jobs.occurrences = jobs.occurrences.filter((o) => keepIds.has(o.runId));
    jobs.reviews = jobs.reviews.filter((r) => keepIds.has(r.runId));
    jobs.effects = jobs.effects.filter((e) => keepIds.has(e.runId));
    // A private draft has a definition of its own. Those of goals and watches go in withoutOrphans.
    const usedJobs = new Set(jobs.occurrences.map((o) => o.jobId));
    jobs.definitions = jobs.definitions.filter((d) => d.origin !== "chat" || usedJobs.has(d.jobId));
    for (const runId of Object.keys(jobs.steps)) {
      if (!keepIds.has(runId)) delete jobs.steps[runId];
    }
    for (const runId of Object.keys(jobs.checkpoints)) {
      if (!keepIds.has(runId)) delete jobs.checkpoints[runId];
    }
  }
  const reqEntries = Object.entries(jobs.handledRequests);
  if (reqEntries.length > MAX_HANDLED_REQUESTS) {
    reqEntries.sort((a, b) => b[1].at - a[1].at);
    jobs.handledRequests = Object.fromEntries(reqEntries.slice(0, MAX_HANDLED_REQUESTS));
  }
}

export function requestCacheKey(runId: string, route: string, requestId: string): string {
  return `${runId}::${route}::${requestId}`;
}

export function findHandledRequest(jobs: JobsState, key: string): { status: number; body: unknown } | undefined {
  const hit = jobs.handledRequests[key];
  return hit ? { status: hit.status, body: hit.body } : undefined;
}

export function recordHandledRequest(jobs: JobsState, key: string, status: number, body: unknown, now = Date.now()): void {
  jobs.handledRequests[key] = { status, body, at: now };
}

export interface CreateJobDefinitionInput {
  jobId?: string;
  origin: JobOrigin;
  sourceRefId?: string;
  projectId: string | null;
  title: string;
  goal: string;
  trigger: JobTriggerBinding;
  budget?: Partial<JobBudgetLimits>;
  expiresAt?: number;
  learnedProcedure?: { id: string; version: number };
  now?: number;
}

export function createJobDefinition(userId: string, input: CreateJobDefinitionInput): JobDefinition {
  const now = input.now ?? Date.now();
  const def: JobDefinition = {
    jobId: input.jobId ?? newId("job"),
    ownerId: userId,
    origin: input.origin,
    ...(input.sourceRefId ? { sourceRefId: input.sourceRefId } : {}),
    projectId: input.projectId,
    title: input.title.trim().slice(0, 140),
    goal: input.goal.trim().slice(0, 2000),
    trigger: input.trigger,
    scopeRevision: 1,
    planRevision: 1,
    budget: { ...DEFAULT_JOB_BUDGET, ...input.budget },
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    enabled: true,
    ...(input.learnedProcedure ? { learnedProcedure: input.learnedProcedure } : {}),
    createdAt: now,
    updatedAt: now,
  };
  commitJobs(userId, (jobs) => {
    const existingIdx = jobs.definitions.findIndex((d) => d.jobId === def.jobId);
    if (existingIdx >= 0) {
      jobs.definitions[existingIdx] = def;
    } else {
      jobs.definitions.push(def);
    }
  });
  publishJobs(userId);
  return def;
}

export interface CreateOccurrenceResult {
  created: boolean;
  occurrence: JobOccurrence;
  blockedReason?: "unreconciled-prior-effect" | "definition-disabled" | "quarantined";
}

/**
 * Creates a durable job occurrence with unique (jobId, occurrenceKey).
 * Blocks overlapping recurring runs if an earlier occurrence has unresolved pending/uncertain effects.
 */
export function createJobOccurrence(
  userId: string,
  jobId: string,
  occurrenceKey: string,
  opts: {
    sourceChatId?: string;
    deadlineAt?: number;
    initialState?: JobState;
    steps?: Omit<JobStep, "runId">[];
    checkpoint?: Omit<JobCheckpoint, "runId">;
    actorClass?: JobEvent["actorClass"];
    now?: number;
  } = {},
): CreateOccurrenceResult | null {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const def = jobs.definitions.find((d) => d.jobId === jobId);
  if (!def) return null;

  const existing = jobs.occurrences.find((o) => o.jobId === jobId && o.occurrenceKey === occurrenceKey);
  if (existing) {
    return { created: false, occurrence: existing };
  }

  const now = opts.now ?? Date.now();
  const priorRuns = jobs.occurrences.filter((o) => o.jobId === jobId);
  const hasUnreconciled = priorRuns.some((o) =>
      jobs.effects.some((e) => e.runId === o.runId && (e.state === "pending" || e.state === "uncertain")),
    );

  const occ: JobOccurrence = {
    runId: newId("run"),
    jobId,
    occurrenceKey,
    ...(opts.sourceChatId ? { sourceChatId: opts.sourceChatId } : {}),
    state: def.quarantined
      ? "paused"
      : !def.enabled
        ? "blocked"
        : hasUnreconciled
          ? "blocked"
          : (opts.initialState ?? "queued"),
    revision: 1,
    leaseGeneration: 1,
    cancellationRevision: 0,
    attempt: 1,
    deadlineAt: opts.deadlineAt ?? (def.budget.maxWallMs ? now + def.budget.maxWallMs : undefined),
    activeMs: 0,
    waitingMs: 0,
    createdAt: now,
    updatedAt: now,
    ...(def.quarantined ? { quarantined: true } : {}),
    budgetUsed: emptyJobBudgetUsage(),
  };

  if (occ.state === "blocked" || occ.state === "paused") {
    occ.waitingSince = now;
    occ.errorCode = def.quarantined
      ? "quarantined"
      : !def.enabled
        ? "definition-disabled"
        : "unreconciled-prior-effect";
  }

  commitJobs(userId, (jobs) => {
    jobs.occurrences.unshift(occ);
    if (opts.steps?.length) {
      jobs.steps[occ.runId] = opts.steps.map((s) => ({ ...s, runId: occ.runId }));
    }
    if (opts.checkpoint) {
      jobs.checkpoints[occ.runId] = { ...opts.checkpoint, runId: occ.runId };
    }
    appendJobEvent(
      jobs,
      occ.runId,
      occ.revision,
      `created:${occ.state}`,
      opts.actorClass ?? "system",
      occ.errorCode ?? "occurrence-created",
      occurrenceKey,
      now,
    );
    trimJobsHistory(jobs);
  });

  publishJobs(userId);
  return {
    created: true,
    occurrence: occ,
    ...(occ.errorCode === "unreconciled-prior-effect" ||
    occ.errorCode === "definition-disabled" ||
    occ.errorCode === "quarantined"
      ? { blockedReason: occ.errorCode }
      : {}),
  };
}

/** Optimistically updates an occurrence, rejecting stale (revision, leaseGeneration) writers. */
export function updateJobOccurrence(
  userId: string,
  runId: string,
  expected: { revision?: number; leaseGeneration?: number },
  mutate: (occ: JobOccurrence, jobs: JobsState, now: number) => {
    nextState?: JobState;
    transition?: string;
    actorClass: JobEvent["actorClass"];
    reasonCode: string;
    detail?: string;
  },
  opts: { notificationId?: string; now?: number } = {},
): { ok: true; occurrence: JobOccurrence } | { ok: false; status: 404 | 409; error: string } {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const current = jobs.occurrences.find((o) => o.runId === runId);
  if (!current) return { ok: false, status: 404, error: "Job occurrence was not found." };
  if (expected.revision !== undefined && current.revision !== expected.revision) {
    return { ok: false, status: 409, error: "Job state changed. Reload and try again." };
  }
  if (expected.leaseGeneration !== undefined && current.leaseGeneration !== expected.leaseGeneration) {
    return { ok: false, status: 409, error: "Stale worker lease rejected." };
  }
  const now = opts.now ?? Date.now();
  let shouldInvalidate = false;
  const occurrence = commitJobs(userId, (jobs) => {
    const occ = occurrenceIn(jobs, runId);
    const info = mutate(occ, jobs, now);
    if (info.nextState && info.nextState !== occ.state) {
      applyJobTransition(occ, info.nextState, now);
    } else {
      occ.revision++;
      occ.updatedAt = now;
    }
    if (info.nextState === "cancelled" || info.nextState === "paused") {
      shouldInvalidate = true;
    }
    appendJobEvent(
      jobs,
      occ.runId,
      occ.revision,
      info.transition ?? occ.state,
      info.actorClass,
      info.reasonCode,
      info.detail,
      now,
    );
    trimJobsHistory(jobs);
    return occ;
  });
  if (shouldInvalidate) invalidatePendingSends(state);
  publishJobs(userId, opts.notificationId);
  return { ok: true, occurrence };
}

export function saveJobCheckpoint(userId: string, runId: string, checkpoint: Omit<JobCheckpoint, "runId" | "revision" | "savedAt">, now = Date.now()): JobCheckpoint | null {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const occ = jobs.occurrences.find((o) => o.runId === runId);
  if (!occ) return null;
  let saved: JobCheckpoint | null = null;
  commitJobs(userId, (jobs) => {
    saved = {
      ...checkpoint,
      schemaVersion: 1,
      runId,
      revision: occ.revision,
      savedAt: now,
    };
    jobs.checkpoints[runId] = saved;
  });
  publishJobs(userId);
  return saved;
}

export function getJobsView(userId: string): JobsView {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  return {
    definitions: jobs.definitions,
    occurrences: jobs.occurrences,
    reviews: jobs.reviews,
    effects: jobs.effects,
    summary: computeJobInboxSummary(state),
  };
}

export function getJobDetail(userId: string, runId: string): JobDetail | null {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const occurrence = jobs.occurrences.find((o) => o.runId === runId);
  if (!occurrence) return null;
  const definition = jobs.definitions.find((d) => d.jobId === occurrence.jobId);
  if (!definition) return null;
  return {
    definition,
    occurrence,
    steps: jobs.steps[runId] ?? [],
    checkpoint: jobs.checkpoints[runId],
    reviews: jobs.reviews.filter((r) => r.runId === runId),
    effects: jobs.effects.filter((e) => e.runId === runId),
    events: jobs.events.filter((e) => e.runId === runId),
  };
}

/**
 * A definition repeats the words of the goal or watch it was made from, so it has to go when that goes.
 * One whose outcome is still unknown stays until it is settled, because Today asks the person about it.
 * Definitions of schedules were never used: every one that an earlier version saved is dropped.
 */
function withoutOrphans(jobs: JobsState, { today, triggers }: Pick<UserState, "today" | "triggers">): JobsState {
  const goals = new Set(today?.goals.map((goal) => goal.id));
  const watches = new Set(triggers?.definitions.map((trigger) => trigger.id));
  const unsettled = new Set(
    jobs.effects.filter((e) => e.state === "pending" || e.state === "uncertain").map((e) => e.runId),
  );
  const orphaned = ({ jobId, origin, sourceRefId = "" }: JobDefinition) => {
    const runs = jobs.occurrences.filter((o) => o.jobId === jobId);
    // A draft that a deleted watch had already prepared is still the person's to read.
    if (origin === "trigger") return !watches.has(sourceRefId) && !runs.length;
    if (origin !== "schedule" && (origin !== "today-goal" || goals.has(sourceRefId))) return false;
    return runs.every((o) => isTerminalJobState(o.state) && !unsettled.has(o.runId));
  };
  const gone = new Set(jobs.definitions.filter(orphaned).map((d) => d.jobId));
  if (!gone.size) return jobs;
  const runs = new Set(jobs.occurrences.filter((o) => gone.has(o.jobId)).map((o) => o.runId));
  const keep = (item: { runId: string }) => !runs.has(item.runId);
  const keepKeys = <T>(record: Record<string, T>) =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !runs.has(key.split("::")[0]!)));
  return {
    ...jobs,
    definitions: jobs.definitions.filter((d) => !gone.has(d.jobId)),
    occurrences: jobs.occurrences.filter(keep),
    steps: keepKeys(jobs.steps),
    checkpoints: keepKeys(jobs.checkpoints),
    reviews: jobs.reviews.filter(keep),
    effects: jobs.effects.filter(keep),
    events: jobs.events.filter(keep),
    handledRequests: keepKeys(jobs.handledRequests),
  };
}

/** Gives every Today goal the definition that its delivery needs, and drops those whose source was deleted. */
export function syncJobDefinitions(userId: string): void {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const known = new Set(jobs.definitions.map((d) => d.jobId));
  const missing = (state.today?.goals ?? []).filter((goal) => !known.has(goalJobId(goal.id)));
  const next = withoutOrphans(jobs, state);
  if (!missing.length && next === jobs) return;
  commitPermission(state, {
    jobs: {
      ...next,
      definitions: [
        ...next.definitions,
        ...missing.map((goal): JobDefinition => ({
          jobId: goalJobId(goal.id),
          ownerId: userId,
          origin: "today-goal",
          sourceRefId: goal.id,
          projectId: goal.projectId,
          title: goal.objective.slice(0, 100),
          goal: goal.objective,
          trigger: { kind: "manual" },
          scopeRevision: 1,
          planRevision: 1,
          budget: { ...DEFAULT_JOB_BUDGET },
          enabled: goal.status !== "cancelled" && goal.status !== "completed",
          createdAt: goal.createdAt,
          updatedAt: goal.updatedAt,
        })),
      ],
    },
  });
  publishJobs(userId);
}

export function stopOccurrencesForDefinition(userId: string, jobId: string, now = Date.now()): number {
  const state = user(userId);
  let stopped = 0;
  commitJobs(userId, (jobs) => {
    for (const occ of jobs.occurrences) {
      if (occ.jobId !== jobId || isTerminalJobState(occ.state)) continue;
      occ.cancellationRevision++;
      applyJobTransition(occ, "cancelled", now);
      appendJobEvent(jobs, occ.runId, occ.revision, "cancelled", "user", "definition-deleted", undefined, now);
      stopped++;
    }
  });
  if (stopped > 0) invalidatePendingSends(state);
  if (stopped > 0) publishJobs(userId);
  return stopped;
}
