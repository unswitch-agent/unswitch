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

  if (
    defaultModel?.provider === "google" ||
    (defaultModel?.provider === "openrouter" && /^google\/gemini/i.test(defaultModel.id))
  ) {
    if (defaultModel.provider === "openrouter") {
      return pick(
        findInfo("openrouter", "google/gemini-4-hydrogen"),
        findInfo("openrouter", (m) => /gemini.*hydrogen/i.test(m.id)),
        findInfo("google", "gemini-4-hydrogen"),
        findInfo("google", (m) => /gemini.*hydrogen/i.test(m.id)),
        exactDefault(),
      );
    }
    return pick(
      findInfo("google", "gemini-4-hydrogen"),
      findInfo("google", (m) => /gemini.*hydrogen/i.test(m.id)),
      findInfo("openrouter", "google/gemini-4-hydrogen"),
      findInfo("openrouter", (m) => /gemini.*hydrogen/i.test(m.id)),
      exactDefault(),
    );
  }

  if (
    defaultModel?.provider === "openai" ||
    (defaultModel?.provider === "openrouter" && /^~?openai\/gpt/i.test(defaultModel.id))
  ) {
    if (defaultModel.provider === "openai") {
      return pick(
        findInfo("openai", "gpt-6.1-sol"),
        findInfo("openai", (m) => /^gpt/i.test(m.id)),
        firstIn("openai"),
        findInfo("openrouter", "~openai/gpt-sol-latest"),
        findInfo("openrouter", (m) => /openai\/gpt/i.test(m.id)),
      );
    }
    return pick(
      findInfo("openrouter", "~openai/gpt-sol-latest"),
      findInfo("openrouter", (m) => /openai\/gpt/i.test(m.id)),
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
    findInfo("openrouter", "google/gemini-4-hydrogen"),
    findInfo("openrouter", (m) => /gemini.*hydrogen/i.test(m.id)),
    findInfo("google", "gemini-4-hydrogen"),
    findInfo("google", (m) => /gemini.*hydrogen/i.test(m.id)),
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
 */
export function resolveComputerUseSelection(
  settings: { computerUseModel?: ModelRef | null; computerUseThinkingEffort?: ThinkingEffort },
  defaultModel: ModelRef | null | undefined,
  providers: readonly ProviderInfo[],
): ComputerUseModelSelection | null {
  const ready = providers.filter((p) => p.status === "ready" && p.models.length > 0);
  if (ready.length === 0) return null;
  const desiredEffort = settings.computerUseThinkingEffort ?? DEFAULT_COMPUTER_USE_THINKING_EFFORT;

  if (settings.computerUseModel) {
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
