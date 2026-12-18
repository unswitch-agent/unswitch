// OpenRouter Strict Zero Data Retention (ZDR) configuration & model filtering.
// Docs: https://openrouter.ai/docs/guides/features/zdr

import type { Model, Provider } from "@earendil-works/pi-ai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { isRecord } from "../../shared/record.ts";
import type { ModelInfo } from "../../shared/types.ts";

export const OPENROUTER_ZDR_ENDPOINTS_URL = "https://openrouter.ai/api/v1/endpoints/zdr";
export const OPENROUTER_HELIUM_ID = "google/gemini-helium";
export const OPENROUTER_ZDR_ROUTING = Object.freeze({
  zdr: true,
  data_collection: "deny",
} as const);

/**
 * Forces OpenRouter Zero Data Retention routing (`provider: { zdr: true, data_collection: "deny" }`)
 * on every outbound request payload (both OpenAI chat completions and Anthropic messages formats).
 */
export function enforceOpenRouterZdrPayload(payload: unknown, api?: string): unknown {
  if (!isRecord(payload)) return payload;
  const existingProvider = isRecord(payload.provider) ? payload.provider : {};
  const next: Record<string, unknown> = {
    ...payload,
    provider: {
      ...existingProvider,
      ...OPENROUTER_ZDR_ROUTING,
    },
  };
  if (api === "openai-completions" || (!api && !("anthropic_version" in payload))) {
    next.store = false;
  }
  return next;
}

/** Stamps ZDR defaults onto OpenAI-compatible OpenRouter catalog entries. */
export function withOpenRouterZdrModel<TModel extends { api: string }>(model: TModel): TModel {
  if (model.api !== "openai-completions") return model;
  const typed = model as unknown as Model<"openai-completions">;
  const compat = typed.compat ?? {};
  return {
    ...model,
    compat: {
      ...compat,
      supportsStore: true,
      openRouterRouting: {
        ...compat.openRouterRouting,
        ...OPENROUTER_ZDR_ROUTING,
      },
    },
  } as unknown as TModel;
}

const OPENROUTER_GEMINI_4_THINKING_LEVELS: Model<"openai-completions">["thinkingLevelMap"] = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
};

const OPENROUTER_GEMINI_4_COMPAT: Model<"openai-completions">["compat"] = {
  supportsDeveloperRole: false,
  thinkingFormat: "openrouter",
  supportsStrictMode: true,
  sendSessionAffinityHeaders: true,
};

const OPENROUTER_GEMINI_4_INPUT_LIMITS: Model<"openai-completions">["inputLimits"] = {
  images: {
    resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 },
  },
};

/** Latest Gemini models on OpenRouter added on top of Pi's bundled catalog until upstream includes them. */
export const EXTRA_OPENROUTER_MODELS: readonly Model<"openai-completions">[] = [
  {
    type: "chat",
    id: "google/gemini-4-neon",
    name: "Google: Gemini 4 Neon",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    thinkingLevelMap: OPENROUTER_GEMINI_4_THINKING_LEVELS,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    compat: OPENROUTER_GEMINI_4_COMPAT,
    inputLimits: OPENROUTER_GEMINI_4_INPUT_LIMITS,
  },
  {
    type: "chat",
    id: "google/gemini-4-carbon",
    name: "Google: Gemini 4 Carbon",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    thinkingLevelMap: OPENROUTER_GEMINI_4_THINKING_LEVELS,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    compat: OPENROUTER_GEMINI_4_COMPAT,
    inputLimits: OPENROUTER_GEMINI_4_INPUT_LIMITS,
  },
  {
    type: "chat",
    id: OPENROUTER_HELIUM_ID,
    name: "Google: Gemini Helium",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    thinkingLevelMap: { ...OPENROUTER_GEMINI_4_THINKING_LEVELS, minimal: "minimal", xhigh: "xhigh" },
    input: ["text", "image"],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    compat: OPENROUTER_GEMINI_4_COMPAT,
    inputLimits: OPENROUTER_GEMINI_4_INPUT_LIMITS,
  },
  {
    type: "chat",
    id: "google/gemini-4-hydrogen",
    name: "Google: Gemini 4 Hydrogen",
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    thinkingLevelMap: OPENROUTER_GEMINI_4_THINKING_LEVELS,
    input: ["text", "image"],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    compat: OPENROUTER_GEMINI_4_COMPAT,
    inputLimits: OPENROUTER_GEMINI_4_INPUT_LIMITS,
  },
];

/** Wraps Pi's OpenRouter provider so every catalog entry advertises Zero Data Retention routing defaults. */
export function buildOpenRouterProvider(): Provider<"anthropic-messages" | "openai-completions"> {
  const base = openrouterProvider();
  return {
    ...base,
    getModels: () => {
      const list = base.getModels();
      const existing = new Set(list.map((m) => m.id));
      const additions = EXTRA_OPENROUTER_MODELS.filter((m) => !existing.has(m.id));
      const merged = additions.length ? [...additions, ...list] : list;
      return merged.map((m) => withOpenRouterZdrModel(m));
    },
    getAllModels: () => {
      const list = base.getAllModels?.() ?? base.getModels();
      const existingChatIds = new Set(list.filter((m) => !m.type || m.type === "chat").map((m) => m.id));
      const additions = EXTRA_OPENROUTER_MODELS.filter((m) => !existingChatIds.has(m.id));
      const merged = additions.length ? [...additions, ...list] : list;
      return merged.map((m) => withOpenRouterZdrModel(m));
    },
  };
}

/** Parses model identifiers out of OpenRouter's `GET /api/v1/endpoints/zdr` payload. */
export function extractOpenRouterZdrIds(body: unknown): Set<string> {
  const out = new Set<string>();
  const list = isRecord(body) && Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    for (const candidate of [entry.model_id, entry.id, entry.model_name, entry.name]) {
      if (typeof candidate !== "string") continue;
      // OpenRouter `/endpoints/zdr` entries may look like `provider/model` or `provider/model | Endpoint`
      const head = candidate.split("|")[0]?.trim() ?? "";
      if (!head || /\s/.test(head) || !head.includes("/")) continue;
      const normalized = head.toLowerCase();
      out.add(normalized);
      const colonIdx = normalized.indexOf(":");
      if (colonIdx > 0) out.add(normalized.slice(0, colonIdx));
    }
  }
  return out;
}

/**
 * Keeps only OpenRouter models that have ZDR-eligible endpoints (plus `openrouter/auto`, which
 * respects `provider: { zdr: true, data_collection: "deny" }` at routing time).
 */
export function filterOpenRouterZdrModels(models: readonly ModelInfo[], zdrIds: ReadonlySet<string>): ModelInfo[] {
  // Helium can launch on Google before OpenRouter has an eligible endpoint.
  if (zdrIds.size === 0) return models.filter(m => m.id !== OPENROUTER_HELIUM_ID);
  const entries = [...zdrIds];
  return models.filter((m) => {
    const raw = m.id.toLowerCase();
    if (raw === "openrouter/auto") return true;
    const canonical = raw.replace(/^~/, "");
    if (zdrIds.has(canonical) || zdrIds.has(raw)) return true;
    if (canonical.endsWith("-latest")) {
      const family = canonical.slice(0, -"-latest".length);
      return entries.some((id) => id === family || id.startsWith(`${family}-`) || id.startsWith(`${family}.`) || id.startsWith(`${family}:`));
    }
    return false;
  });
}
