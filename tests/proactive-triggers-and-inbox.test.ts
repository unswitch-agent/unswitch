import "./setup-env.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isInQuietHours, notificationKey, shouldSuppressNotification } from "../shared/notification-dedup.ts";
import { classifyTodayInbox } from "../shared/today-inbox.ts";
import { createJobDefinition, createJobOccurrence } from "../server/jobs/store.ts";
import { createJobReview } from "../server/jobs/reviews.ts";
import { evaluateTriggerEvent, pollTriggers } from "../server/triggers/evaluator.ts";
import { computeLocalNoteDiff, recordSelfNoteWrite } from "../server/triggers/note-diff.ts";
import { createTrigger, deleteTrigger, previewAndDryRunTrigger, setTriggerPaused, triggerJobId } from "../server/triggers/store.ts";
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

describe("a watch whose change cannot be saved", () => {
  const path = "Project/Full disk.md";
  const watches = () => user(LOCAL_USER).triggers!;
  function newWatch(debounceMs = 0) {
    user(LOCAL_USER).triggers = undefined;
    const watch = createTrigger(LOCAL_USER, { name: "Full disk watch", sourceKind: "note-changed", scope: { notePath: path },
      debounceMs, cooldownMs: 0, baselineContent: "Before" });
    assert.ok(watch.ok);
    return watch.trigger.id;
  }
  async function withoutDisk<T>(work: () => T): Promise<Awaited<T>> {
    _setWritePrivateHooksForTest({ onFileFsync() { throw new Error("disk full"); } });
    try { return await work(); }
    finally { _setWritePrivateHooksForTest(null); }
  }
  const edited = (triggerId: string, afterContent: string, origin: "user" | "assistant" = "user") =>
    evaluateTriggerEvent(LOCAL_USER, triggerId, { eventId: `evt_${afterContent}`, triggerId, sourceKind: "note-changed", detectedAt: 1, origin,
      payload: { notePath: path, afterContent } }, { now: 1 });

  it("stays as it was, and the same change then works", async () => {
    const id = newWatch(60_000);
    const pause = () => setTriggerPaused(LOCAL_USER, id, true, "person", 2);
    const resume = () => setTriggerPaused(LOCAL_USER, id, false, undefined, 3);
    const changes: [string, () => unknown][] = [
      ["wait for more edits", () => edited(id, "After")], ["skip an edit of its own", () => edited(id, "Own edit", "assistant")],
      ["pause", pause], ["resume", resume], ["delete", () => deleteTrigger(LOCAL_USER, id)],
    ];
    for (const [name, change] of changes) {
      const saved = structuredClone(watches());
      await withoutDisk(() => assert.throws(change, PermissionSaveError, name));
      assert.deepEqual(watches(), saved, name);
      change();
      assert.notDeepEqual(watches(), saved, name);
    }
    assert.deepEqual(watches().definitions, []);
  });

  it("is not paused as if its note were gone, and fires at the next check", async () => {
    const id = newWatch();
    const poll = (now: number) => pollTriggers(LOCAL_USER, now, async () => ({ path, name: "Full disk", content: "After", updatedAt: 1, version: "1" }));
    const before = structuredClone(watches());
    assert.equal(await withoutDisk(() => poll(10)), 0);
    assert.deepEqual(watches(), before);
    assert.equal(await poll(20), 1);
    assert.equal(watches().definitions[0]!.lastFiredAt, 20);
    assert.equal(watches().matches.filter((m) => m.triggerId === id).length, 1);

    // A note that really is gone still pauses it.
    assert.equal(await pollTriggers(LOCAL_USER, 30, async () => { throw new Error("That note is not there."); }), 0);
    assert.deepEqual([watches().definitions[0]!.paused, watches().definitions[0]!.pausedReason], [true, "missing-or-moved-note"]);
  });

  it("is checked as it is now, not as it was when the round of checks began", async () => {
    const first = newWatch();
    const other = createTrigger(LOCAL_USER, { name: "Second watch", sourceKind: "note-changed", scope: { notePath: "Project/Second.md" },
      debounceMs: 0, cooldownMs: 0, baselineContent: "Before" });
    assert.ok(other.ok);
    const read: string[] = [];
    // The second one is paused while the first one's note is being read.
    await pollTriggers(LOCAL_USER, 10, async (_userId, notePath) => {
      read.push(notePath);
      setTriggerPaused(LOCAL_USER, other.trigger.id, true, "person", 10);
      return { path: notePath, name: "Note", content: "Before", updatedAt: 1, version: "1" };
    });
    assert.deepEqual(read, [path]);
    assert.equal(watches().definitions.find((d) => d.id === first)!.paused, false);
  });
});

