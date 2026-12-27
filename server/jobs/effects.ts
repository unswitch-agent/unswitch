// Phase 2 D3: Write-ahead effect ledger with per-item batch tracking.

import { createHash } from "node:crypto";
import type {
  JobEffect,
  JobEffectProviderEvidence,
  JobEffectState,
  JobVerificationClaim,
  OperationClass,
} from "../../shared/types/jobs.ts";
import { newId, user } from "../store/db.ts";
import { appendJobEvent, commitJobs, ensureJobsState, occurrenceIn, publishJobs } from "./store.ts";
import { applyJobTransition } from "./state-machine.ts";

export function fingerprintEffectPayload(targetRef: string, accountId: string | undefined, payload: unknown): string {
  const canonical = JSON.stringify({ targetRef, accountId: accountId ?? null, payload });
  return createHash("sha256").update(canonical).digest("hex");
}

export interface PrepareEffectInput {
  runId: string;
  stepId: string;
  itemKey?: string;
  operationClass: OperationClass;
  targetRef: string;
  accountId?: string;
  payload: unknown;
  expectedLeaseGeneration?: number;
  requiredReviewId?: string;
  unattended?: boolean;
  dedupKey?: string;
  dedupValidUntil?: number;
  now?: number;
}

export type PrepareEffectResult =
  | { ok: true; effect: JobEffect; deduplicated?: boolean }
  | { ok: false; reason: string; code: "duplicate" | "inactive" | "unknown-unattended" | "stale-lease" | "review-missing" | "budget-exceeded" | "persist-failed" | "missing-run" };

/**
 * D3.2: Synchronously writes and flushes a `pending` JobEffect BEFORE broker dispatch.
 * If persistence fails, throws/returns error so dispatch MUST NOT happen.
 */
export function prepareAndPersistEffect(userId: string, input: PrepareEffectInput): PrepareEffectResult {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const occ = jobs.occurrences.find((o) => o.runId === input.runId);
  if (!occ) return { ok: false, code: "missing-run", reason: "Job occurrence was not found." };
  if (input.expectedLeaseGeneration !== undefined && occ.leaseGeneration !== input.expectedLeaseGeneration) {
    return { ok: false, code: "stale-lease", reason: "Worker lease is stale; refusing external dispatch." };
  }
  if (input.unattended && input.operationClass === "unknown") {
    return {
      ok: false,
      code: "unknown-unattended",
      reason: "Unknown operation class cannot run unattended.",
    };
  }
  if ((occ.state !== "queued" && occ.state !== "running") || occ.quarantined || (occ.deadlineAt ?? Infinity) <= (input.now ?? Date.now())) {
    return { ok: false, code: "inactive", reason: "Job is not eligible for dispatch." };
  }
  if (jobs.effects.some(e => e.runId === input.runId && e.stepId === input.stepId &&
    e.itemKey === input.itemKey && (e.state === "pending" || e.state === "uncertain" ||
    (e.operationClass === "non-repeatable" && e.state !== "failed")))) {
    return { ok: false, code: "duplicate", reason: "This step already has a recorded action. Check its receipt." };
  }
  const def = jobs.definitions.find((d) => d.jobId === occ.jobId);
  if (!def?.enabled || def.quarantined || jobs.effects.some(e =>
    e.runId !== occ.runId && (e.state === "pending" || e.state === "uncertain") &&
      jobs.occurrences.some(other => other.runId === e.runId && other.jobId === occ.jobId))) {
    return {ok:false, code:"inactive", reason:"Job disabled or waiting for reconciliation."};
  }
  if (def?.budget.maxEffects !== undefined && occ.budgetUsed.effects >= def.budget.maxEffects && def.budget.hardCap) {
    return { ok: false, code: "budget-exceeded", reason: "Job effect budget exhausted." };
  }
  if (input.requiredReviewId) {
    const rev = jobs.reviews.find((r) => r.reviewId === input.requiredReviewId && r.runId === input.runId);
    if (!rev || rev.state !== "approved" || rev.expiresAt <= (input.now ?? Date.now()) ||
        rev.stepId !== input.stepId || rev.proposedOperation.destination !== input.targetRef ||
        rev.proposedOperation.accountId !== input.accountId || rev.proposedOperation.operationClass !== input.operationClass ||
        rev.proposedOperation.payloadPreview !== (typeof input.payload === "string" ? input.payload : JSON.stringify(input.payload))) {
      return { ok: false, code: "review-missing", reason: "Required approval for this step is missing or not approved." };
    }
  }

  const now = input.now ?? Date.now();
  const payloadFingerprint = fingerprintEffectPayload(input.targetRef, input.accountId, input.payload);

  // Deduplicate identical provider-dedup effects within their validity window.
  if (input.operationClass === "provider-dedup" && input.dedupKey) {
    const existing = jobs.effects.find(
      (e) => {
        const ev = e.providerEvidence;
        return (
          e.runId === input.runId &&
          e.payloadFingerprint === payloadFingerprint &&
          Boolean(ev && ev.dedupKey === input.dedupKey && (ev.dedupValidUntil === undefined || ev.dedupValidUntil > now)) &&
          (e.state === "accepted" || e.state === "verified")
        );
      },
    );
    if (existing) {
      return { ok: true, effect: existing, deduplicated: true };
    }
  }

  const effect: JobEffect = {
    effectId: newId("eff"),
    runId: input.runId,
    stepId: input.stepId,
    ...(input.itemKey ? { itemKey: input.itemKey } : {}),
    operationClass: input.operationClass,
    targetRef: input.targetRef,
    ...(input.accountId ? { accountId: input.accountId } : {}),
    payloadFingerprint,
    state: "pending",
    attemptCount: 1,
    createdAt: now,
    updatedAt: now,
    dispatchedAt: now,
    ...(input.dedupKey
      ? {
          providerEvidence: {
            dedupKey: input.dedupKey,
            ...(input.dedupValidUntil !== undefined ? { dedupValidUntil: input.dedupValidUntil } : {}),
          },
        }
      : {}),
    verificationClaim: "none",
  };

  try {
    commitJobs(userId, (nextJobs) => {
      const occ = occurrenceIn(nextJobs, input.runId);
      nextJobs.effects.push(effect);
      occ.budgetUsed.effects++;
      occ.revision++;
      occ.updatedAt = now;
      appendJobEvent(nextJobs, occ.runId, occ.revision, "effect:pending", "worker", input.operationClass, effect.effectId, now);
    });
  } catch {
    // Disk-full / commit failure stops strictly BEFORE dispatch!
    return { ok: false, code: "persist-failed", reason: "Could not persist write-ahead effect record; dispatch stopped." };
  }

  publishJobs(userId);
  return { ok: true, effect };
}

