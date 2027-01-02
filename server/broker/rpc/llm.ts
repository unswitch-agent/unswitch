// Broker-hosted LLM provider & local-LLM RPC handlers (hosted inside the outside broker
// so API keys, OAuth tokens, and model-call transports never enter the sandboxed runtime).

import { type AuthEvent, type AuthPrompt, clampThinkingLevel, getIdentityHeaders } from "@earendil-works/pi-ai";
import { BRAND, brandCopy } from "../../../shared/brand.ts";
import type { LocalLlmService } from "../../local-llm/service.ts";
import {
  enforceOpenRouterZdrPayload,
  extractOpenRouterFreeModels,
  extractOpenRouterZdrIds,
  fallbackOpenRouterFreePiModel,
  isOpenRouterFreeModelId,
  isValidOpenRouterFreeModelId,
  OPENROUTER_FREE_MODELS_URL,
  OPENROUTER_ZDR_ENDPOINTS_URL,
  type OpenRouterLiveFreeModel,
  toOpenRouterFreePiModel,
  withOpenRouterZdrModel,
} from "../../models/openrouter-models.ts";
import { azureAccount, azureSettings } from "../../models/azure-models.ts";
import { isOwnServer, OWN_SERVER_IDS } from "../../../shared/own-server-ids.ts";
import { APP_IDENTITY, type createPiModels } from "../../models/pi-models.ts";
import {
  createStreamDiagnosticsCollector,
  enrichStreamErrorMessage,
  formatSafeDiagnosticSummary,
  type SafeStreamDiagnostics,
} from "../../models/stream-errors.ts";
import type { EncryptedVaultStore } from "../../store/credentials.ts";
import { scrubLogMessage } from "../../store/private.ts";
import { remoteModelSignIn } from "../model-sign-in.ts";
import { askPerson, type PendingAnswers } from "../pending-answers.ts";
import { checkApplicationData, type TransactionReview } from "../transaction.ts";
import { authorizeProviderSend, withCredentialCheck } from "../provider-authority.ts";

const LLM_PROVIDER_IDS = new Set(["anthropic", "openai", "google", "mistral", "azure", "openrouter", "trustedrouter", "local", ...OWN_SERVER_IDS]);
const LLM_OAUTH_PROVIDER_IDS = new Set(["openai", "openrouter"]);

/** Unswitch always offers tools, and some servers refuse them until they are set up for it. So a test offers one too. */
const SERVER_PROBE = {
  messages: [{ role: "user" as const, content: "Reply with the single word: ready", timestamp: 0 }],
  tools: [{ name: "get_time", description: "Returns the current time. Not needed for this reply.", parameters: { type: "object", properties: {} } }],
};

/** Both routers take the same routing fields. Only OpenRouter's free models are exempt. */
const requiresZdr = (providerId: string, modelId: string) =>
  providerId === "trustedrouter" || (providerId === "openrouter" && !isOpenRouterFreeModelId(modelId));

/**
 * The model-call options the runtime may set. Everything that could redirect a request or expose
 * the key (a custom fetch, headers, environment, the key itself) stays with the broker.
 */
const LLM_OPTION_KEYS = new Set([
  "temperature",
  "samplingParams",
  "maxTokens",
  "cacheRetention",
  "sessionId",
  "disableContinuation",
  "metadata",
  "timeoutMs",
  "maxRetries",
  "maxRetryDelayMs",
  "toolChoice",
  "reasoning",
  "deferred",
  "thinkingBudgets",
]);

function assertLlmProviderId(value: unknown, oauthOnly = false): string {
  const id = String(value ?? "").trim();
  const allowed = oauthOnly ? LLM_OAUTH_PROVIDER_IDS : LLM_PROVIDER_IDS;
  if (!allowed.has(id)) throw new Error(`Unsupported LLM provider: ${id || "(empty)"}`);
  return id;
}

function allowedLlmOptions(options: unknown): Record<string, unknown> {
  if (!options || typeof options !== "object" || Array.isArray(options)) return {};
  return Object.fromEntries(
    Object.entries(options as Record<string, unknown>).filter(([key]) => LLM_OPTION_KEYS.has(key)),
  );
}

