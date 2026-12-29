// TrustedRouter: open and closed models behind one API key, limited here to Zero Data Retention routes.
// Docs: https://trustedrouter.com/docs

import { createProvider, envApiKeyAuth, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { BRAND, brandCopy } from "../../shared/brand.ts";
import { withOpenRouterZdrModel } from "./openrouter-models.ts";

const BASE_URL = "https://api.trustedrouter.com/v1";
/** Picks among models with a Zero Data Retention route for each request. */
export const TRUSTEDROUTER_ZDR_ID = "trustedrouter/zdr";

/** Prices once a prompt, with its cached part, is longer than `above` tokens. */
type LongPrompt = readonly [above: number, input: number, output: number, cacheRead: number];
type Row = readonly [id: string, input: number, output: number, cacheRead: number, contextWindow: number, maxTokens: number,
  images: boolean, longPrompt?: LongPrompt];

/**
 * Models with a route that has Zero Data Retention, takes tools and fits at least 128K tokens, all on that same route.
 * A model's own row in TrustedRouter's list mixes in routes that Unswitch never allows, so every figure here comes from
 * https://api.trustedrouter.com/v1/models/{id}/endpoints, read on 2026-12-29, and only from the routes that qualify:
 * - Prices, in US dollars per million tokens, are those of the cheapest one. Without a cache price, a cached token costs the same as any other.
 * - The context window is the largest one, and the output limit leaves at least a tenth of it for the prompt.
 * - Images need every one of them: TrustedRouter doesn't look at images when it picks a route for a named model.
 */
const ROWS: readonly Row[] = [
  ["anthropic/claude-haiku-5.5", 0.11605, 0.58025, 0.011605, 1000000, 128000, true, [100000, 0.58025, 2.90125, 0.058025]],
  ["anthropic/claude-opus-5.5", 4.642, 23.21, 0.2321, 1000000, 128000, true],
  ["anthropic/claude-sonnet-4.6", 3.165, 15.825, 0.3165, 1000000, 128000, true],
  ["anthropic/claude-sonnet-5.5", 2.321, 11.605, 0.11605, 1000000, 128000, true],
  ["deepseek/deepseek-r1-0528", 1.055, 2.769375, 1.055, 131072, 32768, false],
  ["deepseek/deepseek-v3.2", 0.9495, 1.688, 0.9495, 131072, 117964, false],
  ["deepseek/deepseek-v4-flash", 0.1477, 0.2954, 0.07385, 1048576, 393216, false],
  ["deepseek/deepseek-v4-pro", 0.2954, 4.1778, 0.04642, 1048576, 393216, false],
  ["deepseek/deepseek-v4-pro-0813", 1.3926, 4.1778, 0.13926, 1048576, 262144, false],
  ["deepseek/deepseek-v4.1-flash", 0.20045, 0.68575, 0.01266, 1048576, 943718, false],
  ["deepseek/deepseek-v4.1-flash-1017", 0.07385, 0.5275, 0.01, 1048576, 943718, true],
  ["google/gemini-2.5-flash-lite", 0.1055, 0.422, 0.01055, 1048576, 65536, true],
  ["google/gemma-3-12b-it", 0.36925, 0.47475, 0.05275, 131072, 16384, false],
  ["google/gemma-4-26b-a4b-it", 0.0422, 0.15403, 0.011394, 262144, 235929, false],
  ["google/gemma-4-31b-it", 0.1266, 0.3798, 0.1266, 262144, 16384, false],
  ["meta-llama/llama-3.3-70b-instruct", 0.2321, 0.5275, 0.11605, 131072, 32768, false],
  ["minimax/minimax-m2.5", 0.311225, 1.266, 0.311225, 196608, 65536, false],
  ["minimax/minimax-m2.7", 0.3165, 1.266, 0.3165, 196608, 32768, false],
  ["minimax/minimax-m3", 0.28485, 1.1605, 0.0844, 524288, 471859, true],
  ["minimax/minimax-m3.1-flash", 0.15825, 0.633, 0.015825, 1048576, 524288, false],
  ["mistralai/mistral-small-3.1-24b-instruct", 0.370305, 0.585525, 0.370305, 128000, 102400, false],
  ["moonshotai/kimi-k2.5", 0.633, 3.165, 0.1055, 262144, 235929, true],
  ["moonshotai/kimi-k2.6", 0.60135, 3.59755, 0.1477, 262144, 235929, false],
  ["moonshotai/kimi-k2.7-code", 0.66465, 3.6925, 0.15825, 262144, 235929, true],
  ["moonshotai/kimi-k3", 0.20045, 15.825, 0.19201, 1048576, 943718, false],
  ["moonshotai/kimi-k3.1-pro", 1.899, 9.495, 0.1899, 1048576, 943718, true],
  ["nvidia/nemotron-3.5-super-vl", 0.3165, 0.9495, 0.3165, 1048576, 943718, true],
  ["openai/gpt-4.1", 2.11, 8.44, 0.5275, 1047576, 32768, false],
  ["openai/gpt-4.1-mini", 0.422, 1.688, 0.1055, 1047576, 32768, false],
  ["openai/gpt-4o", 2.6375, 10.55, 1.31875, 128000, 16384, false],
  ["openai/gpt-4o-mini", 0.15825, 0.633, 0.079125, 128000, 16384, false],
  ["openai/gpt-5.1", 1.31875, 10.55, 0.131875, 400000, 128000, true],
  ["openai/gpt-5.2", 1.84625, 14.77, 0.184625, 400000, 128000, true],
  ["openai/gpt-5.4-mini", 0.79125, 4.7475, 0.079125, 400000, 128000, true],
  ["openai/gpt-oss-120b", 0.1055, 0.5275, 0.1055, 131072, 117964, false],
  ["openai/gpt-oss-20b", 0.03165, 0.15825, 0.0211, 131072, 117964, false],
  ["qwen/qwen3-30b-a3b-instruct-2507", 0.1055, 0.3165, 0.1055, 262144, 235929, false],
  ["qwen/qwen3-coder-next", 0.11605, 0.844, 0.052223, 262144, 235929, false],
  ["qwen/qwen3-next-80b-a3b-instruct", 0.1055, 1.1605, 0.07385, 262144, 16384, false],
  ["qwen/qwen3-vl-235b-a22b-instruct", 0.22155, 2.0045, 0.1055, 262144, 235929, false],
  ["qwen/qwen3-vl-30b-a3b-instruct", 0.15825, 0.5275, 0.15825, 262144, 16384, true],
  ["qwen/qwen3-vl-8b-instruct", 0.26375, 0.79125, 0.1266, 262144, 235929, false],
  ["qwen/qwen3.5-35b-a3b", 0.15825, 1.055, 0.05275, 262144, 81920, false],
  ["qwen/qwen3.5-397b-a17b", 0.58025, 3.6925, 0.58025, 262144, 235929, true],
  ["qwen/qwen3.6-27b", 0.15825, 1.42425, 0.079125, 262144, 32768, false],
  ["qwen/qwen3.6-35b-a3b", 0.1055, 0.9495, 0.026375, 262144, 65536, false],
  ["qwen/qwen3.8-2.4t-a95b", 1.055, 4.22, 1.055, 262144, 235929, false],
  ["qwen/qwen4-35b-a3b", 0.03165, 0.1899, 0.01, 1048576, 131072, true],
  ["thinkingmachines/inkling-2-mini", 0.0633, 0.2532, 0.029941, 262144, 65536, true],
  ["thinkingmachines/inkling-2-small", 0.3165, 1.055, 0.03165, 1048576, 40960, true],
  ["x-ai/grok-4.20", 1.31875, 2.6375, 0.211, 2000000, 1800000, true, [199999, 2.6375, 5.275, 0.422]],
  ["x-ai/grok-4.3", 1.31875, 2.6375, 0.211, 1000000, 900000, true, [199999, 2.6375, 5.275, 0.422]],
  ["x-ai/grok-4.5", 2.11, 6.33, 0.3165, 500000, 450000, true, [199999, 4.22, 12.66, 0.633]],
  ["x-ai/grok-4.6", 2.11, 6.33, 0.5275, 500000, 450000, true, [199999, 4.22, 12.66, 1.055]],
  ["x-ai/grok-4.7", 2.11, 6.33, 0.5275, 500000, 450000, true, [199999, 4.22, 12.66, 1.055]],
  ["z-ai/glm-4.6", 0.45365, 1.84625, 0.0844, 198000, 131072, false],
  ["z-ai/glm-4.7", 0.422, 1.84625, 0.0844, 202752, 131072, false],
  ["z-ai/glm-4.7-flash", 0.063828, 0.422, 0.063828, 131072, 117964, false],
  ["z-ai/glm-5.1", 2.05725, 6.541, 0.32916, 202752, 65535, false],
  ["z-ai/glm-5.2", 1.42425, 4.48375, 0.142425, 1048576, 131072, false],
  ["z-ai/glm-5.3", 0.1899, 1.477, 0.18779, 1048576, 131072, false],
  ["z-ai/glm-5.3-flash", 0.026375, 0.07385, 0.026375, 1048576, 131072, false],
  ["z-ai/glm-5.4", 1.25545, 3.9457, 0.233155, 1048576, 131072, false],
];

const headers = { "HTTP-Referer": BRAND.websiteUrl, "X-Title": brandCopy("en").name };

/** TrustedRouter refuses `prompt_cache_retention`, and its Zero Data Retention routes for Claude refuse a one-hour cache. */
const SHORT_CACHE_ONLY = { supportsLongCacheRetention: false };

/** OpenAI refuses tools together with thinking for this model on Chat Completions, the only API used here. */
const NO_THINKING = new Set(["openai/gpt-5.4-mini"]);

const isClaude = (id: string) => id.startsWith("anthropic/");
/** Unswitch asks only Claude to write a cache, which costs 1.25 times the input price. */
const rates = (id: string, input: number, output: number, cacheRead: number) =>
  ({ input, output, cacheRead, cacheWrite: isClaude(id) ? input * 1.25 : 0 });

function catalog(): Model<"openai-completions">[] {
  // Both services use the same model IDs, so names and thinking levels come from Pi's OpenRouter catalog.
  const known = new Map(openrouterProvider().getModels().map(m => [m.id, m]));
  const models = ROWS.flatMap(([id, input, output, cacheRead, contextWindow, maxTokens, images, longPrompt]): Model<"openai-completions">[] => {
    const base = known.get(id);
    if (!base) return [];
    return [{
      type: "chat", id, name: base.name, api: "openai-completions", provider: "trustedrouter", baseUrl: BASE_URL, headers,
      reasoning: base.reasoning && !NO_THINKING.has(id), thinkingLevelMap: base.thinkingLevelMap, input: images ? ["text", "image"] : ["text"], inputLimits: base.inputLimits,
      cost: {
        ...rates(id, input, output, cacheRead),
        ...(longPrompt ? { tiers: [{ inputTokensAbove: longPrompt[0], ...rates(id, longPrompt[1], longPrompt[2], longPrompt[3]) }] } : {}),
      },
      contextWindow, maxTokens,
      compat: {
        ...(base.api === "openai-completions" ? (base as Model<"openai-completions">).compat : {}),
        thinkingFormat: "openrouter",
        sendSessionAffinityHeaders: true,
        sessionAffinityFormat: "openrouter",
        ...(isClaude(id) ? { cacheControlFormat: "anthropic" as const } : {}),
        ...SHORT_CACHE_ONLY,
      },
    }];
  });
  models.push({
    type: "chat", id: TRUSTEDROUTER_ZDR_ID, name: "TrustedRouter ZDR", api: "openai-completions", provider: "trustedrouter",
    baseUrl: BASE_URL, headers, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_048_576, maxTokens: 65_536, compat: SHORT_CACHE_ONLY,
  });
  return models.map(withOpenRouterZdrModel);
}

export function buildTrustedRouterProvider(): Provider<"openai-completions"> {
  return createProvider({
    id: "trustedrouter",
    name: "TrustedRouter",
    baseUrl: BASE_URL,
    auth: { apiKey: envApiKeyAuth("TrustedRouter API key", ["TRUSTEDROUTER_API_KEY"]) },
    models: catalog(),
    api: openAICompletionsApi(),
  });
}