export function settleEffectOutcome(
  userId: string,
  effectId: string,
  outcome: {
    state: Exclude<JobEffectState, "pending">;
    providerEvidence?: JobEffectProviderEvidence;
    verificationMethod?: string;
    verificationClaim?: JobVerificationClaim;
    errorDetail?: string;
    now?: number;
  },
): JobEffect | null {
  const state = user(userId);
  if (!ensureJobsState(state).effects.some((e) => e.effectId === effectId)) return null;
  const now = outcome.now ?? Date.now();

  const effect = commitJobs(userId, (nextJobs) => {
    const effect = nextJobs.effects.find((e) => e.effectId === effectId);
    if (!effect) return null;
    const occ = nextJobs.occurrences.find((o) => o.runId === effect.runId);
    effect.state = outcome.state;
    effect.updatedAt = now;
    effect.settledAt = now;
    if (outcome.providerEvidence) {
      effect.providerEvidence = { ...effect.providerEvidence, ...outcome.providerEvidence };
    }
    if (outcome.verificationMethod) effect.verificationMethod = outcome.verificationMethod;
    if (outcome.verificationClaim) effect.verificationClaim = outcome.verificationClaim;
    if (outcome.errorDetail) effect.errorDetail = outcome.errorDetail.slice(0, 400);

    if (occ) {
      if (outcome.state === "uncertain" && occ.state !== "uncertain" && occ.state !== "cancelled") {
        applyJobTransition(occ, "uncertain", now);
      } else {
        occ.revision++;
        occ.updatedAt = now;
      }
      appendJobEvent(
        nextJobs,
        occ.runId,
        occ.revision,
        `effect:${outcome.state}`,
        "worker",
        outcome.verificationClaim ?? outcome.state,
        effect.effectId,
        now,
      );
    }
    return effect;
  });

  publishJobs(userId);
  return effect;
}

