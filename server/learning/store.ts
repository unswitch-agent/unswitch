// Canonical permission owner for UserState.learning and Settings.learning (Phase 1: L1-L4).
// All mutations commit via `commitPermission()` and call `invalidatePendingSends()` on deactivation/deletion.

import {
  LEARNED_DISMISS_MS,
  type LearnedProcedureCandidate,
  type LearnedProcedureDraft,
  type LearnedProcedureScope,
  type LearnedProcedureVersion,
  type LearnedValidationIssue,
  type LearningSettings,
  type LearningSnapshot,
  type LearningState,
} from "../../shared/types/learning.ts";
import { createHash } from "node:crypto";
import { weeklyDraft, weeklySections, weeklyUpdate } from "../../shared/weekly-draft.ts";
import type { ChatMessage } from "../../shared/types/chat.ts";
import { validateDraftSections } from "../engine/validators.ts";
import { emit, newId, user, type UserState } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import {
  buildCandidateFromInput,
  checkLearningEligibility,
  isSuppressedByDismissal,
  learningScopeKey,
  normalizeIntentKey,
  type LearningEligibilityContext,
  type ManualCandidateInput,
} from "./extract.ts";
import { computeMaintenanceSuggestions, parseImportedLearnedProcedure } from "./maintenance.ts";
import {
  clearAllLearnedNamespacesForProject,
  clearAllLearnedNamespacesForUser,
  latestLearnedVersions,
  syncLearnedNamespace,
} from "./retrieve.ts";
import { validateLearnedProcedure } from "./validate.ts";

const MAX_OBSERVATIONS = 100;
const MAX_CANDIDATES = 40;
const MAX_REASON_CODES = 10;

function ensureLearning(state: UserState): LearningState {
  if (!state.learning) {
    state.learning = {
      procedures: [],
      candidates: [],
      dismissals: [],
      observations: [],
    };
  }
  return state.learning;
}

/**
 * Saves one change to the workflows. `mutate` gets copies, which replace the records only once they are on disk.
 * A record found before the change still belongs to the saved state: look it up again in `learning` before editing it.
 */
function commitLearning(state: UserState, mutate: (learning: LearningState) => void, invalidate = false): void {
  const prev = ensureLearning(state);
  const next: LearningState = {
    procedures: structuredClone(prev.procedures),
    candidates: [...prev.candidates],
    dismissals: [...prev.dismissals],
    observations: [...prev.observations],
  };
  mutate(next);
  commitPermission(state, { learning: next });
  if (invalidate) invalidatePendingSends(state);
}

export function getLearningSettings(state: UserState): LearningSettings {
  return {
    autoSuggestEnabled: state.settings.learning?.autoSuggestEnabled ?? false,
    maintenanceSuggestionsEnabled: state.settings.learning?.maintenanceSuggestionsEnabled ?? false,
  };
}

export function getLearningSnapshot(userId: string): LearningSnapshot {
  const state = user(userId);
  const learning = state.learning;
  const settings = getLearningSettings(state);
  const procedures = learning?.procedures ?? [];
  const candidates = learning?.candidates ?? [];
  return {
    procedures,
    candidates,
    settings,
    ...(settings.maintenanceSuggestionsEnabled
      ? { maintenance: computeMaintenanceSuggestions(procedures) }
      : {}),
  };
}

export function publishLearning(userId: string): void {
  const state = user(userId);
  emit(userId, {
    type: "learning",
    learning: {
      procedures: state.learning?.procedures ?? [],
      candidates: state.learning?.candidates ?? [],
    },
  });
}

export function setLearningSettings(userId: string, patch: Partial<LearningSettings>): LearningSettings {
  const state = user(userId);
  const next: LearningSettings = {
    autoSuggestEnabled: patch.autoSuggestEnabled ?? getLearningSettings(state).autoSuggestEnabled,
    maintenanceSuggestionsEnabled:
      patch.maintenanceSuggestionsEnabled ?? getLearningSettings(state).maintenanceSuggestionsEnabled,
  };
  commitPermission(state.settings, { learning: next });
  emit(userId, { type: "settings", settings: state.settings });
  return next;
}