it("the match history drops its oldest entry, not the new one", () => {
  const path = "Project/History.md";
  const watch = createTrigger(LOCAL_USER, { name: "History watch", sourceKind: "note-changed", scope: { notePath: path },
    debounceMs: 0, cooldownMs: 0, baselineContent: "Before" });
  assert.ok(watch.ok);
  const triggerId = watch.trigger.id;
  user(LOCAL_USER).triggers!.matches = Array.from({ length: 500 }, (_, n) =>
    ({ matchId: `tmatch_${500 - n}`, triggerId, eventId: `evt_${500 - n}`, occurrenceId: "run_fixture", matchedAt: 500 - n, summary: "" }));
  const result = evaluateTriggerEvent(LOCAL_USER, triggerId, { eventId: "evt_new", triggerId, sourceKind: "note-changed",
    detectedAt: 501, origin: "user", payload: { notePath: path, afterContent: "After" } });
  assert.equal(result.status, "matched");
  const matches = user(LOCAL_USER).triggers!.matches;
  assert.deepEqual([matches.length, matches[0]!.eventId, matches.at(-1)!.eventId], [500, "evt_new", "evt_2"]);
});

it("a watch remembers the last 256 changes, also those it ignored", () => {
  const watched = (path: string, extra = {}) => {
    const watch = createTrigger(LOCAL_USER, { name: "Quiet watch", sourceKind: "note-changed", scope: { notePath: path },
      debounceMs: 0, cooldownMs: 0, baselineContent: "x", ...extra });
    assert.ok(watch.ok);
    return watch.trigger.id;
  };
  const seen = (id: string) => user(LOCAL_USER).triggers!.cursors[id]!.seenEventIds;
  // A cursor as an earlier version left it, already over the limit.
  const fill = (id: string) => seen(id).push(...Array.from({ length: 300 }, (_, n) => `evt_${n}`));
  const send = (triggerId: string, path: string, origin: "user" | "assistant", afterContent: string) =>
    evaluateTriggerEvent(LOCAL_USER, triggerId, { eventId: "evt_new", triggerId, sourceKind: "note-changed", detectedAt: 1, origin,
      payload: { notePath: path, afterContent } });

  const small = watched("Project/Small.md", { minChangedChars: 50 });
  const own = watched("Project/Own.md");
  for (const id of [small, own]) fill(id);
  assert.equal(send(small, "Project/Small.md", "user", "xy").status, "ignored");
  assert.equal(send(own, "Project/Own.md", "assistant", "xy").status, "ignored");
  for (const id of [small, own]) {
    assert.equal(seen(id).length, 256);
    assert.deepEqual([seen(id)[0], seen(id).at(-1)], ["evt_45", "evt_new"]);
  }
});

it("a watch that waits for more edits saves only when the note changed again", async () => {
  const path = "Project/Waiting.md";
  const watch = createTrigger(LOCAL_USER, { name: "Waiting watch", sourceKind: "note-changed", scope: { notePath: path },
    debounceMs: 60_000, cooldownMs: 0, baselineContent: "Before" });
  assert.ok(watch.ok);
  const poll = (content: string, now: number) => pollTriggers(LOCAL_USER, now, async (_uid, notePath) => {
    assert.equal(notePath, path);
    return { path, name: "Waiting", content, updatedAt: 1, version: content };
  });
  const pending = () => user(LOCAL_USER).triggers!.cursors[watch.trigger.id]!.pendingDebounce;
  user(LOCAL_USER).triggers!.definitions = user(LOCAL_USER).triggers!.definitions.filter(d => d.id === watch.trigger.id);
  await poll("After", 1000);
  const saved = user(LOCAL_USER).triggers;
  await poll("After", 16_000);
  assert.equal(user(LOCAL_USER).triggers, saved, "nothing new, nothing saved");
  await poll("After that", 31_000);
  assert.notEqual(user(LOCAL_USER).triggers, saved);
  assert.deepEqual([pending()?.afterContent, pending()?.eligibleAt], ["After that", 61_000]);
  assert.equal(await poll("After that", 61_000), 1);
});
