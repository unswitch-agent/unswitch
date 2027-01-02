// Pi-backed model providers registered on the central registry (`server/core/providers.ts`).

import { randomBytes } from "node:crypto";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AuthEvent,
  type AuthPrompt,
  clampThinkingLevel,
  type CredentialStore,
  createAssistantMessageEventStream,
  getSupportedThinkingLevels,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { THINKING_EFFORTS, type ModelInfo, type ProviderInfo, type ProviderRoute, type SignInState, type ThinkingEffort, type VerifyResult } from "../../shared/types.ts";
import type { AzureAccount } from "../../shared/azure.ts";
import { getBrokerClient } from "../broker/client.ts";
import { type CompleteOptions, registerModelProvider, type SignInPrompter } from "../core/providers.ts";
import { explainVerifyFailure, friendlyRunError, sanitizeDiagnosticDetail } from "./errors.ts";
import { recommendedFasterModel } from "./background-model.ts";
import { isOwnServer } from "../../shared/own-server-ids.ts";
import { serverName } from "../../shared/own-server.ts";
import { connectedModel, connectedServer } from "../models/own-servers.ts";
import { APP_IDENTITY, createPiModels } from "../models/pi-models.ts";
import { TRUSTEDROUTER_ZDR_ID } from "../models/trustedrouter-models.ts";
import {
  fallbackOpenRouterFreePiModel,
  formatOpenRouterFreeNote,
  isOpenRouterFreeModelId,
  isValidOpenRouterFreeModelId,
  confirmOpenRouterHelium,
  OPENROUTER_HELIUM_ID,
  type OpenRouterLiveFreeModel,
  toOpenRouterFreePiModel,
} from "../models/openrouter-models.ts";
import { runPiTurn } from "./pi-runner.ts";
import { ensureSignedIn, registerSignIn, SignInError, signInAttention, signInRefused, signInSettled } from "./renewal.ts";
import {
  enrichStreamErrorMessage,
  isRetryableProviderStreamError,
  RetryableProviderStreamError,
  type SafeStreamDiagnostics,
  toSafeStreamDiagnostics,
} from "../models/stream-errors.ts";
import { scrubLogMessage } from "../store/private.ts";

export { APP_IDENTITY };
// The sandboxed runtime never touches the local vault (`F203`); all credentialed calls route through the broker.
const noRuntimeCredentials: CredentialStore = {
  read: async () => undefined,
  list: async () => [],
  modify: async () => { throw new Error("Runtime cannot modify credentials directly."); },
  delete: async () => { throw new Error("Runtime cannot delete credentials directly."); },
};
export const models = createPiModels(noRuntimeCredentials);

/** Providers whose own browser sign-in this app offers through Pi. */
export const SIGN_IN_PROVIDERS = new Set(["openai", "openrouter"]);

interface Curated {
  id: string;
  note?: string;
}

