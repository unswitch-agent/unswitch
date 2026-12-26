// Phase 4 R5: Bounded parallel read-only children (depth = 1, max 2 concurrent, single parent owns
// all writes/approvals).

import type { JobBudgetLimits, JobBudgetUsage } from "../../shared/types/jobs.ts";
import type { ModelRef } from "../../shared/types.ts";
import { BudgetTracker } from "./budget.ts";

export const MAX_DELEGATION_DEPTH = 1;
export const MAX_CONCURRENT_CHILDREN = 2;
const READ_ONLY_CHILD_ALLOWLIST: ReadonlySet<string> = new Set([
  "recall",
  "notes_read",
  "notes_search",
  "notes_list",
  "files_read",
  "files_list",
  "search_chats",
  "search_saved_files",
  "web_search",
  "web_fetch",
]);

const FORBIDDEN_CHILD_PREFIXES = ["desktop_", "browser_", "schedules_", "today_", "learned_"];

export interface EvidenceRef {
  id: string;
  label: string;
  text: string;
  source: string;
}

export interface ChildTaskSpec {
  childId: string;
  role: "reviewer" | "researcher";
  depth: number;
  parentRunId: string;
  parentLeaseGeneration: number;
  question: string;
  allowedEvidenceRefs: EvidenceRef[];
  outputSchema: "review-findings" | "research-brief";
  deadlineAt: number;
  budgetSlice: JobBudgetLimits;
  approvedModel: ModelRef;
}

/**
 * Capability set = intersection of parent's live authority and strict read-only child allowlist.
 * Always denies external writes, sends, permissions, learning, scheduling, desktop, shell, recursion.
 */
export function intersectChildCapabilities(parentCapabilities: ReadonlySet<string>): string[] {
  const allowed: string[] = [];
  for (const cap of parentCapabilities) {
    if (!READ_ONLY_CHILD_ALLOWLIST.has(cap)) continue;
    if (FORBIDDEN_CHILD_PREFIXES.some((prefix) => cap.startsWith(prefix))) continue;
    allowed.push(cap);
  }
  return allowed.sort();
}

export function validateChildSpec(spec: ChildTaskSpec): { ok: true } | { ok: false; reason: string } {
  if (spec.depth !== MAX_DELEGATION_DEPTH) {
    return { ok: false, reason: `Recursive delegation refused: max depth is ${MAX_DELEGATION_DEPTH}.` };
  }
  if (!spec.question.trim()) {
    return { ok: false, reason: "Child task requires an explicit question." };
  }
  if (spec.deadlineAt <= Date.now()) {
    return { ok: false, reason: "Child task deadline has already passed." };
  }
  return { ok: true };
}

export interface ParallelChildOutcome {
  childId: string;
  leaseGeneration: number;
  status: "done" | "failed" | "cancelled" | "rejected-stale";
  text?: string;
  error?: string;
  usage: JobBudgetUsage;
}

export interface JoinedChildrenResult {
  completed: ParallelChildOutcome[];
  failed: ParallelChildOutcome[];
  rejectedStale: ParallelChildOutcome[];
}

/** Deterministic dependency-join rejecting duplicate completion IDs and obsolete lease generations. */
export function joinChildResults(
  outcomes: readonly ParallelChildOutcome[],
  expectedLeaseGeneration: number,
): JoinedChildrenResult {
  const seen = new Set<string>();
  const completed: ParallelChildOutcome[] = [];
  const failed: ParallelChildOutcome[] = [];
  const rejectedStale: ParallelChildOutcome[] = [];

  for (const outcome of outcomes) {
    if (seen.has(outcome.childId)) continue;
    seen.add(outcome.childId);
    if (outcome.leaseGeneration !== expectedLeaseGeneration || outcome.status === "rejected-stale") {
      rejectedStale.push({ ...outcome, status: "rejected-stale" });
    } else if (outcome.status === "done") {
      completed.push(outcome);
    } else {
      failed.push(outcome);
    }
  }
  return { completed, failed, rejectedStale };
}

