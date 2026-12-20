// Phase 1 L4: Optional maintenance suggestions (never auto-deletes or merges),
// locked-version protection, sanitized export, and inactive-by-default import.

import type {
  ExportedLearnedProcedure,
  LearnedMaintenanceSuggestion,
  LearnedProcedureScope,
  LearnedProcedureVersion,
} from "../../shared/types/learning.ts";
import { validateLearnedProcedure } from "./validate.ts";
import { latestLearnedVersions } from "./retrieve.ts";

const UNUSED_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
const FAILING_STREAK_THRESHOLD = 3;
const OVERLAP_JACCARD_THRESHOLD = 0.75;

function wordSet(proc: LearnedProcedureVersion): Set<string> {
  const words = new Set<string>();
  const raw = `${proc.title} ${proc.whenToUse} ${proc.steps.map((s) => `${s.title} ${s.instruction}`).join(" ")}`;
  for (const token of raw.toLowerCase().replace(/[^a-z0-9\p{L}]+/gu, " ").split(/\s+/)) {
    if (token.length >= 3) words.add(token);
  }
  return words;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) {
    if (b.has(item)) shared++;
  }
  return shared / (a.size + b.size - shared);
}

/** Deterministic, read-only maintenance review. Never touches locked versions, built-ins, or manual SKILL.md. */
export function computeMaintenanceSuggestions(
  procedures: readonly LearnedProcedureVersion[],
  now = Date.now(),
): LearnedMaintenanceSuggestion[] {
  const active = latestLearnedVersions(procedures).filter((p) => p.status === "active" && !p.locked);
  const suggestions: LearnedMaintenanceSuggestion[] = [];

  for (const proc of active) {
    const lastActivity = proc.lastUsedAt ?? proc.reviewedAt ?? proc.createdAt;
    if (now - lastActivity >= UNUSED_DAYS_MS) {
      suggestions.push({
        id: `maint_unused_${proc.id}_v${proc.version}`,
        kind: "unused",
        procedureId: proc.id,
        version: proc.version,
        reason: `Not used in over 90 days (v${proc.version}). Review or archive if no longer needed.`,
      });
    }
    if (proc.consecutiveFailures >= FAILING_STREAK_THRESHOLD) {
      const codes = proc.recentReasonCodes.slice(-3).join(", ");
      suggestions.push({
        id: `maint_fail_${proc.id}_v${proc.version}`,
        kind: "failing",
        procedureId: proc.id,
        version: proc.version,
        reason: `${proc.consecutiveFailures} consecutive verified failures${codes ? ` (${codes})` : ""}.`,
      });
    }
  }

  // Detect high overlap between active unlocked procedures in the same scope.
  for (let i = 0; i < active.length; i++) {
    const a = active[i];
    if (!a) continue;
    const wordsA = wordSet(a);
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j];
      if (!b || a.scope !== b.scope || a.projectId !== b.projectId) continue;
      const sim = jaccard(wordsA, wordSet(b));
      if (sim >= OVERLAP_JACCARD_THRESHOLD) {
        const pct = Math.round(sim * 100);
        const addedSteps = b.steps.filter((bs) => !a.steps.some((as) => as.title === bs.title)).length;
        const removedSteps = a.steps.filter((as) => !b.steps.some((bs) => bs.title === as.title)).length;
        suggestions.push({
          id: `maint_overlap_${a.id}_${b.id}`,
          kind: "overlap",
          procedureId: a.id,
          relatedProcedureId: b.id,
          version: a.version,
          reason: `Overlaps ${pct}% with "${b.title}" (v${b.version}) in the same scope.`,
          diffSummary: `Step delta vs "${b.title}": +${addedSteps} / -${removedSteps} step title(s).`,
        });
      }
    }
  }

  return suggestions;
}

