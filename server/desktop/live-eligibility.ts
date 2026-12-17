import { isLocalOnlyProvider } from "../core/providers.ts";
import { effectiveChatModel } from "../disclosure/model-transfer.ts";
import { isScheduledRun } from "../schedules/connectors.ts";
import { findChat, LOCAL_USER, user } from "../store/db.ts";

// Occupied from the synchronous start decision until Live teardown completes.
// The engine checks this before writing a message, steering a turn or retrying.
const liveChats = new Set<string>();

export function liveChatReserved(chatId: string): boolean {
  return liveChats.has(chatId);
}

export function reserveLiveChat(chatId: string): void {
  if (liveChats.has(chatId)) throw new Error("Stop the active Live Desktop session first.");
  liveChats.add(chatId);
}

export function releaseLiveChat(chatId: string): void {
  liveChats.delete(chatId);
}

/** Why this chat cannot use Live Desktop, or undefined when it can. `soft` allows a chat that does not exist yet. */
export function liveChatProblem(chatId: string | null, soft = false): string | undefined {
  const state = user(LOCAL_USER);
  const chat = chatId ? findChat(state, chatId) : undefined;
  if (!chat) {
    if (!soft) return "Chat not found.";
    const fallbackModel = state.settings.defaultModel;
    if (fallbackModel && (fallbackModel.provider === "local" || isLocalOnlyProvider(fallbackModel.provider))) {
      return "Live Desktop streaming is unavailable for local-only models. Switch to a cloud model first.";
    }
    return undefined;
  }
  if (chat.externalOrigin) return "Live Desktop streaming is disabled in external chats.";
  if (isScheduledRun(chat)) {
    return "Live Desktop streaming is disabled in scheduled tasks.";
  }
  const model = effectiveChatModel(state, chat);
  if (model && (model.provider === "local" || isLocalOnlyProvider(model.provider))) {
    return "Live Desktop streaming is unavailable for local-only models. Switch to a cloud model first.";
  }
  return undefined;
}
