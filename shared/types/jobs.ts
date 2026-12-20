// Durable delegation & job execution types (Phase 2: D1-D5, Phase 4: R2/R3).
// Shared across schedules, Today goals, change triggers, Slack channel runs, and specialists.

import type { ModelRef } from "./models.ts";

export type JobState =
  | "queued"
  | "running"
  | "waiting-input"
  | "waiting-approval"
  | "backoff"
  | "paused"
  | "verifying"
  | "uncertain"
  | "completed"
  | "cancelled"
  | "expired"
  | "blocked"
  | "failed";

export type OperationClass =
  | "local-pure"
  | "read"
  | "reversible-write"
  | "provider-dedup"
  | "non-repeatable"
  | "unknown";

export type JobEffectState =
  | "pending"
  | "accepted"
  | "verified"
  | "failed"
  | "uncertain"
  | "cancelled";

export type JobVerificationClaim =
  | "saved-and-checked"
  | "verified-local"
  | "verified-readback"
  | "submitted-not-delivery"
  | "partial-batch"
  | "unverified"
  | "none";

export type JobOrigin = "chat" | "schedule" | "today-goal" | "trigger" | "slack" | "manual";

export interface JobBudgetLimits {
  /** Maximum spend in integer microdollars (1 USD = 1_000_000 micros). */
  maxCostMicros?: number;
  /** Soft warning threshold in integer microdollars. */
  warningCostMicros?: number;
  maxRequests?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxEffects?: number;
  maxActiveMs?: number;
  maxWallMs?: number;
  /** When true, tools cannot override caps and unknown-price billable calls are blocked. */
  hardCap: boolean;
}

export interface JobBudgetUsage {
  measuredCostMicros: number;
  estimatedCostMicros: number;
  unknownCostCalls: number;
  reservedCostMicros: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  effects: number;
  activeMs: number;
  waitingMs: number;
}

export interface JobRouteRecord {
  selected: ModelRef;
  explicit: boolean;
  preference: "private" | "balanced" | "best-quality";
  taskFamily: string;
  reasonCode: string;
  reasonLabel: string;
  approvedDestination: string;
  dataCategories: string[];
  localOnly: boolean;
  candidatesConsidered: number;
  pinned?: boolean;
}

export interface JobTriggerBinding {
  kind: "manual" | "schedule" | "event";
  scheduleId?: string;
  triggerId?: string;
  timezone?: string;
}

export interface JobDefinition {
  jobId: string;
  ownerId: string;
  origin: JobOrigin;
  sourceRefId?: string;
  projectId: string | null;
  title: string;
  goal: string;
  trigger: JobTriggerBinding;
  scopeRevision: number;
  planRevision: number;
  budget: JobBudgetLimits;
  expiresAt?: number;
  enabled: boolean;
  quarantined?: boolean;
  learnedProcedure?: { id: string; version: number };
  createdAt: number;
  updatedAt: number;
}

export interface JobOccurrence {
  runId: string;
  jobId: string;
  occurrenceKey: string;
  sourceChatId?: string;
  state: JobState;
  revision: number;
  leaseGeneration: number;
  cancellationRevision: number;
  attempt: number;
  nextEligibleAt?: number;
  deadlineAt?: number;
  activeMs: number;
  waitingMs: number;
  waitingSince?: number;
  activeSince?: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  summary?: string;
  errorCode?: string;
  errorDetail?: string;
  quarantined?: boolean;
  budgetUsed: JobBudgetUsage;
  routeUsed?: JobRouteRecord;
}

export interface JobStep {
  stepId: string;
  runId: string;
  deps: string[];
  kind: string;
  label: string;
  inputRefs: { ref: string; revision: number }[];
  outputRefs: string[];
  evidence: string[];
  status: "pending" | "running" | "waiting" | "done" | "failed" | "skipped" | "cancelled";
  safeRetry: boolean;
  attempt: number;
  maxAttempts: number;
  startedAt?: number;
  completedAt?: number;
}

export interface JobValidatedArtifact {
  id: string;
  label: string;
  digest: string;
  verifiedAt: number;
  verificationClaim?: JobVerificationClaim;
  notePath?: string;
  preview?: string;
}

