// Phase 3 A3: Deterministic change-trigger evaluator (note-changed pilot + calendar/mail).
// Evaluates typed predicates BEFORE any model call (irrelevant event = 0 model calls),
// deduplicates redeliveries, debounces/coalesces rapid edits, pauses feedback loops,
// and atomically persists TriggerMatch + JobOccurrence BEFORE advancing cursor.

import { admitAutomation } from "../engine/budget.ts";
import { newId, user } from "../store/db.ts";
import { createJobDefinition, createJobOccurrence, saveJobCheckpoint, updateJobOccurrence } from "../jobs/store.ts";
import { readNoteAsync } from "../notes/store.ts";
import type { TriggerCursor, TriggerEvent, TriggerMatch } from "../../shared/types/triggers.ts";
import { computeLocalNoteDiff, consumeSelfNoteWrite, digestNoteContent } from "./note-diff.ts";
import {
  commitTriggers,
  ensureTriggersState,
  localDayKey,
  setTriggerPaused,
  trimTriggerMatches,
  triggerJobId,
  validateTriggerEnrollment,
} from "./store.ts";

const MAX_SEEN_EVENT_IDS = 256;
const SELF_LOOP_PAUSE_THRESHOLD = 2;

/** Notes that an event was dealt with. Only the latest ones can come again. */
function rememberEvent(cursor: TriggerCursor, eventId: string): void {
  if (cursor.seenEventIds.includes(eventId)) return;
  cursor.seenEventIds = [...cursor.seenEventIds, eventId].slice(-MAX_SEEN_EVENT_IDS);
}

export type TriggerEvalResult =
  | { status: "matched"; match: TriggerMatch; runId: string; modelCalls: 0 }
  | { status: "debounced"; eligibleAt: number; modelCalls: 0 }
  | { status: "ignored"; reason: string; modelCalls: 0 }
  | { status: "paused"; reason: string; modelCalls: 0 };

function ensureTriggerJobDef(userId: string, triggerId: string): string {
  const state = user(userId);
  const def = state.triggers?.definitions.find((t) => t.id === triggerId);
  const jobId = triggerJobId(triggerId);
  if (def && !state.jobs?.definitions.some((d) => d.jobId === jobId)) {
    createJobDefinition(userId, {
      jobId,
      origin: "trigger",
      sourceRefId: triggerId,
      projectId: def.projectId,
      title: def.name,
      goal: `Prepare private summary draft for trigger "${def.name}".`,
      trigger: { kind: "event", triggerId },
      learnedProcedure: def.action.learnedProcedure,
    });
  }
  return jobId;
}

