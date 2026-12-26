// Which model to talk with. Someone who talks waits for every answer, so voice suggests a quick model at low effort. It never
// changes the model by itself: another provider would get the conversation, and that is the person's choice. A chat that only
// uses a model on this computer gets no suggestion.
import { type HeliumProvider, heliumIn } from "../../../shared/helium.ts";
import { clampEffortForModel, type ModelRef, type ProviderInfo, THINKING_EFFORTS, type ThinkingEffort } from "../../../shared/types/models.ts";

export interface QuickModel { model: ModelRef; effort: ThinkingEffort | null; provider: string }
/** `switch`: another model. `effort`: the same model that thinks for less long. `connect`: no provider with it is set up. */
export type VoiceSuggestion = { kind: "switch" | "effort" } & QuickModel | { kind: "connect" };

const low = (levels?: readonly ThinkingEffort[]) => clampEffortForModel("low", levels) ?? null;

export function suggestForVoice(model: ModelRef | null | undefined, effort: ThinkingEffort, providers: readonly ProviderInfo[]): VoiceSuggestion | undefined {
  const own = providers.find(provider => provider.id === model?.provider);
  if (model?.provider === "local" || own?.localOnly) return undefined;
  // Someone who reaches their models through OpenRouter stays there.
  const order: HeliumProvider[] = model?.provider === "openrouter" ? ["openrouter", "google"] : ["google", "openrouter"];
  const [quick] = order.flatMap(provider => heliumIn(provider, providers) ?? []);
  if (!quick) return providers.some(provider => provider.status === "ready") ? { kind: "connect" } : undefined;
  const same = model && order.flatMap(provider => heliumIn(provider, providers) ?? []).find(({ provider, id }) => provider === model.provider && id === model.id);
  const info = same ?? quick, least = low(info.thinkingLevels);
  if (same && (!least || THINKING_EFFORTS.indexOf(effort) <= THINKING_EFFORTS.indexOf(least))) return undefined;
  return {
    kind: same ? "effort" : "switch", model: { provider: info.provider, id: info.id }, effort: least,
    provider: providers.find(provider => provider.id === info.provider)?.name ?? info.provider,
  };
}
