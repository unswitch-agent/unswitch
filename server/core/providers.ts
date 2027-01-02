import { auxiliaryOutgoing } from "../disclosure/auxiliary-input.ts";
import { withChatDispatch, withProviderDispatch } from "../broker/client.ts";
import { chatDisclosureEvidence, modelTransferDecision } from "../disclosure/model-transfer.ts";
import { modelDisclosureBinding } from "../store/model-context.ts";
import { user } from "../store/db.ts";
// Model engine & provider adapter registry.
//
// Each model provider (Pi-backed providers such as Anthropic/OpenAI/OpenRouter, or local CLI
// bridges such as Claude Code) registers one adapter here. The rest of the runtime (routes,
// run loop, background note-taker, reset) talks to this registry rather than hardcoding
// provider IDs.

import type { ActivityPart, Chat, ModelInfo, ModelRef, ProviderInfo, SignInState, VerifyResult } from "../../shared/types.ts";
import { isOwnServer } from "../../shared/own-server-ids.ts";
import { assessDisclosure } from "../disclosure/policy.ts";
import type { Exposure } from "../../shared/disclosure.ts";
import { abortableDelay, RetryableProviderStreamError } from "../models/stream-errors.ts";

export interface CompleteImageBlock {
  data: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  caption?: string;
}

export interface CompleteOptions {
  maxTokens?: number;
  signal?: AbortSignal;
  images?: CompleteImageBlock[];
}

export interface TurnRequest {
  type: "prompt" | "continue";
  content: string;
  request: string;
  voice?: boolean;
  /** Optional RAM-only images for the current prompt turn (never persisted to disk or transcripts). */
  images?: CompleteImageBlock[];
  /** Server-only status recap when continuing a CLI browser task without its private tool transcript. */
  browserProgress?: Pick<ActivityPart, "tool" | "status">[];
  /** The Canvas panel in front when the person sent this. A hint only: it is checked before use. */
  dock?: import("../../shared/docks.ts").DockFocus;
  /** The controls on the page someone is talking to. */
  screen?: import("../../shared/screen.ts").ScreenSight;
}

export interface TurnRunnerContext {
  /** Active RunSession instance (opaque here to avoid core -> engine cycles). */
  session: unknown;
  /** Optional hook allowing the runner to expose a mid-run steering function. It resolves to false if the run ended without reading the message. */
  setSteer: (fn: (content: string) => Promise<boolean>) => void;
  /** Refresh tools mid-run if a new connection became ready. */
  refreshTools: () => Promise<void>;
}

export interface TurnResult {
  /** Raw failure text, or null on success. */
  failure: string | null;
  /** Allowlisted bounded stream diagnostics for user-safe error reporting (`S7`, `DD3`). */
  diagnostics?: import("../models/stream-errors.ts").SafeStreamDiagnostics;
  /** Measured locally for the failed generation only, including any automatic retries. */
  failedRequest?: { attempts: number; elapsedMs: number; failedAt: number };
  /** True when no usable model/auth was ready (triggers the "No model connected" error card). */
  noModel?: boolean;
}

export interface ModelProviderAdapter {
  id: string;
  /** Display name used in logs and error explanations. */
  displayName: string;
  /** Order in provider lists (lower first). */
  order: number;
  /** True when inference runs strictly on-device with zero external network egress. */
  localOnly?: boolean;
  /** True when the specified model accepts image content blocks alongside text. */
  supportsVision?: (modelId: string) => boolean;
  listInfo: () => Promise<ProviderInfo>;
  allModels: () => ModelInfo[];
  modelInfo: (modelId: string) => ModelInfo;
  /** `address` only names a server of the person's own in messages. The broker takes the real one from the signed request. */
  verify: (modelId: string | undefined, key: string | undefined, address?: string) => Promise<VerifyResult>;
  removeKey: () => Promise<void>;
  /** Single non-streaming completion without tools (used by note-taker and plugins). */
  completeOnce: (modelId: string, systemPrompt: string, prompt: string, options?: CompleteOptions) => Promise<string>;
  /** Executes one chat turn against a RunSession. */
  runTurn: (ctx: TurnRunnerContext, mode: TurnRequest, modelId: string) => Promise<TurnResult>;
  /** Optional browser sign-in flow handler. `remote` when a paired device started it. */
  signIn?: {
    start: (update: (patch: Partial<SignInState>) => void, signal: AbortSignal, askPrompt: SignInPrompter, remote: boolean) => Promise<void>;
  };
}

export type SignInPrompter = (prompt: NonNullable<SignInState["prompt"]>) => Promise<string>;

const adapters = new Map<string, ModelProviderAdapter>();

export function registerModelProvider(adapter: ModelProviderAdapter): void {
  adapters.set(adapter.id, adapter);
}