/** Simple human-readable diff summary between two versions of a learned procedure. */
export function diffProcedureVersions(
  prev: LearnedProcedureVersion,
  next: Pick<LearnedProcedureVersion, "title" | "whenToUse" | "steps" | "requiredCapabilities">,
): string {
  const changes: string[] = [];
  if (prev.title !== next.title) changes.push(`Title: "${prev.title}" → "${next.title}"`);
  if (prev.whenToUse !== next.whenToUse) changes.push("Updated 'when to use' trigger");
  const prevStepIds = new Set(prev.steps.map((s) => `${s.id}:${s.instruction}`));
  const nextStepIds = new Set(next.steps.map((s) => `${s.id}:${s.instruction}`));
  const added = [...nextStepIds].filter((k) => !prevStepIds.has(k)).length;
  const removed = [...prevStepIds].filter((k) => !nextStepIds.has(k)).length;
  if (added || removed) changes.push(`Steps modified: +${added} / -${removed}`);
  const prevCaps = [...prev.requiredCapabilities].sort().join(",");
  const nextCaps = [...next.requiredCapabilities].sort().join(",");
  if (prevCaps !== nextCaps) changes.push("Declared capabilities changed");
  return changes.length ? changes.join("; ") : "No substantive changes";
}

/** Produces a sanitized declarative export stripping all chat IDs, project IDs, and grounding excerpts. */
export function exportLearnedProcedure(
  proc: LearnedProcedureVersion,
  now = Date.now(),
): ExportedLearnedProcedure {
  return {
    format: "unswitch-learned-procedure",
    schemaVersion: 1,
    exportedAt: now,
    procedure: {
      title: proc.title,
      language: proc.language,
      whenToUse: proc.whenToUse,
      exclusions: [...proc.exclusions],
      inputs: proc.inputs.map((inp) => ({ ...inp })),
      example: proc.example,
      steps: proc.steps.map((s) => ({
        ...s,
        capabilityIds: [...s.capabilityIds],
        inputRefs: [...s.inputRefs],
      })),
      requiredCapabilities: [...proc.requiredCapabilities],
    },
  };
}

export type ParsedImportResult =
  | {
      ok: true;
      draft: Omit<
        LearnedProcedureVersion,
        | "id"
        | "version"
        | "revision"
        | "status"
        | "locked"
        | "successCount"
        | "correctionCount"
        | "consecutiveFailures"
        | "recentReasonCodes"
        | "createdAt"
        | "updatedAt"
        | "grounding"
      >;
    }
  | { ok: false; error: string; issues?: { field: string; code: string; message: string }[] };

export function parseImportedLearnedProcedure(
  raw: unknown,
  scope: LearnedProcedureScope,
  projectId: string | null,
): ParsedImportResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Invalid learned workflow file format." };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "unswitch-learned-procedure" || obj.schemaVersion !== 1 || !obj.procedure || typeof obj.procedure !== "object") {
    return { ok: false, error: "Unsupported workflow export format or version." };
  }
  const p = obj.procedure as Record<string, unknown>;
  const draft = {
    namespace: "learned" as const,
    scope,
    projectId: scope === "project" ? projectId : null,
    language: typeof p.language === "string" ? p.language : "en",
    title: typeof p.title === "string" ? p.title : "",
    whenToUse: typeof p.whenToUse === "string" ? p.whenToUse : "",
    exclusions: Array.isArray(p.exclusions) ? p.exclusions.filter((x): x is string => typeof x === "string") : [],
    inputs: Array.isArray(p.inputs) ? (p.inputs as LearnedProcedureVersion["inputs"]) : [],
    example: typeof p.example === "string" ? p.example : "",
    steps: Array.isArray(p.steps) ? (p.steps as LearnedProcedureVersion["steps"]) : [],
    requiredCapabilities: Array.isArray(p.requiredCapabilities)
      ? p.requiredCapabilities.filter((x): x is string => typeof x === "string")
      : [],
  };

  const validation = validateLearnedProcedure(draft);
  if (!validation.ok) {
    return { ok: false, error: "Imported workflow failed safety validation.", issues: validation.issues };
  }
  return { ok: true, draft };
}