function finalizeErroredReply(
  kind: "completion" | "stream" | "event",
  providerId: string,
  modelId: string,
  reply: { stopReason?: string; errorMessage?: string; model?: string; streamDiagnostics?: SafeStreamDiagnostics },
  stream?: ReturnType<typeof createStreamDiagnosticsCollector>,
): void {
  if (reply.stopReason !== "error") return;
  enrichStreamErrorMessage(reply, stream?.diagnostics ?? reply.streamDiagnostics ?? {}, { providerId, status: stream?.responseStatus });
  if (kind === "event") return; // Log once, when the stream ends.
  const summary = formatSafeDiagnosticSummary(reply.streamDiagnostics ?? {});
  if (summary) {
    console.warn(`[broker] ${providerId}/${modelId} ${kind} error:`, scrubLogMessage(summary));
  }
}

export interface BrokerLlmDeps {
  transactions: TransactionReview;
  vault: EncryptedVaultStore;
  piModels: ReturnType<typeof createPiModels>;
  localLlm: LocalLlmService;
  pendingAnswers: PendingAnswers;
  getDeviceId: () => string;
  openrouterZdrFetch?: typeof fetch;
  dataDir: string;
}

export class BrokerLlmHandlers {
  private openrouterZdrCache: { modelIds: string[]; expiresAt: number } | null = null;
  private openrouterFreeCache: { models: OpenRouterLiveFreeModel[]; expiresAt: number } | null = null;

  constructor(private readonly deps: BrokerLlmDeps) {}

  async dispatch(
    reqId: number,
    method: string,
    params: Record<string, unknown>,
    emitEvent: (event: unknown) => void,
    signal: AbortSignal,
  ): Promise<{ handled: true; result: unknown } | { handled: false }> {
    switch (method) {
      case "llm.checkAuth":
        return { handled: true, result: await this.handleLlmCheckAuth(assertLlmProviderId(params.providerId)) };
      case "llm.completeSimple": {
        const id = assertLlmProviderId(params.providerId);
        if (id === "local" && (params.saveIfOk === true || params.apiKeyOverride)) {
          throw new Error("Local models do not accept API keys.");
        }
        const complete = () => this.handleLlmCompleteSimple(params, signal);
        const result =
          params.saveIfOk === true && params.apiKeyOverride
            ? await this.deps.vault.withEnrollment(id, () =>
                withCredentialCheck(() => this.deps.vault.assertEnrolling(id), complete),
              )
            : await complete();
        return { handled: true, result };
      }
      case "llm.streamSimple":
        return { handled: true, result: await this.handleLlmStreamSimple(params, emitEvent, signal) };
      case "llm.renew": {
        const id = assertLlmProviderId(params.providerId);
        if (id === "local") return { handled: true, result: { ok: true } };
        const result = await withCredentialCheck(this.deps.vault.bindCredentialEnrollment(id), async () => {
          await authorizeProviderSend();
          await this.deps.piModels.getAuth(id);
          return { ok: true };
        });
        return { handled: true, result };
      }
      case "llm.serverModels": {
        const id = assertLlmProviderId(params.providerId);
        return { handled: true, result: await this.deps.transactions.servers.list(id, this.deps.dataDir, signal) };
      }
      case "llm.serverTest":
        return { handled: true, result: await this.testOwnServer(assertLlmProviderId(params.providerId), String(params.modelId ?? ""), signal) };
      case "llm.login": {
        const id = assertLlmProviderId(params.providerId, true);
        const result = await this.deps.vault.withEnrollment(id, () =>
          withCredentialCheck(
            () => this.deps.vault.assertEnrolling(id),
            () => this.handleLlmLogin(reqId, id, params.remote === true, emitEvent, signal),
          ),
        );
        return { handled: true, result };
      }
      case "llm.removeKey": {
        const id = assertLlmProviderId(params.providerId);
        if (id === "local") {
          await this.deps.localLlm.unload();
          return { handled: true, result: { ok: true } };
        }
        await this.deps.vault.delete(id);
        return { handled: true, result: { ok: true } };
      }
      case "llm.openrouterZdrModels":
        return { handled: true, result: await this.fetchOpenRouterZdrModels(signal) };
      case "llm.openrouterFreeModels":
        return { handled: true, result: await this.fetchOpenRouterFreeModels(signal) };
      case "localLlm.status":
        return { handled: true, result: await this.deps.localLlm.status() };
      case "localLlm.download":
        return { handled: true, result: await this.deps.localLlm.downloadModel(String(params.modelId ?? "")) };
      case "localLlm.cancel":
        return { handled: true, result: await this.deps.localLlm.cancelDownload(String(params.modelId ?? "")) };
      case "localLlm.delete":
        return { handled: true, result: await this.deps.localLlm.deleteModel(String(params.modelId ?? "")) };
      case "localLlm.warmup":
        return { handled: true, result: await this.deps.localLlm.warmupModel(String(params.modelId ?? "")) };
      default:
        return { handled: false };
    }
  }

