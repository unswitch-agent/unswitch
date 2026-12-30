// Phase 2 D4: Atomic review resolution, draft-edit re-minting, voice replay guard,
// idempotent answer/control actions, and canonical notification emission.

import { createHash } from "node:crypto";
import { notificationKey, shouldSuppressNotification } from "../../shared/notification-dedup.ts";
import type { JobReview, JobsState, OperationClass } from "../../shared/types/jobs.ts";
import { raiseAlert } from "../alerts/index.ts";
import { newId, user } from "../store/db.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import {
  appendJobEvent,
  commitJobs,
  ensureJobsState,
  findHandledRequest,
  occurrenceIn,
  publishJobs,
  recordHandledRequest,
  requestCacheKey,
} from "./store.ts";
import { applyJobTransition, isTerminalJobState } from "./state-machine.ts";

const DEFAULT_REVIEW_TTL_MS = 7 * 24 * 60 * 60_000;

/** The review to edit inside a change that has already checked it exists. */
function reviewIn(jobs: JobsState, reviewId: string): JobReview {
  const rev = jobs.reviews.find((r) => r.reviewId === reviewId);
  if (!rev) throw new Error("Review item was not found.");
  return rev;
}

export function digestReviewContent(payloadPreview: string, destination: string, accountId?: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ payloadPreview, destination, accountId: accountId ?? null }))
    .digest("hex");
}

export interface CreateJobReviewInput {
  runId: string;
  stepId: string;
  kind: JobReview["kind"];
  title: string;
  summary: string;
  operationClass: OperationClass;
  app?: string;
  accountId?: string;
  destination: string;
  payloadPreview: string;
  policyRevision?: number;
  expiresAt?: number;
  displayedAt?: number;
  now?: number;
}

export function createJobReview(userId: string, input: CreateJobReviewInput): JobReview | null {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const run = jobs.occurrences.find((o) => o.runId === input.runId);
  if (!run || isTerminalJobState(run.state)) return null;
  const now = input.now ?? Date.now();
  const review: JobReview = {
    reviewId: newId("rev"),
    runId: input.runId,
    stepId: input.stepId,
    kind: input.kind,
    title: input.title.trim().slice(0, 140),
    summary: input.summary.trim().slice(0, 500),
    proposedOperation: {
      operationClass: input.operationClass,
      ...(input.app ? { app: input.app } : {}),
      ...(input.accountId ? { accountId: input.accountId } : {}),
      destination: input.destination.slice(0, 200),
      payloadPreview: input.payloadPreview.slice(0, 16_000),
      contentDigest: digestReviewContent(input.payloadPreview, input.destination, input.accountId),
    },
    policyRevision: input.policyRevision ?? 1,
    contentRevision: 1,
    requiredDecisionClass: "one-time",
    expiresAt: input.expiresAt ?? now + DEFAULT_REVIEW_TTL_MS,
    state: "pending",
    ...(input.displayedAt !== undefined ? { displayedAt: input.displayedAt } : {}),
  };

  const occ = commitJobs(userId, (nextJobs) => {
    const occ = occurrenceIn(nextJobs, input.runId);
    nextJobs.reviews.push(review);
    if (occ.state !== "waiting-approval") {
      applyJobTransition(occ, "waiting-approval", now);
    } else {
      occ.revision++;
      occ.updatedAt = now;
    }
    appendJobEvent(nextJobs, occ.runId, occ.revision, "review:created", "worker", input.kind, review.reviewId, now);
    return occ;
  });

  const suppressed = shouldSuppressNotification({
    now,
    quietHours: state.today?.settings.quietHours,
  });
  publishJobs(userId, suppressed ? undefined : notificationKey(occ.runId, "review", occ.revision));
  raiseAlert(userId, "review", "/today");
  return review;
}

export function markJobReviewDisplayed(userId: string, runId: string, reviewId: string, now = Date.now()): boolean {
  const state = user(userId);
  const rev = state.jobs?.reviews.find((r) => r.runId === runId && r.reviewId === reviewId && r.state === "pending");
  if (!rev) return false;
  if (rev.displayedAt === undefined) {
    commitJobs(userId, (jobs) => {
      reviewIn(jobs, reviewId).displayedAt = now;
    });
  }
  return true;
}

export interface JobDecisionInput {
  expectedRevision: number;
  reviewId: string;
  choice: "approve" | "edit" | "decline" | "cancel-job";
  via: "click" | "voice";
  channel?: string;
  requestId: string;
  editedContent?: string;
  recordedAt?: number;
  authorityValid?: boolean;
  now?: number;
}

export interface JobHttpResult<T = Record<string, unknown>> {
  status: number;
  body: T;
}

