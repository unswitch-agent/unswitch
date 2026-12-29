// Resolves which model runs work outside the chat itself: Today, memory review, schedule drafting and
// context compaction. It always stays on the chat's own provider, so no new company receives the content.

import type { ModelRef } from "../../shared/types.ts";
import { knownModel } from "../core/providers.ts";
import { GOOGLE_HELIUM_ID } from "../models/google-models.ts";
import { isOpenRouterFreeModelId, OPENROUTER_HELIUM_ID, openRouterHeliumConfirmed } from "../models/openrouter-models.ts";
import type { UserState } from "../store/db.ts";

/** One model per provider, never a list of fallbacks. Settings names it, and a saved permission names it too:
 * quietly moving to a different model would ask for permission again for something nobody chose. */
const RECOMMENDED: Readonly<Record<string, string>> = {
  anthropic: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  google: GOOGLE_HELIUM_ID,
  mistral: "mistral-small-latest",
  openrouter: OPENROUTER_HELIUM_ID,
  trustedrouter: "anthropic/claude-haiku-5.5",
  "claude-code": "haiku",
};

/** The faster model Settings recommends for a provider, or undefined while there is none it can use. */
export function recommendedFasterModel(provider: string): string | undefined {
  if (provider === "openrouter" && !openRouterHeliumConfirmed()) return undefined;
  const id = Object.hasOwn(RECOMMENDED, provider) ? RECOMMENDED[provider] : undefined;
  return id && knownModel({ provider, id })?.id;
}

/** The user's own pick when it is on this provider, otherwise the recommendation, otherwise the chat's model. */
export function resolveBackgroundModel(state: UserState, active: ModelRef): ModelRef {
  const { backgroundModelTier, backgroundModel } = state.settings;
  if (backgroundModelTier !== "fast") return active;
  if (backgroundModel?.provider === active.provider) return knownModel(backgroundModel) ?? active;
  if (active.provider === "openrouter" && isOpenRouterFreeModelId(active.id)) return active;
  const id = recommendedFasterModel(active.provider);
  return id ? { provider: active.provider, id } : active;
}
