import type { ModelInfo, ModelRef } from "../../shared/types.ts";
import { getModelProvider, isLocalOnlyProvider } from "../core/providers.ts";
import { GOOGLE_HELIUM_ID } from "../models/google-models.ts";
import { OPENROUTER_HELIUM_ID } from "../models/openrouter-models.ts";

const google = { provider: "google", id: GOOGLE_HELIUM_ID };
const openrouter = { provider: "openrouter", id: OPENROUTER_HELIUM_ID };

/** Offer a model for supervised browsing without changing the chat's own selection. */
export async function hostedBrowserModel(current: ModelRef): Promise<ModelInfo | undefined> {
  if (current.provider === "local" || isLocalOnlyProvider(current.provider) ||
      current.id === GOOGLE_HELIUM_ID || current.id === OPENROUTER_HELIUM_ID) return;

  const routes = current.provider === "openrouter" ? [openrouter, google] : [google, openrouter];
  for (const { provider, id } of routes) {
    try {
      // The ready provider list includes OpenRouter Helium only after broker ZDR confirmation.
      const info = await getModelProvider(provider)?.listInfo();
      if (info?.status !== "ready") continue;
      const model = info.models.find(m => m.provider === provider && m.id === id);
      if (model) return model;
    } catch {
      // An unavailable provider must not interrupt browsing with the current model.
    }
  }
}
