// Steps the assistant asks this window for, from the event stream to the voice session that carries them out.
import type { ServerEvent } from "@shared/types";

export type ScreenRequest = Extract<ServerEvent, { type: "screen" }>;
const listeners = new Set<(request: ScreenRequest) => void>();

export function subscribeScreen(listener: (request: ScreenRequest) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const screenRequested = (request: ScreenRequest) => { for (const listener of listeners) listener(request); };
