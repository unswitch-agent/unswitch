import { commitSignedBrokerAction, resolveRequestOrigin } from "../security/gate.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { clearModelDisclosureRules } from "../store/model-context.ts";
// Model provider listing, verification, key removal, and browser sign-in routes.

import { Hono } from "hono";
import { allModelsForProvider, firstConnectedModel, listProviders, providerIds, removeProviderKey, verifyProvider } from "../core/providers.ts";
import { findLocalLlmSpec, recommendedLocalModelId, type LocalLlmStatus } from "../../shared/local-llm.ts";
import { getBrokerClient } from "../broker/client.ts";
import { filterOpenRouterZdrModels, isOpenRouterFreeModelId } from "../models/openrouter-models.ts";
import { isOwnServer } from "../../shared/own-server-ids.ts";
import { readServerRequest } from "../../shared/own-server.ts";
import { connectedServer } from "../models/own-servers.ts";
import { fetchOpenRouterFreeModels } from "../engine/models.ts";
import { listServerModels } from "../engine/own-servers.ts";
import { answerSignIn, cancelSignIn, signInState, startSignIn } from "../engine/signin.ts";
import { tryWarmupLocalModel } from "../engine/local-models.ts";
import { permissionRevision } from "../security/permission-revision.ts";
import { emit, LOCAL_USER, user } from "../store/db.ts";
import { optionalJsonObject, parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
const changedProviders = new Map<string, number>();
function providerChange(id: string) {
  if (!providerIds().includes(id)) return () => false;
  const revision = (changedProviders.get(id) ?? 0) + 1;
  changedProviders.set(id, revision);
  return () => changedProviders.get(id) === revision;
}

/**
 * When no model has been chosen for new chats, adopts the newly connected provider's recommended
 * model. Never overrides an explicit user selection.
 */
export async function adoptDefaultModel(preferProvider?: string, current = () => true): Promise<void> {
  const state = user(uid);
  if (state.settings.defaultModel) return;
  const selected = permissionRevision(state.settings);
  const revisions = new Map(changedProviders);
  const providers = await listProviders();
  const ready = providers.filter((p) => p.status === "ready" && p.models.length > 0);
  const provider = ready.find((p) => p.id === preferProvider) ?? ready[0];
  const model = provider?.models.find((m) => m.recommended) ?? provider?.models[0];
  if (!model || state !== user(uid) || state.settings.defaultModel || !current() || selected !== permissionRevision(state.settings) ||
      revisions.get(model.provider) !== changedProviders.get(model.provider)) return;
  commitPermission(state.settings, { defaultModel: { provider: model.provider, id: model.id } });
  tryWarmupLocalModel({ provider: model.provider, id: model.id });
  emit(uid, { type: "settings", settings: state.settings });
}

export const providerRoutes = new Hono();

providerRoutes.get("/providers", async (c) => c.json(await listProviders()));

providerRoutes.get("/providers/local/status", async (c) => {
  const status = await getBrokerClient().call<LocalLlmStatus>("localLlm.status", {});
  return c.json(status);
});

providerRoutes.post("/providers/local/download", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw || typeof raw.modelId !== "string" || !findLocalLlmSpec(raw.modelId)) {
    return c.json({ error: "Expected a supported local modelId." }, 400);
  }
  try {
    const status = await getBrokerClient().call<LocalLlmStatus>("localLlm.download", { modelId: raw.modelId });
    return c.json(status);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

providerRoutes.post("/providers/local/cancel", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw || typeof raw.modelId !== "string" || !findLocalLlmSpec(raw.modelId)) {
    return c.json({ error: "Expected a supported local modelId." }, 400);
  }
  const status = await getBrokerClient().call<LocalLlmStatus>("localLlm.cancel", { modelId: raw.modelId });
  return c.json(status);
});

providerRoutes.delete("/providers/local/models/:modelId", async (c) => {
  const modelId = c.req.param("modelId");
  if (!findLocalLlmSpec(modelId)) {
    return c.json({ error: "Unknown local model." }, 404);
  }
  const current = providerChange("local");
  const state = user(uid);
  const previous = state.settings.defaultModel;
  const status = await getBrokerClient().call<LocalLlmStatus>("localLlm.delete", { modelId });
  if (state === user(uid) && previous?.provider === "local" && previous.id === modelId && state.settings.defaultModel === previous && current()) {
    const downloadedIds = new Set(status.models.filter((m) => m.downloaded).map((m) => m.spec.id));
    const nextId = recommendedLocalModelId(status.hardware, { downloadedIds, onlyDownloaded: true });
    const remaining =
      (nextId ? status.models.find((m) => m.downloaded && m.spec.id === nextId) : undefined) ??
      status.models.find((m) => m.downloaded);
    // Retain the offline destination when the last model is removed. An unset default can select a cloud provider.
    if (remaining) {
      const defaultModel = { provider: "local", id: remaining.spec.id };
      commitPermission(state.settings, { defaultModel });
      emit(uid, { type: "settings", settings: state.settings });
    }
  }
  return c.json({ status, providers: await listProviders(), settings: state.settings });
});

