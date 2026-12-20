import { labelsForLocale } from "../../shared/messages.ts";
// Local on-device GGUF model provider backed by the broker's sandboxed `llama-server` daemon.

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  findLocalLlmSpec,
  type HardwareProfile,
  LOCAL_LLM_CATALOG,
  type LocalLlmSpec,
  type LocalLlmStatus,
  orderLocalModelsForHardware,
  recommendedLocalModelId,
  resolveLocalContextSize,
} from "../../shared/local-llm.ts";
import type { ModelInfo, ProviderInfo, VerifyResult } from "../../shared/types.ts";
import { getBrokerClient } from "../broker/client.ts";
import { type CompleteOptions, registerModelProvider } from "../core/providers.ts";
import { explainVerifyFailure, friendlyRunError, sanitizeDiagnosticDetail } from "./errors.ts";
import { brokerStreamSimple } from "./models.ts";
import { APP_IDENTITY } from "../models/pi-models.ts";
import { runPiTurn } from "./pi-runner.ts";
import { type SafeStreamDiagnostics, toSafeStreamDiagnostics } from "../models/stream-errors.ts";

function toModelInfo(spec: LocalLlmSpec, recommendedOverride?: boolean): ModelInfo {
  return {
    id: spec.id,
    provider: "local",
    name: spec.name,
    note: labelsForLocale("en")[spec.summaryKey],
    recommended: recommendedOverride ?? spec.recommended,
    thinkingLevels: spec.supportsThinking ? ["off", "low", "medium", "high"] : undefined,
  };
}

let cachedLocalHardware: HardwareProfile | null = null;

/** Requests non-blocking background warmup of the selected local model when configured. */
export function tryWarmupLocalModel(model: { provider: string; id: string } | null | undefined): void {
  if (model?.provider !== "local" || !model.id) return;
  try {
    void getBrokerClient()
      .call("localLlm.warmup", { modelId: model.id })
      .catch(() => { /* Best-effort background warmup. */ });
  } catch {
    // Broker client is not initialized yet (e.g. isolated route tests).
  }
}

function toPiModel(spec: LocalLlmSpec): Model<Api> {
  return {
    id: spec.id,
    name: spec.name,
    api: "openai-completions",
    provider: "local",
    baseUrl: "http://local.unswitch.invalid",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: spec.supportsThinking,
    contextWindow: cachedLocalHardware ? resolveLocalContextSize(spec, cachedLocalHardware) : spec.contextWindow,
    maxTokens: spec.maxTokens,
  };
}

async function fetchLocalStatus(): Promise<LocalLlmStatus | null> {
  try {
    const status = await getBrokerClient().call<LocalLlmStatus>("localLlm.status", {});
    if (status?.hardware) cachedLocalHardware = status.hardware;
    return status;
  } catch {
    return null;
  }
}

async function listLocalInfo(): Promise<ProviderInfo> {
  const status = await fetchLocalStatus();
  const binaryReady = Boolean(status?.binaryAvailable);
  const downloadedEntries = Array.isArray(status?.models) ? status.models.filter((m) => m.downloaded) : [];
  const downloadedIds = new Set(downloadedEntries.map((m) => m.spec.id));
  const ready = binaryReady && downloadedEntries.length > 0;
  let models: ModelInfo[];
  if (status?.hardware && Array.isArray(status.models)) {
    if (ready) {
      const bestDownloadedId = recommendedLocalModelId(status.hardware, { downloadedIds, onlyDownloaded: true });
      const ordered = orderLocalModelsForHardware(downloadedEntries, status.hardware).sort((a, b) =>
        a.spec.id === bestDownloadedId ? -1 : b.spec.id === bestDownloadedId ? 1 : 0,
      );
      models = ordered.map((m) => toModelInfo(m.spec, m.spec.id === bestDownloadedId));
    } else {
      const bestCatalogId = recommendedLocalModelId(status.hardware, { downloadedIds });
      models = orderLocalModelsForHardware(status.models, status.hardware).map((m) =>
        toModelInfo(m.spec, m.spec.id === bestCatalogId),
      );
    }
  } else {
    models = LOCAL_LLM_CATALOG.filter(spec => !ready || downloadedIds.has(spec.id)).map((spec) => toModelInfo(spec));
  }
  return {
    id: "local",
    name: "Local LLM",
    product: "On-device GGUF",
    tagline: "Run fast open-weight models completely offline on your own CPU or GPU.",
    routes: [
      {
        kind: "local",
        label: "On this device",
        detail: "Downloads verified GGUF weights from Hugging Face and runs them inside a networkless sandbox.",
        available: binaryReady,
      },
    ],
    billingNote: "Free — runs locally on your own hardware.",
    privacyNote: "100% private and offline. Chats, files, and memory stay on this computer with zero external network egress.",
    localOnly: true,
    status: ready ? "ready" : "needs-setup",
    source: downloadedEntries.length
      ? `${downloadedEntries.length} model${downloadedEntries.length === 1 ? "" : "s"} downloaded`
      : undefined,
    installed: binaryReady,
    models,
  };
}

