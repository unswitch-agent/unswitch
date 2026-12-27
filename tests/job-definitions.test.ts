import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { BackgroundGoal } from "../shared/types.ts";
import { emptyJobsState, type JobEffectState, type JobOrigin, type JobState } from "../shared/types/jobs.ts";
import { prepareAndPersistEffect, settleEffectOutcome } from "../server/jobs/effects.ts";
import { createJobReview } from "../server/jobs/reviews.ts";
import { recoverJobsOnStartup } from "../server/jobs/runner.ts";
import { createJobDefinition, createJobOccurrence, goalJobId, syncJobDefinitions, trimJobsHistory, updateJobOccurrence } from "../server/jobs/store.ts";
import { LOCAL_USER as uid, resetUser, user } from "../server/store/db.ts";
import { trimHistory } from "../server/today/feed.ts";
import { deleteCompletedToday, emptyToday } from "../server/today/store.ts";
import { createTrigger, deleteTrigger } from "../server/triggers/store.ts";

const now = Date.now();
const secret = "Ask Alice about the surprise party";
const stored = () => JSON.stringify(user(uid).jobs ?? null);

beforeEach(() => resetUser(uid));

function addGoal(id: string, patch: Partial<BackgroundGoal> = {}): BackgroundGoal {
  const goal: BackgroundGoal = { id, objective: secret, projectId: null, steps: [], completedSteps: 0, status: "completed",
    progress: "", createdAt: now, updatedAt: now, ...patch };
  const today = user(uid).today ??= emptyToday();
  today.goals.push(goal);
  return goal;
}

/** A delivery the way Today makes one: an occurrence with one effect. */
function deliver(goal: BackgroundGoal) {
  user(uid).today!.goals.find(g => g.id === goal.id)!.status = "working";
  syncJobDefinitions(uid);
  goal.status = "completed";
  const run = createJobOccurrence(uid, goalJobId(goal.id), "delivery", { initialState: "running" })!.occurrence;
  const effect = prepareAndPersistEffect(uid, { runId: run.runId, stepId: "today-send", operationClass: "non-repeatable",
    targetRef: "alice@example.test", payload: secret });
  assert.ok(effect.ok);
  return { run, effectId: effect.effect.effectId };
}

function settle({ run, effectId }: ReturnType<typeof deliver>) {
  settleEffectOutcome(uid, effectId, { state: "verified", verificationClaim: "submitted-not-delivery" });
  const live = user(uid).jobs!.occurrences.find(o => o.runId === run.runId)!;
  assert.ok(updateJobOccurrence(uid, run.runId, { revision: live.revision }, () =>
    ({ nextState: "completed", actorClass: "worker", reasonCode: "submitted-not-delivery" })).ok);
}

test("a start drops the copies of schedules that earlier versions saved", () => {
  createJobDefinition(uid, { jobId: "job_sched_sch_0000000000000001", origin: "schedule", sourceRefId: "sch_0000000000000001",
    projectId: null, title: "Deleted schedule", goal: secret, trigger: { kind: "schedule", scheduleId: "sch_0000000000000001" } });
  assert.match(stored(), /surprise party/);
  recoverJobsOnStartup(uid);
  assert.doesNotMatch(stored(), /surprise party|Deleted schedule/);
});

test("deleting a goal deletes its definition and the record of its delivery", () => {
  const goal = addGoal("goal_delete");
  const kept = addGoal("goal_kept", { objective: "Prepare the minutes" });
  settle(deliver(goal));
  assert.match(stored(), /surprise party/);

  deleteCompletedToday(uid, { goalIds: [goal.id] });
  const jobs = user(uid).jobs!;
  assert.doesNotMatch(stored(), /surprise party|alice@example\.test|goal_delete/);
  assert.deepEqual(jobs.definitions.map(d => d.jobId), [goalJobId(kept.id)]);
  assert.equal(jobs.occurrences.length + jobs.effects.length + jobs.events.length, 0);
});

test("a delivery whose outcome is unknown stays until it is settled", () => {
  const goal = addGoal("goal_uncertain");
  const delivery = deliver(goal);
  deleteCompletedToday(uid, { goalIds: [goal.id] });
  assert.ok(user(uid).jobs!.definitions.some(d => d.jobId === goalJobId(goal.id)));

  settle(delivery);
  recoverJobsOnStartup(uid);
  assert.doesNotMatch(stored(), /surprise party|goal_uncertain/);
});