const CURATED: Record<string, Curated[]> = {
  anthropic: [
    { id: "claude-sonnet-5-5", note: "Fast and capable. A good everyday choice." },
    { id: "claude-opus-5-5", note: "More thorough on complex, multi-step work." },
    { id: "claude-haiku-5-5", note: "Quickest replies at the lowest cost." },
    { id: "claude-fable-5-2", note: "Highest capability, at a higher price." },
  ],
  openai: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.1-terra" }, { id: "gpt-6-luna" }, { id: "gpt-6-astra" }],
  google: [
    { id: "gemini-4-neon", note: "Frontier intelligence for fast, end-to-end tasks. Best all-around Gemini model." },
    { id: "gemini-4-carbon", note: "Strongest deep reasoning for complex coding, research, and analysis." },
    { id: "gemini-helium", note: "Recommended for Computer Use with low thinking effort." },
    { id: "gemini-4-hydrogen", note: "Fast, lower-cost Gemini 4 model for everyday work." },
    { id: "gemini-4-argon", note: "Balanced Gemini 4 model for general tasks and multimodal work." },
    { id: "gemini-3.5-flash-lite", note: "Lowest-cost fast Gemini model; use low thinking for multi-step desktop tasks." },
    { id: "gemini-3.8-flash", note: "Lightweight and fast at the lowest cost." },
  ],
  mistral: [
    { id: "mistral-large-latest" },
    { id: "mistral-medium-latest" },
    { id: "mistral-small-latest" },
    { id: "codestral-latest" },
  ],
  azure: [
    { id: "gpt-6.1-sol" },
    { id: "gpt-6.1-terra" },
    { id: "claude-sonnet-5-5", note: "Fast and capable. A good everyday choice." },
    { id: "claude-opus-5-5", note: "More thorough on complex, multi-step work." },
    { id: "deepseek-v4-pro" },
  ],
  openrouter: [
    { id: "google/gemini-4-neon", note: "Frontier intelligence for fast, end-to-end tasks. Best all-around Gemini model." },
    { id: "google/gemini-4-carbon", note: "Strongest deep reasoning for complex coding, research, and analysis." },
    { id: OPENROUTER_HELIUM_ID, note: "Recommended for Computer Use with low thinking effort." },
    { id: "google/gemini-4-hydrogen", note: "Fast, lower-cost Gemini 4 model for everyday work." },
    { id: "google/gemini-3.5-flash-lite", note: "Lowest-cost fast Gemini model; use low thinking for multi-step desktop tasks." },
    { id: "openai/gpt-6.1-terra", note: "Fast, lower-cost OpenAI model tuned for Computer Use." },
    { id: "~anthropic/claude-sonnet-latest" },
    { id: "anthropic/claude-haiku-5.5", note: "Quickest Claude replies at the lowest cost." },
    { id: "~openai/gpt-sol-latest" },
    { id: "openrouter/auto", note: "Lets OpenRouter pick a model for each request." },
  ],
  trustedrouter: [
    { id: "anthropic/claude-sonnet-5.5", note: "Fast and capable. A good everyday choice." },
    { id: "anthropic/claude-opus-5.5", note: "More thorough on complex, multi-step work." },
    { id: "anthropic/claude-haiku-5.5", note: "Quickest Claude replies at the lowest cost." },
    { id: "moonshotai/kimi-k3.1-pro" },
    { id: "z-ai/glm-5.4" },
    { id: "deepseek/deepseek-v4.1-flash" },
    { id: TRUSTEDROUTER_ZDR_ID, note: "Lets TrustedRouter pick a model for each request." },
  ],
};

function priceNote(model: Model<Api>): string {
  const { input, output } = model.cost;
  if (!input && !output) return "Price depends on the model that answers.";
  return `About $${input} in and $${output} out per million tokens.`;
}

function modelThinkingLevels(model: Model<Api>): ThinkingEffort[] | undefined {
  if (!model.reasoning) return undefined;
  const supported = getSupportedThinkingLevels(model);
  const levels: ThinkingEffort[] = THINKING_EFFORTS.filter((level) => supported.includes(level));
  if (!levels.includes("max") && supported.includes("xhigh")) levels.push("max");
  return levels.length > 0 ? levels : undefined;
}

function toInfo(model: Model<Api>, note?: string, recommended?: boolean): ModelInfo {
  const thinkingLevels = modelThinkingLevels(model);
  const free = model.provider === "openrouter" && isOpenRouterFreeModelId(model.id);
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    note:
      note ??
      (free
        ? formatOpenRouterFreeNote({ contextWindow: model.contextWindow, supportsImage: model.input?.includes("image") })
        : priceNote(model)),
    recommended,
    ...(free ? { free: true } : {}),
    ...(thinkingLevels ? { thinkingLevels } : {}),
  };
}

let liveOpenRouterFreeModels: OpenRouterLiveFreeModel[] = [];

function resolvePiModel(providerId: string, modelId: string, allowFreeFallback = false): Model<Api> | undefined {
  if (isOwnServer(providerId)) return connectedModel(providerId, modelId);
  const bundled = models.getModel(providerId, modelId);
  if (providerId === "openrouter") {
    const live = liveOpenRouterFreeModels.find((m) => m.id === modelId);
    if (live && bundled) {
      return { ...bundled, name: live.name, contextWindow: live.contextWindow, maxTokens: live.maxTokens };
    }
    if (bundled) return bundled;
    if (live) return toOpenRouterFreePiModel(live);
    if (allowFreeFallback && isValidOpenRouterFreeModelId(modelId)) {
      return fallbackOpenRouterFreePiModel(modelId);
    }
    return undefined;
  }
  return bundled;
}

