// Resolves which model executes background assistant tasks (memory review, schedule drafting,
// context compaction). Always stays strictly on the same already-approved provider as the chat.

import type { ModelRef } from "../../shared/types.ts";
import { knownModel } from "../core/providers.ts";
import { isOpenRouterFreeModelId } from "../models/openrouter-models.ts";
import type { UserState } from "../store/db.ts";

function fastCandidateIds(provider: string, activeId: string): readonly string[] {
  switch (provider) {
    case "anthropic":
      return ["claude-haiku-5-5", "claude-haiku-4-5"];
    case "openai":
      return ["gpt-6-astra", "gpt-6-luna", "gpt-5-mini"];
    case "google":
      return ["gemini-3.8-flash", "gemini-4-hydrogen"];
    case "claude-code":
      return ["haiku"];
    case "openrouter":
      if (activeId.includes("anthropic")) {
        return ["~anthropic/claude-haiku-latest", "anthropic/claude-haiku-4-5", "google/gemini-4-hydrogen"];
      }
      if (activeId.includes("openai")) {
        return ["openai/gpt-6-astra", "google/gemini-4-hydrogen"];
      }
      return ["google/gemini-4-hydrogen", "google/gemini-3.8-flash"];
    default:
      return [];
  }
}

/**
 * Returns the model to use for non-chat background work under `state.settings.backgroundModelTier`.
 * Never crosses to a different provider than `active`.
 */
export function resolveBackgroundModel(state: UserState, active: ModelRef): ModelRef {
  if (state.settings.backgroundModelTier !== "fast") return active;
  if (active.provider === "openrouter" && isOpenRouterFreeModelId(active.id)) return active;
  for (const id of fastCandidateIds(active.provider, active.id)) {
    if (id === active.id) return active;
    const resolved = knownModel({ provider: active.provider, id });
    if (resolved && resolved.provider === active.provider) return resolved;
  }
  return active;
}