export type ProposeResult =
  | { ok: true; candidate: LearnedProcedureCandidate }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; code?: string; issues?: LearnedValidationIssue[] };

export function checkedDraftDigest(state: UserState, chatId: string, messageId?: string) {
  const msg = state.messages[chatId]?.find(m => m.id === messageId && m.chatId === chatId);
  const text = weeklyDraft(msg);
  if (!text || !validateDraftSections(text, weeklySections).ok) return;
  return createHash("sha256").update(JSON.stringify([chatId, messageId, text])).digest("hex");
}

/** How a reply that followed a workflow turned out. A step that failed or was declined says nothing about the workflow. */
export function weeklyOutcome(message: ChatMessage): { verified: boolean; reasonCode?: string } | undefined {
  if (message.parts?.some(p => p.type === "activity" && p.status !== "done")) return;
  const text = weeklyUpdate(message);
  return text && validateDraftSections(text, weeklySections).ok ? { verified: true } : { verified: false, reasonCode: "missing-section" };
}

/** Where a workflow applies, as its search index names it. */
const scopeOf = (proc: LearnedProcedureVersion) => (proc.scope === "personal" ? "personal" : proc.projectId ?? "personal");

/** Whether a saved workflow already does this job here. One that is turned off counts, because it can be turned back on. */
function doesJob(proc: LearnedProcedureVersion, intentKey: string, projectId: string | null): boolean {
  if ((proc.intentKey ?? normalizeIntentKey(proc.title)) !== intentKey) return false;
  if (proc.scope === "project" && proc.projectId !== projectId) return false;
  // Without its source chat it can't be turned back on, so a new suggestion may take its place.
  return proc.status === "active" || !proc.grounding.verifiedOutputDigest || Boolean(proc.grounding.sourceChatId);
}

export function proposeManualProcedure(
  userId: string,
  chatId: string,
  messageId: string | undefined,
  input: ManualCandidateInput,
  ctx: LearningEligibilityContext = {},
  now = Date.now(),
): ProposeResult {
  const state = user(userId);
  const chat = state.chats.find((c) => c.id === chatId);
  const elig = checkLearningEligibility(state, chat, ctx);
  if (!elig.eligible) {
    return { ok: false, status: 403, error: elig.message, code: elig.reasonCode };
  }
  const digest = checkedDraftDigest(state,chatId,messageId);
  if (!digest || chat?.running) return { ok:false,status:409,error:"Choose a completed weekly draft with all three sections." };
  const candidate = buildCandidateFromInput(state, chat!, messageId, {
    title: input.title, whenToUse:input.whenToUse, requiredSections:weeklySections, verifiedOutputDigest:digest,
  }, "manual", now);
  const validation = validateLearnedProcedure(candidate.draft);
  if (!validation.ok) {
    return {
      ok: false,
      status: 400,
      error: "Workflow did not pass safety validation.",
      code: "validation-failed",
      issues: validation.issues,
    };
  }
  commitLearning(state, (learning) => {
    learning.candidates.unshift(candidate);
    if (learning.candidates.length > MAX_CANDIDATES) {
      learning.candidates.length = MAX_CANDIDATES;
    }
  });
  publishLearning(userId);
  return { ok: true, candidate };
}

/**
 * Records a verified attended job observation for optional opt-in auto-suggestion (L1).
 * Off by default. Max 1 suggestion per job, requires 2 verified repeats OR 1 explicit correction.
 */