  private async handleLlmCheckAuth(providerId: string) {
    if (providerId === "local") {
      const status = await this.deps.localLlm.status();
      const readyCount = status.models.filter((m) => m.downloaded).length;
      return {
        ready: status.binaryAvailable && readyCount > 0,
        auth: "local" as const,
        source: readyCount > 0 ? "Local weights on this device" : undefined,
        hardware: status.hardware,
      };
    }
    if (isOwnServer(providerId)) {
      const own = await this.deps.transactions.servers.saved(providerId);
      if (!own) return { ready: false };
      const keyHint = own.key ? this.deps.vault.hint(providerId) : undefined;
      return { ready: true, auth: "key" as const, source: own.key ? "Saved key" : undefined, keyHint, server: own.server };
    }
    const check = await this.deps.piModels.checkAuth(providerId).catch(() => undefined);
    const stored = await this.deps.vault.read(providerId);
    if (!stored || !check) return { ready: false };
    const auth = stored?.type === "oauth" || check.type === "oauth" ? "sign-in" : "key";
    const azure = providerId === "azure" && stored.type === "api_key" ? azureAccount(stored.env) : undefined;
    if (providerId === "azure" && !azure) return { ready: false };
    return {
      ready: true,
      auth,
      source: auth === "sign-in" ? "Signed in" : "Saved key",
      keyHint: auth === "key" ? this.deps.vault.hint(providerId) : undefined,
      oauthExpiresAt: stored?.type === "oauth" ? stored.expires : undefined,
      azure,
    };
  }

  private async fetchOpenRouterZdrModels(signal: AbortSignal): Promise<{ modelIds: string[] | null }> {
    const now = Date.now();
    if (this.openrouterZdrCache && this.openrouterZdrCache.expiresAt > now) {
      return { modelIds: this.openrouterZdrCache.modelIds };
    }
    try {
      const fetchFn =
        this.deps.openrouterZdrFetch ??
        (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          await authorizeProviderSend();
          return fetch(input, init);
        });
      const response = await fetchFn(OPENROUTER_ZDR_ENDPOINTS_URL, {
        headers: {
          accept: "application/json",
          ...getIdentityHeaders({ provider: "openrouter", baseUrl: OPENROUTER_ZDR_ENDPOINTS_URL }, APP_IDENTITY),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
      });
      if (!response.ok) return { modelIds: this.openrouterZdrCache?.modelIds ?? null };
      const body = (await response.json()) as unknown;
      const modelIds = [...extractOpenRouterZdrIds(body)];
      if (modelIds.length > 0) {
        this.openrouterZdrCache = { modelIds, expiresAt: now + 15 * 60_000 };
        return { modelIds };
      }
    } catch {
      // Fail soft when offline or timed out; actual model requests still enforce ZDR on the wire.
    }
    return { modelIds: this.openrouterZdrCache?.modelIds ?? null };
  }