/**
 * R5: Executes up to MAX_CONCURRENT_CHILDREN (2) independent read-only children at depth = 1.
 * Refuses greetings, simple lookups, and routine writes. Parent owns all consequential actions.
 */
export async function runParallelReadOnlyChildren(opts: {
  taskFamily: string;
  specs: readonly ChildTaskSpec[];
  parentBudget: BudgetTracker;
  parentCapabilities: ReadonlySet<string>;
  parentSignal: AbortSignal;
  getCurrentLeaseGeneration: () => number;
  executeChild: (spec: ChildTaskSpec, capabilities: string[], signal: AbortSignal, budget: BudgetTracker) => Promise<string>;
}): Promise<{ ok: true; joined: JoinedChildrenResult } | { ok: false; reason: string }> {
  if (opts.taskFamily === "greeting" || opts.taskFamily === "quick-lookup") {
    return { ok: false, reason: "Parallel execution is disabled for greetings and simple lookups." };
  }
  if (opts.specs.length < 2) {
    return { ok: false, reason: "Parallel execution requires at least 2 independent read-only subtasks." };
  }
  if (opts.specs.length > MAX_CONCURRENT_CHILDREN) {
    return { ok: false, reason: `At most ${MAX_CONCURRENT_CHILDREN} concurrent children are permitted.` };
  }
  for (const spec of opts.specs) {
    const check = validateChildSpec(spec);
    if (!check.ok) return check;
    if (spec.role !== "researcher" && spec.role !== "reviewer") {
      return { ok: false, reason: "Parallel children must be read-only researcher or reviewer tasks." };
    }
  }

  const capabilities = intersectChildCapabilities(opts.parentCapabilities);
  const expectedLease = opts.specs[0]!.parentLeaseGeneration;
  const childAbort = new AbortController();
  const onParentAbort = () => childAbort.abort();
  opts.parentSignal.addEventListener("abort", onParentAbort, { once: true });

  try {
    const outcomes = await Promise.all(
      opts.specs.map(async (spec): Promise<ParallelChildOutcome> => {
        const sliced = opts.parentBudget.reserveChildBudget(spec.childId, spec.budgetSlice);
        if (!sliced.ok) {
          return {
            childId: spec.childId,
            leaseGeneration: spec.parentLeaseGeneration,
            status: "failed",
            error: sliced.reason,
            usage: { measuredCostMicros: 0, estimatedCostMicros: 0, unknownCostCalls: 0, reservedCostMicros: 0, requests: 0, inputTokens: 0, outputTokens: 0, effects: 0, activeMs: 0, waitingMs: 0 },
          };
        }
        try {
          if (childAbort.signal.aborted || opts.getCurrentLeaseGeneration() !== expectedLease) {
            return {
              childId: spec.childId,
              leaseGeneration: opts.getCurrentLeaseGeneration(),
              status: "rejected-stale",
              usage: sliced.child.snapshot(),
            };
          }
          const text = await opts.executeChild(spec, capabilities, childAbort.signal, sliced.child);
          if (childAbort.signal.aborted || opts.getCurrentLeaseGeneration() !== expectedLease) {
            return {
              childId: spec.childId,
              leaseGeneration: opts.getCurrentLeaseGeneration(),
              status: "rejected-stale",
              usage: sliced.child.snapshot(),
            };
          }
          return {
            childId: spec.childId,
            leaseGeneration: expectedLease,
            status: "done",
            text,
            usage: sliced.child.snapshot(),
          };
        } catch (err) {
          return {
            childId: spec.childId,
            leaseGeneration: opts.getCurrentLeaseGeneration(),
            status: childAbort.signal.aborted ? "cancelled" : "failed",
            error: err instanceof Error ? err.message : String(err),
            usage: sliced.child.snapshot(),
          };
        } finally {
          opts.parentBudget.releaseChildBudget(spec.childId, sliced.child.snapshot());
        }
      }),
    );

    return { ok: true, joined: joinChildResults(outcomes, expectedLease) };
  } finally {
    opts.parentSignal.removeEventListener("abort", onParentAbort);
  }
}