function finalizeMatchedOccurrence(
  userId: string,
  triggerId: string,
  eventId: string,
  summary: string,
  markdown: string,
  notePath: string | undefined,
  afterDigest: string | undefined,
  afterContent: string | undefined,
  now: number,
): TriggerEvalResult {
  const state = user(userId);
  const def = state.triggers?.definitions.find(d => d.id === triggerId);
  if (!def?.enabled || def.paused || !validateTriggerEnrollment(state,def.sourceKind,def.scope).ok) {
    return {status:"ignored",reason:"inactive",modelCalls:0};
  }
  try {
    admitAutomation(state.settings,true,now);
  } catch {
    return {status:"ignored",reason:"automation-budget",modelCalls:0};
  }
  const jobId = ensureTriggerJobDef(userId, triggerId);
  const occurrenceKey = `trigger:${triggerId}:${eventId}`;
  const occRes = createJobOccurrence(userId, jobId, occurrenceKey, {
    initialState: "queued",
    actorClass: "trigger",
    now,
  });
  if (!occRes) return { status: "ignored", reason: "job-definition-missing", modelCalls: 0 };

  // Record private draft artifact locally (zero sends, zero writes back to note, zero model calls).
  saveJobCheckpoint(
    userId,
    occRes.occurrence.runId,
    {
      schemaVersion: 1,
      plan: [{ stepId: "local_diff", title: "Compute local change summary", kind: "local-pure" }],
      completedStepIds: ["local_diff"],
      validatedArtifacts: [
        {
          id: newId("art"),
          label: notePath ? `Changes in ${notePath}` : "Change summary draft",
          digest: afterDigest ?? digestNoteContent(markdown),
          verifiedAt: now,
          verificationClaim: "verified-local",
          ...(notePath ? { notePath } : {}),
          preview: markdown,
        },
      ],
      nextEligibleSteps: [],
    },
    now,
  );

  let run = occRes.occurrence;
  if (run.state === "queued") {
    const started = updateJobOccurrence(
      userId,
      run.runId,
      { revision: run.revision },
      () => ({
        nextState: "running",
        transition: "trigger:evaluating",
        actorClass: "trigger",
        reasonCode: "local-diff-start",
      }),
      { now },
    );
    if (started.ok) run = started.occurrence;
  }
  // Also picks up a run whose earlier attempt could not save its end.
  if (run.state === "running") {
    updateJobOccurrence(
      userId,
      run.runId,
      { revision: run.revision },
      (occ) => {
        occ.summary = summary;
        return {
          nextState: "completed",
          transition: "trigger:draft-ready",
          actorClass: "trigger",
          reasonCode: "local-diff-ready",
          detail: summary,
        };
      },
      { now },
    );
  }

  const match: TriggerMatch = {
    matchId: newId("tmatch"),
    triggerId,
    eventId,
    occurrenceId: occRes.occurrence.runId,
    matchedAt: now,
    summary,
  };

  // Atomically record match + advance cursor AFTER durable job occurrence is persisted!
  commitTriggers(userId, (triggers) => {
    const def = triggers.definitions.find((t) => t.id === triggerId);
    const cur = triggers.cursors[triggerId];
    if (def) def.lastFiredAt = now;
    if (cur) {
      rememberEvent(cur, eventId);
      cur.cursorToken = `cur_${now}_${eventId.slice(0, 12)}`;
      cur.lastCheckedAt = now;
      cur.consecutiveSelfLoops = 0;
      delete cur.pendingDebounce;
      if (afterDigest !== undefined) cur.baselineDigest = afterDigest;
      if (afterContent !== undefined) cur.baselineContent = afterContent;
      const dayKey = localDayKey(now);
      if (cur.dailyCount.dayKey !== dayKey) {
        cur.dailyCount = { dayKey, count: 1 };
      } else {
        cur.dailyCount.count++;
      }
    }
    triggers.matches.unshift(match);
    trimTriggerMatches(triggers);
  });

  return { status: "matched", match, runId: occRes.occurrence.runId, modelCalls: 0 };
}

/**
 * Evaluates a single typed trigger event strictly locally before any model call.
 */
