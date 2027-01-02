// Model servers that people run themselves and that speak OpenAI's Chat Completions format.
// The vault keeps each one's address and models beside its key, so removing the key removes them too.
import { createProvider, envApiKeyAuth, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { OWN_SERVER_IDS } from "../../shared/own-server-ids.ts";
import { isContextWindow, isModelName, MAX_SERVER_MODELS, type OwnModel, type OwnServer, readOwnModel, serverAddress, USUAL_CONTEXT } from "../../shared/own-server.ts";
import { isRecord } from "../../shared/record.ts";

const SETTINGS = "OWN_SERVER";
const MAX_OUTPUT_TOKENS = 32_768;

export function ownServerSettings({ address, models }: OwnServer): Record<string, string> {
  return { [SETTINGS]: JSON.stringify({ address, models }) };
}

/** Reads those settings again and drops whatever does not pass the same checks as a new setup. */
export function savedOwnServer(settings: Record<string, string> | undefined): OwnServer | undefined {
  let saved: unknown;
  try { saved = JSON.parse(settings?.[SETTINGS] ?? ""); } catch { return undefined; }
  if (!isRecord(saved) || typeof saved.address !== "string" || serverAddress(saved.address) !== saved.address) return undefined;
  const models = Array.isArray(saved.models) ? saved.models.flatMap(entry => readOwnModel(entry) ?? []) : [];
  return { address: saved.address, models: models.slice(0, MAX_SERVER_MODELS) };
}

/** A server may also list models that cannot hold a conversation. */
const NOT_FOR_CHAT = /(?:^|[^a-z])(?:embed(?:ding|dings)?|rerank(?:er)?|whisper|tts|moderation)(?:[^a-z]|$)/i;

/**
 * The models in an answer to `GET /models`. Only the names are part of the format. vLLM adds `max_model_len`,
 * and gateways add other names for the same number. What a model was trained with (`n_ctx_train` in llama.cpp)
 * is left out, because the server may run it with much less.
 */
export function listedModels(answer: unknown): OwnModel[] | undefined {
  const rows = isRecord(answer) ? answer.data : undefined;
  if (!Array.isArray(rows)) return undefined;
  const models = new Map<string, OwnModel>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.id !== "string" || !isModelName(row.id) || NOT_FOR_CHAT.test(row.id)) continue;
    const contextWindow = [row.max_model_len, row.context_length, row.context_window, row.max_context_length].find(isContextWindow);
    models.set(row.id, { id: row.id, ...(contextWindow ? { contextWindow } : {}) });
  }
  return [...models.values()].slice(0, MAX_SERVER_MODELS);
}

/** Through a gateway, OpenAI's own newer models refuse the older name of the output limit. Other servers know only that one. */
const OPENAI_LIMIT = /(?:^|\/)(?:gpt-[5-9]|o[1-9])/;

export function ownServerModel(provider: string, address: string, { id, contextWindow = USUAL_CONTEXT, images }: OwnModel): Model<"openai-completions"> {
  return {
    type: "chat", id, name: id, api: "openai-completions", provider, baseUrl: address,
    // Models that think do so by themselves. There is no common way to ask for more or less of it.
    reasoning: false,
    input: images ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow, maxTokens: Math.min(MAX_OUTPUT_TOKENS, Math.floor(contextWindow / 2)),
    compat: {
      supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, supportsStrictMode: false,
      supportsLongCacheRetention: false, sendSessionAffinityHeaders: false, thinkingFormat: "openai",
      maxTokensField: OPENAI_LIMIT.test(id) ? "max_completion_tokens" : "max_tokens",
    },
  };
}

/** Providers without models of their own. Which ones exist is known only once a server is connected. */
export function buildOwnServerProviders(): Provider<"openai-completions">[] {
  return OWN_SERVER_IDS.map(id => createProvider({
    id, name: "OpenAI-compatible server",
    auth: { apiKey: envApiKeyAuth("API key", []) },
    models: [], api: { "openai-completions": openAICompletionsApi() },
  }));
}

/** What the runtime last heard from the vault about each server, without its key. */
const connected = new Map<string, OwnServer>();
export const connectedServer = (provider: string): OwnServer | undefined => connected.get(provider);
export function rememberServer(provider: string, server: OwnServer | undefined): void {
  if (server) connected.set(provider, server);
  else connected.delete(provider);
}

export function connectedModel(provider: string, modelId: string): Model<"openai-completions"> | undefined {
  const server = connected.get(provider);
  const model = server?.models.find(entry => entry.id === modelId);
  return server && model && ownServerModel(provider, server.address, model);
}
