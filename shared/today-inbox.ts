// Phase 3 A1: Canonical 5-section Today decision inbox classifier.
// Pure helper shared between backend, frontend, and tests (zero duplication).

import type { BackgroundGoal, TodayItem, TodayView } from "./types/today.ts";
import type { JobEffect, JobOccurrence, JobReview } from "./types/jobs.ts";

export function todayItemState(item: TodayItem, now: number) {
  switch (item.status) {
    case "done": return "done";
    case "dismissed": return "deferred";
    case "open":
      if ((item.snoozedUntil ?? 0) > now) return "deferred";
      // A report of completed work is already in Completed before it is read.
      return item.kind === "completed" ? "reported" : "active";
    default: return item.status satisfies never;
  }
}

export interface InboxJobEntry {
  occurrence: JobOccurrence;
  title: string;
  origin: string;
  reviews: JobReview[];
  effects: JobEffect[];
  urgencyAt: number;
}

export interface TodayInboxBuckets {
  needsYou: {
    items: TodayItem[];
    goals: BackgroundGoal[];
    jobs: InboxJobEntry[];
  };
  working: {
    goals: BackgroundGoal[];
    jobs: InboxJobEntry[];
  };
  waiting: {
    goals: BackgroundGoal[];
    jobs: InboxJobEntry[];
  };
  ready: {
    items: TodayItem[];
    jobs: InboxJobEntry[];
  };
  completed: {
    items: TodayItem[];
    goals: BackgroundGoal[];
    jobs: InboxJobEntry[];
  };
}

function isFinishedGoal(g: BackgroundGoal): boolean {
  return g.status === "completed" || g.status === "cancelled";
}

function isNeedsYouGoal(g: BackgroundGoal): boolean {
  return g.status === "needs-input" || g.status === "review" || g.status === "failed" || g.status === "overdue";
}

function isWaitingGoal(g: BackgroundGoal): boolean {
  return g.status === "waiting" || g.status === "paused";
}

function sortByUrgency<T>(arr: T[], dueFn: (x: T) => number | undefined, createdFn: (x: T) => number): T[] {
  return [...arr].sort((a, b) => {
    const da = dueFn(a) ?? Number.MAX_SAFE_INTEGER;
    const db = dueFn(b) ?? Number.MAX_SAFE_INTEGER;
    if (da !== db) return da - db;
    return createdFn(a) - createdFn(b);
  });
}

/**
 * Classifies all Today items, goals, and durable job occurrences into the 5 canonical sections:
 * Needs you, Working, Waiting, Ready, and Completed.
 * Deduplicates by `(occurrenceId, decisionId)` and sorts urgent decisions by deadline then age.
 */
export function classifyTodayInbox(view: Pick<TodayView, "items" | "goals" | "jobs">, now = Date.now()): TodayInboxBuckets {
  const buckets: TodayInboxBuckets = {
    needsYou: { items: [], goals: [], jobs: [] },
    working: { goals: [], jobs: [] },
    waiting: { goals: [], jobs: [] },
    ready: { items: [], jobs: [] },
    completed: { items: [], goals: [], jobs: [] },
  };

  for (const item of view.items) {
    const state = todayItemState(item, now);
    if (state === "deferred") continue;
    if (state === "done" || state === "reported") {
      buckets.completed.items.push(item);
      continue;
    }
    if (item.kind === "decision" || item.kind === "follow-up" || item.kind === "attention") {
      if (item.draft && item.kind === "follow-up") {
        buckets.ready.items.push(item);
      } else {
        buckets.needsYou.items.push(item);
      }
    }
  }

  for (const goal of view.goals) {
    if (isFinishedGoal(goal)) {
      buckets.completed.goals.push(goal);
    } else if (isNeedsYouGoal(goal)) {
      buckets.needsYou.goals.push(goal);
    } else if (isWaitingGoal(goal)) {
      buckets.waiting.goals.push(goal);
    } else {
      buckets.working.goals.push(goal);
    }
  }

  const jobs = view.jobs;
  if (jobs) {
    const defById = new Map(jobs.definitions.map((d) => [d.jobId, d]));
    const seenDecisions = new Set<string>();

    for (const occ of jobs.occurrences) {
      const def = defById.get(occ.jobId);
      const reviews = jobs.reviews.filter((r) => r.runId === occ.runId);
      const effects = jobs.effects.filter((e) => e.runId === occ.runId);
      const pendingReview = reviews.find((r) => r.state === "pending");
      const dedupKey = `${occ.runId}::${pendingReview?.reviewId ?? occ.state}`;
      if (seenDecisions.has(dedupKey)) continue;
      seenDecisions.add(dedupKey);

      const hasUncertainEffect = effects.some((e) => e.state === "pending" || e.state === "uncertain");
      const entry: InboxJobEntry = {
        occurrence: occ,
        title: def?.title ?? occ.occurrenceKey,
        origin: def?.origin ?? "manual",
        reviews,
        effects,
        urgencyAt: pendingReview?.expiresAt ?? occ.deadlineAt ?? Number.MAX_SAFE_INTEGER,
      };

      if (
        occ.state === "uncertain" ||
        hasUncertainEffect ||
        occ.state === "waiting-approval" ||
        occ.state === "waiting-input" ||
        occ.state === "blocked" ||
        occ.state === "failed" ||
        Boolean(pendingReview)
      ) {
        buckets.needsYou.jobs.push(entry);
      } else if (occ.state === "queued" || occ.state === "running" || occ.state === "verifying") {
        buckets.working.jobs.push(entry);
      } else if (occ.state === "backoff" || occ.state === "paused") {
        buckets.waiting.jobs.push(entry);
      } else if (occ.state === "completed") {
        // Completed trigger/draft jobs appear in both Ready (if they carry a deliverable summary) and Completed.
        if (occ.summary) buckets.ready.jobs.push(entry);
        buckets.completed.jobs.push(entry);
      } else {
        buckets.completed.jobs.push(entry);
      }
    }
  }

  buckets.needsYou.items = sortByUrgency(buckets.needsYou.items, (i) => i.dueAt, (i) => i.createdAt);
  buckets.needsYou.goals = sortByUrgency(buckets.needsYou.goals, (g) => g.deadline, (g) => g.createdAt);
  buckets.needsYou.jobs = sortByUrgency(
    buckets.needsYou.jobs,
    (j) => (j.urgencyAt === Number.MAX_SAFE_INTEGER ? undefined : j.urgencyAt),
    (j) => j.occurrence.createdAt,
  );
  return buckets;
}

/** True only for finished items/goals eligible for bulk dismiss (excludes approvals, uncertain effects, active jobs). */
export function isBulkDismissableTodayItem(item: TodayItem): boolean {
  return item.status === "done" || item.status === "dismissed" || item.kind === "completed";
}

export function isBulkDismissableGoal(goal: BackgroundGoal): boolean {
  return isFinishedGoal(goal) && goal.actionStatus !== "pending" && goal.actionStatus !== "uncertain";
}
