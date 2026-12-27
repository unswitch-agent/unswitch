// Canonical permission owner for UserState.triggers (Phase 3: A3).
// Validates live enrollment/permissions BEFORE creating or enabling any watch,
// enforces future-events-only default, and cancels pending work on deletion/revocation.

import { accountReadRevision } from "../connectors/read-policy.ts";
import { calendarWatchApps, hostedWatch, mailWatchApps } from "../../shared/trigger-sources.ts";
import { validNotePath } from "../../shared/today-source.ts";
import {
  emptyTriggersState,
  type TriggerCursor,
  type TriggerDefinition,
  type TriggerEvent,
  type TriggerScope,
  type TriggerSourceKind,
  type TriggersState,
  type TriggerSummary,
} from "../../shared/types/triggers.ts";
import { newId, user, type UserState } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { stopOccurrencesForDefinition, syncJobDefinitions } from "../jobs/store.ts";
import { computeLocalNoteDiff, digestNoteContent } from "./note-diff.ts";

export const DEFAULT_DEBOUNCE_MS = 60_000;
export const DEFAULT_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_MAX_JOBS_PER_DAY = 10;
const MAX_MATCHES = 500;

export function ensureTriggersState(state: UserState): TriggersState {
  if (!state.triggers) state.triggers = emptyTriggersState();
  return state.triggers;
}

/**
 * Saves one change to the watches. `mutate` gets copies, which replace the records only once they are on disk.
 * A record found before the change still belongs to the saved state: look it up again in `triggers` before editing it.
 */
export function commitTriggers(
  userId: string,
  mutate: (triggers: TriggersState, state: UserState) => void,
  invalidate = false,
): void {
  const state = user(userId);
  const prev = ensureTriggersState(state);
  const next: TriggersState = {
    definitions: prev.definitions.map((def) => ({ ...def })),
    cursors: Object.fromEntries(Object.entries(prev.cursors).map(([id, cursor]) => [id, { ...cursor, dailyCount: { ...cursor.dailyCount } }])),
    matches: [...prev.matches],
  };
  mutate(next, state);
  commitPermission(state, { triggers: next });
  if (invalidate) invalidatePendingSends(state);
}

export function triggerJobId(triggerId: string): string {
  return `job_trig_${triggerId}`;
}

