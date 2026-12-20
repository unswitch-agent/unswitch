import "./setup-env.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBatchEffectSummary,
  buildMailSendVerification,
  classifyOperationClass,
  describeVerificationClaim,
  prepareAndPersistEffect,
  reconcileEffect,
  settleEffectOutcome,
} from "../server/jobs/effects.ts";
import {
  answerJobQuestion,
  controlJobOccurrence,
  createJobReview,
  decideJobReview,
  markJobReviewDisplayed,
} from "../server/jobs/reviews.ts";
import { recoverJobsOnStartup, registerJobExecutor } from "../server/jobs/runner.ts";
import {
  createJobDefinition,
  createJobOccurrence,
  getJobDetail,
  saveJobCheckpoint,
  updateJobOccurrence,
} from "../server/jobs/store.ts";
import { canTransitionJobState, computeRetryBackoffMs, consumesWorkerSlot } from "../server/jobs/state-machine.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";

describe("Phase 2 durable delegation (D1-D5)", () => {
  it("D1/D2: deduplicates occurrenceKey, blocks overlap on unsettled effects, and validates transitions", () => {
    assert.equal(canTransitionJobState("queued", "running"), true);
    assert.equal(canTransitionJobState("completed", "running"), false);
    assert.equal(consumesWorkerSlot("running"), true);
    assert.equal(consumesWorkerSlot("paused"), false);
    assert.equal(classifyOperationClass({ kind: "send" }), "non-repeatable");
    assert.equal(describeVerificationClaim("submitted-not-delivery"), "Submitted (delivery not guaranteed)");
    const unregister = registerJobExecutor("test-noop", () => {});
    unregister();
    assert.ok(computeRetryBackoffMs(1) < computeRetryBackoffMs(2));

    const def = createJobDefinition(LOCAL_USER, {
      origin: "schedule",
      projectId: null,
      title: "Friday weekly update",
      goal: "Draft and send weekly update after review",
      trigger: { kind: "schedule", scheduleId: "sched_weekly" },
    });

    const first = createJobOccurrence(LOCAL_USER, def.jobId, "2026-01-09T16:00@UTC");
    assert.ok(first?.created);
    // Exact duplicate occurrenceKey returns existing occurrence!
    const dup = createJobOccurrence(LOCAL_USER, def.jobId, "2026-01-09T16:00@UTC");
    assert.equal(dup?.created, false);
    assert.equal(dup?.occurrence.runId, first?.occurrence.runId);

    // Record unsettled effect on first run.
    const eff = prepareAndPersistEffect(LOCAL_USER, {
      runId: first!.occurrence.runId,
      stepId: "send_mail",
      operationClass: "non-repeatable",
      targetRef: "lead@example.test",
      payload: { subject: "Weekly update" },
    });
    assert.equal(eff.ok, true);

    // Next slot must block instead of overlapping unsettled effect!
    const second = createJobOccurrence(LOCAL_USER, def.jobId, "2026-01-16T16:00@UTC");
    assert.equal(second?.created, true);
    assert.equal(second?.occurrence.state, "blocked");
    assert.equal(second?.blockedReason, "unreconciled-prior-effect");
  });

  it("D3: writes pending effect before dispatch, refuses unknown unattended, reconciles read-only, tracks batches", async () => {
    const def = createJobDefinition(LOCAL_USER, {
      origin: "manual",
      projectId: null,
      title: "Batch send job",
      goal: "Send two updates safely",
      trigger: { kind: "manual" },
    });
    const occ = createJobOccurrence(LOCAL_USER, def.jobId, "batch_slot_1")!.occurrence;

    const unknownRefused = prepareAndPersistEffect(LOCAL_USER, {
      runId: occ.runId,
      stepId: "s_unknown",
      operationClass: "unknown",
      targetRef: "target",
      payload: {},
      unattended: true,
    });
    assert.equal(unknownRefused.ok, false);
    if (!unknownRefused.ok) assert.equal(unknownRefused.code, "unknown-unattended");

    const e1 = prepareAndPersistEffect(LOCAL_USER, {
      runId: occ.runId,
      stepId: "s_batch",
      itemKey: "item_1",
      operationClass: "non-repeatable",
      targetRef: "a@example.test",
      payload: { body: "Hi A" },
    });
    const e2 = prepareAndPersistEffect(LOCAL_USER, {
      runId: occ.runId,
      stepId: "s_batch",
      itemKey: "item_2",
      operationClass: "non-repeatable",
      targetRef: "b@example.test",
      payload: { body: "Hi B" },
    });
    assert.ok(e1.ok && e2.ok);
    settleEffectOutcome(LOCAL_USER, e1.effect.effectId, {
      state: "verified",
      verificationClaim: buildMailSendVerification(true).claim,
    });
    settleEffectOutcome(LOCAL_USER, e2.effect.effectId, {
      state: "uncertain",
      errorDetail: "Timeout waiting for provider ack",
    });

    const mailClaim = buildMailSendVerification(true);
    assert.equal(mailClaim.claim, "submitted-not-delivery");
    assert.ok(mailClaim.label.includes("not guaranteed"));

    const summary = buildBatchEffectSummary([
      user(LOCAL_USER).jobs!.effects.find((e) => e.effectId === e1.effect.effectId)!,
      user(LOCAL_USER).jobs!.effects.find((e) => e.effectId === e2.effect.effectId)!,
    ]);
    assert.equal(summary.claim, "partial-batch");
    assert.deepEqual(summary.succeeded, ["item_1"]);
    assert.deepEqual(summary.uncertain, ["item_2"]);

    // Read-only reconciliation settles uncertain effect without resubmission.
    const reconciled = await reconcileEffect(LOCAL_USER, e2.effect.effectId, async () => ({
      outcome: "confirmed",
      verificationMethod: "sent-folder-readback",
      verificationClaim: "submitted-not-delivery",
    }));
    assert.equal(reconciled.ok, true);
    if (reconciled.ok) assert.equal(reconciled.effect.state, "verified");
  });

  it("D4: enforces idempotency, stale revision 409, expiry 410, edit re-mint, voice-after-display, and Friday scenario", () => {
    const now = Date.now();
    const def = createJobDefinition(LOCAL_USER, {
      origin: "today-goal",
      projectId: null,
      title: "Friday update scenario",
      goal: "Draft Friday update, wait for review, handle edit + approval",
      trigger: { kind: "manual" },
      now,
    });
    const occ = createJobOccurrence(LOCAL_USER, def.jobId, "friday_1", { now })!.occurrence;
    saveJobCheckpoint(LOCAL_USER, occ.runId, {
      schemaVersion: 1,
      plan: [{ stepId: "draft", title: "Draft update", kind: "compose-draft" }],
      completedStepIds: ["draft"],
      unresolvedQuestion: { questionId: "q1", prompt: "Include open risks?", askedAt: now, requiredRevision: occ.revision },
      validatedArtifacts: [],
      nextEligibleSteps: ["review"],
    }, now);

    // Answer question idempotently.
    const ans1 = answerJobQuestion(LOCAL_USER, occ.runId, {
      expectedRevision: occ.revision,
      questionId: "q1",
      answer: "Yes, put open decisions first.",
      requestId: "req_ans_1",
      now,
    });
    assert.equal(ans1.status, 200);
    const ansReplay = answerJobQuestion(LOCAL_USER, occ.runId, {
      expectedRevision: occ.revision,
      questionId: "q1",
      answer: "Yes, put open decisions first.",
      requestId: "req_ans_1",
      now,
    });
    assert.equal(ansReplay.status, 200);

    // Create review card (not yet displayed).
    const rev1 = createJobReview(LOCAL_USER, {
      runId: occ.runId,
      stepId: "send_step",
      kind: "send",
      title: "Send Friday update",
      summary: "Ready to email lead@example.test",
      operationClass: "non-repeatable",
      destination: "lead@example.test",
      payloadPreview: "Open decisions first: launch date.",
      expiresAt: now + 60_000,
      now,
    })!;
    const currentRev = getJobDetail(LOCAL_USER, occ.runId)!.occurrence.revision;

    // Voice recorded BEFORE card displayed must be rejected!
    const earlyVoice = decideJobReview(LOCAL_USER, occ.runId, {
      expectedRevision: currentRev,
      reviewId: rev1.reviewId,
      choice: "approve",
      via: "voice",
      requestId: "req_voice_early",
      recordedAt: now - 1000,
      now,
    });
    assert.equal(earlyVoice.status, 403);

    // Mark displayed, then edit -> mints fresh review (does NOT auto-send!).
    assert.equal(markJobReviewDisplayed(LOCAL_USER, occ.runId, rev1.reviewId, now + 100), true);
    const edited = decideJobReview(LOCAL_USER, occ.runId, {
      expectedRevision: currentRev,
      reviewId: rev1.reviewId,
      choice: "edit",
      via: "click",
      requestId: "req_edit_1",
      editedContent: "Open decisions first: launch date confirmed.",
      now: now + 200,
    });
    assert.equal(edited.status, 200);
    const newReview = (edited.body as { newReview: { reviewId: string } }).newReview;
    assert.notEqual(newReview.reviewId, rev1.reviewId);

    // Stale revision from competing tab returns 409!
    const staleTab = decideJobReview(LOCAL_USER, occ.runId, {
      expectedRevision: currentRev,
      reviewId: newReview.reviewId,
      choice: "approve",
      via: "click",
      requestId: "req_stale",
      now: now + 300,
    });
    assert.equal(staleTab.status, 409);

    // Approve new review with current revision succeeds!
    const latestRev = getJobDetail(LOCAL_USER, occ.runId)!.occurrence.revision;
    const approved = decideJobReview(LOCAL_USER, occ.runId, {
      expectedRevision: latestRev,
      reviewId: newReview.reviewId,
      choice: "approve",
      via: "click",
      requestId: "req_approve_final",
      now: now + 400,
    });
    assert.equal(approved.status, 200);
    assert.equal((approved.body as { state: string }).state, "queued");

    // Expired review returns 410!
    const expRev = createJobReview(LOCAL_USER, {
      runId: occ.runId,
      stepId: "exp_step",
      kind: "send",
      title: "Expired step",
      summary: "Too late",
      operationClass: "non-repeatable",
      destination: "lead@example.test",
      payloadPreview: "Old",
      expiresAt: now + 500,
      now: now + 450,
    })!;
    const latestRev2 = getJobDetail(LOCAL_USER, occ.runId)!.occurrence.revision;
    const expRes = decideJobReview(LOCAL_USER, occ.runId, {
      expectedRevision: latestRev2,
      reviewId: expRev.reviewId,
      choice: "approve",
      via: "click",
      requestId: "req_exp",
      now: now + 1000,
    });
    assert.equal(expRes.status, 410);
  });

  it("D2/D5: fences stale leases on startup recovery and quarantines restored jobs", () => {
    const def = createJobDefinition(LOCAL_USER, {
      origin: "manual",
      projectId: null,
      title: "Crash recovery test",
      goal: "Survive restart",
      trigger: { kind: "manual" },
    });
    const occ = createJobOccurrence(LOCAL_USER, def.jobId, "crash_1")!.occurrence;
    updateJobOccurrence(LOCAL_USER, occ.runId, { revision: occ.revision }, () => ({
      nextState: "running",
      actorClass: "worker",
      reasonCode: "started",
    }));
    const oldLease = getJobDetail(LOCAL_USER, occ.runId)!.occurrence.leaseGeneration;

    const rep = recoverJobsOnStartup(LOCAL_USER, { restoredFromBackup: true });
    assert.ok(rep.fenced >= 1);
    const after = getJobDetail(LOCAL_USER, occ.runId)!.occurrence;
    assert.ok(after.leaseGeneration > oldLease);
    assert.equal(after.quarantined, true);
    assert.equal(after.state, "paused");

    // Resume must refuse while quarantined!
    const resume = controlJobOccurrence(LOCAL_USER, occ.runId, {
      expectedRevision: after.revision,
      action: "resume",
      requestId: "req_res_quar",
    });
    assert.equal(resume.status, 409);

    // Stale worker write rejected with 409.
    const staleWrite = updateJobOccurrence(LOCAL_USER, occ.runId, { leaseGeneration: oldLease }, () => ({
      nextState: "completed",
      actorClass: "worker",
      reasonCode: "late",
    }));
    assert.equal(staleWrite.ok, false);
    if (!staleWrite.ok) assert.equal(staleWrite.status, 409);
  });
});