async function verifyLocalProvider(modelId: string | undefined): Promise<VerifyResult> {
  const status = await fetchLocalStatus();
  if (!status?.binaryAvailable) {
    return {
      ok: false,
      problem: "The local inference binary is not built yet.",
      hint: status?.binaryHint ?? "Run `npm run build:local-llm` to build the local LLM engine.",
    };
  }
  const downloaded = Array.isArray(status.models) ? status.models.filter((m) => m.downloaded) : [];
  const downloadedIds = new Set(downloaded.map((m) => m.spec.id));
  const preferredId = !modelId && status.hardware && downloaded.length > 0
    ? recommendedLocalModelId(status.hardware, { downloadedIds, onlyDownloaded: true })
    : undefined;
  const spec =
    (modelId ? findLocalLlmSpec(modelId) : undefined) ??
    (preferredId ? findLocalLlmSpec(preferredId) : undefined) ??
    downloaded[0]?.spec ??
    LOCAL_LLM_CATALOG[0];
  if (!spec) {
    return { ok: false, problem: "Unknown local model.", hint: "Choose a supported local model from the catalog." };
  }
  const entry = status.models.find((m) => m.spec.id === spec.id);
  if (!entry?.downloaded) {
    return {
      ok: false,
      problem: `${spec.name} is not downloaded yet.`,
      hint: "Download the model weights first, then verify it.",
    };
  }

  try {
    const reply = await getBrokerClient().call<AssistantMessage>(
      "llm.completeSimple",
      {
        providerId: "local",
        modelId: spec.id,
        context: { messages: [{ role: "user", content: "Reply with the single word: ready", timestamp: Date.now() }] },
        options: { maxTokens: 128 },
      },
      { signal: AbortSignal.timeout(120_000) },
    );
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      const rawDetail = reply.errorMessage ?? "The local model did not answer cleanly.";
      const replyDiag = (reply as { streamDiagnostics?: SafeStreamDiagnostics }).streamDiagnostics;
      const safeDiag = toSafeStreamDiagnostics(replyDiag, rawDetail, spec.id);
      const safeDetail = sanitizeDiagnosticDetail(rawDetail, safeDiag);
      return {
        ok: false,
        ...explainVerifyFailure("Local LLM", spec.name, rawDetail, false, safeDiag, { localOnly: true }),
        ...(safeDetail ? { detail: safeDetail } : {}),
      };
    }
    return { ok: true, model: toModelInfo(spec) };
  } catch (err) {
    const rawDetail = err instanceof Error ? err.message : String(err);
    const safeDiag = toSafeStreamDiagnostics(undefined, rawDetail, spec.id);
    const safeDetail = sanitizeDiagnosticDetail(rawDetail, safeDiag);
    return {
      ok: false,
      ...explainVerifyFailure("Local LLM", spec.name, rawDetail, false, safeDiag, { localOnly: true }),
      ...(safeDetail ? { detail: safeDetail } : {}),
    };
  }
}

async function completeViaLocal(
  modelId: string,
  systemPrompt: string,
  prompt: string,
  options?: CompleteOptions,
): Promise<string> {
  if (options?.images?.length) throw new Error("This model accepts text only.");
  const spec = findLocalLlmSpec(modelId);
  if (!spec) throw new Error(`Unknown local model: ${modelId}`);
  const reply = await getBrokerClient().call<AssistantMessage>(
    "llm.completeSimple",
    {
      providerId: "local",
      modelId: spec.id,
      context: { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      options: { maxTokens: options?.maxTokens ?? 1200 },
    },
    { signal: options?.signal ?? AbortSignal.timeout(90_000) },
  );
  if (reply.stopReason === "aborted") {
    throw new DOMException(reply.errorMessage || "Request was cancelled.", "AbortError");
  }
  if (reply.stopReason === "error") {
    const rawDetail = reply.errorMessage?.trim() || "The local model failed to complete this request.";
    const replyDiag = (reply as { streamDiagnostics?: SafeStreamDiagnostics }).streamDiagnostics;
    const safeDiag = toSafeStreamDiagnostics(replyDiag, rawDetail, spec.id);
    const friendly = friendlyRunError("Local LLM", rawDetail, safeDiag, { localOnly: true });
    throw new Error(friendly.detail ? `${friendly.title}: ${friendly.detail}` : friendly.title);
  }
  const text = (reply.content ?? [])
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  if (!text.trim() && reply.stopReason === "length") {
    throw new Error(`${spec.name} ran out of output space before finishing. Try again or pick a larger model.`);
  }
  return text;
}

/** Registers the on-device Local LLM provider on the central model provider registry. */
export function registerLocalModelsProvider(): void {
  const runnerDeps = {
    identity: APP_IDENTITY,
    resolveModel: (providerId: string, modelId: string) => {
      if (providerId !== "local") return undefined;
      const spec = findLocalLlmSpec(modelId);
      return spec ? toPiModel(spec) : undefined;
    },
    streamFn: brokerStreamSimple,
    checkAuth: async (providerId: string) => {
      if (providerId !== "local") return false;
      const res = await getBrokerClient().call<{ ready: boolean; hardware?: HardwareProfile }>("llm.checkAuth", { providerId: "local" });
      if (res.hardware) cachedLocalHardware = res.hardware;
      return res.ready;
    },
    isOAuth: async () => false,
  };

  registerModelProvider({
    id: "local",
    displayName: "Local LLM",
    order: 5,
    localOnly: true,
    listInfo: listLocalInfo,
    allModels: () => LOCAL_LLM_CATALOG.map((spec) => toModelInfo(spec)),
    modelInfo: (modelId) => {
      const spec = findLocalLlmSpec(modelId);
      return spec ? toModelInfo(spec) : { id: modelId, provider: "local", name: modelId };
    },
    verify: (modelId) => verifyLocalProvider(modelId),
    removeKey: async () => {
      await getBrokerClient().call("llm.removeKey", { providerId: "local" });
    },
    completeOnce: completeViaLocal,
    runTurn: (ctx, mode, modelId) => runPiTurn(runnerDeps, "local", modelId, ctx, mode),
  });
}
