// Model servers of someone's own, each as a provider with its own address, key and models.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { OWN_SERVER_IDS } from "../../shared/own-server-ids.ts";
import { type OwnModel, type OwnServer, serverName, USUAL_CONTEXT } from "../../shared/own-server.ts";
import type { ModelInfo, ProviderInfo, ServerModels, VerifyResult } from "../../shared/types.ts";
import { getBrokerClient } from "../broker/client.ts";
import { registerModelProvider } from "../core/providers.ts";
import { connectedModel, connectedServer, rememberServer } from "../models/own-servers.ts";
import { type SafeStreamDiagnostics, toSafeStreamDiagnostics } from "../models/stream-errors.ts";
import { SERVER_ADDRESS_CLOSED, SERVER_NEEDS_HTTPS } from "../security/ssrf.ts";
import { explainVerifyFailure, sanitizeDiagnosticDetail } from "./errors.ts";
import { APP_IDENTITY, brokerStreamSimple, completeViaPi } from "./models.ts";
import { runPiTurn } from "./pi-runner.ts";

const NAME = "OpenAI-compatible server";
/** The first request may wait until the server has loaded the model. */
const TEST_SECONDS = 180;

interface ServerAuth { ready: boolean; auth?: ProviderInfo["auth"]; source?: string; keyHint?: string; server?: OwnServer }

/** Asks the vault which server is connected. Its models are known only after this. */
async function readServer(id: string): Promise<ServerAuth> {
  const info = await getBrokerClient().call<ServerAuth>("llm.checkAuth", { providerId: id });
  rememberServer(id, info.ready ? info.server : undefined);
  return info;
}

/** Called at startup, so chats and schedules can use these models before anyone opens the app. */
export async function loadOwnServers(): Promise<void> {
  await Promise.allSettled(OWN_SERVER_IDS.map(readServer));
}

const tokens = (count: number) => count >= 1_000_000 ? `${Math.round(count / 100_000) / 10}M` : `${Math.round(count / 1024)}K`;

const toInfo = (provider: string, { id, contextWindow = USUAL_CONTEXT, images }: OwnModel): ModelInfo => ({
  provider, id, name: id, note: `Reads up to ${tokens(contextWindow)} tokens${images ? " and images" : ""}.`,
});

const models = (id: string): ModelInfo[] => (connectedServer(id)?.models ?? []).map(model => toInfo(id, model));
const nameOf = (id: string): string => {
  const server = connectedServer(id);
  return server ? serverName(server.address) : NAME;
};

async function serverInfo(id: string): Promise<ProviderInfo> {
  const info = await readServer(id).catch((): ServerAuth => ({ ready: false }));
  return {
    id, name: nameOf(id), product: "OpenAI-compatible",
    tagline: "Use models that you host on this or another computer.",
    routes: [{ kind: "api-key", label: "Your own server", detail: "Works with vLLM, llama.cpp, Ollama, LM Studio and gateways such as AgentGateway.", available: true }],
    privacyNote: "What you send goes to the address you enter. Whoever runs that server can read it.",
    status: info.ready ? "ready" : "needs-setup",
    auth: info.auth, source: info.source, keyHint: info.keyHint, server: info.server,
    models: models(id),
  };
}

type Problem = Pick<VerifyResult, "problem" | "hint">;

/** At home the usual causes differ from those of an online service, and most of them can be fixed on the spot. */
export function explainServerFailure(name: string, model: string | undefined, raw: string, diag: SafeStreamDiagnostics = toSafeStreamDiagnostics(undefined, raw, model)): Problem {
  if (raw.includes(SERVER_NEEDS_HTTPS)) {
    return { problem: SERVER_NEEDS_HTTPS, hint: "With http://, others could read your key and your chats on the way. Use http:// only on a private network." };
  }
  if (raw.includes(SERVER_ADDRESS_CLOSED)) return { problem: SERVER_ADDRESS_CLOSED, hint: "Enter the address of the computer that runs your models." };
  if (diag.errorType === "dns_lookup_failed") return { problem: `${name} was not found.`, hint: "Check the name, or enter that computer's IP address instead." };
  if (diag.errorType === "connection_refused") {
    return { problem: `Nothing answered at ${name}.`, hint: "Check the port, and that the server accepts connections from other computers. Many accept only their own at first." };
  }
  if (diag.errorType === "connection_timeout" || diag.errorType === "host_unreachable") {
    return { problem: `Could not reach ${name}.`, hint: "Check the address and that computer's firewall. On a Mac, also allow Unswitch under Privacy & Security → Local Network." };
  }
  if (diag.errorType === "tls_setup_failed") {
    return { problem: `The secure connection to ${name} failed.`, hint: "Its certificate must come from a public authority. On a private network, you can use http:// instead." };
  }
  if (diag.reasonCategory === "auth" || diag.errorCode === "403") return { problem: `${name} did not accept the key.`, hint: "Check the API key, or enter one if this server needs it." };
  if (diag.reasonCategory === "not_found") {
    return { problem: `${name} does not have ${model ?? "models"} at this address.`, hint: "Check the model's name, and the path in the address. It is usually /v1." };
  }
  if (diag.reasonCategory === "context_length") {
    return { problem: `${model ?? "This model"} has too little context on ${name}.`, hint: "Raise the context length on the server, then try again." };
  }
  return explainVerifyFailure(name, model ?? "the model", raw, false, diag);
}

