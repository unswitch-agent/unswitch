// Phase 4 R2: Local-only task classification and permitted model route selection.
// Explicit user model choice stays default. Automatic routing is opt-in and strictly bounded
// to already-approved providers, accounts, and data categories.

import type { Chat, ModelRef, RoutingPreference } from "../../shared/types.ts";
import { getModelProvider, isLocalOnlyProvider } from "../core/providers.ts";
import { modelDisclosureRules } from "../store/model-context.ts";
import type { UserState } from "../store/db.ts";

export type TaskFamily =
  | "greeting"
  | "quick-lookup"
  | "writing-draft"
  | "analysis-synthesis"
  | "document-work"
  | "coding"
  | "structured-review"
  | "background-aux";

export const ROUTE_CAPABILITY_TABLE_VERSION = 1;
export const MIN_EVIDENCE_TRIALS = 3;
export const BALANCED_SUCCESS_TOLERANCE = 0.02;

export interface RouteCandidate {
  ref: ModelRef;
  localOnly: boolean;
  approvedDestination: string;
  costTierMicrosPer1k: number | null;
  latencyTier: 1 | 2 | 3; // 1 = fast, 3 = slower
  qualityScore: number; // 0..1 baseline capability prior
  supportsVision?: boolean;
  supportsReasoning?: boolean;
}

export async function routeCandidates(ref: ModelRef, discover: boolean): Promise<RouteCandidate[]> {
  const candidate = (model: ModelRef): RouteCandidate => ({
    ref: model, localOnly: isLocalOnlyProvider(model.provider), approvedDestination: model.provider + "/" + model.id,
    costTierMicrosPer1k: isLocalOnlyProvider(model.provider) ? 0 : null, latencyTier: 2, qualityScore: 0.8,
  });
  const candidates = [candidate(ref)];
  const adapter = getModelProvider("local");
  if (!discover || !adapter?.localOnly) return candidates;
  const local = await adapter.listInfo().catch(() => undefined);
  if (local?.status === "ready" && local.localOnly) {
    for (const model of local.models) {
      if (model.provider !== "local" || (ref.provider === "local" && ref.id === model.id)) continue;
      candidates.push(candidate({provider:"local", id:model.id}));
    }
  }
  return candidates;
}

export interface RouteOutcomeStats {
  trials: number;
  successes: number;
  medianMs?: number;
}

export interface RouteDecision {
  selected: ModelRef;
  explicit: boolean;
  preference: RoutingPreference;
  taskFamily: TaskFamily;
  reasonCode: string;
  reasonLabel: string;
  approvedDestination: string;
  dataCategories: string[];
  localOnly: boolean;
  candidatesConsidered: number;
  pinned?: boolean;
  requiresApproval?: boolean;
}

// Local-only outcome ledger keyed by `${version}|${taskFamily}|${localeGroup}|${provider}/${id}`.
const outcomeLedger = new Map<string, RouteOutcomeStats>();

function localeGroup(locale: string): string {
  return locale.split("-")[0] || "en";
}

function outcomeKey(taskFamily: TaskFamily, locale: string, ref: ModelRef): string {
  return `${ROUTE_CAPABILITY_TABLE_VERSION}|${taskFamily}|${localeGroup(locale)}|${ref.provider}/${ref.id}`;
}

export function recordRouteTrialOutcome(
  taskFamily: TaskFamily,
  locale: string,
  ref: ModelRef,
  succeeded: boolean,
  medianMs?: number,
): void {
  const key = outcomeKey(taskFamily, locale, ref);
  const prev = outcomeLedger.get(key) ?? { trials: 0, successes: 0 };
  outcomeLedger.set(key, {
    medianMs: medianMs ?? prev.medianMs,
    trials: prev.trials + 1,
    successes: prev.successes + (succeeded ? 1 : 0),
  });
}

/** Only tests use this. @internal */
export function resetRouteOutcomeLedgerForTest(): void {
  outcomeLedger.clear();
}

