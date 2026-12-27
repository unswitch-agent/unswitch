// Continuous learning types (Phase 1: L1-L4) for reviewed, versioned procedural workflows.
// Stored separately from built-in skills and user-authored SKILL.md files under the reserved `learned:` namespace.

export type LearnedProcedureStatus = "proposed" | "active" | "disabled" | "archived" | "rejected";
export type LearnedProcedureScope = "project" | "personal";
export type LearnedStepKind =
  | "collect"
  | "compare"
  | "compose-draft"
  | "check-sections"
  | "request-review"
  | "summarize"
  | "transform";

export const LEARNED_STEP_KINDS: readonly LearnedStepKind[] = [
  "collect",
  "compare",
  "compose-draft",
  "check-sections",
  "request-review",
  "summarize",
  "transform",
];

export const MAX_LEARNED_TITLE_CHARS = 80;
export const MAX_LEARNED_STEPS = 12;
export const MAX_LEARNED_VERSION_BYTES = 16 * 1024;
export const LEARNED_NAMESPACE_PREFIX = "learned:";
export const LEARNED_DISMISS_MS = 30 * 24 * 60 * 60 * 1000;

export interface LearnedInputParam {
  name: string;
  label: string;
  type: "string" | "date-range" | "list" | "source-ref";
  required: boolean;
  sampleValue: string;
}

export interface LearnedProcedureStep {
  id: string;
  kind: LearnedStepKind;
  title: string;
  instruction: string;
  capabilityIds: string[];
  inputRefs: string[];
  outputKey?: string;
  check?: string;
  stopCondition?: string;
}

export interface LearnedProcedureGrounding {
  sourceChatId?: string;
  sourceMessageId?: string;
  sourceNotePath?: string;
  sourceArtifactId?: string;
  correctionExcerpt?: string;
  verifiedOutputDigest?: string;
  verifiedOutputRevision?: number;
  verifiedReceiptIds?: string[];
  observedRunCount: number;
}

export interface LearnedProcedureVersion {
  id: string;
  namespace: "learned";
  version: number;
  parentVersion?: number;
  revision: number;
  scope: LearnedProcedureScope;
  projectId: string | null;
  language: string;
  createdAt: number;
  updatedAt: number;
  reviewedAt?: number;
  /** The job this was suggested for. It stays the same when the person renames the workflow. */
  intentKey?: string;
  title: string;
  whenToUse: string;
  exclusions: string[];
  inputs: LearnedInputParam[];
  example: string;
  steps: LearnedProcedureStep[];
  requiredCapabilities: string[];
  grounding: LearnedProcedureGrounding;
  status: LearnedProcedureStatus;
  locked: boolean;
  needsReview?: boolean;
  lastUsedAt?: number;
  successCount: number;
  correctionCount: number;
  consecutiveFailures: number;
  recentReasonCodes: string[];
}

export type LearnedProcedureDraft = Omit<
  LearnedProcedureVersion,
  | "version"
  | "revision"
  | "status"
  | "locked"
  | "successCount"
  | "correctionCount"
  | "consecutiveFailures"
  | "recentReasonCodes"
>;

export interface LearnedProcedureCandidate {
  id: string;
  scope: LearnedProcedureScope;
  projectId: string | null;
  intentKey: string;
  origin: "manual" | "auto-correction" | "auto-repeat";
  draft: LearnedProcedureDraft;
  createdAt: number;
  revision: number;
  sourceChatId?: string;
  sourceMessageId?: string;
  dismissedUntil?: number;
  neverSuggest?: boolean;
}

export interface LearnedDismissal {
  scopeKey: string;
  intentKey: string;
  procedureVersionKey: string;
  dismissedAt: number;
  expiresAt: number;
  neverSuggest?: boolean;
}

export interface LearnedObservation {
  id: string;
  scopeKey: string;
  intentKey: string;
  verifiedAt: number;
  sourceChatId?: string;
  sourceMessageId?: string;
  verifiedOutputDigest: string;
  sampleTitle: string;
  requiredSections?: string[];
}

export interface LearningSettings {
  autoSuggestEnabled: boolean;
  maintenanceSuggestionsEnabled: boolean;
}

export interface LearningState {
  procedures: LearnedProcedureVersion[];
  candidates: LearnedProcedureCandidate[];
  dismissals: LearnedDismissal[];
  observations: LearnedObservation[];
}

export interface LearnedValidationIssue {
  field: string;
  code: string;
  message: string;
}

export type LearnedValidationResult =
  | { ok: true; bytes: number }
  | { ok: false; issues: LearnedValidationIssue[] };

export interface LearnedProcedureDryRunStepResult {
  id: string;
  title: string;
  kind: LearnedStepKind;
  renderedInstruction: string;
  capabilitiesChecked: string[];
  missingCapabilities: string[];
  checksPassed: boolean;
  note: string;
}

export interface LearnedProcedureDryRunResult {
  ok: boolean;
  steps: LearnedProcedureDryRunStepResult[];
  warnings: string[];
  sideEffectsAttempted: 0;
}

export interface LearnedMaintenanceSuggestion {
  id: string;
  kind: "unused" | "failing" | "overlap";
  procedureId: string;
  relatedProcedureId?: string;
  version: number;
  reason: string;
  diffSummary?: string;
}

export interface ExportedLearnedProcedure {
  format: "unswitch-learned-procedure";
  schemaVersion: 1;
  exportedAt: number;
  procedure: {
    title: string;
    language: string;
    whenToUse: string;
    exclusions: string[];
    inputs: LearnedInputParam[];
    example: string;
    steps: LearnedProcedureStep[];
    requiredCapabilities: string[];
  };
}

export interface LearnedProcedureUsageReceipt {
  id: string;
  version: number;
  title: string;
  why: string;
  revision: number;
  stopped?: boolean;
}

export interface LearningSnapshot {
  procedures: LearnedProcedureVersion[];
  candidates: LearnedProcedureCandidate[];
  settings: LearningSettings;
  maintenance?: LearnedMaintenanceSuggestion[];
}