export function getModelProvider(id: string): ModelProviderAdapter | undefined {
  return adapters.get(id);
}

export function isLocalOnlyProvider(id: string): boolean {
  return adapters.get(id)?.localOnly === true;
}

export function allModelProviders(): ModelProviderAdapter[] {
  return [...adapters.values()].sort((a, b) => a.order - b.order);
}

export function providerIds(): string[] {
  return allModelProviders().map((p) => p.id);
}

export async function listProviders(): Promise<ProviderInfo[]> {
  const all = await Promise.all(allModelProviders().map((p) => p.listInfo()));
  // Each server of someone's own is a provider. Show the connected ones and one more to fill in.
  const free = all.find((p) => isOwnServer(p.id) && p.status !== "ready");
  return all.filter((p) => !isOwnServer(p.id) || p.status === "ready" || p === free);
}

export function allModelsForProvider(providerId: string): ModelInfo[] {
  return adapters.get(providerId)?.allModels() ?? [];
}

export function modelInfoFor(ref: ModelRef): ModelInfo {
  return adapters.get(ref.provider)?.modelInfo(ref.id) ?? { ...ref, name: ref.id };
}

export function modelSupportsVision(ref: ModelRef): boolean {
  return adapters.get(ref.provider)?.supportsVision?.(ref.id) === true;
}

/** Validates that a ModelRef from client input belongs to an offered provider & model. */
export function knownModel(value: unknown): ModelRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const ref = value as Record<string, unknown>;
  if (typeof ref.provider !== "string" || typeof ref.id !== "string") return undefined;
  const adapter = adapters.get(ref.provider);
  if (!adapter) return undefined;
  return adapter.allModels().some((m) => m.id === ref.id) ? { provider: ref.provider, id: ref.id } : undefined;
}

export async function verifyProvider(providerId: string, modelId: string | undefined, key: string | undefined, address?: string): Promise<VerifyResult> {
  const adapter = adapters.get(providerId);
  if (!adapter) return { ok: false, problem: "That provider is not known.", hint: "Choose another provider." };
  return adapter.verify(modelId, key, address);
}

export async function removeProviderKey(providerId: string): Promise<void> {
  await adapters.get(providerId)?.removeKey();
}

export async function firstConnectedModel(except?: string): Promise<ModelRef | null> {
  for (const provider of await listProviders()) {
    if (provider.id === except || provider.status !== "ready") continue;
    const model = provider.models.find((m) => m.recommended) ?? provider.models[0];
    if (model) return { provider: model.provider, id: model.id };
  }
  return null;
}

