// Pure recommendation and resolution logic for the Computer Use execution model & thinking effort.
// Shared between the server plugin (Fast-Forward proposal generation) and React UI (settings & composer banner).

import {
  clampEffortForModel,
  type ModelInfo,
  type ModelRef,
  type ProviderInfo,
  type ThinkingEffort,
} from "../../../shared/types.ts";

export const DEFAULT_COMPUTER_USE_THINKING_EFFORT: ThinkingEffort = "low";
const GEMINI_COMPUTER_USE_MODEL = "gemini-helium";

export interface ComputerUseBenchmarkCandidate {
  id: string;
  provider: "google" | "openai" | "anthropic" | "openrouter";
  modelId: string;
  label: string;
  fastestUsableEffort: ThinkingEffort;
  inputCostPer1M: number;
  outputCostPer1M: number;
  note: string;
}

/** Phase 5 Computer Use speed/reliability benchmark candidates at their fastest usable settings. */
export const COMPUTER_USE_BENCHMARK_CANDIDATES: readonly ComputerUseBenchmarkCandidate[] = [
  {
    id: GEMINI_COMPUTER_USE_MODEL,
    provider: "google",
    modelId: GEMINI_COMPUTER_USE_MODEL,
    label: "Gemini Helium",
    fastestUsableEffort: "low",
    inputCostPer1M: 1.5,
    outputCostPer1M: 7.5,
    note: "Recommended Google Computer Use model at low thinking effort.",
  },
  {
    id: "gpt-6.1-terra",
    provider: "openai",
    modelId: "gpt-6.1-terra",
    label: "GPT-6.1 Terra",
    fastestUsableEffort: "low",
    inputCostPer1M: 1.0,
    outputCostPer1M: 5.0,
    note: "Recommended fast OpenAI Computer Use model at low thinking effort.",
  },
  {
    id: "gemini-3.5-flash-lite",
    provider: "google",
    modelId: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash Lite",
    fastestUsableEffort: "low",
    inputCostPer1M: 0.3,
    outputCostPer1M: 2.5,
    note: "Lowest-cost Google option; use low effort (minimal thinking can end multi-step tasks early).",
  },
  {
    id: "claude-sonnet-5-5",
    provider: "anthropic",
    modelId: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    fastestUsableEffort: "low",
    inputCostPer1M: 2.0,
    outputCostPer1M: 10.0,
    note: "Recommended Anthropic Computer Use model at low thinking effort.",
  },
];

export interface ComputerUseModelSelection {
  model: ModelRef;
  modelName: string;
  thinkingEffort: ThinkingEffort | null;
  recommended: boolean;
}

function toSelection(
  info: ModelInfo,
  effort: ThinkingEffort,
  recommended: boolean,
): ComputerUseModelSelection {
  const thinkingEffort = info.thinkingLevels?.length
    ? (clampEffortForModel(effort, info.thinkingLevels) ?? null)
    : null;
  return {
    model: { provider: info.provider, id: info.id },
    modelName: info.name,
    thinkingEffort,
    recommended,
  };
}

/**
 * Recommends a fast, capable Computer Use model at low thinking effort based on the user's
 * configured main model / provider (`defaultModel`), falling back cleanly across connected providers.
 */