export function evaluateTriggerEvent(
  userId: string,
  triggerId: string,
  event: TriggerEvent,
  opts: { now?: number; flushDebounce?: boolean } = {},
): TriggerEvalResult {
  const state = user(userId);
  const triggers = ensureTriggersState(state);
  const def = triggers.definitions.find((t) => t.id === triggerId);
  const cursor = triggers.cursors[triggerId];
  const now = opts.now ?? Date.now();

  if (!def || !cursor) return { status: "ignored", reason: "trigger-missing", modelCalls: 0 };
  if (!def.enabled || def.paused) return { status: "paused", reason: def.pausedReason ?? "paused", modelCalls: 0 };

  if (event.sourceKind !== def.sourceKind || event.triggerId !== def.id) return { status: "ignored", reason: "wrong-source", modelCalls: 0 };
  // Re-verify live enrollment/permission scope before processing event.
  const scopeOk = validateTriggerEnrollment(state, def.sourceKind, def.scope);
  if (!scopeOk.ok) {
    setTriggerPaused(userId, triggerId, true, "scope-revoked", now);
    return { status: "paused", reason: "scope-revoked", modelCalls: 0 };
  }

  // Redelivery deduplication (100 redeliveries -> 1 job).
  if (cursor.seenEventIds.includes(event.eventId)) {
    return { status: "ignored", reason: "duplicate-event", modelCalls: 0 };
  }

  // Ignore self-generated edits & suspend feedback loops automatically.
  const noteDigest =
    event.payload.afterDigest ??
    (event.payload.afterContent !== undefined ? digestNoteContent(event.payload.afterContent) : undefined);
  const isSelf =
    event.origin === "assistant" ||
    Boolean(event.payload.notePath && noteDigest && consumeSelfNoteWrite(userId, event.payload.notePath, noteDigest, now));
  if (isSelf && def.predicate.ignoreSelfOrigin) {
    let trippedLoop = false;
    commitTriggers(userId, (t) => {
      const c = t.cursors[triggerId];
      if (!c) return;
      c.consecutiveSelfLoops++;
      delete c.pendingDebounce;
      if (event.payload.afterContent !== undefined) {
        c.baselineDigest = noteDigest;
        c.baselineContent = event.payload.afterContent;
      }
      rememberEvent(c, event.eventId);
      if (c.consecutiveSelfLoops >= SELF_LOOP_PAUSE_THRESHOLD) trippedLoop = true;
    });
    if (trippedLoop) {
      setTriggerPaused(userId, triggerId, true, "self-loop", now);
      return { status: "paused", reason: "self-loop", modelCalls: 0 };
    }
    return { status: "ignored", reason: "self-origin", modelCalls: 0 };
  }

  // Enforce per-trigger daily cap.
  const dayKey = localDayKey(now);
  const usedToday = cursor.dailyCount.dayKey === dayKey ? cursor.dailyCount.count : 0;
  if (usedToday >= def.maxJobsPerDay) {
    return { status: "ignored", reason: "daily-cap", modelCalls: 0 };
  }

  // Enforce cooldown since last match.
  if (def.lastFiredAt !== undefined && now - def.lastFiredAt < def.cooldownMs && !opts.flushDebounce) {
    return { status: "ignored", reason: "cooldown", modelCalls: 0 };
  }

  // Typed predicate check (ZERO model calls on irrelevant events!).
  let summary = event.payload.diffSummary ?? "";
  let markdown = summary;
  let changedChars = event.payload.changedChars ?? 0;

  if (def.sourceKind === "note-changed") {
    if (cursor.baselineContent === undefined && !def.catchUpHistorical) {
      setTriggerPaused(userId, triggerId, true, "missing-baseline", now);
      return { status: "paused", reason: "missing-baseline", modelCalls: 0 };
    }
    if (def.scope.notePath && event.payload.notePath && event.payload.notePath !== def.scope.notePath) {
      setTriggerPaused(userId, triggerId, true, "note-renamed", now);
      return { status: "paused", reason: "note-renamed", modelCalls: 0 };
    }
    const before = event.payload.beforeContent ?? cursor.baselineContent ?? "";
    const after = event.payload.afterContent ?? before;
    if (before === after) {
      return { status: "ignored", reason: "unchanged", modelCalls: 0 };
    }
    const diff = computeLocalNoteDiff(before, after);
    changedChars = diff.changedChars;
    summary = diff.summary;
    markdown = diff.markdown;
    const minChars = def.predicate.minChangedChars ?? 1;
    if (changedChars < minChars) {
      // Advance baseline quietly without firing a job.
      commitTriggers(userId, (t) => {
        const c = t.cursors[triggerId];
        if (c) {
          rememberEvent(c, event.eventId);
          delete c.pendingDebounce;
          c.baselineContent = after;
          c.baselineDigest = digestNoteContent(after);
        }
      });
      return { status: "ignored", reason: "below-min-chars", modelCalls: 0 };
    }
  } else if (def.predicate.titleContains) {
    const hay = `${event.payload.title ?? ""} ${event.payload.subject ?? ""}`.toLowerCase();
    if (!hay.includes(def.predicate.titleContains.toLowerCase())) {
      commitTriggers(userId, (t) => {
        const c = t.cursors[triggerId];
        if (c) rememberEvent(c, event.eventId);
      });
      return { status: "ignored", reason: "predicate-mismatch", modelCalls: 0 };
    }
    summary =
      def.sourceKind === "calendar-event-moved"
        ? `Event moved: ${event.payload.movedFrom ?? "?"} → ${event.payload.movedTo ?? "?"}`
        : `New reply: ${event.payload.subject ?? event.payload.messageId ?? "thread"}`;
    markdown = `### Trigger event\n${summary}`;
  } else {
    summary =
      def.sourceKind === "calendar-event-moved"
        ? `Event moved: ${event.payload.movedFrom ?? "?"} → ${event.payload.movedTo ?? "?"}`
        : `New reply: ${event.payload.subject ?? event.payload.messageId ?? "thread"}`;
    markdown = `### Trigger event\n${summary}`;
  }

  // Coalesce rapid edits via debounce window.
  if (def.debounceMs > 0 && !opts.flushDebounce) {
    const existing = cursor.pendingDebounce;
    const eligibleAt = existing ? existing.eligibleAt : now + def.debounceMs;
    if (now < eligibleAt) {
      // The same text as at the last check. Mail and calendar changes have no digest and are always noted.
      if (noteDigest !== undefined && existing?.afterDigest === noteDigest) return { status: "debounced", eligibleAt, modelCalls: 0 };
      commitTriggers(userId, (t) => {
        const c = t.cursors[triggerId];
        if (!c) return;
        c.pendingDebounce = {
          eventId: existing?.eventId ?? event.eventId,
          detectedAt: existing?.detectedAt ?? now,
          eligibleAt,
          summary,
          diffMarkdown: markdown,
          changedChars,
          afterDigest: noteDigest,
          afterContent: event.payload.afterContent,
          notePath: event.payload.notePath,
        };
      });
      return { status: "debounced", eligibleAt, modelCalls: 0 };
    }
  }

  return finalizeMatchedOccurrence(
    userId,
    triggerId,
    event.eventId,
    summary,
    markdown,
    event.payload.notePath ?? def.scope.notePath,
    noteDigest,
    event.payload.afterContent,
    now,
  );
}