providerRoutes.get("/providers/:id/free-models", async (c) => {
  if (c.req.param("id") !== "openrouter") return c.json([]);
  return c.json(await fetchOpenRouterFreeModels(7_000));
});

providerRoutes.get("/providers/:id/models", async (c) => {
  const id = c.req.param("id");
  const all = allModelsForProvider(id);
  if (id !== "openrouter") return c.json(all);
  const [zdrResult, freeResult] = await Promise.allSettled([
    getBrokerClient().call<{ modelIds: string[] | null }>("llm.openrouterZdrModels", {}, {
      signal: AbortSignal.timeout(7_000),
    }),
    fetchOpenRouterFreeModels(7_000),
  ]);
  const zdrIds =
    zdrResult.status === "fulfilled" && Array.isArray(zdrResult.value?.modelIds) && zdrResult.value.modelIds.length > 0
      ? new Set(zdrResult.value.modelIds)
      : new Set<string>();
  const paid = filterOpenRouterZdrModels(
    all.filter((m) => !isOpenRouterFreeModelId(m.id)),
    zdrIds,
  );
  const free = freeResult.status === "fulfilled" ? freeResult.value : [];
  const seen = new Set(paid.map((m) => m.id));
  return c.json([...paid, ...free.filter((m) => !seen.has(m.id))]);
});

providerRoutes.post("/providers/:id/verify", async (c) => {
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const modelId = typeof body.modelId === "string" ? body.modelId : undefined;
  const key = typeof body.key === "string" ? body.key : undefined;
  const id = c.req.param("id");
  const server = isOwnServer(id) ? readServerRequest(body) : undefined;
  if (isOwnServer(id) && !server?.model) return c.json({ error: "Expected a server address and a model." }, 400);
  const current = providerChange(id);
  const state = user(uid);
  const moved = Boolean(server?.address && server.address !== connectedServer(id)?.address);
  if (key || moved) clearModelDisclosureRules(uid, id);
  const selected = permissionRevision(state.settings);
  const stillCurrent = () => current() && user(uid) === state && permissionRevision(state.settings) === selected;
  await commitSignedBrokerAction(c);
  const result = await verifyProvider(id, server?.model?.id ?? modelId, key, server?.address);
  if (result.ok && stillCurrent()) await adoptDefaultModel(id, stillCurrent);
  return c.json({ result, providers: await listProviders() });
});

/** Looks at a server of the person's own before anything is saved. The broker reads the address and key from the signed request. */
providerRoutes.post("/providers/:id/server-models", async (c) => {
  const id = c.req.param("id");
  const request = isOwnServer(id) ? readServerRequest(await optionalJsonObject(c)) : undefined;
  if (!request) return c.json({ error: "Expected a server address." }, 400);
  await commitSignedBrokerAction(c);
  return c.json(await listServerModels(id, request.address));
});

providerRoutes.delete("/providers/:id/key", async (c) => {
  const id = c.req.param("id");
  const current = providerChange(id);
  clearModelDisclosureRules(uid, id);
  await removeProviderKey(id);
  const state = user(uid);
  if (id !== "local" && state.settings.defaultModel?.provider === id) {
    const previous = state.settings.defaultModel;
    const revisions = new Map(changedProviders);
    const replacement = await firstConnectedModel(id);
    if (current() && state.settings.defaultModel === previous) {
      const defaultModel = replacement && revisions.get(replacement.provider) === changedProviders.get(replacement.provider) ? replacement : null;
      commitPermission(state.settings, { defaultModel }, { defaultModel: null });
      emit(uid, { type: "settings", settings: state.settings });
    }
  }
  return c.json({ providers: await listProviders(), settings: state.settings });
});

providerRoutes.get("/providers/:id/signin", (c) => c.json(signInState(c.req.param("id"))));
providerRoutes.post("/providers/:id/signin", (c) => {
  const id = c.req.param("id");
  clearModelDisclosureRules(uid, id);
  return c.json(startSignIn(id, resolveRequestOrigin(c).isHttps));
});
providerRoutes.post("/providers/:id/signin/answer", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw || typeof raw.promptId !== "string" || !raw.promptId.trim()) {
    return c.json({ error: "Invalid sign-in prompt response." }, 400);
  }
  return c.json(answerSignIn(c.req.param("id"), raw.promptId, String(raw.value ?? "")));
});
providerRoutes.post("/providers/:id/signin/cancel", (c) => c.json(cancelSignIn(c.req.param("id"))));
