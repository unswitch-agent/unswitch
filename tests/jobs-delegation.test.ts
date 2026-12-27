import "./setup-env.mjs";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  prepareAndPersistEffect,
  settleEffectOutcome,
} from "../server/jobs/effects.ts";
import {
  controlJobOccurrence,
  createJobReview,
  decideJobReview,
  markJobReviewDisplayed,
} from "../server/jobs/reviews.ts";
import { recoverJobsOnStartup, registerJobExecutor, tickJobs } from "../server/jobs/runner.ts";
import {
  createJobDefinition,
  createJobOccurrence,
  getJobDetail,
  saveJobCheckpoint,
  stopOccurrencesForDefinition,
  updateJobOccurrence,
} from "../server/jobs/store.ts";
import { canTransitionJobState } from "../server/jobs/state-machine.ts";
import { _reloadFromDiskForTest, LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import { PermissionSaveError } from "../server/store/permission-commit.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";

describe("Phase 2 durable delegation (D1-D5)", () => {
  it("D1/D2: deduplicates occurrenceKey, blocks overlap on unsettled effects, and validates transitions", () => {
    assert.equal(canTransitionJobState("queued", "running"), true);
    assert.equal(canTransitionJobState("completed", "running"), false);
    const unregister = registerJobExecutor("test-noop", () => {});
    unregister();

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

  it("D3: writes pending effect before dispatch, refuses unknown unattended, settles each batch item", () => {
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
      verificationClaim: "submitted-not-delivery",
    });
    settleEffectOutcome(LOCAL_USER, e2.effect.effectId, {
      state: "uncertain",
      errorDetail: "Timeout waiting for provider ack",
    });

    const settled = (id: string) => user(LOCAL_USER).jobs!.effects.find((e) => e.effectId === id)!;
    assert.equal(settled(e1.effect.effectId).state, "verified");
    assert.equal(settled(e1.effect.effectId).verificationClaim, "submitted-not-delivery");
    assert.equal(settled(e2.effect.effectId).state, "uncertain");
    assert.equal(getJobDetail(LOCAL_USER, occ.runId)!.occurrence.state, "uncertain");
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
      validatedArtifacts: [],
      nextEligibleSteps: ["review"],
    }, now);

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

describe("a job change that could not be saved", () => {
  const jobs = () => user(LOCAL_USER).jobs!;
  const now = Date.now();
  let count = 0;
  let published = 0;
  let stop = () => {};
  before(() => {
    resetUser(LOCAL_USER);
    stop = subscribe(LOCAL_USER, (event) => { if (event.type === "jobs") published++; });
  });
  after(() => stop());

  function withoutDisk<T>(work: () => T): T {
    _setWritePrivateHooksForTest({ onFileFsync() { throw new Error("disk full"); } });
    try { return work(); }
    finally { _setWritePrivateHooksForTest(null); }
  }

  /** Tries the change while nothing reaches the disk, and checks that nothing of it stays. */
  function refused(change: () => unknown) {
    const saved = structuredClone(jobs());
    published = 0;
    withoutDisk(() => assert.throws(change, PermissionSaveError));
    assert.deepEqual(jobs(), saved);
    assert.equal(published, 0, "nothing is announced");
  }

  /** The state after the change is also what a restart reads. */
  function savedAsShown() {
    const shown = JSON.stringify(jobs());
    _reloadFromDiskForTest();
    assert.equal(JSON.stringify(jobs()), shown);
  }

  function newRun(opts: Parameters<typeof createJobOccurrence>[3] = {}) {
    const def = createJobDefinition(LOCAL_USER, { origin: "manual", projectId: null, title: "Weekly update", goal: "Draft it", trigger: { kind: "manual" } });
    return createJobOccurrence(LOCAL_USER, def.jobId, `slot_${++count}`, opts)!.occurrence;
  }
  const live = (runId: string) => getJobDetail(LOCAL_USER, runId)!;
  const reviewInput = (runId: string) => ({ runId, stepId: "send", kind: "send" as const, title: "Send update", summary: "Ready",
    operationClass: "non-repeatable" as const, destination: "lead@example.test", payloadPreview: "Hello" });

  for (const [action, state] of [["pause", "paused"], ["cancel", "cancelled"]] as const) {
    it(`${action} leaves the job as it was, and the same request then works once`, () => {
      const { runId } = newRun();
      createJobReview(LOCAL_USER, reviewInput(runId));
      const was = live(runId).occurrence;
      const request = { expectedRevision: was.revision, action, requestId: `request_${action}` };
      refused(() => controlJobOccurrence(LOCAL_USER, runId, request));

      const done = controlJobOccurrence(LOCAL_USER, runId, request);
      assert.equal(done.status, 200);
      const after = live(runId);
      assert.deepEqual([after.occurrence.state, after.occurrence.revision], [state, was.revision + 1]);
      assert.equal(after.events.filter((e) => e.transition === `control:${action}`).length, 1);
      assert.equal(after.reviews[0]!.state, action === "cancel" ? "cancelled" : "pending");
      assert.deepEqual(controlJobOccurrence(LOCAL_USER, runId, request), done, "a repeat gets the same answer");
      assert.equal(live(runId).occurrence.revision, was.revision + 1);
      savedAsShown();
    });
  }

  for (const [choice, state, reviews] of [
    ["approve", "queued", ["approved"]],
    ["edit", "waiting-approval", ["superseded", "pending"]],
    ["decline", "paused", ["declined"]],
    ["cancel-job", "cancelled", ["cancelled"]],
  ] as const) {
    it(`a review decision (${choice}) leaves the review open, and the same request then works once`, () => {
      const { runId } = newRun();
      const { reviewId } = createJobReview(LOCAL_USER, reviewInput(runId))!;
      const was = live(runId).occurrence;
      const request = { expectedRevision: was.revision, reviewId, choice, via: "click" as const, requestId: `request_${choice}`, editedContent: "Hello Alice" };
      refused(() => decideJobReview(LOCAL_USER, runId, request));

      const done = decideJobReview(LOCAL_USER, runId, request);
      assert.equal(done.status, 200);
      const after = live(runId);
      assert.deepEqual([after.occurrence.state, after.occurrence.revision], [state, was.revision + 1]);
      assert.deepEqual(after.reviews.map((r) => r.state), reviews);
      assert.deepEqual(decideJobReview(LOCAL_USER, runId, request), done, "a repeat gets the same answer");
      assert.equal(live(runId).reviews.length, reviews.length);
      savedAsShown();
    });
  }

  it("a review that is asked for, shown or expires changes nothing until it is saved", () => {
    const { runId } = newRun();
    refused(() => createJobReview(LOCAL_USER, reviewInput(runId)));
    const { reviewId } = createJobReview(LOCAL_USER, { ...reviewInput(runId), expiresAt: now + 60_000 })!;
    refused(() => markJobReviewDisplayed(LOCAL_USER, runId, reviewId, now));
    assert.equal(markJobReviewDisplayed(LOCAL_USER, runId, reviewId, now), true);
    assert.equal(live(runId).reviews[0]!.displayedAt, now);

    const late = { expectedRevision: live(runId).occurrence.revision, reviewId, choice: "approve" as const, via: "click" as const,
      requestId: "request_late", now: now + 120_000 };
    refused(() => decideJobReview(LOCAL_USER, runId, late));
    assert.equal(decideJobReview(LOCAL_USER, runId, late).status, 410);
    assert.deepEqual([live(runId).occurrence.state, live(runId).reviews[0]!.state], ["expired", "expired"]);
    savedAsShown();
  });

  it("an action is recorded before it is sent, and its result only once saved", () => {
    const { runId } = newRun();
    const saved = structuredClone(jobs());
    const input = { runId, stepId: "send", operationClass: "non-repeatable" as const, targetRef: "lead@example.test", payload: "Hello" };
    const stopped = withoutDisk(() => prepareAndPersistEffect(LOCAL_USER, input));
    assert.ok(!stopped.ok && stopped.code === "persist-failed");
    assert.deepEqual(jobs(), saved);

    const sent = prepareAndPersistEffect(LOCAL_USER, input);
    assert.ok(sent.ok);
    const { effectId } = sent.effect;
    assert.equal(live(runId).occurrence.budgetUsed.effects, 1);
    refused(() => settleEffectOutcome(LOCAL_USER, effectId, { state: "uncertain" }));
    assert.equal(settleEffectOutcome(LOCAL_USER, effectId, { state: "uncertain" })?.state, "uncertain");
    assert.deepEqual([live(runId).occurrence.state, live(runId).effects[0]!.state], ["uncertain", "uncertain"]);
    savedAsShown();
  });

  it("background changes and a deleted definition also keep to what is saved", async () => {
    const { runId } = newRun({ now, deadlineAt: now + 60_000 });
    createJobReview(LOCAL_USER, { ...reviewInput(runId), now });
    refused(() => recoverJobsOnStartup(LOCAL_USER, { now }));
    const saved = structuredClone(jobs());
    await assert.rejects(withoutDisk(() => tickJobs(LOCAL_USER, now + 120_000)), PermissionSaveError);
    assert.deepEqual(jobs(), saved);
    assert.equal((await tickJobs(LOCAL_USER, now + 120_000)).expired, 1);
    assert.equal(live(runId).occurrence.state, "expired");

    const running = newRun();
    const start = () => updateJobOccurrence(LOCAL_USER, running.runId, { revision: 1 }, (occ) => {
      occ.summary = "Started";
      return { nextState: "running", actorClass: "worker", reasonCode: "started" };
    });
    refused(start);
    assert.equal(start().ok, true);
    refused(() => stopOccurrencesForDefinition(LOCAL_USER, running.jobId));
    assert.equal(stopOccurrencesForDefinition(LOCAL_USER, running.jobId), 1);
    savedAsShown();
  });
});