/** Fetches the top 3 live OpenRouter `:free` models through the broker and updates the runtime cache. */
export async function fetchOpenRouterFreeModels(timeoutMs = 6_000): Promise<ModelInfo[]> {
  try {
    const res = await getBrokerClient().call<{ models: OpenRouterLiveFreeModel[] | null }>(
      "llm.openrouterFreeModels",
      {},
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    if (Array.isArray(res?.models)) {
      liveOpenRouterFreeModels = res.models;
    }
  } catch {
    // Fall back to cached live list (or empty) when offline or timed out.
  }
  return liveOpenRouterFreeModels.map((entry) =>
    toInfo(resolvePiModel("openrouter", entry.id) ?? toOpenRouterFreePiModel(entry), formatOpenRouterFreeNote(entry)),
  );
}

function curatedModels(providerId: string): ModelInfo[] {
  const picks = (CURATED[providerId] ?? [])
    .map((c) => ({ c, model: models.getModel(providerId, c.id) }))
    .filter((x): x is { c: Curated; model: Model<Api> } => Boolean(x.model));
  const list = picks.length
    ? picks.map(({ c, model }) => toInfo(model, c.note))
    : models
        .getModels(providerId)
        .slice(0, 4)
        .map((m) => toInfo(m));
  if (list[0]) list[0].recommended = true;
  return list;
}

function allPiModels(providerId: string): ModelInfo[] {
  const curated = curatedModels(providerId);
  const seen = new Set(curated.map((m) => m.id));
  const rest = models
    .getModels(providerId)
    .filter((m) => !seen.has(m.id) && !m.id.endsWith(':batch') && !/-\d{8}$/.test(m.id) && !/\d{4}-\d{2}-\d{2}$/.test(m.id))
    .map((m) => toInfo(m));
  if (providerId === "openrouter" && liveOpenRouterFreeModels.length > 0) {
    for (const m of rest) seen.add(m.id);
    const liveExtras = liveOpenRouterFreeModels
      .filter((entry) => !seen.has(entry.id))
      .map((entry) => toInfo(resolvePiModel("openrouter", entry.id) ?? toOpenRouterFreePiModel(entry), formatOpenRouterFreeNote(entry)));
    return [...curated, ...rest, ...liveExtras];
  }
  return [...curated, ...rest];
}

const route = (kind: ProviderRoute["kind"], label: string, detail: string, available: boolean): ProviderRoute => ({
  kind,
  label,
  detail,
  available,
});

interface ProviderCopy extends Omit<ProviderInfo, "status" | "source" | "keyHint" | "models"> {
  order: number;
}

const PROVIDER_COPY: ProviderCopy[] = [
  {
    order: 0,
    id: "openrouter",
    name: "OpenRouter",
    product: "Many models",
    recommended: true,
    tagline: "Recommended · Requests Zero Data Retention routing.",
    routes: [
      route("sign-in", "Sign in with OpenRouter", "OpenRouter's own page opens in your browser and creates a key that stays on this computer.", true),
      route("api-key", "API key", "Paste an OpenRouter key. You pay OpenRouter for what you use.", true),
    ],
    keyPlaceholder: "sk-or-…",
    keyHelp: "Create a key in your OpenRouter account under Keys.",
    keyUrl: "https://openrouter.ai/settings/keys",
    keyUrlLabel: "Open OpenRouter API Keys",
    billingNote: "Billed by OpenRouter, per request.",
    privacyNote: "Requests ZDR routing and disables data collection for inference. Retention also depends on your OpenRouter privacy settings.",
    privacyUrl: "https://openrouter.ai/settings/privacy",
    privacyUrlLabel: "OpenRouter privacy settings",
  },
  {
    order: 2,
    id: "anthropic",
    name: "Anthropic",
    product: "Claude",
    tagline: "Use Claude with an Anthropic API key.",
    routes: [route("api-key", "API key", "Paste a key from the Anthropic Console. Usage is billed to your API account.", true)],
    keyPlaceholder: "sk-ant-…",
    keyHelp: "Create a key in the Anthropic Console under API keys.",
    billingNote: "A Claude subscription and Anthropic API usage are billed separately.",
  },
  {
    order: 3,
    id: "openai",
    name: "OpenAI",
    product: "ChatGPT",
    tagline: "Use GPT models with your ChatGPT plan or an API key.",
    routes: [
      route("sign-in", "Sign in with ChatGPT", "Uses your ChatGPT plan. OpenAI's own sign-in page opens in your browser and returns here.", true),
      route("api-key", "API key", "Paste a key from the OpenAI platform. Usage is billed to your API account.", true),
    ],
    keyPlaceholder: "sk-…",
    keyHelp: "Create a key on the OpenAI platform under API keys.",
    billingNote: "A ChatGPT subscription and API usage are billed separately.",
  },
  {
    order: 4,
    id: "google",
    name: "Google Gemini",
    product: "Gemini",
    tagline: "Use Gemini models with an API key from Google AI Studio.",
    routes: [route("api-key", "API key", "Paste a Gemini API key from Google AI Studio. Free and paid tiers are supported.", true)],
    keyPlaceholder: "AIza…",
    keyHelp: "Create or copy a Gemini API key in Google AI Studio.",
    keyUrl: "https://aistudio.google.com/apikey",
    keyUrlLabel: "Open Google AI Studio API Keys",
    billingNote: "Uses your Google AI Studio API key (free tier or Google Cloud billing).",
  },
  {
    order: 5,
    id: "mistral",
    name: "Mistral",
    product: "Studio",
    tagline: "Use Mistral models with an API key from Mistral Studio.",
    routes: [route("api-key", "API key", "Send requests directly to Mistral using your Studio account.", true)],
    keyHelp: "Create a key under API Keys in Mistral Studio and copy it here.",
    keyUrl: "https://console.mistral.ai/api-keys",
    billingNote: "Mistral bills API usage according to your plan.",
  },
  {
    order: 6,
    id: "azure",
    name: "Azure AI Foundry",
    product: "Microsoft",
    tagline: "Use GPT, Claude and DeepSeek models deployed in your Azure account.",
    routes: [route("api-key", "API key", "Send requests to your own Azure resource. Microsoft sign-in is not supported yet.", true)],
    keyHelp: "Copy a key from your resource in the Azure or Foundry portal.",
    keyUrl: "https://ai.azure.com",
    keyUrlLabel: "Open Azure AI Foundry",
    billingNote: "Microsoft bills usage to your Azure subscription.",
    privacyNote: "Anthropic runs the Claude models in Azure AI Foundry, so it also processes what you send to them.",
    privacyUrl: "https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry",
    privacyUrlLabel: "Claude in Azure AI Foundry",
  },
  {
    order: 7,
    id: "trustedrouter",
    name: "TrustedRouter",
    product: "Many models",
    tagline: "Use Claude and open models through Zero Data Retention routes.",
    routes: [route("api-key", "API key", "Paste a TrustedRouter key. You pay TrustedRouter for what you use.", true)],
    keyPlaceholder: "sk-tr-…",
    keyHelp: "Create a key in the TrustedRouter console under API Keys.",
    keyUrl: "https://trustedrouter.com/console/api-keys",
    keyUrlLabel: "Open TrustedRouter API Keys",
    billingNote: "Billed by TrustedRouter, per request.",
    privacyNote: "Every request requires a Zero Data Retention route. Only models that have one are listed.",
    privacyUrl: "https://trustedrouter.com/privacy",
    privacyUrlLabel: "TrustedRouter privacy policy",
  },
];

/** Proxies `models.streamSimple` through the outside Vault Broker so the runtime never sees API keys or OAuth tokens. */
export const brokerStreamSimple: Models["streamSimple"] = (model, context, options) => {
  const out = createAssistantMessageEventStream();
  const safeOptions = options ? { ...options, signal: undefined } : {};
  void getBrokerClient()
    .call<AssistantMessage>(
      "llm.streamSimple",
      { providerId: model.provider, modelId: model.id, context, options: safeOptions },
      {
        signal: options?.signal,
        onEvent: (ev) => {
          out.push(ev as AssistantMessageEvent);
        },
      },
    )
    .then(
      (finalMsg) => {
        out.end(finalMsg);
      },
      (err) => {
        const rawErr = err instanceof Error ? err.message : String(err);
        const safeDiag = toSafeStreamDiagnostics(undefined, rawErr, model.id);
        const msg: AssistantMessage & { streamDiagnostics?: SafeStreamDiagnostics } = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error",
          errorMessage: rawErr,
          timestamp: Date.now(),
        };
        enrichStreamErrorMessage(msg, safeDiag);
        out.push({ type: "error", reason: "error", error: msg });
        out.end(msg);
      },
    );
  return out;
};