function failure(name: string, model: string | undefined, raw: string, known?: SafeStreamDiagnostics): VerifyResult {
  const diag = toSafeStreamDiagnostics(known, raw, model);
  const detail = sanitizeDiagnosticDetail(raw, diag);
  return { ok: false, ...explainServerFailure(name, model, raw, diag), ...(detail ? { detail } : {}) };
}

/** The address comes from the request that the browser signed, so here it only names the server in messages. */
export async function listServerModels(id: string, address: string | undefined): Promise<ServerModels> {
  const name = address ? serverName(address) : nameOf(id);
  try {
    const { models: found, status } = await getBrokerClient().call<{ models?: OwnModel[]; status?: number }>("llm.serverModels", { providerId: id });
    if (status === 401 || status === 403) return explainServerFailure(name, undefined, `HTTP ${status}`);
    return found ? { models: found } : {};
  } catch (err) {
    return explainServerFailure(name, undefined, err instanceof Error ? err.message : String(err));
  }
}

async function testServer(id: string, model: string, name: string): Promise<VerifyResult> {
  const deadline = AbortSignal.timeout(TEST_SECONDS * 1000);
  try {
    const reply = await getBrokerClient().call<AssistantMessage & { noTools: boolean; streamDiagnostics?: SafeStreamDiagnostics }>(
      "llm.serverTest", { providerId: id, modelId: model }, { signal: deadline });
    if (reply.noTools) {
      return { ok: false, problem: `${model} cannot use tools on ${name}.`, hint: "Unswitch needs tool calling. Turn it on for this model on the server, or choose another model." };
    }
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      return failure(name, model, reply.errorMessage || "The request did not complete.", reply.streamDiagnostics);
    }
    await readServer(id);
    return { ok: true, model: models(id).find(entry => entry.id === model) ?? toInfo(id, { id: model }) };
  } catch (err) {
    if (deadline.aborted) return { ok: false, problem: `${name} did not answer within ${TEST_SECONDS / 60} minutes.`, hint: "It may still be loading the model. Try again in a moment." };
    return failure(name, model, err instanceof Error ? err.message : String(err));
  }
}

/** Registers one provider for each server. `listProviders` shows the connected ones and one that is free. */
export function registerOwnServers(): void {
  for (const id of OWN_SERVER_IDS) {
    const deps = {
      identity: APP_IDENTITY,
      resolveModel: connectedModel,
      streamFn: brokerStreamSimple,
      checkAuth: async (providerId: string) => (await readServer(providerId)).ready,
      isOAuth: async () => false,
    };
    registerModelProvider({
      id,
      get displayName() { return nameOf(id); },
      order: 9,
      supportsVision: modelId => Boolean(connectedModel(id, modelId)?.input.includes("image")),
      listInfo: () => serverInfo(id),
      allModels: () => models(id),
      modelInfo: modelId => models(id).find(model => model.id === modelId) ?? { provider: id, id: modelId, name: modelId },
      verify: (modelId, _key, address) => testServer(id, modelId ?? "", address ? serverName(address) : nameOf(id)),
      removeKey: async () => {
        await getBrokerClient().call("llm.removeKey", { providerId: id });
        rememberServer(id, undefined);
      },
      completeOnce: async (modelId, systemPrompt, prompt, options) => {
        if (!connectedServer(id)) await readServer(id);
        return completeViaPi(id, modelId, systemPrompt, prompt, options);
      },
      runTurn: async (ctx, mode, modelId) => {
        if (!connectedServer(id)) await readServer(id);
        return runPiTurn(deps, id, modelId, ctx, mode);
      },
    });
  }
}
