// Phase 1 L3: Scoped retrieval, hybrid semantic/lexical ranking, conflict detection,
// and reserved `learned:` namespace loading (cannot shadow built-in or user SKILL.md).

import { SUPPORTED_LOCALES } from "../../shared/brand.ts";
import {
  LEARNED_NAMESPACE_PREFIX,
  type LearnedProcedureVersion,
} from "../../shared/types/learning.ts";
import {
  clearCatalogNamespace,
  semanticCatalogSearch,
  syncCatalogEmbeddings,
  type CatalogItem,
} from "../memory/search.ts";
import { generation, user, type UserState } from "../store/db.ts";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "your", "have", "will",
  "what", "about", "para", "com", "uma", "que", "das", "dos", "por", "como", "за", "от", "на", "със", "това",
]);

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.toLowerCase().replace(/[^a-z0-9\p{L}]+/gu, " ").split(/\s+/)) {
    if (raw.length >= 2 && !STOPWORDS.has(raw)) tokens.add(raw);
  }
  return tokens;
}

export function learnedNamespace(userId: string, scope: "personal" | string, locale: string): string {
  const scopePart = scope === "personal" ? "personal" : `project:${scope}`;
  return `skills:learned:${userId}:${scopePart}:${locale}`;
}

export function clearAllLearnedNamespacesForProject(userId: string, projectId: string): void {
  for (const { code } of SUPPORTED_LOCALES) {
    clearCatalogNamespace(learnedNamespace(userId, projectId, code));
  }
}

export function clearAllLearnedNamespacesForUser(userId: string, projectIds: readonly string[]): void {
  for (const { code } of SUPPORTED_LOCALES) {
    clearCatalogNamespace(learnedNamespace(userId, "personal", code));
    for (const pid of projectIds) {
      clearCatalogNamespace(learnedNamespace(userId, pid, code));
    }
  }
}

/** Returns only the latest version per logical procedure ID. */
export function latestLearnedVersions(procedures: readonly LearnedProcedureVersion[]): LearnedProcedureVersion[] {
  const byId = new Map<string, LearnedProcedureVersion>();
  for (const p of procedures) {
    const prev = byId.get(p.id);
    if (!prev || p.version > prev.version) byId.set(p.id, p);
  }
  return [...byId.values()];
}

function languageCompatible(procLang: string, currentLocale: string): boolean {
  if (!procLang || !currentLocale) return true;
  if (procLang === currentLocale) return true;
  return procLang.split("-")[0] === currentLocale.split("-")[0];
}

function matchesExclusion(query: string, exclusions: readonly string[]): boolean {
  if (!query.trim() || !exclusions.length) return false;
  const qTokens = tokenize(query);
  for (const exc of exclusions) {
    const cleaned = exc.toLowerCase().trim();
    if (!cleaned || cleaned.startsWith("do not send") || cleaned.startsWith("do not publish")) continue;
    if (cleaned.startsWith("not for ") || cleaned.startsWith("exclude ")) {
      const target = cleaned.replace(/^(?:not for|exclude)\s+/, "");
      const eTokens = tokenize(target);
      if (eTokens.size > 0 && [...eTokens].every((t) => qTokens.has(t))) return true;
    }
  }
  return false;
}

/** Filters strictly by active status, scope, current version, language, and exclusions BEFORE scoring. */
export function eligibleLearnedProcedures(
  state: UserState,
  opts: { projectId: string | null; locale?: string; query?: string; excludeIds?: ReadonlySet<string> },
): LearnedProcedureVersion[] {
  const learning = state.learning;
  if (!learning?.procedures?.length) return [];
  const locale = opts.locale ?? state.settings.locale;
  const latest = latestLearnedVersions(learning.procedures);
  return latest.filter((p) => {
    if (p.status !== "active" || p.needsReview) return false;
    if (opts.excludeIds?.has(p.id)) return false;
    if (p.scope === "project") {
      if (!opts.projectId || p.projectId !== opts.projectId) return false;
    }
    if (!languageCompatible(p.language, locale)) return false;
    if (opts.query && matchesExclusion(opts.query, p.exclusions)) return false;
    return true;
  });
}