export function recommendComputerUseModel(
  defaultModel: ModelRef | null | undefined,
  providers: readonly ProviderInfo[],
): ComputerUseModelSelection | null {
  const ready = providers.filter((p) => p.status === "ready" && p.models.length > 0);
  if (ready.length === 0) return null;

  const findInfo = (
    providerId: string,
    match: string | ((m: ModelInfo) => boolean),
  ): ModelInfo | null => {
    const p = ready.find((item) => item.id === providerId);
    if (!p) return null;
    return (typeof match === "string" ? p.models.find((m) => m.id === match) : p.models.find(match)) ?? null;
  };

  const firstIn = (providerId: string): ModelInfo | null =>
    ready.find((p) => p.id === providerId)?.models[0] ?? null;

  const exactDefault = (): ModelInfo | null =>
    defaultModel ? findInfo(defaultModel.provider, defaultModel.id) : null;

  const pick = (...candidates: (ModelInfo | null)[]): ComputerUseModelSelection | null => {
    for (const candidate of candidates) {
      if (candidate) return toSelection(candidate, DEFAULT_COMPUTER_USE_THINKING_EFFORT, true);
    }
    return null;
  };

  const helium = (provider: "google" | "openrouter") =>
    findInfo(provider, provider === "google" ? GEMINI_COMPUTER_USE_MODEL : `google/${GEMINI_COMPUTER_USE_MODEL}`);
  const hydrogen = (provider: "google" | "openrouter") =>
    findInfo(provider, provider === "google" ? "gemini-4-hydrogen" : "google/gemini-4-hydrogen") ??
    findInfo(provider, (m) => /gemini.*hydrogen/i.test(m.id));

  // A provider may still be rolling out Helium. Prefer staying on the user's Gemini route.
  if (defaultModel?.provider === "google") {
    return pick(helium("google"), hydrogen("google"), helium("openrouter"), hydrogen("openrouter"), exactDefault());
  }
  if (defaultModel?.provider === "openrouter" && /^~?google\/gemini/i.test(defaultModel.id)) {
    return pick(helium("openrouter"), hydrogen("openrouter"), helium("google"), hydrogen("google"), exactDefault());
  }

  if (
    defaultModel?.provider === "openai" ||
    (defaultModel?.provider === "openrouter" && /^~?openai\/gpt/i.test(defaultModel.id))
  ) {
    if (defaultModel.provider === "openai") {
      return pick(
        findInfo("openai", "gpt-6.1-terra"),
        findInfo("openai", "gpt-6.1-sol"),
        findInfo("openai", (m) => /^gpt/i.test(m.id)),
        firstIn("openai"),
        findInfo("openrouter", "openai/gpt-6.1-terra"),
        findInfo("openrouter", "~openai/gpt-sol-latest"),
        findInfo("openrouter", (m) => /openai\/gpt/i.test(m.id)),
      );
    }
    return pick(
      findInfo("openrouter", "openai/gpt-6.1-terra"),
      findInfo("openrouter", "~openai/gpt-sol-latest"),
      findInfo("openrouter", (m) => /openai\/gpt/i.test(m.id)),
      findInfo("openai", "gpt-6.1-terra"),
      findInfo("openai", "gpt-6.1-sol"),
      findInfo("openai", (m) => /^gpt/i.test(m.id)),
      exactDefault(),
    );
  }

  if (
    defaultModel?.provider === "claude-code" ||
    defaultModel?.provider === "anthropic" ||
    (defaultModel?.provider === "openrouter" && /^~?anthropic\/claude/i.test(defaultModel.id))
  ) {
    if (defaultModel.provider === "claude-code") {
      return pick(
        findInfo("claude-code", "sonnet"),
        findInfo("claude-code", (m) => /sonnet/i.test(m.id)),
        firstIn("claude-code"),
        findInfo("anthropic", "claude-sonnet-5-5"),
        findInfo("anthropic", (m) => /sonnet/i.test(m.id)),
      );
    }
    if (defaultModel.provider === "anthropic") {
      return pick(
        findInfo("anthropic", "claude-sonnet-5-5"),
        findInfo("anthropic", (m) => /sonnet/i.test(m.id)),
        firstIn("anthropic"),
        findInfo("claude-code", "sonnet"),
        findInfo("claude-code", (m) => /sonnet/i.test(m.id)),
      );
    }
    return pick(
      findInfo("openrouter", "~anthropic/claude-sonnet-latest"),
      findInfo("openrouter", (m) => /anthropic\/claude-sonnet/i.test(m.id)),
      findInfo("anthropic", "claude-sonnet-5-5"),
      findInfo("anthropic", (m) => /sonnet/i.test(m.id)),
      findInfo("claude-code", "sonnet"),
      findInfo("claude-code", (m) => /sonnet/i.test(m.id)),
      exactDefault(),
    );
  }

  // Keep offline local-model chats strictly offline unless the user picks another model explicitly.
  if (defaultModel?.provider === "local") {
    return pick(exactDefault(), firstIn("local"));
  }

  return pick(
    helium("openrouter"),
    helium("google"),
    hydrogen("openrouter"),
    hydrogen("google"),
    findInfo("openai", "gpt-6.1-terra"),
    findInfo("openai", "gpt-6.1-sol"),
    findInfo("openai", (m) => /^gpt/i.test(m.id)),
    findInfo("anthropic", "claude-sonnet-5-5"),
    findInfo("anthropic", (m) => /sonnet/i.test(m.id)),
    findInfo("claude-code", "sonnet"),
    findInfo("claude-code", (m) => /sonnet/i.test(m.id)),
    exactDefault(),
    ready[0]?.models[0] ?? null,
  );
}

/**
 * Resolves the effective Computer Use model and clamped thinking effort from the saved
 * plugin settings (`computerUseModel` / `computerUseThinkingEffort`) and connected providers.
 * Local-only chats (`defaultModel.provider === "local"`) stay strictly local unless the explicit
 * override is itself a local model.
 */
export function resolveComputerUseSelection(
  settings: { computerUseModel?: ModelRef | null; computerUseThinkingEffort?: ThinkingEffort },
  defaultModel: ModelRef | null | undefined,
  providers: readonly ProviderInfo[],
): ComputerUseModelSelection | null {
  const ready = providers.filter((p) => p.status === "ready" && p.models.length > 0);
  if (ready.length === 0) return null;
  const desiredEffort = settings.computerUseThinkingEffort ?? DEFAULT_COMPUTER_USE_THINKING_EFFORT;
  const localOnly = defaultModel?.provider === "local";

  if (settings.computerUseModel && (!localOnly || settings.computerUseModel.provider === "local")) {
    const p = ready.find((item) => item.id === settings.computerUseModel!.provider);
    const info = p?.models.find((m) => m.id === settings.computerUseModel!.id);
    if (info) {
      return toSelection(info, desiredEffort, false);
    }
  }

  const recommended = recommendComputerUseModel(defaultModel, ready);
  if (!recommended) return null;
  const p = ready.find((item) => item.id === recommended.model.provider);
  const info = p?.models.find((m) => m.id === recommended.model.id);
  return info ? toSelection(info, desiredEffort, true) : { ...recommended, recommended: true };
}

/**
 * Resolves an optional paired escalation model for difficult screens.
 * Never escalates a local-only chat to a cloud provider, and never returns the same model as `primaryModel`.
 */
export function resolveComputerUseEscalation(
  settings: { computerUseEscalationModel?: ModelRef | null },
  primaryModel: ModelRef | null | undefined,
  providers: readonly ProviderInfo[],
): ComputerUseModelSelection | null {
  if (!primaryModel || primaryModel.provider === "local") return null;
  const ref = settings.computerUseEscalationModel;
  if (!ref || ref.provider === "local") return null;
  if (ref.provider === primaryModel.provider && ref.id === primaryModel.id) return null;
  const p = providers.find((item) => item.status === "ready" && item.id === ref.provider);
  const info = p?.models.find((m) => m.id === ref.id);
  if (!info) return null;
  return toSelection(info, "medium", false);
}