/**
 * Atomic, once-only review decision handler.
 * Enforces idempotent `requestId`, optimistic `expectedRevision`, expiry, live authority,
 * voice-after-display check, and draft-edit re-minting (edited draft NEVER auto-sends).
 */
export function decideJobReview(userId: string, runId: string, input: JobDecisionInput): JobHttpResult {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const cacheKey = requestCacheKey(runId, "decision", input.requestId);
  const replay = findHandledRequest(jobs, cacheKey);
  if (replay) return { status: replay.status, body: replay.body as Record<string, unknown> };

  const run = jobs.occurrences.find((o) => o.runId === runId);
  if (!run) return { status: 404, body: { error: "Job occurrence was not found." } };
  const review = jobs.reviews.find((r) => r.reviewId === input.reviewId && r.runId === runId);
  if (!review) return { status: 404, body: { error: "Review item was not found." } };

  const now = input.now ?? Date.now();
  if (input.authorityValid === false) {
    return { status: 403, body: { error: "Current permissions do not authorize this action." } };
  }
  if (run.state !== "waiting-approval" || review.state !== "pending") {
    return { status: 409, body: { error: "Review is no longer active." } };
  }
  if (review.expiresAt <= now || (run.deadlineAt ?? Infinity) <= now) {
    commitJobs(userId, (nextJobs) => {
      const occ = occurrenceIn(nextJobs, runId);
      const rev = reviewIn(nextJobs, input.reviewId);
      rev.state = "expired";
      if (!isTerminalJobState(occ.state)) {
        applyJobTransition(occ, "expired", now);
        appendJobEvent(nextJobs, runId, occ.revision, "review:expired", "system", "expired", rev.reviewId, now);
      }
      recordHandledRequest(nextJobs, cacheKey, 410, { error: "This review has expired." }, now);
    });
    publishJobs(userId);
    return { status: 410, body: { error: "This review has expired." } };
  }
  if (run.revision !== input.expectedRevision) {
    return { status: 409, body: { error: "This job changed in another view. Refresh and review again." } };
  }
  if (input.via === "voice") {
    // Reject voice confirmations recorded before the review card was displayed!
    if (review.displayedAt === undefined || (input.recordedAt !== undefined && input.recordedAt < review.displayedAt)) {
      return {
        status: 403,
        body: { error: "Spoken confirmation cannot be accepted before the review card is displayed." },
      };
    }
  }
  if (input.choice === "edit" && (typeof input.editedContent !== "string" || !input.editedContent.trim())) {
    return { status: 400, body: { error: "Provide edited content when choosing Edit." } };
  }

  let responseBody: Record<string, unknown> = {};
  let cancelled = false;
  commitJobs(userId, (nextJobs) => {
    const occ = occurrenceIn(nextJobs, runId);
    const rev = reviewIn(nextJobs, input.reviewId);
    if (input.choice === "approve") {
      rev.state = "approved";
      rev.decidedAt = now;
      rev.decidedByVia = input.via;
      rev.decidedRequestId = input.requestId;
      applyJobTransition(occ, "queued", now);
      appendJobEvent(nextJobs, runId, occ.revision, "review:approved", "user", input.via, rev.reviewId, now);
      responseBody = { ok: true, state: occ.state, revision: occ.revision, reviewId: rev.reviewId, reviewState: rev.state };
    } else if (input.choice === "edit") {
      const nextContent = input.editedContent!.trim().slice(0, 16_000);
      rev.state = "superseded";
      rev.decidedAt = now;
      rev.decidedByVia = input.via;
      rev.decidedRequestId = input.requestId;
      rev.editedContent = nextContent;
      const freshReview: JobReview = {
        ...rev,
        reviewId: newId("rev"),
        contentRevision: rev.contentRevision + 1,
        requiredDecisionClass: "edited-reapproval",
        state: "pending",
        proposedOperation: {
          ...rev.proposedOperation,
          payloadPreview: nextContent,
          contentDigest: digestReviewContent(nextContent, rev.proposedOperation.destination, rev.proposedOperation.accountId),
        },
        displayedAt: undefined,
        decidedAt: undefined,
        decidedByVia: undefined,
        decidedRequestId: undefined,
        editedContent: undefined,
      };
      nextJobs.reviews.push(freshReview);
      occ.revision++;
      occ.updatedAt = now;
      appendJobEvent(nextJobs, runId, occ.revision, "review:edited", "user", "reminted", freshReview.reviewId, now);
      responseBody = {
        ok: true,
        state: occ.state,
        revision: occ.revision,
        supersededReviewId: rev.reviewId,
        newReview: freshReview,
      };
    } else if (input.choice === "decline") {
      rev.state = "declined";
      rev.decidedAt = now;
      rev.decidedByVia = input.via;
      rev.decidedRequestId = input.requestId;
      applyJobTransition(occ, "paused", now);
      occ.errorCode = "review-declined";
      appendJobEvent(nextJobs, runId, occ.revision, "review:declined", "user", input.via, rev.reviewId, now);
      responseBody = { ok: true, state: occ.state, revision: occ.revision, reviewId: rev.reviewId, reviewState: rev.state };
    } else {
      rev.state = "cancelled";
      rev.decidedAt = now;
      rev.decidedByVia = input.via;
      rev.decidedRequestId = input.requestId;
      occ.cancellationRevision++;
      applyJobTransition(occ, "cancelled", now);
      cancelled = true;
      appendJobEvent(nextJobs, runId, occ.revision, "job:cancelled", "user", "review-cancel", rev.reviewId, now);
      responseBody = { ok: true, state: occ.state, revision: occ.revision, reviewId: rev.reviewId, reviewState: rev.state };
    }
    recordHandledRequest(nextJobs, cacheKey, 200, responseBody, now);
  });
  if (cancelled) invalidatePendingSends(state);

  publishJobs(userId);
  return { status: 200, body: responseBody };
}