  private async fetchOpenRouterFreeModels(signal: AbortSignal): Promise<{ models: OpenRouterLiveFreeModel[] | null }> {
    const now = Date.now();
    if (this.openrouterFreeCache && this.openrouterFreeCache.expiresAt > now) {
      return { models: this.openrouterFreeCache.models };
    }
    try {
      const fetchFn =
        this.deps.openrouterZdrFetch ??
        (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          await authorizeProviderSend();
          return fetch(input, init);
        });
      const response = await fetchFn(OPENROUTER_FREE_MODELS_URL, {
        headers: {
          accept: "application/json",
          ...getIdentityHeaders({ provider: "openrouter", baseUrl: OPENROUTER_FREE_MODELS_URL }, APP_IDENTITY),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
      });
      if (!response.ok) return { models: this.openrouterFreeCache?.models ?? null };
      const body = (await response.json()) as unknown;
      const models = extractOpenRouterFreeModels(body);
      this.openrouterFreeCache = {
        models,
        expiresAt: now + (models.length > 0 ? 15 * 60_000 : 5 * 60_000),
      };
      return { models };
    } catch {
      // Fail soft when offline or timed out.
    }
    return { models: this.openrouterFreeCache?.models ?? null };
  }

  private async resolveBrokerModel(providerId: string, modelId: string, signal: AbortSignal) {
    const bundled = this.deps.piModels.getModel(providerId, modelId);
    if (bundled) return bundled;
    if (providerId === "openrouter" && isValidOpenRouterFreeModelId(modelId)) {
      const now = Date.now();
      let live = this.openrouterFreeCache && this.openrouterFreeCache.expiresAt > now
        ? this.openrouterFreeCache.models
        : null;
      if (!live) {
        const fetched = await this.fetchOpenRouterFreeModels(signal);
        live = fetched.models;
      }
      const match = live?.find((m) => m.id === modelId);
      return match ? toOpenRouterFreePiModel(match) : fallbackOpenRouterFreePiModel(modelId);
    }
    return undefined;
  }

  /** The saved server this request may go to, with the model on it. Undefined for every other provider. */
  private async ownServerRequest(providerId: string, modelId: string) {
    if (!isOwnServer(providerId)) return undefined;
    const { servers } = this.deps.transactions;
    const account = await servers.saved(providerId);
    if (!account) throw new Error(`Add this provider in ${brandCopy().name} first.`);
    const model = account.server.models.find(entry => entry.id === modelId);
    if (!model) throw new Error(`Unknown model: ${providerId}/${modelId}`);
    return servers.request(providerId, account, model, this.deps.dataDir);
  }

  /** Sends one fixed message. What a chat holds never goes to a server that has not passed this. */
  private async testOwnServer(providerId: string, modelId: string, signal: AbortSignal) {
    const { servers, grants } = this.deps.transactions;
    const { vault } = this.deps;
    const test = await servers.test(providerId, modelId);
    const run = async () => {
      const { model, options } = servers.request(providerId, test, test.model, this.deps.dataDir);
      await authorizeProviderSend();
      const streamDiag = createStreamDiagnosticsCollector();
      const reply = await this.deps.piModels.completeSimple(model, SERVER_PROBE, {
        ...options, maxTokens: 512, maxRetries: 0, cacheRetention: "none", transport: "sse", signal,
        onResponse: streamDiag.onResponse,
        onProviderStreamEvent: streamDiag.onProviderStreamEvent,
      });
      // Read before the server's own words are removed. They can hold anything, so only this conclusion leaves the broker.
      const noTools = reply.stopReason === "error" && /\btools?\b|tool[_ -]choice|function.?call/i.test(reply.errorMessage ?? "");
      finalizeErroredReply("completion", providerId, modelId, reply, streamDiag);
      if (reply.stopReason !== "error" && reply.stopReason !== "aborted") {
        await servers.save(providerId, test);
        // Another address or key starts without what was allowed for the last one.
        if (test.fresh) grants.revoke(providerId);
      }
      return { ...reply, noTools };
    };
    return test.fresh
      ? vault.withEnrollment(providerId, () => withCredentialCheck(() => vault.assertEnrolling(providerId), run))
      : withCredentialCheck(vault.bindCredentialEnrollment(providerId), run);
  }

