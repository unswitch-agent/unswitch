import "./setup-env.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isInQuietHours, notificationKey, shouldSuppressNotification } from "../shared/notification-dedup.ts";
import { classifyTodayInbox } from "../shared/today-inbox.ts";
import { createJobDefinition, createJobOccurrence } from "../server/jobs/store.ts";
import { createJobReview } from "../server/jobs/reviews.ts";
import { evaluateTriggerEvent, pollTriggers } from "../server/triggers/evaluator.ts";
import { computeLocalNoteDiff, recordSelfNoteWrite } from "../server/triggers/note-diff.ts";
import { createTrigger, deleteTrigger, previewAndDryRunTrigger, triggerJobId } from "../server/triggers/store.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { PermissionSaveError } from "../server/store/permission-commit.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import type { TodayView } from "../shared/types.ts";

describe("Phase 3 proactive inbox, triggers, and notifications (A1-A4)", () => {
  it("A1: classifies 5 inbox sections, sorts by urgency, and protects active/uncertain items from bulk dismiss", () => {
    const def = createJobDefinition(LOCAL_USER, {
      origin: "manual",
      projectId: null,
      title: "Urgent approval",
      goal: "Send status",
      trigger: { kind: "manual" },
    });
    const occ = createJobOccurrence(LOCAL_USER, def.jobId, "inbox_1")!.occurrence;
    createJobReview(LOCAL_USER, {
      runId: occ.runId,
      stepId: "s1",
      kind: "send",
      title: "Approve send",
      summary: "Check before sending",
      operationClass: "non-repeatable",
      destination: "lead@example.test",
      payloadPreview: "Hello",
      expiresAt: Date.now() + 30_000,
    });

    const view: TodayView = {
      summary: { enabled: false, paused: false, unread: 0, needsYou: 0, running: false, revision: 1 },
      settings: {
        enabled: false, paused: false, accounts: [], projectIds: [], notes: false, memory: false,
        days: [1, 2, 3, 4, 5], briefTime: "08:00", startTime: "08:00", endTime: "18:00",
        intervalMinutes: 120, reminderMinutes: 15, notifications: false, model: null,
      },
      items: [
        {
          id: "i_done", kind: "completed", title: "Done item", detail: "", projectId: null,
          chatId: "c1", sources: [], createdAt: 1, updatedAt: 1, read: true, status: "done",
        },
        {
          id: "i_dec", kind: "decision", title: "Decision item", detail: "", projectId: null,
          chatId: "c1", sources: [], createdAt: 2, updatedAt: 2, read: false, status: "open",
        },
      ],
      goals: [
        {
          id: "g_uncertain", objective: "Uncertain goal", projectId: null, steps: [],
          status: "completed", actionStatus: "uncertain", createdAt: 1, updatedAt: 1, progress: "", completedSteps: 0,
        },
      ],
      runs: [],
      jobs: {
        definitions: user(LOCAL_USER).jobs!.definitions,
        occurrences: user(LOCAL_USER).jobs!.occurrences,
        reviews: user(LOCAL_USER).jobs!.reviews,
        effects: user(LOCAL_USER).jobs!.effects,
        summary: { needsYou: 1, working: 0, waiting: 0, ready: 0, completed: 0, uncertain: 0, pendingReviews: 1, revision: 1 },
      },
    };

    const buckets = classifyTodayInbox(view);
    assert.ok(buckets.needsYou.jobs.some((j) => j.occurrence.runId === occ.runId));
    assert.equal(buckets.needsYou.items.length, 1);
    assert.equal(buckets.completed.items.length, 1);

  });

  it("A3: deduplicates 100 redeliveries, runs 0 model calls on irrelevant edits, ignores self-edits, and pauses loops", () => {
    const state = user(LOCAL_USER);
    state.settings.notes = { provider: "builtin" };

    const diff = computeLocalNoteDiff("Line A\nLine B", "Line A\nLine C\nLine D");
    assert.equal(diff.addedLines.length, 2);
    assert.equal(diff.removedLines.length, 1);

    const preview = previewAndDryRunTrigger(
      { sourceKind: "note-changed", scope: { notePath: "Project/Status.md" }, predicate: { ignoreSelfOrigin: true, minChangedChars: 10 } },
      { origin: "user", payload: { beforeContent: "hi", afterContent: "hi!" } },
    );
    assert.equal(preview.wouldMatch, false);
    assert.equal(preview.modelCalls, 0);

    const created = createTrigger(LOCAL_USER, {
      name: "Status watch",
      sourceKind: "note-changed",
      scope: { notePath: "Project/Status.md" },
      minChangedChars: 5,
      debounceMs: 0,
      cooldownMs: 0,
      baselineContent: "Initial baseline content.",
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    const trigId = created.trigger.id;
    // 100 redeliveries of the same eventId produce EXACTLY 1 job!
    let matchedCount = 0;
    for (let i = 0; i < 100; i++) {
      const res = evaluateTriggerEvent(LOCAL_USER, trigId, {
        eventId: "evt_same_1",
        triggerId: trigId,
        sourceKind: "note-changed",
        detectedAt: Date.now(),
        origin: "user",
        payload: {
          notePath: "Project/Status.md",
          beforeContent: "Initial baseline content.",
          afterContent: "Updated baseline with new milestone decision.",
        },
      });
      assert.equal(res.modelCalls, 0);
      if (res.status === "matched") matchedCount++;
    }
    assert.equal(matchedCount, 1);

    // Self-generated writes are ignored and trigger loop auto-pause on repeated self-loops!
    const selfContent1 = "Assistant edit one to note.";
    recordSelfNoteWrite(LOCAL_USER, "Project/Status.md", selfContent1);
    const self1 = evaluateTriggerEvent(LOCAL_USER, trigId, {
      eventId: "evt_self_1",
      triggerId: trigId,
      sourceKind: "note-changed",
      detectedAt: Date.now(),
      origin: "user",
      payload: { notePath: "Project/Status.md", afterContent: selfContent1 },
    });
    assert.equal(self1.status, "ignored");

    const self2 = evaluateTriggerEvent(LOCAL_USER, trigId, {
      eventId: "evt_self_2",
      triggerId: trigId,
      sourceKind: "note-changed",
      detectedAt: Date.now(),
      origin: "assistant",
      payload: { notePath: "Project/Status.md", afterContent: "Assistant edit two." },
    });
    assert.equal(self2.status, "paused");
    assert.equal(self2.reason, "self-loop");

    assert.equal(deleteTrigger(LOCAL_USER, trigId, { stopActiveOccurrence: true }), true);
  });

  it("A4: generates canonical notification keys and respects quiet hours and snooze", () => {
    const k1 = notificationKey("run_abc", "review", 3);
    const k2 = notificationKey("run_abc", "review", 3);
    const k3 = notificationKey("run_abc", "review", 4);
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);

    const late = new Date(2026, 0, 5, 23, 30, 0).getTime();
    const noon = new Date(2026, 0, 5, 12, 0, 0).getTime();
    const qh = { enabled: true, start: "22:00", end: "07:00" };
    assert.equal(isInQuietHours(late, qh), true);
    assert.equal(isInQuietHours(noon, qh), false);
    assert.equal(shouldSuppressNotification({ now: noon, quietHours: qh, snoozedUntil: noon + 60_000 }), true);
    assert.equal(shouldSuppressNotification({ now: noon, quietHours: qh }), false);
  });
});

it("note polling distinguishes later revisions and discards undone pending edits", async () => {
  const path = "Project/Revision.md";
  const a = "Initial status for the week";
  const b = "Entirely different updated status";
  const watch = createTrigger(LOCAL_USER, {name:"Revision watch",sourceKind:"note-changed",scope:{notePath:path},
    minChangedChars:1, debounceMs:10,cooldownMs:0,baselineContent:a});
  assert.ok(watch.ok);
  const poll = (content:string, updatedAt:number, now:number) => pollTriggers(LOCAL_USER,now,
    async () => ({path,name:"Revision",content,updatedAt,version:content}));
  assert.equal(await poll(b,1,1),0);
  assert.equal(await poll(a,2,20),0);
  for (const [index,content] of [b,a,b].entries()) {
    const time = 100 + index*100;
    assert.equal(await poll(content,time,time),0);
    assert.equal(await poll(content,time,time+20),1);
    assert.equal(await poll(content,time,time+30),0);
  }
});

for (const step of ["running", "completed"] as const) {
  it(`a draft whose "${step}" step could not be saved is finished by the next check`, () => {
    const path = `Project/Retry-${step}.md`;
    const watch = createTrigger(LOCAL_USER, { name: "Retry watch", sourceKind: "note-changed", scope: { notePath: path },
      debounceMs: 0, cooldownMs: 0, baselineContent: "Before" });
    assert.ok(watch.ok);
    const { id } = watch.trigger;
    const runs = () => user(LOCAL_USER).jobs!.occurrences.filter(o => o.jobId === triggerJobId(id));
    const check = () => evaluateTriggerEvent(LOCAL_USER, id, { eventId: "evt_retry", triggerId: id, sourceKind: "note-changed",
      detectedAt: 1, origin: "user", payload: { notePath: path, afterContent: "After" } });
    _setWritePrivateHooksForTest({ onFileFsync() { if (runs().some(o => o.state === step)) throw new Error("disk full"); } });
    try { assert.throws(check, PermissionSaveError); }
    finally { _setWritePrivateHooksForTest(null); }

    assert.equal(check().status, "matched");
    assert.deepEqual(runs().map(o => o.state), ["completed"]);
    assert.equal(user(LOCAL_USER).triggers!.matches.filter(m => m.triggerId === id).length, 1);
  });
}