export function controlJobOccurrence(
  userId: string,
  runId: string,
  input: { expectedRevision: number; action: "pause" | "resume" | "cancel" | "reconcile"; requestId: string; now?: number },
): JobHttpResult {
  const state = user(userId);
  const jobs = ensureJobsState(state);
  const cacheKey = requestCacheKey(runId, `control:${input.action}`, input.requestId);
  const replay = findHandledRequest(jobs, cacheKey);
  if (replay) return { status: replay.status, body: replay.body as Record<string, unknown> };

  const run = jobs.occurrences.find((o) => o.runId === runId);
  if (!run) return { status: 404, body: { error: "Job occurrence was not found." } };
  if (run.revision !== input.expectedRevision) {
    return { status: 409, body: { error: "Job state changed. Reload and try again." } };
  }
  const now = input.now ?? Date.now();
  const hasUncertain = jobs.effects.some((e) => e.runId === runId && (e.state === "pending" || e.state === "uncertain"));

  if (input.action === "resume" && (run.quarantined || hasUncertain || run.state !== "paused" ||
      jobs.occurrences.some(o => o.jobId === run.jobId && jobs.effects.some(e => e.runId === o.runId &&
        (e.state === "pending" || e.state === "uncertain"))))) {
    return {
      status: 409,
      body: { error: "Reconcile uncertain or quarantined effects before resuming this job." },
    };
  }
  if (isTerminalJobState(run.state) && input.action !== "reconcile") {
    return { status: 409, body: { error: `Cannot ${input.action} a ${run.state} job.` } };
  }

  let responseBody: Record<string, unknown> = {};
  let invalidated = false;
  commitJobs(userId, (nextJobs) => {
    const occ = occurrenceIn(nextJobs, runId);
    if (input.action === "pause") {
      if (hasUncertain) {
        applyJobTransition(occ, "uncertain", now);
        occ.errorCode = "paused-with-inflight-effect";
      } else {
        applyJobTransition(occ, "paused", now);
      }
      invalidated = true;
      appendJobEvent(nextJobs, runId, occ.revision, "control:pause", "user", "paused", undefined, now);
      responseBody = { ok: true, state: occ.state, revision: occ.revision };
    } else if (input.action === "resume") {
      applyJobTransition(occ, "queued", now);
      delete occ.errorCode;
      appendJobEvent(nextJobs, runId, occ.revision, "control:resume", "user", "resumed", undefined, now);
      responseBody = { ok: true, state: occ.state, revision: occ.revision };
    } else if (input.action === "cancel") {
      occ.cancellationRevision++;
      for (const rev of nextJobs.reviews) {
        if (rev.runId === runId && rev.state === "pending") rev.state = "cancelled";
      }
      applyJobTransition(occ, "cancelled", now);
      invalidated = true;
      appendJobEvent(nextJobs, runId, occ.revision, "control:cancel", "user", "cancelled", undefined, now);
      responseBody = { ok: true, state: occ.state, revision: occ.revision };
    } else {
      // Reconcile is strictly read-only — never resubmits any write.
      appendJobEvent(nextJobs, runId, occ.revision, "control:reconcile", "user", "reconcile-requested", undefined, now);
      responseBody = {
        ok: true,
        state: occ.state,
        revision: occ.revision,
        pendingEffects: nextJobs.effects.filter((e) => e.runId === runId && (e.state === "pending" || e.state === "uncertain")).map((e) => e.effectId),
        readOnly: true,
      };
    }
    recordHandledRequest(nextJobs, cacheKey, 200, responseBody, now);
  });
  if (invalidated) invalidatePendingSends(state);

  publishJobs(userId);
  return { status: 200, body: responseBody };
}
