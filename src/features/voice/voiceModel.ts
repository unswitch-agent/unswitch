// Which model to talk with. Someone who talks waits for every answer, so voice suggests a quick model at low effort. It never
// changes the model by itself: another provider would get the conversation, and that is the person's choice. A chat that only
// uses a model on this computer gets no suggestion.
import { heliumIn } from "../../../shared/helium.ts";
import { clampEffortForModel, type ModelInfo, type ModelRef, type ProviderInfo, THINKING_EFFORTS, type ThinkingEffort } from "../../../shared/types/models.ts";

/** Quick models that still use tools well, by provider. The first is suggested. Someone who uses another of them has a quick one already. */
const QUICK: ReadonlyMap<string, readonly string[]> = new Map([
  ["google", ["gemini-helium"]],
  ["openai", ["gpt-6.1-terra", "gpt-6-luna"]],
  ["anthropic", ["claude-haiku-5-5"]],
  ["claude-code", ["haiku"]],
]);
/** The same through OpenRouter, by who makes the model. */
const ROUTED: ReadonlyMap<string, readonly string[]> = new Map([
  ["google", ["google/gemini-helium"]],
  ["openai", ["openai/gpt-6.1-terra", "~openai/gpt-terra-latest", "openai/gpt-6-luna", "~openai/gpt-luna-latest"]],
  ["anthropic", ["anthropic/claude-haiku-5.5", "~anthropic/claude-haiku-latest"]],
]);
/** @internal */
export const suggestions: readonly ModelRef[] = [...QUICK].flatMap(([provider, ids]) => ids.map(id => ({ provider, id })))
  .concat([...ROUTED.values()].flat().map(id => ({ provider: "openrouter", id })));
const maker = (id: string) => id.replace(/^~/, "").split("/", 1)[0] ?? "";
const quickIds = ({ provider, id }: ModelRef) => (provider === "openrouter" ? ROUTED.get(maker(id)) : QUICK.get(provider)) ?? [];

const offered = (providers: readonly ProviderInfo[], { provider, id }: ModelRef) =>
  providers.find(item => item.id === provider && item.status === "ready")?.models.find(model => model.id === id);
/** OpenRouter puts the maker in front, which says nothing new next to the model. */
export const shortName = (name: string) => name.replace(/^[^:]+: /, "");
/** What people call it aloud: “Helium”, “Terra” or “Haiku”, without the family and the version. */
export const spokenName = (name: string) => name.replace(/^\S+ /, "").replace(/ [\d.]+$/, "");

/** The quick model from the same maker as this one. Where there is none, it is Gemini Helium, for those who can use it. */
export function quickModel(model: ModelRef | null | undefined, providers: readonly ProviderInfo[]): ModelInfo | undefined {
  if (model?.provider === "local" || providers.find(({ id }) => id === model?.provider)?.localOnly) return undefined;
  const [own] = model ? quickIds(model) : [];
  // Someone who reaches their models through OpenRouter stays there.
  const [first, then] = model?.provider === "openrouter" ? ["openrouter", "google"] as const : ["google", "openrouter"] as const;
  const same = model && own ? offered(providers, { provider: model.provider, id: own }) : undefined;
  // What goes through OpenRouter is only suggested while someone there answers without keeping it. Helium isn't listed otherwise.
  return (same?.provider === "openrouter" && !same.noRetention ? undefined : same) ?? heliumIn(first, providers) ?? heliumIn(then, providers);
}

export interface QuickModel { model: ModelRef; effort: ThinkingEffort | null; name: string; /** Who would get the conversation and doesn't have it yet. */ newcomer?: string }
/** `switch`: another model. `effort`: the same model that thinks for less long. `connect`: no provider with a quick one is set up. */
export type VoiceSuggestion = { kind: "switch" | "effort" } & QuickModel | { kind: "connect" };

export function suggestForVoice(model: ModelRef | null | undefined, effort: ThinkingEffort, providers: readonly ProviderInfo[]): VoiceSuggestion | undefined {
  if (model?.provider === "local" || providers.find(({ id }) => id === model?.provider)?.localOnly) return undefined;
  const same = !!model && quickIds(model).includes(model.id), info = same ? offered(providers, model) : quickModel(model, providers);
  if (!info) return !same && providers.some(provider => provider.status === "ready") ? { kind: "connect" } : undefined;
  const least = clampEffortForModel("low", info.thinkingLevels) ?? null;
  if (same && (!least || THINKING_EFFORTS.indexOf(effort) <= THINKING_EFFORTS.indexOf(least))) return undefined;
  const stays = info.provider === model?.provider && (info.provider !== "openrouter" || maker(info.id) === maker(model.id));
  return {
    kind: same ? "effort" : "switch", model: { provider: info.provider, id: info.id }, effort: least, name: shortName(info.name),
    ...(stays ? {} : { newcomer: providers.find(provider => provider.id === info.provider)?.name ?? info.provider }),
  };
}
