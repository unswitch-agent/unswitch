// OpenRouter Strict Zero Data Retention (ZDR) configuration & model filtering.
// Docs: https://openrouter.ai/docs/guides/features/zdr

import type { Model, OAuthAuth, Provider } from "@earendil-works/pi-ai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { isRecord } from "../../shared/record.ts";
import type { ModelInfo } from "../../shared/types.ts";

export const OPENROUTER_ZDR_ENDPOINTS_URL = "https://openrouter.ai/api/v1/endpoints/zdr";
export const OPENROUTER_FREE_MODELS_URL =
  "https://openrouter.ai/api/v1/models?max_price=0&supported_parameters=tools&sort=top-weekly";
export const OPENROUTER_TOP_FREE_LIMIT = 3;
export const OPENROUTER_HELIUM_ID = "google/gemini-helium";
let heliumConfirmed = false;
/** OpenRouter offers Helium only while a Zero Data Retention endpoint serves it. */
export const openRouterHeliumConfirmed = () => heliumConfirmed;
/** A failed lookup says nothing about the route, so it keeps the last answer. */
export function confirmOpenRouterHelium(modelIds: readonly string[] | null | undefined) {
  if (modelIds) heliumConfirmed = modelIds.includes(OPENROUTER_HELIUM_ID);
}
export const OPENROUTER_ZDR_ROUTING = Object.freeze({
  zdr: true,
  data_collection: "deny",
} as const);

export interface OpenRouterLiveFreeModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  supportsImage: boolean;
  reasoning: boolean;
}

const VALID_OPENROUTER_FREE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,95}:free$/i;
const NON_CHAT_FREE_MODEL_RE = /^(?:scaledown\/toolcall|perplexity\/pplx-decider)/i;

/** Returns true for OpenRouter zero-cost model IDs (`*:free` or `openrouter/free`). */
export function isOpenRouterFreeModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return normalized.endsWith(":free") || normalized === "openrouter/free";
}

/** Returns true strictly for individual `<org>/<slug>:free` OpenRouter model IDs. */
export function isValidOpenRouterFreeModelId(modelId: string): boolean {
  return VALID_OPENROUTER_FREE_ID_RE.test(modelId.trim());
}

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