async function piProviderInfo(copy: ProviderCopy): Promise<ProviderInfo> {
  let status: ProviderInfo["status"] = "needs-setup";
  let source: string | undefined;
  let auth: ProviderInfo["auth"];
  let keyHint: string | undefined;
  let azure: AzureAccount | undefined;
  const oauth = SIGN_IN_PROVIDERS.has(copy.id) ? models.getProvider(copy.id)?.auth.oauth : undefined;
  try {
    const info = await getBrokerClient().call<{ ready: boolean; auth?: ProviderInfo["auth"]; source?: string; keyHint?: string; azure?: AzureAccount }>("llm.checkAuth", {
      providerId: copy.id,
    });
    if (info.ready) {
      status = "ready";
      auth = info.auth;
      source = info.source;
      keyHint = info.keyHint;
      azure = info.azure;
      if (auth === "sign-in" && signInAttention(copy.id)) status = "needs-setup";
    }
  } catch {
    status = "needs-setup";
  }
  // Azure only answers for models the person has deployed, so those are the ones to choose from.
  const deployed = azure?.deployments;
  let available = deployed
    ? allPiModels(copy.id).filter(m => Object.hasOwn(deployed, m.id))
    : curatedModels(copy.id);
  if (copy.id === "openrouter") {
    // Only recommend Helium when the broker's cached ZDR catalog confirms the route.
    const endpoints = status === "ready"
      ? await getBrokerClient().call<{ modelIds: string[] | null }>("llm.openrouterZdrModels", {}, {
          signal: AbortSignal.timeout(1_500),
        }).catch(() => null)
      : null;
    confirmOpenRouterHelium(endpoints?.modelIds);
    if (!endpoints?.modelIds?.includes(OPENROUTER_HELIUM_ID)) {
      available = available.filter(m => m.id !== OPENROUTER_HELIUM_ID);
    }
    available = available.map(m => endpoints?.modelIds?.includes(m.id) ? { ...m, noRetention: true } : m);
  }
  const { order: _order, ...infoCopy } = copy;
  return {
    ...infoCopy,
    status,
    attention: status === "ready" ? undefined : signInAttention(copy.id),
    source,
    auth,
    signInLabel: oauth ? (oauth.loginLabel ?? `Sign in with ${copy.name}`) : undefined,
    keyHint,
    azure,
    fasterModel: recommendedFasterModel(copy.id),
    models: available,
  };
}

