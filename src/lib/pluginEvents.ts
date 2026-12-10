import type { ModelRef, ThinkingEffort } from "@shared/types";

const eventHandlers = new Map<string, (event: string, payload: unknown) => void>();

export function registerPluginEventHandler(pluginId: string, handler: (event: string, payload: unknown) => void): void {
  eventHandlers.set(pluginId, handler);
}

export function dispatchPluginEvent(pluginId: string, event: string, payload: unknown): void {
  eventHandlers.get(pluginId)?.(event, payload);
}

type DraftModel = { model: ModelRef; thinkingEffort: ThinkingEffort | null };
let draftModelForSend: ((key: string, text: string) => DraftModel | undefined) | undefined;

export function registerDraftModelForSend(resolve: typeof draftModelForSend): void {
  draftModelForSend = resolve;
}

export function acceptedDraftModel(key: string, text: string): DraftModel | undefined {
  return draftModelForSend?.(key, text);
}