/** Stamps ZDR defaults onto paid OpenAI-compatible OpenRouter catalog entries; exempts `:free` models. */
export function withOpenRouterZdrModel<TModel extends { api: string; id?: string }>(model: TModel): TModel {
  if (typeof model.id === "string" && isOpenRouterFreeModelId(model.id)) return model;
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
export function buildOpenRouterProvider(signIn?: OAuthAuth["login"]): Provider<"anthropic-messages" | "openai-completions"> {
  const base = openrouterProvider();
  const { oauth } = base.auth;
  return {
    ...base,
    ...(signIn && oauth ? { auth: { ...base.auth, oauth: { ...oauth, login: signIn } } } : {}),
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

function positiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function isZeroPrice(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "number") return Number.isFinite(value) && value === 0;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return true;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed === 0;
  }
  return false;
}

/**
 * Extracts the top `limit` general tool-capable chat `:free` models from OpenRouter's
 * `GET /api/v1/models?max_price=0&supported_parameters=tools&sort=top-weekly` response,
 * preserving server-side weekly usage order.
 */
export function extractOpenRouterFreeModels(
  body: unknown,
  limit = OPENROUTER_TOP_FREE_LIMIT,
): OpenRouterLiveFreeModel[] {
  if (limit <= 0) return [];
  const list = isRecord(body) && Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : [];
  const seenIds = new Set<string>();
  const seenSlugs = new Set<string>();
  const out: OpenRouterLiveFreeModel[] = [];

  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || !isValidOpenRouterFreeModelId(id) || NON_CHAT_FREE_MODEL_RE.test(id)) continue;

    const lowerId = id.toLowerCase();
    const rawSlug = typeof entry.canonical_slug === "string" ? entry.canonical_slug.trim().toLowerCase() : "";
    if (seenIds.has(lowerId) || (rawSlug && seenSlugs.has(rawSlug))) continue;

    if (isRecord(entry.pricing)) {
      if (!isZeroPrice(entry.pricing.prompt) || !isZeroPrice(entry.pricing.completion)) continue;
    }

    let supportsImage = false;
    if (isRecord(entry.architecture)) {
      const arch = entry.architecture;
      const inMods = Array.isArray(arch.input_modalities) ? arch.input_modalities : undefined;
      const outMods = Array.isArray(arch.output_modalities) ? arch.output_modalities : undefined;
      if (inMods && !inMods.includes("text")) continue;
      if (outMods) {
        if (!outMods.includes("text")) continue;
      } else if (typeof arch.modality === "string" && !/->.*text/i.test(arch.modality)) {
        continue;
      }
      supportsImage =
        Boolean(inMods?.includes("image")) ||
        (typeof arch.modality === "string" && /\bimage\b.*->/i.test(arch.modality));
    }

    let reasoning = false;
    if (Array.isArray(entry.supported_parameters)) {
      if (!entry.supported_parameters.includes("tools")) continue;
      reasoning =
        entry.supported_parameters.includes("reasoning") ||
        entry.supported_parameters.includes("include_reasoning");
    }

    const topProvider = isRecord(entry.top_provider) ? entry.top_provider : undefined;
    const explicitCtx = positiveFinite(topProvider?.context_length) ?? positiveFinite(entry.context_length);
    if (explicitCtx !== undefined && explicitCtx < 8_192) continue;
    const contextWindow = explicitCtx ?? 131_072;

    const explicitMax = positiveFinite(topProvider?.max_completion_tokens);
    const maxTokens = Math.min(contextWindow, explicitMax ?? Math.min(16_384, contextWindow));

    const name =
      typeof entry.name === "string" && entry.name.trim()
        ? entry.name.replace(/\s+/g, " ").trim()
        : id;

    seenIds.add(lowerId);
    if (rawSlug) seenSlugs.add(rawSlug);
    out.push({ id, name, contextWindow, maxTokens, supportsImage, reasoning });
    if (out.length >= limit) break;
  }

  return out;
}

/** Synthesizes a Pi `openai-completions` model entry for a live OpenRouter `:free` model (no ZDR routing). */
export function toOpenRouterFreePiModel(entry: OpenRouterLiveFreeModel): Model<"openai-completions"> {
  return {
    type: "chat",
    id: entry.id,
    name: entry.name,
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: entry.reasoning,
    ...(entry.reasoning ? { thinkingLevelMap: OPENROUTER_GEMINI_4_THINKING_LEVELS } : {}),
    input: entry.supportsImage ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    compat: {
      thinkingFormat: "openrouter",
      supportsStrictMode: true,
      sendSessionAffinityHeaders: true,
    },
    ...(entry.supportsImage ? { inputLimits: OPENROUTER_GEMINI_4_INPUT_LIMITS } : {}),
  };
}

/** Conservative fallback Pi model entry for a previously saved `:free` ID absent from the current catalog. */
export function fallbackOpenRouterFreePiModel(modelId: string): Model<"openai-completions"> {
  return toOpenRouterFreePiModel({
    id: modelId,
    name: modelId,
    contextWindow: 131_072,
    maxTokens: 16_384,
    supportsImage: false,
    reasoning: false,
  });
}

/** Formats concise context/vision metadata for OpenRouter `:free` model options. */
export function formatOpenRouterFreeNote(entry: { contextWindow?: number; supportsImage?: boolean }): string {
  const parts: string[] = ["Free"];
  const ctx = entry.contextWindow;
  if (typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0) {
    parts.push(
      ctx >= 1_000_000 ? `${Math.round(ctx / 1_000_000)}M context` : ctx >= 1_000 ? `${Math.round(ctx / 1_000)}K context` : `${Math.round(ctx)} context`,
    );
  }
  if (entry.supportsImage) parts.push("Vision");
  return parts.join(" · ");
}