/** Checks one watch as it is now. True when it fired. */
async function pollTrigger(userId: string, triggerId: string, now: number, readNote: typeof readNoteAsync): Promise<boolean> {
  const state = user(userId);
  const def = state.triggers?.definitions.find((d) => d.id === triggerId);
  const cursor = state.triggers?.cursors[triggerId];
  if (!def?.enabled || def.paused || !cursor) return false;

  if (!validateTriggerEnrollment(state, def.sourceKind, def.scope).ok) {
    setTriggerPaused(userId, triggerId, true, "scope-revoked", now);
    return false;
  }
  if (def.sourceKind !== "note-changed") {
    // Notes are read again before delivery instead, in case an edit was undone.
    const pending = cursor.pendingDebounce;
    if (!pending || now < pending.eligibleAt) return false;
    return finalizeMatchedOccurrence(
      userId,
      triggerId,
      pending.eventId,
      pending.summary,
      pending.diffMarkdown ?? pending.summary,
      pending.notePath ?? def.scope.notePath,
      pending.afterDigest,
      pending.afterContent,
      now,
    ).status === "matched";
  }
  const { notePath } = def.scope;
  if (!notePath) return false;

  const baseline = cursor.baselineDigest;
  let doc: Awaited<ReturnType<typeof readNote>>;
  try {
    doc = await readNote(userId, notePath);
  } catch {
    // Only the note itself can be missing. A failed save below says nothing about it.
    setTriggerPaused(userId, triggerId, true, "missing-or-moved-note", now);
    return false;
  }
  const live = user(userId).triggers;
  const active = live?.definitions.find((d) => d.id === triggerId);
  const current = live?.cursors[triggerId];
  if (!active?.enabled || active.paused || current?.baselineDigest !== baseline || !validateTriggerEnrollment(state, active.sourceKind, active.scope).ok) return false;
  const digest = digestNoteContent(doc.content);
  if (digest === baseline) {
    if (current?.pendingDebounce) commitTriggers(userId, (t) => { delete t.cursors[triggerId]?.pendingDebounce; });
    return false;
  }
  return evaluateTriggerEvent(userId, triggerId, {
    eventId: `note:${notePath}:${doc.updatedAt}:${digest}`,
    triggerId,
    sourceKind: "note-changed",
    detectedAt: now,
    origin: "user",
    payload: {
      notePath,
      beforeDigest: baseline,
      afterDigest: digest,
      beforeContent: current?.baselineContent ?? "",
      afterContent: doc.content,
    },
  }, { now }).status === "matched";
}

