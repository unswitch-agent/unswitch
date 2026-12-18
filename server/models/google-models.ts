// Shared Google Gemini provider extensions used by both the runtime model registry and the outside Vault Broker.

import { clampThinkingLevel, type Model, type Provider } from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { isRecord } from "../../shared/record.ts";

export const GOOGLE_HELIUM_ID = "gemini-helium";

const GEMINI_4_THINKING_LEVELS: Model<"google-generative-ai">["thinkingLevelMap"] = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
};

const GEMINI_4_INPUT_LIMITS: Model<"google-generative-ai">["inputLimits"] = {
  maxRequestBytes: 20_971_520,
  images: {
    maxPerRequest: 3600,
    resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 },
  },
};

/** Latest Gemini models added on top of Pi's bundled Google catalog until upstream includes them. */
export const EXTRA_GOOGLE_MODELS: readonly Model<"google-generative-ai">[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    thinkingLevelMap: GEMINI_4_THINKING_LEVELS,
    inputLimits: GEMINI_4_INPUT_LIMITS,
    type: "chat",
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    thinkingLevelMap: GEMINI_4_THINKING_LEVELS,
    inputLimits: GEMINI_4_INPUT_LIMITS,
    type: "chat",
  },
  {
    id: GOOGLE_HELIUM_ID,
    name: "Gemini Helium",
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    thinkingLevelMap: { ...GEMINI_4_THINKING_LEVELS, minimal: "minimal", xhigh: "xhigh" },
    inputLimits: GEMINI_4_INPUT_LIMITS,
    compat: { supportsStrictMode: true },
    type: "chat",
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    thinkingLevelMap: GEMINI_4_THINKING_LEVELS,
    inputLimits: GEMINI_4_INPUT_LIMITS,
    type: "chat",
  },
];

export function buildGoogleProvider(): Provider<"google-generative-ai"> {
  const base = googleProvider();
  const mergeChat = (list: readonly Model<"google-generative-ai">[]): readonly Model<"google-generative-ai">[] => {
    const existing = new Set(list.map((m) => m.id));
    const additions = EXTRA_GOOGLE_MODELS.filter((m) => !existing.has(m.id));
    return additions.length ? [...additions, ...list] : list;
  };
  return {
    ...base,
    streamSimple(model, context, options) {
      if (model.id !== GOOGLE_HELIUM_ID) return base.streamSimple(model, context, options);

      // Pi 1.10 detects Gemini thinking levels and tool call IDs by major version.
      // Helium has no version in its ID. Keep the real ID on the wire and in history.
      return base.streamSimple(model, context, {
        ...options,
        async onPayload(payload, requestModel) {
          if (!isRecord(payload) || !isRecord(payload.config)) throw new Error("Unexpected Gemini request format.");
          const { convertMessages, requiresToolCallId, resolveGoogleThinkingLevel, toGoogleThinkingLevel, usesGoogleThinkingLevel } =
            await import("@earendil-works/pi-ai/api/google-shared");
          if (!usesGoogleThinkingLevel(model)) {
            const effort = clampThinkingLevel(model, options?.reasoning ?? "off");
            payload.config.thinkingConfig = {
              includeThoughts: Boolean(options?.reasoning),
              thinkingLevel: effort === "off" ? "MINIMAL" : toGoogleThinkingLevel(resolveGoogleThinkingLevel(model, effort)),
            };
          }
          if (!requiresToolCallId(model.id) && context.messages.some(m => m.role === "assistant" && m.content.some(b => b.type === "toolCall"))) {
            // Only the serializer sees this version tag. Match Helium's own replies
            // so Pi preserves their thought signatures, never another model's.
            const id = `gemini-4/${model.id}`;
            const messages = context.messages.map(m =>
              m.role === "assistant" && m.provider === model.provider && m.api === model.api && m.model === model.id
                ? { ...m, model: id } : m);
            payload.contents = convertMessages({ ...model, id }, { ...context, messages });
          }
          return (await options?.onPayload?.(payload, requestModel)) ?? payload;
        },
      });
    },
    getModels: () => mergeChat(base.getModels()),
    getAllModels: () => {
      const list = base.getAllModels?.() ?? base.getModels();
      const existingChatIds = new Set(list.filter((m) => !m.type || m.type === "chat").map((m) => m.id));
      const additions = EXTRA_GOOGLE_MODELS.filter((m) => !existingChatIds.has(m.id));
      return additions.length ? [...additions, ...list] : list;
    },
  };
}
