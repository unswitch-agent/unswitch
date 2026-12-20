// Proactive change trigger types (Phase 3: A3).
// Typed built-in trigger sources only — no arbitrary code, shell hooks, or public listeners.

export type TriggerSourceKind = "note-changed" | "calendar-event-moved" | "mail-thread-reply";

export type ProviderObservation = {
  app: string;
  accountId: string;
  connectedAt: number;
  target: string;
} & (
  | { kind: "calendar-event-moved"; start: string }
  | { kind: "mail-thread-reply"; receivedAt: number; messageId: string }
);

export interface TriggerScope {
  enrollmentDigest?: string;
  app?: string;
  connectedAt?: number;
  notePath?: string;
  calendarAccountId?: string;
  calendarEventId?: string;
  mailAccountId?: string;
  mailThreadId?: string;
}

export interface TriggerPredicate {
  minChangedChars?: number;
  ignoreSelfOrigin: true;
  titleContains?: string;
}

export interface TriggerAction {
  kind: "private-summary-draft";
  titleTemplate?: string;
  learnedProcedure?: { id: string; version: number };
}

export interface TriggerDefinition {
  id: string;
  name: string;
  sourceKind: TriggerSourceKind;
  enabled: boolean;
  paused: boolean;
  projectId: string | null;
  scope: TriggerScope;
  predicate: TriggerPredicate;
  action: TriggerAction;
  catchUpHistorical: boolean;
  debounceMs: number;
  cooldownMs: number;
  maxJobsPerDay: number;
  createdAt: number;
  updatedAt: number;
  permissionRevision: number;
  lastFiredAt?: number;
  pausedReason?: string;
}

export interface TriggerPendingDebounce {
  eventId: string;
  detectedAt: number;
  eligibleAt: number;
  summary: string;
  diffMarkdown?: string;
  changedChars?: number;
  afterDigest?: string;
  afterContent?: string;
  notePath?: string;
}

export interface TriggerCursor {
  triggerId: string;
  cursorToken: string;
  previousStart?: string;
  moveSequence?: number;
  baselineDigest?: string;
  baselineContent?: string;
  baselinePath?: string;
  baselineUpdatedAt?: number;
  lastCheckedAt: number;
  seenEventIds: string[];
  pendingDebounce?: TriggerPendingDebounce;
  dailyCount: { dayKey: string; count: number };
  consecutiveSelfLoops: number;
}

export interface TriggerEventPayload {
  notePath?: string;
  beforeDigest?: string;
  afterDigest?: string;
  beforeContent?: string;
  afterContent?: string;
  diffSummary?: string;
  changedChars?: number;
  movedFrom?: string;
  movedTo?: string;
  messageId?: string;
  subject?: string;
  title?: string;
}

export interface TriggerEvent {
  eventId: string;
  triggerId: string;
  sourceKind: TriggerSourceKind;
  detectedAt: number;
  origin: "user" | "assistant" | "external";
  payload: TriggerEventPayload;
}

export interface TriggerMatch {
  matchId: string;
  triggerId: string;
  eventId: string;
  occurrenceId: string;
  matchedAt: number;
  summary: string;
}

export interface TriggersState {
  definitions: TriggerDefinition[];
  cursors: Record<string, TriggerCursor>;
  matches: TriggerMatch[];
}

export interface TriggerSummary {
  id: string;
  name: string;
  sourceKind: TriggerSourceKind;
  enabled: boolean;
  paused: boolean;
  pausedReason?: string;
  targetLabel: string;
  lastFiredAt?: number;
  matchCount: number;
  dailyCount: number;
  maxJobsPerDay: number;
}

export function emptyTriggersState(): TriggersState {
  return {
    definitions: [],
    cursors: {},
    matches: [],
  };
}
