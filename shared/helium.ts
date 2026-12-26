// Gemini Helium, which answers quickly at low effort. It is suggested where someone waits for every answer: Computer Use and
// voice. Google offers it directly, and OpenRouter passes it on.
import type { ModelInfo, ProviderInfo } from "./types/models.ts";

export const HELIUM_ID = "gemini-helium";
export type HeliumProvider = "google" | "openrouter";

/** Helium with this provider, when that one is ready to use. */
export function heliumIn(provider: HeliumProvider, providers: readonly ProviderInfo[]): ModelInfo | undefined {
  const id = provider === "google" ? HELIUM_ID : `google/${HELIUM_ID}`;
  return providers.find(item => item.id === provider && item.status === "ready")?.models.find(model => model.id === id);
}