test("a goal that expires takes its definition along", () => {
  addGoal("goal_expired", { updatedAt: now - 31 * 86_400_000 });
  syncJobDefinitions(uid);
  assert.match(stored(), /surprise party/);
  assert.equal(trimHistory(user(uid).today!, now), true);
  syncJobDefinitions(uid);
  assert.doesNotMatch(stored(), /surprise party/);
});

test("a deleted watch keeps its name only while a draft it prepared is there", () => {
  const define = (id: string) => createJobDefinition(uid, { jobId: "job_trig_" + id, origin: "trigger", sourceRefId: id,
    projectId: null, title: secret, goal: "Prepare a draft", trigger: { kind: "event", triggerId: id } });
  const watch = () => {
    const created = createTrigger(uid, { name: secret, sourceKind: "note-changed", scope: { notePath: "Party.md" } });
    assert.ok(created.ok);
    return created.trigger;
  };
  const first = watch();
  define(first.id);
  assert.ok(deleteTrigger(uid, first.id));
  assert.doesNotMatch(stored(), /surprise party/);

  const second = watch();
  const { jobId } = define(second.id);
  createJobOccurrence(uid, jobId, "event");
  assert.ok(deleteTrigger(uid, second.id));
  assert.match(stored(), /surprise party/, "the prepared draft is still listed under its title");
});

test("the history keeps 200 finished runs, and of older ones only what is not settled", () => {
  const { jobId } = createJobDefinition(uid, { origin: "chat", projectId: null, title: "Weekly project update", goal: "Review a private draft", trigger: { kind: "manual" } });
  const { runId } = createJobOccurrence(uid, jobId, "draft")!.occurrence;
  assert.ok(prepareAndPersistEffect(uid, { runId, stepId: "send", operationClass: "non-repeatable", targetRef: "alice@example.test", payload: secret }).ok);
  createJobReview(uid, { runId, stepId: "review", kind: "approval", title: "Review", summary: "Draft", operationClass: "local-pure",
    destination: "Private draft in Today", payloadPreview: secret });
  const { definitions: [definition], occurrences: [run], reviews: [review], effects: [effect] } = structuredClone(user(uid).jobs!);

  const jobs = emptyJobsState();
  const add = (id: string, at: number, origin: JobOrigin, state: JobState, effectState: JobEffectState) => {
    jobs.definitions.push({ ...definition!, jobId: "job_" + id, origin });
    jobs.occurrences.push({ ...run!, runId: id, jobId: "job_" + id, state, completedAt: at });
    jobs.reviews.push({ ...review!, runId: id, reviewId: "rev_" + id, state: state === "waiting-approval" ? "pending" : "approved" });
    jobs.effects.push({ ...effect!, runId: id, effectId: "eff_" + id, state: effectState });
  };
  add("open", 0, "chat", "waiting-approval", "verified");
  add("pending", 1, "chat", "cancelled", "pending");
  add("uncertain", 2, "chat", "cancelled", "uncertain");
  add("goal", 3, "today-goal", "completed", "verified");
  add("watch", 4, "trigger", "completed", "verified");
  for (let n = 0; n < 201; n++) add("done_" + n, 10 + n, "chat", "completed", "verified");
  // Left behind by an earlier version, which dropped only the run.
  jobs.effects.push({ ...effect!, runId: "gone", effectId: "eff_gone", state: "uncertain" }, { ...effect!, runId: "gone_too", state: "verified" });
  trimJobsHistory(jobs);

  const kept = ["open", "pending", "uncertain", ...Array.from({ length: 200 }, (_, n) => "done_" + (n + 1))];
  assert.deepEqual(jobs.occurrences.map(o => o.runId), kept);
  assert.deepEqual(jobs.reviews.map(r => r.runId), kept);
  assert.deepEqual(jobs.effects.map(e => e.runId), [...kept, "gone"]);
  assert.deepEqual(jobs.definitions.map(d => d.jobId), ["open", "pending", "uncertain", "goal", "watch", ...kept.slice(3)].map(id => "job_" + id),
    "a goal or a watch keeps its definition until it is deleted");
});