export interface JobUnresolvedQuestion {
  questionId: string;
  prompt: string;
  askedAt: number;
  requiredRevision: number;
  answer?: string;
  answeredAt?: number;
}

export interface JobCheckpoint {
  schemaVersion: 1;
  runId: string;
  revision: number;
  savedAt: number;
  plan: { stepId: string; title: string; kind: string }[];
  completedStepIds: string[];
  unresolvedQuestion?: JobUnresolvedQuestion;
  validatedArtifacts: JobValidatedArtifact[];
  nextEligibleSteps: string[];
}

export interface JobReview {
  reviewId: string;
  runId: string;
  stepId: string;
  kind: "send" | "write" | "delete" | "approval" | "scope-change";
  title: string;
  summary: string;
  proposedOperation: {
    operationClass: OperationClass;
    app?: string;
    accountId?: string;
    destination: string;
    payloadPreview: string;
    contentDigest: string;
  };
  policyRevision: number;
  contentRevision: number;
  requiredDecisionClass: "one-time" | "edited-reapproval";
  expiresAt: number;
  state: "pending" | "approved" | "declined" | "superseded" | "expired" | "cancelled";
  displayedAt?: number;
  decidedAt?: number;
  decidedByVia?: "click" | "voice";
  decidedRequestId?: string;
  editedContent?: string;
}

export interface JobEffectProviderEvidence {
  providerId?: string;
  externalId?: string;
  revision?: string;
  statusCode?: number;
  dedupKey?: string;
  dedupValidUntil?: number;
  succeededItems?: string[];
  failedItems?: { itemKey: string; error: string }[];
  uncertainItems?: string[];
}

export interface JobEffect {
  effectId: string;
  runId: string;
  stepId: string;
  itemKey?: string;
  operationClass: OperationClass;
  targetRef: string;
  accountId?: string;
  payloadFingerprint: string;
  state: JobEffectState;
  attemptCount: number;
  createdAt: number;
  updatedAt: number;
  dispatchedAt?: number;
  settledAt?: number;
  providerEvidence?: JobEffectProviderEvidence;
  verificationMethod?: string;
  verificationClaim: JobVerificationClaim;
  errorDetail?: string;
}

export interface JobEvent {
  seq: number;
  runId: string;
  runRevision: number;
  transition: string;
  actorClass: "user" | "worker" | "scheduler" | "system" | "trigger";
  reasonCode: string;
  detail?: string;
  at: number;
}

export interface JobsHandledRequest {
  status: number;
  body: unknown;
  at: number;
}

export interface JobsState {
  definitions: JobDefinition[];
  occurrences: JobOccurrence[];
  steps: Record<string, JobStep[]>;
  checkpoints: Record<string, JobCheckpoint>;
  reviews: JobReview[];
  effects: JobEffect[];
  events: JobEvent[];
  handledRequests: Record<string, JobsHandledRequest>;
  nextEventSeq: number;
}

export interface JobInboxSummary {
  needsYou: number;
  working: number;
  waiting: number;
  ready: number;
  completed: number;
  uncertain: number;
  pendingReviews: number;
  revision: number;
  notificationId?: string;
}

export interface JobDetail {
  definition: JobDefinition;
  occurrence: JobOccurrence;
  steps: JobStep[];
  checkpoint?: JobCheckpoint;
  reviews: JobReview[];
  effects: JobEffect[];
  events: JobEvent[];
}

export interface JobsView {
  definitions: JobDefinition[];
  occurrences: JobOccurrence[];
  reviews: JobReview[];
  effects: JobEffect[];
  summary: JobInboxSummary;
}

export function emptyJobBudgetUsage(): JobBudgetUsage {
  return {
    measuredCostMicros: 0,
    estimatedCostMicros: 0,
    unknownCostCalls: 0,
    reservedCostMicros: 0,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    effects: 0,
    activeMs: 0,
    waitingMs: 0,
  };
}

export function emptyJobsState(): JobsState {
  return {
    definitions: [],
    occurrences: [],
    steps: {},
    checkpoints: {},
    reviews: [],
    effects: [],
    events: [],
    handledRequests: {},
    nextEventSeq: 1,
  };
}