  private async handleLlmCompleteSimple(params: Record<string, unknown>, signal: AbortSignal) {
    const providerId = assertLlmProviderId(params.providerId);
    const modelId = String(params.modelId ?? "");
    if (providerId === "local") {
      if (params.apiKeyOverride || params.saveIfOk === true) {
        throw new Error("Local models do not accept API keys.");
      }
      const context = (params.context ?? { messages: [] }) as Parameters<LocalLlmService["completeSimple"]>[1];
      const reply = await this.deps.localLlm.completeSimple(modelId, context, allowedLlmOptions(params.options), signal);
      finalizeErroredReply("completion", providerId, modelId, reply);
      return reply;
    }
    const apiKeyOverride =
      typeof params.apiKeyOverride === "string" && params.apiKeyOverride.trim()
        ? params.apiKeyOverride.trim()
        : undefined;
    if (isOwnServer(providerId) && (apiKeyOverride || params.verifyOnly === true)) throw new Error("Use the server's own connection test.");
    // Taken before the address and key are read, so what is sent belongs to one saved record.
    const checkCredential = apiKeyOverride ? undefined : this.deps.vault.bindCredentialEnrollment(providerId);
    const own = await this.ownServerRequest(providerId, modelId);
    const rawModel = own?.model ?? await this.resolveBrokerModel(providerId, modelId, signal);
    if (!rawModel) throw new Error(`Unknown model: ${providerId}/${modelId}`);
    const enforceZdr = requiresZdr(providerId, rawModel.id);
    const model = enforceZdr ? withOpenRouterZdrModel(rawModel) : rawModel;
    // Lock `apiKeyOverride` strictly to fixed verify-only probes so a compromised runtime cannot
    // exfiltrate chat/private data via an attacker-supplied API key (`F38`).
    const probe = !apiKeyOverride && params.verifyOnly === true && this.deps.transactions.grants.consumeVerification(providerId, modelId);
    if (!apiKeyOverride && params.verifyOnly === true && !probe) throw new Error("Model verification expired.");
    const context = apiKeyOverride || probe
      ? ({
          messages: [{ role: "user", content: "Reply with the single word: ready", timestamp: Date.now() }],
        } as Parameters<typeof this.deps.piModels.completeSimple>[1])
      : (params.context as Parameters<typeof this.deps.piModels.completeSimple>[1]);
    const opts = apiKeyOverride || probe ? {
      maxTokens: 512, maxRetries: 0,
      ...(probe && providerId === "openai" && model.reasoning ? { reasoning: clampThinkingLevel(model, "off") } : {}),
    } : allowedLlmOptions(params.options);
    checkApplicationData({ modelId, context, opts });
    const zdrOption = enforceZdr
      ? { onPayload: (payload: unknown) => enforceOpenRouterZdrPayload(payload, model.api) }
      : {};
    const testing = providerId === "azure" && Boolean(apiKeyOverride || probe);
    const azure = testing ? await this.deps.transactions.azure.take(modelId, apiKeyOverride) : undefined;
    if (testing && !azure) throw new Error("The Azure address was not confirmed. Enter it again and repeat the test.");
    const run = async () => {
      if (apiKeyOverride && params.saveIfOk === true && (await this.deps.vault.read(providerId))?.type === "oauth") {
        throw new Error("Remove the existing browser sign-in before saving an API key.");
      }
      if (!apiKeyOverride && !(await this.deps.vault.read(providerId))) {
        throw new Error(`Add this provider in ${brandCopy().name} first.`);
      }
      if (!apiKeyOverride && !probe) await this.deps.transactions.model(providerId, modelId, context, signal, "completion");
      await authorizeProviderSend();
      const streamDiag = createStreamDiagnosticsCollector();
      const reply = await this.deps.piModels.completeSimple(model, context, {
        ...opts,
        ...zdrOption,
        ...own?.options,
        onResponse: streamDiag.onResponse,
        onProviderStreamEvent: streamDiag.onProviderStreamEvent,
        transport: "sse",
        ...(apiKeyOverride ? { apiKey: apiKeyOverride } : {}),
        ...(azure ? { env: azureSettings(azure) } : {}),
        signal,
      });
      // A late refusal belongs to the credential that sent the request, never its replacement.
      if (reply.stopReason === "error") checkCredential?.();
      finalizeErroredReply("completion", providerId, model.id, reply, streamDiag);
      const answered = reply.stopReason !== "error" && reply.stopReason !== "aborted";
      if (azure && probe && answered) await this.deps.transactions.azure.save(azure, modelId, undefined);
      if (apiKeyOverride && params.saveIfOk === true && answered) {
        if ((await this.deps.vault.read(providerId))?.type === "oauth") {
          throw new Error("Remove the existing browser sign-in before saving an API key.");
        }
        if (azure) await this.deps.transactions.azure.save(azure, modelId, apiKeyOverride);
        else await this.deps.vault.writeSecret(providerId, apiKeyOverride);
        this.deps.transactions.grants.revoke(providerId);
      }
      return reply;
    };
    return checkCredential ? withCredentialCheck(checkCredential, run) : run();
  }