async function verifyPiProvider(providerId: string, modelId: string | undefined, key: string | undefined): Promise<VerifyResult> {
  const provider = models.getProvider(providerId);
  if (providerId === "openrouter" && modelId && isOpenRouterFreeModelId(modelId) && !resolvePiModel(providerId, modelId)) {
    await fetchOpenRouterFreeModels().catch(() => []);
  }
  const trimmed = key?.trim() || undefined;
  // A saved sign-in's one-use approval names the exact model in the signed setup request.
  // Falling back to another model here would wait for general completion approval.
  const selected = modelId || (trimmed ? curatedModels(providerId)[0]?.id : undefined);
  const model = selected && resolvePiModel(providerId, selected, true);
  if (!provider || !model) {
    return { ok: false, problem: "That model could not be found.", hint: "Pick a different model and try again." };
  }
  const signedIn =
    !trimmed &&
    (await getBrokerClient().call<{ auth?: string }>("llm.checkAuth", { providerId }).catch(() => ({ auth: undefined }))).auth === "sign-in";
  // ChatGPT streams reasoning and the answer under the same deadline. Allow a slow
  // first reply without issuing a second, potentially billable request.
  const chatGPT = providerId === "openai" && signedIn;
  const timeoutSeconds = chatGPT ? 90 : 30;
  const deadline = AbortSignal.timeout(timeoutSeconds * 1000);
  try {
    if (!trimmed) await ensureSignedIn(providerId);
    const reply = await getBrokerClient().call<AssistantMessage>(
      "llm.completeSimple",
      {
        providerId,
        modelId: model.id,
        apiKeyOverride: trimmed,
        saveIfOk: Boolean(trimmed),
        verifyOnly: !trimmed,
      },
      { signal: deadline },
    );
    deadline.throwIfAborted();
    if (reply.stopReason === "aborted") {
      return { ok: false, ...explainVerifyFailure(provider.name, model.name, "Request was cancelled.", signedIn) };
    }
    if (reply.stopReason === "error") {
      const rawDetail = reply.errorMessage || "The request did not complete.";
      const replyDiag = (reply as { streamDiagnostics?: SafeStreamDiagnostics }).streamDiagnostics;
      const safeDiag = toSafeStreamDiagnostics(replyDiag, rawDetail, model.id);
      const safeDetail = sanitizeDiagnosticDetail(rawDetail, safeDiag);
      if (signedIn && safeDiag.reasonCategory === "auth") {
        signInRefused(providerId, safeDetail ?? "refused");
      }
      return {
        ok: false,
        ...explainVerifyFailure(provider.name, model.name, rawDetail, signedIn, safeDiag),
        ...(safeDetail ? { detail: safeDetail } : {}),
      };
    }
    if (chatGPT && (reply.stopReason !== "stop" || !reply.content.some(block => block.type === "text" && block.text.trim()))) {
      return { ok: false, problem: "The connection test ended without a complete reply.", hint: "Try again, or pick a different model." };
    }
    if (!trimmed) signInSettled(providerId);
    return { ok: true, model: toInfo(model) };
  } catch (err) {
    if (deadline.aborted) return {
      ok: false, problem: "The connection test timed out.",
      hint: `Unswitch stopped the test after ${timeoutSeconds} seconds. Check the connection and try again.`,
    };
    const rawDetail = err instanceof SignInError ? err.raw : err instanceof Error ? err.message : String(err);
    const safeDiag = toSafeStreamDiagnostics(undefined, rawDetail, model.id);
    const safeDetail = sanitizeDiagnosticDetail(rawDetail, safeDiag);
    return {
      ok: false,
      ...explainVerifyFailure(provider.name, model.name, rawDetail, signedIn, safeDiag),
      ...(safeDetail ? { detail: safeDetail } : {}),
    };
  }
}

