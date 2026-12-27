// Browser sign-in state machine shared by model providers (ChatGPT, OpenRouter, Claude Code)
// and external connectors (Composio). Nothing secret is ever sent to the browser: it only learns
// which page to open, optional interactive prompts, and when the sign-in is complete.

import { randomBytes } from "node:crypto";
import type { SignInState } from "../../shared/types.ts";
import { getModelProvider, listProviders, type SignInPrompter } from "../core/providers.ts";
import { emit, generation, isResetting, LOCAL_USER } from "../store/db.ts";
import { signInSettled } from "./renewal.ts";

export interface SignInFlowHandler {
  /** `remote` when a paired device started it, whose browser cannot open an address on this computer. */
  start: (update: (patch: Partial<SignInState>) => void, signal: AbortSignal, askPrompt: SignInPrompter, remote: boolean) => Promise<void>;
}

interface Flow {
  state: SignInState;
  abort: AbortController;
  answer?: { id: string; resolve: (value: string) => void; reject: (err: Error) => void };
}

const customFlows = new Map<string, SignInFlowHandler>();
const flows = new Map<string, Flow>();
const signedInListeners: ((providerId: string) => void)[] = [];

/** Registers a non-model browser sign-in flow (such as Composio). */
export function registerSignInFlow(id: string, handler: SignInFlowHandler): void {
  customFlows.set(id, handler);
}

/** Lets the runtime react when any sign-in finishes. */
export function onSignedIn(listener: (providerId: string) => void): void {
  signedInListeners.push(listener);
}

export function signInState(providerId: string): SignInState {
  return flows.get(providerId)?.state ?? { providerId, status: "idle" };
}

function update(flow: Flow, patch: Partial<SignInState>): void {
  Object.assign(flow.state, patch);
  emit(LOCAL_USER, { type: "signin", state: { ...flow.state } });
}

function plain(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/abort|cancel/i.test(text)) return "Sign-in was cancelled.";
  if (/timeout|timed out/i.test(text)) return "Sign-in took too long. Try again when you are ready.";
  if (/EADDRINUSE|address already in use/i.test(text)) return "Another app on this computer is in the middle of a sign-in. Close it, then try again.";
  return "Sign-in did not finish. Try again from Connections.";
}

function resolveHandler(providerId: string): { handler?: SignInFlowHandler; isModel: boolean } {
  const custom = customFlows.get(providerId);
  if (custom) return { handler: custom, isModel: false };
  const modelProvider = getModelProvider(providerId);
  if (modelProvider?.signIn) return { handler: modelProvider.signIn, isModel: true };
  return { isModel: false };
}

/** Starts a browser sign-in flow for a model provider or registered connector. */
export function startSignIn(providerId: string, remote = false): SignInState {
  flows.get(providerId)?.abort.abort();
  const startGen = generation(LOCAL_USER);
  const flow: Flow = { state: { providerId, status: "starting" }, abort: new AbortController() };
  flows.set(providerId, flow);
  emit(LOCAL_USER, { type: "signin", state: { ...flow.state } });

  const { handler, isModel } = resolveHandler(providerId);
  if (!handler) {
    update(flow, { status: "error", error: "This provider does not offer a browser sign-in." });
    return flow.state;
  }

  const stale = () => flows.get(providerId) !== flow || isResetting() || generation(LOCAL_USER) !== startGen;

  const askPrompt: SignInPrompter = (prompt) =>
    new Promise<string>((resolve, reject) => {
      const id = prompt.id || randomBytes(6).toString("hex");
      const clear = () => {
        if (flow.answer?.id === id) {
          flow.answer = undefined;
          if (!stale()) update(flow, { prompt: undefined });
        }
      };
      flow.answer = {
        id,
        resolve: (value) => {
          clear();
          resolve(value);
        },
        reject,
      };
      const onAbort = () => {
        clear();
        reject(new Error("cancelled"));
      };
      flow.abort.signal.addEventListener("abort", onAbort, { once: true });
      if (!stale()) update(flow, { prompt: { ...prompt, id } });
    });

  const finish = async () => {
    if (stale()) return;
    signInSettled(providerId);
    update(flow, { status: "done", prompt: undefined, progress: undefined });
    if (isModel) {
      const providers = await listProviders();
      if (stale()) return;
      emit(LOCAL_USER, { type: "providers", providers });
    }
    if (!stale()) for (const listener of signedInListeners) listener(providerId);
  };

  const fail = (err: unknown) => {
    if (stale()) return;
    flow.answer?.reject(err instanceof Error ? err : new Error("Sign-in failed."));
    flow.answer = undefined;
    update(flow, { status: "error", error: plain(err), prompt: undefined, url: undefined, instructions: undefined });
  };

  handler.start((patch) => !stale() && update(flow, patch), flow.abort.signal, askPrompt, remote).then(finish, fail);
  return flow.state;
}

export function answerSignIn(providerId: string, promptId: string, value: string): SignInState {
  const flow = flows.get(providerId);
  if (flow?.answer?.id === promptId) flow.answer.resolve(value);
  return signInState(providerId);
}

export function cancelSignIn(providerId: string): SignInState {
  const flow = flows.get(providerId);
  if (flow) {
    flow.abort.abort();
    flows.delete(providerId);
  }
  const state: SignInState = { providerId, status: "idle" };
  emit(LOCAL_USER, { type: "signin", state });
  return state;
}

/** Aborts and clears every in-flight sign-in flow (called on app reset). */
export function cancelAllSignIns(): void {
  for (const [providerId, flow] of Array.from(flows)) {
    flow.abort.abort();
    flows.delete(providerId);
    emit(LOCAL_USER, { type: "signin", state: { providerId, status: "idle" } });
  }
}