export function recordAutoObservation(
  userId: string,
  chatId: string,
  messageId: string | undefined,
  obs: {
    title: string;
    verifiedOutputDigest: string;
    explicitCorrection?: boolean;
    correctionExcerpt?: string;
    requiredSections?: string[];
    capabilities?: string[];
    sourceNotePath?: string;
    sourceArtifactId?: string;
    verifiedReceiptIds?: string[];
  },
  ctx: LearningEligibilityContext = {},
  now = Date.now(),
): LearnedProcedureCandidate | null {
  const state = user(userId);
  if (!getLearningSettings(state).autoSuggestEnabled) return null;
  const chat = state.chats.find((c) => c.id === chatId);
  if (!checkLearningEligibility(state, chat, ctx).eligible || !chat) return null;

  const learning = ensureLearning(state);
  const scope: LearnedProcedureScope = chat.projectId ? "project" : "personal";
  const scopeKey = learningScopeKey(scope, chat.projectId);
  const intentKey = normalizeIntentKey(obs.title);
  const procVersionKey = `${scopeKey}:${intentKey}:v1`;

  // Enforce max 1 suggestion per job/message.
  if (messageId && learning.candidates.some((c) => c.sourceChatId === chatId && c.sourceMessageId === messageId)) {
    return null;
  }
  if (isSuppressedByDismissal(learning, scopeKey, intentKey, procVersionKey, now)) {
    return null;
  }

  if (latestLearnedVersions(learning.procedures).some((p) => doesJob(p, intentKey, chat.projectId))) return null;

  // Trying the same request again is still one run, so only its latest reply counts.
  const list = state.messages[chatId] ?? [];
  const attempts = new Set(list.slice(list.findLastIndex((m) => m.role === "user") + 1).map((m) => m.id));

  let created: LearnedProcedureCandidate | null = null;
  commitLearning(state, (learning) => {
    learning.observations = learning.observations.filter(
      (o) => o.sourceChatId !== chatId || !o.sourceMessageId || !attempts.has(o.sourceMessageId),
    );
    learning.observations.push({
      id: newId("lpo"),
      scopeKey,
      intentKey,
      verifiedAt: now,
      sourceChatId: chatId,
      sourceMessageId: messageId,
      verifiedOutputDigest: obs.verifiedOutputDigest,
      sampleTitle: obs.title,
      requiredSections: obs.requiredSections,
    });
    if (learning.observations.length > MAX_OBSERVATIONS) {
      learning.observations.splice(0, learning.observations.length - MAX_OBSERVATIONS);
    }

    const distinctRuns = new Set(
      learning.observations
        .filter((o) => o.scopeKey === scopeKey && o.intentKey === intentKey)
        .map((o) => o.verifiedOutputDigest),
    );
    const shouldSuggest = Boolean(obs.explicitCorrection) || distinctRuns.size >= 2;
    if (!shouldSuggest) return;

    const alreadyProposed = learning.candidates.some(
      (c) => learningScopeKey(c.scope, c.projectId) === scopeKey && c.intentKey === intentKey,
    );
    if (alreadyProposed) return;

    const candidate = buildCandidateFromInput(
      state,
      chat,
      messageId,
      {
        title: obs.title,
        correctionExcerpt: obs.correctionExcerpt,
        requiredSections: obs.requiredSections,
        capabilities: obs.capabilities,
        sourceNotePath: obs.sourceNotePath,
        sourceArtifactId: obs.sourceArtifactId,
        verifiedReceiptIds: obs.verifiedReceiptIds,
        verifiedOutputDigest: obs.verifiedOutputDigest,
        scope,
      },
      obs.explicitCorrection ? "auto-correction" : "auto-repeat",
      now,
    );
    if (!validateLearnedProcedure(candidate.draft).ok) return;
    learning.candidates.unshift(candidate);
    if (learning.candidates.length > MAX_CANDIDATES) learning.candidates.length = MAX_CANDIDATES;
    created = candidate;
  });

  if (created) publishLearning(userId);
  return created;
}