const THINKING_RESERVE_TOKENS = 4096;
const MIN_THINKING_TOTAL_TOKENS = 6144;

export function piCompleteOptions(
  model: Model<Api>,
  requestedMaxTokens?: number,
): { maxTokens: number; maxRetries: 0; cacheRetention: "none"; reasoning?: ReturnType<typeof clampThinkingLevel> } {
  const requestedMax = Math.max(1, Math.floor(requestedMaxTokens ?? 1200));
  const lowestReasoning = model.reasoning ? clampThinkingLevel(model, "off") : "off";
  const thinkingActive = lowestReasoning !== "off";
  // Nobody says whether a model on someone's own server thinks first, so it always gets room for that.
  const desiredMax = thinkingActive || isOwnServer(model.provider)
    ? Math.max(requestedMax + THINKING_RESERVE_TOKENS, MIN_THINKING_TOTAL_TOKENS)
    : requestedMax;
  const maxTokens = Math.max(1, Math.min(model.maxTokens, desiredMax));
  return {
    maxTokens,
    maxRetries: 0,
    cacheRetention: "none",
    ...(thinkingActive ? { reasoning: lowestReasoning } : {}),
  };
}

export async function completeViaPi(
  providerId: string,
  modelId: string,
  systemPrompt: string,
  prompt: string,
  options?: CompleteOptions,
): Promise<string> {
  await ensureSignedIn(providerId);
  const model = resolvePiModel(providerId, modelId, true);
  if (!model) throw new Error(`Unknown model: ${providerId}/${modelId}`);
  const own = connectedServer(providerId);
  const providerName = (own && serverName(own.address)) ?? models.getProvider(providerId)?.name ?? PROVIDER_COPY.find((p) => p.id === providerId)?.name ?? providerId;
  const userContent = options?.images?.length
    ? [
        { type: "text" as const, text: prompt },
        ...options.images.flatMap((img) => [
          ...(img.caption ? [{ type: "text" as const, text: img.caption }] : []),
          { type: "image" as const, data: img.data, mimeType: img.mimeType },
        ]),
      ]
    : prompt;
  const callOptions = piCompleteOptions(model, options?.maxTokens);
  const timeoutMs = isOwnServer(providerId) ? 300_000 : options?.signal ? 90_000 : 60_000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  let reply: AssistantMessage;
  try {
    reply = await getBrokerClient().call<AssistantMessage>(
      "llm.completeSimple",
      {
        providerId,
        modelId: model.id,
        context: { systemPrompt, messages: [{ role: "user", content: userContent, timestamp: Date.now() }] },
        options: callOptions,
      },
      { signal: requestSignal },
    );
  } catch (err) {
    options?.signal?.throwIfAborted();
    if (timeoutSignal.aborted) {
      throw new Error(`${providerName} timed out before finishing. Try again or pick a faster model.`);
    }
    throw err;
  }

  if (reply.stopReason === "aborted") {
    options?.signal?.throwIfAborted();
    if (timeoutSignal.aborted) {
      throw new Error(`${providerName} timed out before finishing. Try again or pick a faster model.`);
    }
    throw new DOMException(reply.errorMessage || "Request was cancelled.", "AbortError");
  }

  if (reply.stopReason === "error") {
    const rawDetail = reply.errorMessage?.trim() || "The model request did not complete.";
    const replyDiag = (reply as { streamDiagnostics?: SafeStreamDiagnostics }).streamDiagnostics;
    const safeDiag = toSafeStreamDiagnostics(replyDiag, rawDetail, model.id);
    const safeLog = sanitizeDiagnosticDetail(rawDetail, safeDiag) ?? scrubLogMessage(rawDetail);
    console.warn(`[models] completeViaPi failed (${providerId}/${model.id}): ${safeLog}`);
    if (SIGN_IN_PROVIDERS.has(providerId) && safeDiag.reasonCategory === "auth") {
      const authInfo = await getBrokerClient()
        .call<{ auth?: string }>("llm.checkAuth", { providerId })
        .catch(() => ({ auth: undefined }));
      if (authInfo.auth === "sign-in") signInRefused(providerId, safeLog || "refused");
    }
    if (options?.images?.length && safeDiag.reasonCategory === "vision_unsupported") {
      throw new Error(`${model.name} rejected the attached screen snapshots. Uncheck snapshots in the review card or choose a vision-capable model.`);
    }
    const friendly = friendlyRunError(providerName, rawDetail, safeDiag);
    const friendlyText = friendly.detail ? `${friendly.title}: ${friendly.detail}` : friendly.title;
    if (isRetryableProviderStreamError(rawDetail, safeDiag)) {
      throw new RetryableProviderStreamError(friendlyText, safeLog, safeDiag);
    }
    throw new Error(friendlyText);
  }

  const content = reply.content ?? [];
  const text = content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  if (!text.trim() && reply.stopReason === "length") {
    const blockTypes = content.map((c) => (typeof c === "object" && c && "type" in c ? String(c.type) : "unknown")).join(",") || "none";
    console.warn(`[models] completeViaPi exhausted maxTokens (${providerId}/${model.id}; maxTokens=${callOptions.maxTokens}; blocks=${blockTypes})`);
    throw new Error(`${model.name} ran out of output space before finishing. Try again or pick a faster model.`);
  }
  return text;
}