/** Deterministic local-only classifier — NEVER sends private text to an external router. */
export function classifyTaskLocally(
  request: string,
  opts: { background?: boolean; hasAttachments?: boolean } = {},
): TaskFamily {
  if (opts.background) return "background-aux";
  const text = request.trim().toLowerCase();
  if (!text || /^(?:hi|hello|hey|thanks|thank you|olá|oi|obrigad[oa]|здравей|благодаря|bonjour|salut|bonsoir|merci|hallo|guten (?:morgen|tag|abend)|danke|ciao|buongiorno|buonasera|grazie|hola|buenos días|buenas tardes|gracias)[!.?]*$/iu.test(text)) {
    return "greeting";
  }
  if (/spreadsheet|xlsx|docx|pdf|presentation|pptx|slides|deck|workbook|form\b/i.test(text) || opts.hasAttachments) {
    return "document-work";
  }
  if (/weekly (project |status )?update/i.test(text)) return "writing-draft";
  if (/code|script|typescript|python|bug|refactor|regex|sql|function|compile|test/i.test(text)) {
    return "coding";
  }
  if (/review|audit|verify|check sections|contradiction|fact[- ]?check/i.test(text)) {
    return "structured-review";
  }
  if (/compare|analyze|synthesiz|research|evaluate|trade[- ]?off|report/i.test(text)) {
    return "analysis-synthesis";
  }
  if (/draft|write|rewrite|summarize|email|reply|memo|update|note/i.test(text)) {
    return "writing-draft";
  }
  return "quick-lookup";
}

function measuredSuccessRate(
  taskFamily: TaskFamily,
  locale: string,
  cand: RouteCandidate,
): { rate: number; hasEvidence: boolean; medianMs?: number } {
  const stats = outcomeLedger.get(outcomeKey(taskFamily, locale, cand.ref));
  if (!stats || stats.trials < MIN_EVIDENCE_TRIALS) {
    return { rate: cand.qualityScore, hasEvidence: false };
  }
  return { rate: stats.successes / stats.trials, hasEvidence: true, medianMs:stats.medianMs };
}

/**
 * Selects a permitted model route honoring explicit selection, privacy boundaries,
 * approved provider/account categories, and sparse-evidence fallback.
 */