  private async handleLlmStreamSimple(
    params: Record<string, unknown>,
    emitEvent: (event: unknown) => void,
    signal: AbortSignal,
  ) {
    const providerId = assertLlmProviderId(params.providerId);
    const modelId = String(params.modelId ?? "");
    if (providerId === "local") {
      const context = (params.context ?? { messages: [] }) as Parameters<LocalLlmService["streamSimple"]>[1];
      const finalMsg = await this.deps.localLlm.streamSimple(
        modelId,
        context,
        allowedLlmOptions(params.options),
        emitEvent,
        signal,
      );
      finalizeErroredReply("stream", providerId, modelId, finalMsg);
      return finalMsg;
    }
    const checkCredential = this.deps.vault.bindCredentialEnrollment(providerId);
    const own = await this.ownServerRequest(providerId, modelId);
    const rawModel = own?.model ?? await this.resolveBrokerModel(providerId, modelId, signal);
    if (!rawModel) throw new Error(`Unknown model: ${providerId}/${modelId}`);
    const enforceZdr = requiresZdr(providerId, rawModel.id);
    const model = enforceZdr ? withOpenRouterZdrModel(rawModel) : rawModel;
    const context = params.context as Parameters<typeof this.deps.piModels.streamSimple>[1];
    const opts = allowedLlmOptions(params.options);
    checkApplicationData({ modelId, context, opts });
    const zdrOption = enforceZdr
      ? { onPayload: (payload: unknown) => enforceOpenRouterZdrPayload(payload, model.api) }
      : {};
    return withCredentialCheck(checkCredential, async () => {
      if (!(await this.deps.vault.read(providerId))) {
        throw new Error(`Add this provider in ${brandCopy().name} first.`);
      }
      await this.deps.transactions.model(providerId, modelId, context, signal, "chat");
      await authorizeProviderSend();
      const streamDiag = createStreamDiagnosticsCollector();
      const stream = this.deps.piModels.streamSimple(model, context, {
        ...opts,
        ...zdrOption,
        ...own?.options,
        onResponse: streamDiag.onResponse,
        onProviderStreamEvent: streamDiag.onProviderStreamEvent,
        transport: "sse",
        signal,
      });
      for await (const ev of stream) {
        if (ev && typeof ev === "object" && (ev as { type?: unknown }).type === "error") {
          const errObj = (
            ev as {
              error?: {
                stopReason?: string;
                errorMessage?: string;
                model?: string;
                streamDiagnostics?: SafeStreamDiagnostics;
              };
            }
          ).error;
          if (errObj && errObj.stopReason === "error") {
            checkCredential();
            finalizeErroredReply("event", providerId, model.id, errObj, streamDiag);
          }
        }
        emitEvent(ev);
      }
      const finalMsg = await stream.result();
      if (finalMsg.stopReason === "error") checkCredential();
      finalizeErroredReply("stream", providerId, model.id, finalMsg, streamDiag);
      return finalMsg;
    });
  }

  private async handleLlmLogin(
    reqId: number,
    providerId: string,
    remote: boolean,
    emitEvent: (event: unknown) => void,
    signal: AbortSignal,
  ) {
    const ask = (prompt: unknown, until: AbortSignal) => askPerson(this.deps.pendingAnswers, reqId, emitEvent, prompt, until);
    await this.deps.piModels.login(
      providerId,
      "oauth",
      remote ? remoteModelSignIn(providerId, emitEvent, ask, signal) : {
        signal,
        notify: (event: AuthEvent) => emitEvent({ kind: "notify", event }),
        prompt: (prompt: AuthPrompt) => ask(prompt, signal),
      },
      { agentName: BRAND.id, getDeviceId: this.deps.getDeviceId },
    );
    return { ok: true };
  }
}
