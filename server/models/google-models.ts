// Shared Google Gemini provider extensions used by both the runtime model registry and the outside Vault Broker.

import type { Model, Provider } from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";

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

/** Latest Gemini 4 models added on top of Pi's bundled Google catalog until upstream includes them. */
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
    getModels: () => mergeChat(base.getModels()),
    getAllModels: () => {
      const list = base.getAllModels?.() ?? base.getModels();
      const existingChatIds = new Set(list.filter((m) => !m.type || m.type === "chat").map((m) => m.id));
      const additions = EXTRA_GOOGLE_MODELS.filter((m) => !existingChatIds.has(m.id));
      return additions.length ? [...additions, ...list] : list;
    },
  };
}