/** Polls watched built-in notes and flushes matured debounced trigger events. Never rejects. */
export async function pollTriggers(userId: string, now = Date.now(), readNote = readNoteAsync): Promise<number> {
  let fired = 0;
  for (const { id } of user(userId).triggers?.definitions ?? []) {
    try {
      if (await pollTrigger(userId, id, now, readNote)) fired++;
    } catch {
      // What it was about to do is not saved, so the next check starts from the same place.
      console.warn("[triggers] A check could not be saved");
    }
  }
  return fired;
}

// Only trusted connector metadata from completed reads reaches this adapter.
export function observeProviderChanges(
  userId: string,
  rows: readonly import("../../shared/types/triggers.ts").ProviderObservation[],
  now = Date.now(),
): void {
  const state = user(userId);
  for (const def of state.triggers?.definitions ?? []) {
    if (!def.enabled || def.paused || def.sourceKind === "note-changed") continue;
    const scope = def.scope;
    if (!validateTriggerEnrollment(state, def.sourceKind, scope).ok) {
      setTriggerPaused(userId, def.id, true, "scope-revoked", now);
      continue;
    }
    const matches = rows.filter(row => row.kind === def.sourceKind && row.app === scope.app &&
      row.connectedAt === scope.connectedAt && row.accountId === (scope.calendarAccountId ?? scope.mailAccountId) &&
      row.target === (scope.calendarEventId ?? scope.mailThreadId));
    for (const row of matches) {
      const cursor = state.triggers?.cursors[def.id];
      if (!cursor) continue;
      const base = { triggerId: def.id, detectedAt: now, origin: "external" as const };
      if (row.kind === "mail-thread-reply") {
        if (!(row.receivedAt > Math.max(def.createdAt, def.updatedAt) && row.receivedAt <= now) || !row.messageId) continue;
        const eventId = "reply:" + digestNoteContent(row.messageId);
        if (cursor.pendingDebounce?.eventId === eventId) continue;
        const res = evaluateTriggerEvent(userId, def.id, { ...base, sourceKind: row.kind, eventId,
          payload: { messageId: "watched message" } }, { now });
        // The first reply owns the pending summary. Suppress every additional reply in that batch.
        if (res.status === "debounced" && state.triggers?.cursors[def.id]?.pendingDebounce?.eventId !== eventId) {
          commitTriggers(userId, t => rememberEvent(t.cursors[def.id]!, eventId));
        }
        continue;
      }
      if (matches.length !== 1 || !row.start || row.start === cursor.previousStart ||
          !/^[0-9TZ:+. -]{8,40}$/.test(row.start)) continue;
      const from = cursor.previousStart;
      const sequence = (cursor.moveSequence ?? 0) + 1;
      if (from) {
        const result = evaluateTriggerEvent(userId, def.id, { ...base, sourceKind: row.kind,
          eventId: "move:" + sequence, payload: { movedFrom: from, movedTo: row.start } }, { now });
        if (result.status === "ignored" && result.reason !== "duplicate-event") continue;
      }
      commitTriggers(userId, t => {
        const c = t.cursors[def.id]!;
        c.previousStart = row.start;
        c.moveSequence = sequence;
      });
    }
  }
}