export function dismissCandidate(
  userId: string,
  candidateId: string,
  opts: { neverSuggest?: boolean; now?: number } = {},
): boolean {
  const state = user(userId);
  const learning = state.learning;
  if (!learning) return false;
  const idx = learning.candidates.findIndex((c) => c.id === candidateId);
  if (idx < 0) return false;
  const candidate = learning.candidates[idx]!;
  const now = opts.now ?? Date.now();
  commitLearning(state, (learning) => {
    const scopeKey = learningScopeKey(candidate.scope, candidate.projectId);
    learning.dismissals.push({
      scopeKey,
      intentKey: candidate.intentKey,
      procedureVersionKey: `${scopeKey}:${candidate.intentKey}:v1`,
      dismissedAt: now,
      expiresAt: now + LEARNED_DISMISS_MS,
      ...(opts.neverSuggest ? { neverSuggest: true } : {}),
    });
    learning.candidates.splice(idx, 1);
  });
  publishLearning(userId);
  return true;
}

export interface ActivateProcedureInput {
  candidateId?: string;
  procedureId?: string;
  restoreFromVersion?: number;
  expectedRevision?: number;
  scope: LearnedProcedureScope;
  projectId: string | null;
  confirmPersonal?: boolean;
  patch?: Partial<
    Pick<
      LearnedProcedureDraft,
      "title" | "whenToUse" | "exclusions" | "inputs" | "example" | "steps" | "requiredCapabilities" | "language"
    >
  >;
  via: "click" | "voice";
  now?: number;
}

export type ActivateProcedureResult =
  | { ok: true; procedure: LearnedProcedureVersion }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; issues?: LearnedValidationIssue[] };