export function localDayKey(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function watchEnrollment(state: UserState, scope: TriggerScope) {
  const conn = state.connections.find(c => c.app === scope.app && c.state === "ready");
  const id = scope.calendarAccountId ?? scope.mailAccountId;
  const accounts = conn?.accounts?.filter(a => a.id === id && a.status === "active" && a.connectedAt === scope.connectedAt);
  const account = accounts?.length === 1 ? accounts[0] : undefined;
  if (!conn || !account || (hostedWatch(conn.app) && !account.composioId)) return;
  return digestNoteContent(JSON.stringify([conn.app, account.id, account.composioId, account.connectedAt,
    accountReadRevision(conn, account.id)]));
}

export function validateTriggerEnrollment(
  state: UserState,
  sourceKind: TriggerSourceKind,
  scope: TriggerScope,
): { ok: true } | { ok: false; error: string } {
  if (sourceKind === "note-changed") {
    const provider = state.settings.notes?.provider ?? "builtin";
    if (provider !== "builtin") {
      return { ok: false, error: "Note change trigger pilot currently supports the built-in Markdown Notes workspace." };
    }
    if (!scope.notePath || !validNotePath(scope.notePath)) {
      return { ok: false, error: "Select one valid Markdown note path (e.g. Project/Status.md)." };
    }
    return { ok: true };
  }
  const calendar = sourceKind === "calendar-event-moved";
  const target = calendar ? scope.calendarEventId : scope.mailThreadId;
  const id = calendar ? scope.calendarAccountId : scope.mailAccountId;
  const apps = calendar ? calendarWatchApps : mailWatchApps;
  const digest = watchEnrollment(state, scope);
  if (typeof target !== "string" || !target.trim() || target.length > 512 || /[\r\n]/.test(target) ||
      (scope.app === "mac-calendar" && !/^[0-9a-f]{64}$/.test(target)) ||
      typeof id !== "string" || !id || !scope.app || !apps.includes(scope.app) || !Number.isFinite(scope.connectedAt) ||
      !digest || (scope.enrollmentDigest !== undefined && scope.enrollmentDigest !== digest)) {
    return { ok: false, error: "Select a valid target and an active account." };
  }
  return { ok: true };
}

export interface CreateTriggerInput {
  name: string;
  sourceKind: TriggerSourceKind;
  projectId?: string | null;
  scope: TriggerScope;
  minChangedChars?: number;
  titleContains?: string;
  catchUpHistorical?: boolean;
  debounceMs?: number;
  cooldownMs?: number;
  maxJobsPerDay?: number;
  learnedProcedure?: { id: string; version: number };
  baselineContent?: string;
  baselineUpdatedAt?: number;
  now?: number;
}

/** A watch as the person asked for it, within the limits every watch has. */
export function newWatch(id: string, input: CreateTriggerInput, now: number): TriggerDefinition {
  return {
    id,
    name: input.name.trim().slice(0, 100),
    sourceKind: input.sourceKind,
    enabled: true,
    paused: false,
    projectId: input.projectId ?? null,
    scope: input.scope,
    predicate: {
      ignoreSelfOrigin: true,
      ...(typeof input.minChangedChars === "number" && input.minChangedChars >= 0
        ? { minChangedChars: Math.floor(input.minChangedChars) }
        : {}),
      ...(input.titleContains?.trim() ? { titleContains: input.titleContains.trim().slice(0, 120) } : {}),
    },
    action: {
      kind: "private-summary-draft",
      ...(input.learnedProcedure ? { learnedProcedure: input.learnedProcedure } : {}),
    },
    // Future events only by default.
    catchUpHistorical: input.catchUpHistorical === true,
    debounceMs: Math.max(0, Math.min(3_600_000, Math.round(input.debounceMs ?? DEFAULT_DEBOUNCE_MS))),
    cooldownMs: Math.max(0, Math.min(86_400_000, Math.round(input.cooldownMs ?? DEFAULT_COOLDOWN_MS))),
    maxJobsPerDay: Math.max(1, Math.min(50, Math.floor(input.maxJobsPerDay ?? DEFAULT_MAX_JOBS_PER_DAY))),
    createdAt: now,
    updatedAt: now,
    permissionRevision: 1,
  };
}

export function createTrigger(
  userId: string,
  input: CreateTriggerInput,
): { ok: true; trigger: TriggerDefinition; cursor: TriggerCursor } | { ok: false; status: 400 | 403; error: string } {
  const state = user(userId);
  const check = validateTriggerEnrollment(state, input.sourceKind, input.scope);
  if (!check.ok) return { ok: false, status: 403, error: check.error };
  if (!input.name.trim()) return { ok: false, status: 400, error: "Provide a trigger name." };

  const now = input.now ?? Date.now();
  const id = newId("trig");
  const trigger = newWatch(id, {
    ...input,
    scope: input.sourceKind === "note-changed" ? input.scope : { ...input.scope, enrollmentDigest: watchEnrollment(state, input.scope) },
  }, now);

  const baselineDigest =
    input.baselineContent !== undefined ? digestNoteContent(input.baselineContent) : undefined;
  const cursor: TriggerCursor = {
    triggerId: id,
    cursorToken: `cur_${now}`,
    ...(baselineDigest !== undefined ? { baselineDigest } : {}),
    ...(input.baselineContent !== undefined ? { baselineContent: input.baselineContent } : {}),
    ...(input.scope.notePath ? { baselinePath: input.scope.notePath } : {}),
    ...(input.baselineUpdatedAt !== undefined ? { baselineUpdatedAt: input.baselineUpdatedAt } : {}),
    lastCheckedAt: now,
    seenEventIds: [],
    dailyCount: { dayKey: localDayKey(now), count: 0 },
    consecutiveSelfLoops: 0,
  };

  commitTriggers(userId, (triggers) => {
    triggers.definitions.push(trigger);
    triggers.cursors[id] = cursor;
  });

  return { ok: true, trigger, cursor };
}

export function setTriggerPaused(
  userId: string,
  triggerId: string,
  paused: boolean,
  reason?: string,
  now = Date.now(),
  /** The note as it is now, for a watch that has nothing to compare with yet. */
  baseline?: { content: string; updatedAt?: number },
): TriggerDefinition | null {
  let updated: TriggerDefinition | null = null;
  commitTriggers(
    userId,
    (triggers) => {
      const def = triggers.definitions.find((t) => t.id === triggerId);
      if (!def) return;
      if (!paused && !validateTriggerEnrollment(user(userId),def.sourceKind,def.scope).ok) return;
      if (def.sourceKind !== "note-changed" && def.paused !== paused) {
        const cursor = triggers.cursors[triggerId];
        if (cursor) {
          delete cursor.pendingDebounce;
          delete cursor.previousStart;
        }
      }
      def.paused = paused;
      def.updatedAt = now;
      if (paused && reason) def.pausedReason = reason;
      if (!paused) {
        delete def.pausedReason;
        // Only a restore turns a watch off as well, and Resume is the one way to turn it back on.
        def.enabled = true;
        const cur = triggers.cursors[triggerId];
        if (cur) {
          cur.consecutiveSelfLoops = 0;
          if (baseline && cur.baselineContent === undefined) {
            cur.baselineContent = baseline.content;
            cur.baselineDigest = digestNoteContent(baseline.content);
            cur.baselineUpdatedAt = baseline.updatedAt;
          }
        }
      }
      updated = def;
    },
    paused,
  );
  return updated;
}

export function deleteTrigger(
  userId: string,
  triggerId: string,
  opts: { stopActiveOccurrence?: boolean } = {},
): boolean {
  let found = false;
  commitTriggers(
    userId,
    (triggers) => {
      const idx = triggers.definitions.findIndex((t) => t.id === triggerId);
      if (idx < 0) return;
      found = true;
      triggers.definitions.splice(idx, 1);
      delete triggers.cursors[triggerId];
    },
    true,
  );
  if (found && opts.stopActiveOccurrence) {
    stopOccurrencesForDefinition(userId, triggerJobId(triggerId));
  }
  if (found) syncJobDefinitions(userId);
  return found;
}

export function trimTriggerMatches(triggers: TriggersState): void {
  if (triggers.matches.length > MAX_MATCHES) {
    // Newest first.
    triggers.matches.length = MAX_MATCHES;
  }
}

export function previewAndDryRunTrigger(
  def: Pick<TriggerDefinition, "sourceKind" | "predicate" | "scope">,
  sampleEvent: Pick<TriggerEvent, "origin" | "payload">,
): { wouldMatch: boolean; reason: string; diff?: ReturnType<typeof computeLocalNoteDiff>; modelCalls: 0 } {
  if (sampleEvent.origin === "assistant" && def.predicate.ignoreSelfOrigin) {
    return { wouldMatch: false, reason: "Ignored self-generated assistant edit.", modelCalls: 0 };
  }
  if (def.sourceKind === "note-changed") {
    const before = sampleEvent.payload.beforeContent ?? "";
    const after = sampleEvent.payload.afterContent ?? "";
    if (before === after && !sampleEvent.payload.changedChars) {
      return { wouldMatch: false, reason: "Note content did not change.", modelCalls: 0 };
    }
    const diff = computeLocalNoteDiff(before, after);
    const minChars = def.predicate.minChangedChars ?? 1;
    if (diff.changedChars < minChars) {
      return {
        wouldMatch: false,
        reason: `Change (${diff.changedChars} chars) is below threshold (${minChars}).`,
        diff,
        modelCalls: 0,
      };
    }
    return { wouldMatch: true, reason: diff.summary, diff, modelCalls: 0 };
  }
  if (def.predicate.titleContains) {
    const hay = `${sampleEvent.payload.title ?? ""} ${sampleEvent.payload.subject ?? ""}`.toLowerCase();
    if (!hay.includes(def.predicate.titleContains.toLowerCase())) {
      return { wouldMatch: false, reason: `Did not contain "${def.predicate.titleContains}".`, modelCalls: 0 };
    }
  }
  return { wouldMatch: true, reason: "Typed predicate matched.", modelCalls: 0 };
}

export function listTriggerSummaries(userId: string, now = Date.now()): TriggerSummary[] {
  const state = user(userId);
  const triggers = state.triggers;
  if (!triggers) return [];
  const dayKey = localDayKey(now);
  return triggers.definitions.map((t) => {
    const cursor = triggers.cursors[t.id];
    const targetLabel =
      t.sourceKind === "note-changed"
        ? t.scope.notePath ?? "Note"
        : t.sourceKind === "calendar-event-moved"
          ? t.scope.calendarEventId ?? "Calendar event"
          : t.scope.mailThreadId ?? "Mail thread";
    return {
      id: t.id,
      name: t.name,
      sourceKind: t.sourceKind,
      enabled: t.enabled,
      paused: t.paused,
      ...(t.pausedReason ? { pausedReason: t.pausedReason } : {}),
      targetLabel,
      ...(t.lastFiredAt !== undefined ? { lastFiredAt: t.lastFiredAt } : {}),
      matchCount: triggers.matches.filter((m) => m.triggerId === t.id).length,
      dailyCount: cursor?.dailyCount.dayKey === dayKey ? cursor.dailyCount.count : 0,
      maxJobsPerDay: t.maxJobsPerDay,
    };
  });
}