function catalogItemsFor(procs: readonly LearnedProcedureVersion[]): CatalogItem[] {
  return procs.map((p) => ({
    id: p.id,
    text: `${p.title}. ${p.whenToUse}. ${p.steps.map((s) => s.title).join("; ")}`,
    scoreText: `${p.title} ${p.whenToUse} ${p.example}`,
  }));
}

export function syncLearnedNamespace(userId: string, scope: "personal" | string): void {
  const state = user(userId);
  const locale = state.settings.locale;
  const projectId = scope === "personal" ? null : scope;
  const procs = eligibleLearnedProcedures(state, { projectId, locale }).filter((p) =>
    scope === "personal" ? p.scope === "personal" : p.scope === "project" && p.projectId === scope,
  );
  const ns = learnedNamespace(userId, scope, locale);
  // An index made in another language is never searched or updated again, so nothing of it may stay.
  for (const { code } of SUPPORTED_LOCALES) {
    if (code !== locale) clearCatalogNamespace(learnedNamespace(userId, scope, code));
  }
  if (!procs.length) {
    clearCatalogNamespace(ns);
    return;
  }
  void syncCatalogEmbeddings({ namespace: ns, items: catalogItemsFor(procs) });
}

export interface LearnedHintMatch {
  id: string;
  qualifiedId: string;
  version: number;
  revision: number;
  title: string;
  whenToUse: string;
  scope: "project" | "personal";
  score: number;
  why: string;
}

export interface LearnedSuggestionResult {
  matches: LearnedHintMatch[];
  conflict: boolean;
}

function lexicalScore(query: string, proc: LearnedProcedureVersion): number {
  const qTokens = tokenize(query);
  if (!qTokens.size) return 0;
  const pTokens = tokenize(`${proc.title} ${proc.whenToUse} ${proc.example}`);
  if (!pTokens.size) return 0;
  let hits = 0;
  for (const t of qTokens) {
    if (pTokens.has(t)) hits++;
  }
  const titleLower = proc.title.toLowerCase();
  const queryLower = query.toLowerCase();
  const phraseBonus = queryLower.includes(titleLower) || titleLower.includes(queryLower.trim()) ? 0.35 : 0;
  return Math.min(1, hits / Math.max(1, Math.min(qTokens.size, pTokens.size)) + phraseBonus);
}

/**
 * Ranks active eligible learned procedures for a turn.
 * Never boosts rank by invocation count alone. Revalidates revisions after async semantic search.
 */
export async function suggestLearnedProceduresForTurn(
  userId: string,
  query: string,
  opts: { projectId: string | null; limit?: number; excludeIds?: ReadonlySet<string> },
): Promise<LearnedSuggestionResult> {
  const state = user(userId);
  const locale = state.settings.locale;
  const eligible = eligibleLearnedProcedures(state, {
    projectId: opts.projectId,
    locale,
    query,
    excludeIds: opts.excludeIds,
  });
  if (!eligible.length || !query.trim()) return { matches: [], conflict: false };

  const startGen = generation(userId);
  const snapshotRevisions = new Map(eligible.map((p) => [p.id, p.revision]));

  const semScores = new Map<string, number>();
  const personalProcs = eligible.filter((p) => p.scope === "personal");
  const projectProcs = opts.projectId
    ? eligible.filter((p) => p.scope === "project" && p.projectId === opts.projectId)
    : [];

  const [personalHits, projectHits] = await Promise.all([
    personalProcs.length
      ? semanticCatalogSearch({
          namespace: learnedNamespace(userId, "personal", locale),
          items: catalogItemsFor(personalProcs),
          query,
          limit: 4,
          threshold: 0.35,
        })
      : Promise.resolve(null),
    projectProcs.length && opts.projectId
      ? semanticCatalogSearch({
          namespace: learnedNamespace(userId, opts.projectId, locale),
          items: catalogItemsFor(projectProcs),
          query,
          limit: 4,
          threshold: 0.35,
        })
      : Promise.resolve(null),
  ]);

  for (const map of [personalHits, projectHits]) {
    if (!map) continue;
    for (const [id, score] of map.entries()) {
      const prev = semScores.get(id) ?? 0;
      if (score > prev) semScores.set(id, score);
    }
  }

  // Revalidate live state after async semantic search (prevents stale/deactivated hints).
  if (generation(userId) !== startGen) return { matches: [], conflict: false };
  const live = eligibleLearnedProcedures(user(userId), {
    projectId: opts.projectId,
    locale,
    query,
    excludeIds: opts.excludeIds,
  }).filter((p) => snapshotRevisions.get(p.id) === p.revision);

  const scored: LearnedHintMatch[] = [];
  for (const p of live) {
    const lex = lexicalScore(query, p);
    const sem = semScores.get(p.id) ?? 0;
    // Never boost rank by invocation count alone!
    const combined = sem > 0 ? Math.max(lex, sem * 0.9 + lex * 0.25) : lex;
    if (combined < 0.35) continue;
    const scopeBonus = p.scope === "project" ? 0.05 : 0;
    const finalScore = Math.min(1, combined + scopeBonus);
    const whyParts: string[] = [];
    if (lex >= 0.35) whyParts.push("matches request keywords");
    if (sem >= 0.35) whyParts.push("matches request meaning");
    whyParts.push(p.scope === "project" ? "scoped to this project" : "saved as personal workflow");
    scored.push({
      id: p.id,
      qualifiedId: `${LEARNED_NAMESPACE_PREFIX}${p.id}`,
      version: p.version,
      revision: p.revision,
      title: p.title,
      whenToUse: p.whenToUse,
      scope: p.scope,
      score: finalScore,
      why: whyParts.join("; "),
    });
  }

  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const limit = opts.limit ?? 2;
  const top = scored.slice(0, limit);
  const first = top[0];
  const second = top[1];
  const conflict = Boolean(first && second && Math.abs(first.score - second.score) <= 0.05);
  return { matches: top, conflict };
}