export function activateProcedure(userId: string, input: ActivateProcedureInput): ActivateProcedureResult {
  if (input.via !== "click") {
    return {
      ok: false,
      status: 403,
      error: "Activating or updating a learned workflow requires an explicit on-screen confirmation.",
    };
  }
  const state = user(userId);
  const learning = ensureLearning(state);
  const now = input.now ?? Date.now();

  let base: LearnedProcedureDraft | null = null;
  let existingId: string | undefined;
  let nextVersion = 1;
  let parentVersion: number | undefined;
  let candidateIdx = -1;
  let currentRevision = 0;
  let replaced: LearnedProcedureVersion | undefined;
  let intentKey: string | undefined;

  if (input.candidateId) {
    candidateIdx = learning.candidates.findIndex((c) => c.id === input.candidateId);
    if (candidateIdx < 0) {
      return { ok: false, status: 404, error: "Workflow candidate was not found." };
    }
    const cand = learning.candidates[candidateIdx]!;
    if (input.expectedRevision !== undefined && input.expectedRevision !== cand.revision) {
      return { ok: false, status: 409, error: "Workflow candidate changed. Refresh and review the latest diff." };
    }
    const source = state.chats.find(c => c.id === cand.sourceChatId);
    if (!source || !checkLearningEligibility(state,source).eligible || source.projectId !== cand.projectId ||
      !cand.draft.grounding.verifiedOutputDigest ||
      checkedDraftDigest(state,source.id,cand.sourceMessageId) !== cand.draft.grounding.verifiedOutputDigest) {
      return {ok:false,status:409,error:"The checked draft changed or is unavailable. Review the source again."};
    }
    base = cand.draft;
    existingId = cand.draft.id;
    intentKey = cand.intentKey;
    currentRevision = cand.revision;
  } else if (input.procedureId) {
    const versions = learning.procedures.filter((p) => p.id === input.procedureId);
    if (!versions.length) {
      return { ok: false, status: 404, error: "Learned workflow was not found." };
    }
    const latest = versions.reduce((a, b) => (b.version > a.version ? b : a));
    if (latest.locked) {
      return { ok: false, status: 409, error: "This workflow is locked. Unlock it before editing or restoring." };
    }
    if (input.expectedRevision !== undefined && input.expectedRevision !== latest.revision) {
      return { ok: false, status: 409, error: "Workflow was edited in another view. Review the latest diff before saving." };
    }
    const sourceVersion =
      input.restoreFromVersion !== undefined
        ? versions.find((v) => v.version === input.restoreFromVersion)
        : latest;
    if (!sourceVersion) {
      return { ok: false, status: 404, error: "Requested workflow version was not found." };
    }
    const grounding = sourceVersion.grounding;
    if (grounding.verifiedOutputDigest && (!grounding.sourceChatId ||
        checkedDraftDigest(state,grounding.sourceChatId,grounding.sourceMessageId) !== grounding.verifiedOutputDigest)) {
      return {ok:false,status:409,error:"The original checked draft is unavailable or changed."};
    }
    base = sourceVersion;
    replaced = latest;
    existingId = latest.id;
    intentKey = latest.intentKey ?? normalizeIntentKey(latest.title);
    nextVersion = latest.version + 1;
    parentVersion = sourceVersion.version;
    currentRevision = latest.revision;
  } else {
    return { ok: false, status: 400, error: "Provide a candidateId or procedureId." };
  }

  // Personal scope from project-scoped work requires separate explicit choice.
  if (input.scope === "personal" && base.scope === "project" && !input.confirmPersonal) {
    return {
      ok: false,
      status: 400,
      error: "Confirm explicitly before saving a project workflow for personal use across all projects.",
    };
  }

  const projectId = input.scope === "project" ? input.projectId : null;
  if (input.scope === "project" && (!projectId || !state.projects.some((p) => p.id === projectId))) {
    return { ok: false, status: 400, error: "Select a valid project for a project-scoped workflow." };
  }

  if (base.scope === "project" && input.scope === "project" && base.projectId !== projectId) {
    return {ok:false,status:409,error:"Review this workflow in its original project."};
  }
  const merged: LearnedProcedureDraft = {
    id: existingId ?? newId("lp"),
    namespace: "learned",
    scope: input.scope,
    projectId,
    language: input.patch?.language ?? base.language,
    createdAt: base.createdAt,
    updatedAt: now,
    reviewedAt: now,
    intentKey,
    title: input.patch?.title ?? base.title,
    whenToUse: input.patch?.whenToUse ?? base.whenToUse,
    exclusions: input.patch?.exclusions ?? base.exclusions,
    inputs: input.patch?.inputs ?? base.inputs,
    example: input.patch?.example ?? base.example,
    steps: input.patch?.steps ?? base.steps,
    requiredCapabilities: input.patch?.requiredCapabilities ?? base.requiredCapabilities,
    grounding: base.grounding,
  };

  const validation = validateLearnedProcedure(merged);
  if (!validation.ok) {
    return { ok: false, status: 400, error: "Workflow validation failed.", issues: validation.issues };
  }

  const activated: LearnedProcedureVersion = {
    ...merged,
    version: nextVersion,
    ...(parentVersion !== undefined ? { parentVersion } : {}),
    revision: currentRevision + 1,
    status: "active",
    locked: false,
    needsReview: false,
    successCount: 0,
    correctionCount: 0,
    consecutiveFailures: 0,
    recentReasonCodes: [],
  };

  commitLearning(state, (learning) => {
    // Supersede previous active versions of the same procedure ID by marking them disabled history.
    for (const p of learning.procedures) {
      if (p.id === activated.id && p.status === "active") {
        p.status = "disabled";
        p.revision++;
      }
    }
    learning.procedures.push(activated);
    if (candidateIdx >= 0) learning.candidates.splice(candidateIdx, 1);
  }, true);

  // The version it replaces may have been kept for a project.
  for (const scope of new Set([activated, replaced ?? activated].map(scopeOf))) syncLearnedNamespace(userId, scope);
  publishLearning(userId);
  return { ok: true, procedure: activated };
}