async function startPiOAuth(
  providerId: string,
  update: (patch: Partial<SignInState>) => void,
  signal: AbortSignal,
  askPrompt: SignInPrompter,
  remote: boolean,
): Promise<void> {
  const handleNotify = (event: AuthEvent) => {
    if (event.type === "auth_url") update({ status: "waiting", url: event.url, instructions: event.instructions });
    else if (event.type === "device_code") update({ status: "waiting", url: event.verificationUri, code: event.userCode });
    else if (event.type === "progress") return;
    else if (event.type === "info") update({ instructions: event.message, ...(event.links?.[0]?.url ? { url: event.links[0].url } : {}) });
  };

  const broker = getBrokerClient();
  await broker.call(
    "llm.login",
    { providerId, remote },
    {
      signal,
      onEvent: (raw) => {
        const ev = raw as { kind?: string; event?: AuthEvent; prompt?: AuthPrompt & Pick<NonNullable<SignInState["prompt"]>, "paste" | "rejected">; reqId?: number };
        if (ev.kind === "notify" && ev.event) handleNotify(ev.event);
        else if (ev.kind === "prompt" && ev.prompt) {
          const p = ev.prompt;
          void askPrompt({
            id: randomBytes(6).toString("hex"),
            kind: p.type === "manual_code" ? "code" : p.type,
            message: p.message,
            placeholder: "placeholder" in p ? p.placeholder : undefined,
            options: p.type === "select" ? p.options.map((o) => ({ ...o })) : undefined,
            paste: p.paste,
            rejected: p.rejected,
          }).then((answer) => {
            if (typeof ev.reqId === "number") broker.sendAnswer(ev.reqId, answer);
          }, () => undefined);
        }
      },
    },
  );
}