export interface LoadedLearnedProcedure {
  id: string;
  qualifiedId: string;
  version: number;
  revision: number;
  title: string;
  scope: "project" | "personal";
  content: string;
  why: string;
}

export function formatLearnedProcedureInstructions(p: LearnedProcedureVersion): string {
  const lines = [
    `# ${p.title} (Learned workflow v${p.version})`,
    `Scope: ${p.scope === "project" ? "This project" : "Personal"}`,
    `When to use: ${p.whenToUse}`,
  ];
  if (p.exclusions.length) {
    lines.push(`Exclusions: ${p.exclusions.join("; ")}`);
  }
  if (p.inputs.length) {
    lines.push(
      "Inputs:",
      ...p.inputs.map((inp) => `- {{${inp.name}}} (${inp.type}${inp.required ? ", required" : ", optional"}): ${inp.label}`),
    );
  }
  lines.push(
    "Steps:",
    ...p.steps.map((s, idx) => {
      const extra: string[] = [];
      if (s.check) extra.push(`Check: ${s.check}`);
      if (s.stopCondition) extra.push(`Stop if: ${s.stopCondition}`);
      return `${idx + 1}. [${s.kind}] ${s.title}: ${s.instruction}${extra.length ? ` (${extra.join(" | ")})` : ""}`;
    }),
  );
  lines.push(
    "Authority note: This workflow provides procedural guidance only. Newer user instructions always win, and live permissions are checked separately for every action.",
  );
  return lines.join("\n");
}

/** Loads a learned procedure strictly via the reserved `learned:<id>` namespace after live eligibility recheck. */
export function readLearnedProcedure(
  userId: string,
  qualifiedId: string,
  opts: { projectId: string | null },
): LoadedLearnedProcedure | null {
  if (!qualifiedId.startsWith(LEARNED_NAMESPACE_PREFIX)) return null;
  const rawId = qualifiedId.slice(LEARNED_NAMESPACE_PREFIX.length);
  if (!rawId) return null;
  const state = user(userId);
  const eligible = eligibleLearnedProcedures(state, {
    projectId: opts.projectId,
    locale: state.settings.locale,
  });
  const proc = eligible.find((p) => p.id === rawId);
  if (!proc) return null;
  return {
    id: proc.id,
    qualifiedId,
    version: proc.version,
    revision: proc.revision,
    title: proc.title,
    scope: proc.scope,
    content: formatLearnedProcedureInstructions(proc),
    why: proc.scope === "project" ? "active workflow for this project" : "active personal workflow",
  };
}