export function updateProcedureLifecycle(
  userId: string,
  procedureId: string,
  action: "disable" | "archive" | "lock" | "unlock" | "delete",
): { ok: true } | { ok: false; status: 404 | 409; error: string } {
  const state = user(userId);
  const learning = state.learning;
  if (!learning) return { ok: false, status: 404, error: "Learned workflow was not found." };
  const versions = learning.procedures.filter((p) => p.id === procedureId);
  if (!versions.length) return { ok: false, status: 404, error: "Learned workflow was not found." };
  const latest = versions.reduce((a, b) => (b.version > a.version ? b : a));

  if (latest.locked && (action === "archive" || action === "delete" || action === "disable")) {
    return { ok: false, status: 409, error: "Unlock this workflow before disabling, archiving, or deleting it." };
  }

  commitLearning(state, (learning) => {
    const saved = learning.procedures.filter((p) => p.id === procedureId);
    if (action === "delete") {
      learning.procedures = learning.procedures.filter((p) => p.id !== procedureId);
      learning.candidates = learning.candidates.filter((c) => c.draft.id !== procedureId);
      // The runs behind a deleted workflow are spent. Suggesting it again takes new ones.
      const intentKey = latest.intentKey ?? normalizeIntentKey(latest.title);
      learning.observations = learning.observations.filter((o) => o.intentKey !== intentKey ||
        (latest.scope === "project" && o.scopeKey !== learningScopeKey("project", latest.projectId)));
    } else if (action === "lock" || action === "unlock") {
      for (const v of saved) {
        if (v.version !== latest.version) continue;
        v.locked = action === "lock";
        v.revision++;
      }
    } else if (action === "disable") {
      for (const v of saved) {
        if (v.status === "active") v.status = "disabled";
        v.revision++;
      }
    } else if (action === "archive") {
      for (const v of saved) {
        v.status = "archived";
        v.revision++;
      }
    }
  }, action === "delete" || action === "disable" || action === "archive");

  syncLearnedNamespace(userId, scopeOf(latest));
  publishLearning(userId);
  return { ok: true };
}

/** Counts reuse ONLY after verified completion (never by invocation alone). */
export function recordProcedureOutcome(
  userId: string,
  procedureId: string,
  version: number,
  outcome: { verified: boolean; corrected?: boolean; reasonCode?: string; now?: number },
): void {
  const state = user(userId);
  const isProc = (p: LearnedProcedureVersion) => p.id === procedureId && p.version === version;
  if (!state.learning?.procedures.some(isProc)) return;
  commitLearning(state, (learning) => {
    const proc = learning.procedures.find(isProc)!;
    proc.lastUsedAt = outcome.now ?? Date.now();
    if (outcome.verified) {
      proc.successCount++;
      proc.consecutiveFailures = 0;
    } else {
      proc.consecutiveFailures++;
    }
    if (outcome.corrected) proc.correctionCount++;
    if (outcome.reasonCode) {
      proc.recentReasonCodes.push(outcome.reasonCode);
      if (proc.recentReasonCodes.length > MAX_REASON_CODES) {
        proc.recentReasonCodes.splice(0, proc.recentReasonCodes.length - MAX_REASON_CODES);
      }
    }
  });
}

export function importInactiveLearnedProcedure(
  userId: string,
  raw: unknown,
  scope: LearnedProcedureScope,
  projectId: string | null,
  now = Date.now(),
): { ok: true; procedure: LearnedProcedureVersion } | { ok: false; status: 400; error: string; issues?: LearnedValidationIssue[] } {
  const parsed = parseImportedLearnedProcedure(raw, scope, projectId);
  if (!parsed.ok) {
    return { ok: false, status: 400, error: parsed.error, issues: parsed.issues };
  }
  const state = user(userId);
  const proc: LearnedProcedureVersion = {
    ...parsed.draft,
    id: newId("lp"),
    version: 1,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    status: "disabled",
    locked: false,
    needsReview: true,
    grounding: { observedRunCount: 0 },
    successCount: 0,
    correctionCount: 0,
    consecutiveFailures: 0,
    recentReasonCodes: [],
  };
  commitLearning(state, (learning) => {
    learning.procedures.push(proc);
  });
  publishLearning(userId);
  return { ok: true, procedure: proc };
}