export function selectPermittedRoute(
  state: UserState,
  chat: Pick<Chat, "model" | "pinnedRoute" | "privateSources">,
  input: {
    request: string;
    candidates: readonly RouteCandidate[];
    fallbackModel: ModelRef;
    dataCategories?: readonly string[];
    background?: boolean;
    hasAttachments?: boolean;
    requiresExternalCapability?: boolean;
  },
): RouteDecision {
  const routing = state.settings.routing;
  const preference: RoutingPreference = routing?.preference ?? "balanced";
  const taskFamily = classifyTaskLocally(input.request, {
    background: input.background,
    hasAttachments: input.hasAttachments,
  });
  const dataCategories = [...(input.dataCategories ?? [])];

  const explicitRef = chat.pinnedRoute ?? chat.model;
  if (explicitRef) {
    return {
      selected: explicitRef,
      explicit: true,
      preference,
      taskFamily,
      reasonCode: chat.pinnedRoute ? "chat-route-pinned" : "explicit-chat-model",
      reasonLabel: chat.pinnedRoute ? "Pinned for this chat" : "Explicitly selected for this chat",
      approvedDestination: `${explicitRef.provider}/${explicitRef.id}`,
      dataCategories,
      localOnly: isLocalOnlyProvider(explicitRef.provider),
      candidatesConsidered: 1,
      pinned: Boolean(chat.pinnedRoute),
    };
  }

  if (!routing?.autoRoutingEnabled) {
    return {
      selected: input.fallbackModel,
      explicit: true,
      preference,
      taskFamily,
      reasonCode: "auto-routing-off",
      reasonLabel: "Using your default model (auto-routing is off)",
      approvedDestination: `${input.fallbackModel.provider}/${input.fallbackModel.id}`,
      dataCategories,
      localOnly: isLocalOnlyProvider(input.fallbackModel.provider),
      candidatesConsidered: 1,
    };
  }

  // Strictly enforce local-only scope & approved provider/data-category permissions.
  const permitted = input.candidates.filter((c) => {
    if (routing.localOnlyScope && !c.localOnly) return false;
    if (!c.localOnly) {
      const disclosure = modelDisclosureRules(state, c.ref.provider);
      if (dataCategories.includes("memory") && disclosure.memory !== "allow") return false;
      if (dataCategories.includes("files") && disclosure.files !== "allow") return false;
      if (dataCategories.includes("tools") && disclosure.tools !== "allow") return false;
    }
    return true;
  });

  if (!permitted.length) {
    return {
      selected: input.fallbackModel,
      explicit: true,
      preference,
      taskFamily,
      reasonCode: routing.localOnlyScope ? "no-local-candidate" : "no-permitted-candidate",
      reasonLabel: routing.localOnlyScope
        ? "No qualified local model available; external routing blocked by local-only scope"
        : "No alternate route is approved for these data categories; keeping selected model",
      approvedDestination: `${input.fallbackModel.provider}/${input.fallbackModel.id}`,
      dataCategories,
      localOnly: isLocalOnlyProvider(input.fallbackModel.provider),
      candidatesConsidered: 0,
      requiresApproval: Boolean(input.requiresExternalCapability || (!routing.localOnlyScope && !isLocalOnlyProvider(input.fallbackModel.provider))),
    };
  }

  const locale = state.settings.locale;

  if (preference === "private") {
    const locals = permitted.filter((c) => c.localOnly);
    if (locals.length) {
      const bestLocal = [...locals].sort((a, b) => b.qualityScore - a.qualityScore || a.latencyTier - b.latencyTier)[0]!;
      return {
        selected: bestLocal.ref,
        explicit: false,
        preference,
        taskFamily,
        reasonCode: "private-local-preferred",
        reasonLabel: "Kept on device under Private routing preference",
        approvedDestination: bestLocal.approvedDestination,
        dataCategories,
        localOnly: true,
        candidatesConsidered: permitted.length,
      };
    }
    return {
      selected: input.fallbackModel,
      explicit: true,
      preference,
      taskFamily,
      reasonCode: "private-external-requires-approval",
      reasonLabel: "Private mode requires approval before sending this task externally",
      approvedDestination: `${input.fallbackModel.provider}/${input.fallbackModel.id}`,
      dataCategories,
      localOnly: isLocalOnlyProvider(input.fallbackModel.provider),
      candidatesConsidered: permitted.length,
      requiresApproval: true,
    };
  }

  // Evaluate verified outcomes vs baseline; sparse evidence keeps explicitly selected model.
  const scored = permitted.map((c) => ({ cand: c, ...measuredSuccessRate(taskFamily, locale, c) }));
  const anyEvidence = scored.some((s) => s.hasEvidence);
  if (!anyEvidence && preference === "balanced") {
    const fallbackAllowed = permitted.some(
      (c) => c.ref.provider === input.fallbackModel.provider && c.ref.id === input.fallbackModel.id,
    );
    if (fallbackAllowed) {
      return {
        selected: input.fallbackModel,
        explicit: true,
        preference,
        taskFamily,
        reasonCode: "sparse-evidence-keep-explicit",
        reasonLabel: "Keeping selected model until more verified outcome evidence is gathered",
        approvedDestination: `${input.fallbackModel.provider}/${input.fallbackModel.id}`,
        dataCategories,
        localOnly: isLocalOnlyProvider(input.fallbackModel.provider),
        candidatesConsidered: permitted.length,
      };
    }
  }

  if (preference === "balanced") {
    const maxRate = Math.max(...scored.map((s) => s.rate));
    const finalists = scored.filter((s) => maxRate - s.rate <= BALANCED_SUCCESS_TOLERANCE);
    finalists.sort((a, b) => {
      const costA = a.cand.costTierMicrosPer1k ?? Number.MAX_SAFE_INTEGER;
      const costB = b.cand.costTierMicrosPer1k ?? Number.MAX_SAFE_INTEGER;
      if (costA !== costB) return costA - costB;
      if (a.medianMs !== undefined && b.medianMs !== undefined && a.medianMs !== b.medianMs) return a.medianMs - b.medianMs;
      if (a.cand.latencyTier !== b.cand.latencyTier) return a.cand.latencyTier - b.cand.latencyTier;
      return b.rate - a.rate;
    });
    const winner = finalists[0]!.cand;
    return {
      selected: winner.ref,
      explicit: false,
      preference,
      taskFamily,
      reasonCode: "balanced-cost-latency",
      reasonLabel: "Selected lowest-cost/fastest approved model within 2pp of best verified accuracy",
      approvedDestination: winner.approvedDestination,
      dataCategories,
      localOnly: winner.localOnly,
      candidatesConsidered: permitted.length,
    };
  }

  // best-quality
  scored.sort((a, b) => b.rate - a.rate || b.cand.qualityScore - a.cand.qualityScore || a.cand.latencyTier - b.cand.latencyTier);
  const winner = scored[0]!.cand;
  return {
    selected: winner.ref,
    explicit: false,
    preference,
    taskFamily,
    reasonCode: "best-quality-approved",
    reasonLabel: "Selected highest-reliability approved model for this task",
    approvedDestination: winner.approvedDestination,
    dataCategories,
    localOnly: winner.localOnly,
    candidatesConsidered: permitted.length,
  };
}