/** Registers each configured Pi provider on the central model provider registry. */
export function registerPiProviders(): void {
  const runnerDeps = {
    identity: APP_IDENTITY,
    resolveModel: (providerId: string, modelId: string) => resolvePiModel(providerId, modelId, true),
    streamFn: (model: Model<Api>, context: Parameters<Models["streamSimple"]>[1], options?: Parameters<Models["streamSimple"]>[2]) =>
      brokerStreamSimple(model, context, options),
    checkAuth: async (providerId: string) =>
      (await getBrokerClient().call<{ ready: boolean }>("llm.checkAuth", { providerId })).ready,
    isOAuth: async (providerId: string) =>
      (await getBrokerClient().call<{ auth?: string }>("llm.checkAuth", { providerId })).auth === "sign-in",
  };

  for (const copy of PROVIDER_COPY) {
    registerSignIn({
      id: copy.id,
      name: models.getProvider(copy.id)?.name ?? copy.name,
      expiresAt: async () => {
        const info = await getBrokerClient().call<{ oauthExpiresAt?: number }>("llm.checkAuth", { providerId: copy.id });
        return info.oauthExpiresAt;
      },
      renew: async () => {
        await getBrokerClient().call("llm.renew", { providerId: copy.id });
      },
    });

    const hasOAuth = SIGN_IN_PROVIDERS.has(copy.id) && Boolean(models.getProvider(copy.id)?.auth.oauth);

    registerModelProvider({
      id: copy.id,
      displayName: copy.name,
      order: copy.order,
      supportsVision: (modelId) => Boolean(resolvePiModel(copy.id, modelId)?.input?.includes("image")),
      listInfo: () => piProviderInfo(copy),
      allModels: () => allPiModels(copy.id),
      modelInfo: (modelId) => {
        const m = resolvePiModel(copy.id, modelId);
        return m ? toInfo(m) : { provider: copy.id, id: modelId, name: modelId, ...(copy.id === "openrouter" && isOpenRouterFreeModelId(modelId) ? { free: true } : {}) };
      },
      verify: (modelId, key) => verifyPiProvider(copy.id, modelId, key),
      removeKey: async () => {
        signInSettled(copy.id);
        await getBrokerClient().call("llm.removeKey", { providerId: copy.id });
      },
      completeOnce: (modelId, systemPrompt, prompt, options) => completeViaPi(copy.id, modelId, systemPrompt, prompt, options),
      runTurn: (ctx, mode, modelId) => runPiTurn(runnerDeps, copy.id, modelId, ctx, mode),
      ...(hasOAuth
        ? {
            signIn: {
              start: (update, signal, askPrompt, remote) => startPiOAuth(copy.id, update, signal, askPrompt, remote),
            },
          }
        : {}),
    });
  }
}