/** L3.5: Purge all project-scoped learned candidates, versions, observations, and semantic shards on project delete. */
export function purgeProjectLearning(userId: string, projectId: string): void {
  const state = user(userId);
  const learning = state.learning;
  if (!learning) return;
  const scopeKey = learningScopeKey("project", projectId);
  commitLearning(state, (learning) => {
    learning.procedures = learning.procedures.filter((p) => p.projectId !== projectId);
    learning.candidates = learning.candidates.filter((c) => c.projectId !== projectId);
    learning.observations = learning.observations.filter((o) => o.scopeKey !== scopeKey);
    learning.dismissals = learning.dismissals.filter((d) => d.scopeKey !== scopeKey);
  }, true);
  clearAllLearnedNamespacesForProject(userId, projectId);
  publishLearning(userId);
}

/** L3.5: Scrub supporting excerpts and disable versions lacking required provenance when a source is deleted. */
export function scrubLearningForDeletedSource(
  userId: string,
  ref: { chatId?: string; notePath?: string; artifactId?: string },
): void {
  const state = user(userId);
  const learning = state.learning;
  if (!learning) return;
  const fromSource = (chatId?: string, grounding: Partial<LearnedProcedureVersion["grounding"]> = {}) =>
    Boolean((ref.chatId && chatId === ref.chatId) || (ref.notePath && grounding.sourceNotePath === ref.notePath) ||
      (ref.artifactId && grounding.sourceArtifactId === ref.artifactId));
  if (!learning.procedures.some((p) => fromSource(p.grounding.sourceChatId, p.grounding)) &&
    !learning.candidates.some((c) => fromSource(c.sourceChatId, c.draft.grounding)) &&
    !learning.observations.some((o) => fromSource(o.sourceChatId))) return;
  const affectedScopes = new Set<string>();
  let changed = false;

  commitLearning(state, (learning) => {
    learning.observations = learning.observations.filter((o) => !fromSource(o.sourceChatId));
    for (const p of learning.procedures) {
      const hitChat = Boolean(ref.chatId && p.grounding.sourceChatId === ref.chatId);
      const hitNote = Boolean(ref.notePath && p.grounding.sourceNotePath === ref.notePath);
      const hitArtifact = Boolean(ref.artifactId && p.grounding.sourceArtifactId === ref.artifactId);
      if (!hitChat && !hitNote && !hitArtifact) continue;
      changed = true;
      if (hitChat) delete p.grounding.sourceChatId;
      if (hitNote) delete p.grounding.sourceNotePath;
      if (hitArtifact) delete p.grounding.sourceArtifactId;
      delete p.grounding.correctionExcerpt;
      if (p.status === "active" && !p.grounding.sourceChatId && !p.grounding.sourceNotePath && !p.grounding.sourceArtifactId) {
        p.status = "disabled";
        p.needsReview = true;
        p.revision++;
        affectedScopes.add(scopeOf(p));
      }
    }
    const prevCandCount = learning.candidates.length;
    learning.candidates = learning.candidates.filter((c) => !fromSource(c.sourceChatId, c.draft.grounding));
    if (learning.candidates.length !== prevCandCount) changed = true;
  });
  if (changed) invalidatePendingSends(state);

  if (changed) {
    for (const scope of affectedScopes) syncLearnedNamespace(userId, scope);
    publishLearning(userId);
  }
}

export function resetLearningCaches(userId: string): void {
  const state = user(userId);
  const projectIds = latestLearnedVersions(state.learning?.procedures ?? [])
    .map((p) => p.projectId)
    .filter((id): id is string => Boolean(id));
  clearAllLearnedNamespacesForUser(userId, [...new Set(projectIds)]);
}