export async function completeOnce(ref: ModelRef, systemPrompt: string, prompt: string, options: {
  maxTokens?: number;
  signal?: AbortSignal;
  userId: string;
  stillAllowed?: () => boolean | Promise<boolean>;
} & (
  | { purpose: "local-comparison"; stillAllowed: () => boolean }
  | { purpose: "local-review"; chat: Chat; stillAllowed: () => boolean }
  | { purpose: "schedule-draft" | "skill-draft"; chat: Chat }
  | { purpose: "compaction"; chat: Chat; allowRunning?: boolean }
  | { purpose: "memory"; chat: Chat; sources: string[] }
  | {
      purpose: "online-ocr";
      image: { data: string; mimeType: "image/jpeg" };
      review: (outgoing: { systemPrompt: string; prompt: string }, image: Readonly<CompleteImageBlock>) => Promise<boolean>;
      stillAllowed: () => boolean;
    }
  | {
      purpose: "desktop-intent";
      sources: string[];
      images?: CompleteImageBlock[];
      review: (outgoing: { systemPrompt: string; prompt: string }, risk: Exposure) => Promise<CompleteImageBlock[] | void>;
    }
)): Promise<string> {
  const rawImages = "images" in options && Array.isArray(options.images) ? options.images : undefined;
  if (options.purpose !== "desktop-intent" && rawImages && rawImages.length) {
    throw new Error("This model operation accepts text only.");
  }
  const { provider, id } = ref;
  const adapter = adapters.get(provider);
  if (!adapter) throw new Error(`Unknown model provider: ${provider}`);
  const candidateImages = options.purpose === "online-ocr"
    ? [Object.freeze({ data: options.image.data, mimeType: options.image.mimeType })]
    : rawImages?.length ? rawImages : undefined;
  if (candidateImages) {
    if (adapter.supportsVision?.(id) !== true) {
      throw new Error("This model does not accept image input.");
    }
    for (const img of candidateImages) {
      if (!img || typeof img.data !== "string" || !img.data.length ||
          (img.mimeType !== "image/jpeg" && img.mimeType !== "image/png" && img.mimeType !== "image/webp")) {
        throw new Error("Invalid image input.");
      }
    }
  }
  const { purpose, userId, stillAllowed, signal, maxTokens } = options;
  const outgoing = { systemPrompt, prompt };
  const state = user(userId);
  if ((options.purpose === "memory" || options.purpose === "schedule-draft" || options.purpose === "skill-draft" || options.purpose === "compaction") && !options.chat) {
    throw new ModelConsentRequired();
  }
  const allowRunning = options.purpose === "compaction" && options.allowRunning === true;
  const evidence = options.purpose !== "local-comparison" && options.purpose !== "desktop-intent" && options.purpose !== "online-ocr"
    ? chatDisclosureEvidence(state, options.chat, allowRunning)
    : undefined;
  const sources = [...(evidence?.sources ?? []), ...("sources" in options ? options.sources : [])];
  const input = { operation: purpose, destination: `${provider} / ${id}`, outgoing, sources, intent: "" };
  let checkedPolicy: string | undefined;
  let finalImages: CompleteImageBlock[] | undefined = candidateImages;
  if (options.purpose === "online-ocr") {
    // Other saved model choices never cover these pixels. Only the fixed prompt and
    // the exact image that was shown, or that the image choice covers, may leave the device.
    const image = candidateImages?.[0];
    signal?.throwIfAborted();
    if (!image || image.mimeType !== "image/jpeg" || adapter.localOnly || !options.stillAllowed() ||
        await options.review(Object.freeze(outgoing), image) !== true) throw new ModelConsentRequired();
    // Approving may itself save the image choice. A revocation during the review fails stillAllowed.
    checkedPolicy = modelDisclosureBinding(state);
  } else if (options.purpose === "desktop-intent") {
    const risk = await assessDisclosure(input, Boolean(candidateImages?.length), signal);
    signal?.throwIfAborted();
    const reviewedImages = await options.review(outgoing, risk);
    if (reviewedImages !== undefined) {
      if (!Array.isArray(reviewedImages)) throw new Error("Unreviewed image cannot be sent.");
      const keyOf = (img: CompleteImageBlock) => `${img.mimeType}\0${img.caption ?? ""}\0${img.data}`;
      const allowed = new Set((candidateImages ?? []).map(keyOf));
      for (const img of reviewedImages) {
        if (!img || !allowed.has(keyOf(img))) {
          throw new Error("Unreviewed image cannot be sent.");
        }
      }
      finalImages = reviewedImages.length ? reviewedImages : undefined;
    }
  } else if (options.purpose === "local-comparison") {
    if (provider !== "local" || !adapter.localOnly) throw new ModelConsentRequired();
  } else if (options.purpose === "local-review") {
    if (provider !== "local" || !adapter.localOnly || !options.chat) throw new ModelConsentRequired();
  } else if (!adapter.localOnly) {
    if (evidence && !evidence.allowed()) throw new ModelConsentRequired();
    const privateTokens = evidence?.privateTokens;
    const decision = await modelTransferDecision(state, options.purpose, { ...input, outgoing: auxiliaryOutgoing(options.purpose, systemPrompt, prompt, state.settings.locale) }, { provider, signal, privateTokens });
    if (decision.needsReview) throw new ModelConsentRequired();
    checkedPolicy = decision.policy;
  }
  const authorize = async () => {
    if (purpose === "online-ocr" && (adapter !== adapters.get(provider) || adapter.localOnly ||
        adapter.supportsVision?.(id) !== true)) throw new ModelConsentRequired();
    if (stillAllowed && !await stillAllowed()) {
      if (purpose === "desktop-intent") throw new DOMException("The Fast-Forward destination or settings changed. Prepare a new prompt.", "AbortError");
      throw new ModelConsentRequired();
    }
    signal?.throwIfAborted();
    if (user(userId) !== state || (evidence && !evidence.allowed()) || (checkedPolicy && checkedPolicy !== modelDisclosureBinding(state))) throw new ModelConsentRequired();
  };
  const callOpts: CompleteOptions = {
    maxTokens,
    signal,
    ...(finalImages?.length ? { images: finalImages } : {}),
  };
  const maxRetries = purpose === "online-ocr" || purpose === "local-review" || purpose === "local-comparison" ? 0 : 1;
  const retryDelayMs = 750;
  for (let attempt = 0; ; attempt++) {
    await authorize();
    try {
      const send = () => withProviderDispatch(authorize, signal, () =>
        adapter.completeOnce(id, outgoing.systemPrompt, outgoing.prompt, callOpts),
        undefined, false, purpose,
      );
      return await ("chat" in options ? withChatDispatch(options.chat.id, send) : send());
    } catch (err) {
      if (attempt < maxRetries && err instanceof RetryableProviderStreamError) {
        await authorize();
        await abortableDelay(retryDelayMs, signal);
        continue;
      }
      throw err;
    }
  }
}

export class ModelConsentRequired extends Error {
  constructor() { super("This model transfer requires permission. Review the selected model’s data permissions in Connections."); }
}
