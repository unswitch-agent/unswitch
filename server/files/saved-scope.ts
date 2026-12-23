// Which saved files a conversation may read, for every tool that reads them.
import type { ToolContext } from "../core/tools.ts";
import { chatExcerpt } from "../disclosure/model-transfer.ts";
import type { UserState } from "../store/db.ts";
import type { Artifact } from "../../shared/types.ts";

/** Its own files, and those from other conversations in the same project unless memory was paused there. */
export function savedFileInScope(state: UserState, ctx: Pick<ToolContext, "chatId" | "projectId">, file: Artifact): boolean {
  if ((file.projectId ?? null) !== (ctx.projectId ?? null)) return false;
  if (file.chatId === ctx.chatId) return true;
  const source = state.chats.find(chat => chat.id === file.chatId);
  return !source || (!source.memoryPaused && !source.todayRunId);
}

/** The source recorded when a file from another conversation is used. It may hold anything read there, so it needs every model permission. */
export const SAVED_FILES = "search_saved_files";

/** Text from a saved file keeps the private-data marks of the conversation it came from. */
export function savedExcerpt(state: UserState, chatId: string, text: string) {
  const source = state.chats.find(chat => chat.id === chatId);
  return source ? chatExcerpt(state, source, text) : { text, incomplete: true };
}

/** A card's reply was written where its chart was made. Sent in another conversation, it is something read there and not the person's own words. */
export function cardExcerpt(state: UserState, chatId: string, fileId: string, text: string): { text: string; opaque: boolean } | undefined {
  const file = state.artifacts.find(item => item.id === fileId);
  if (file?.chatId === chatId) return undefined;
  return { text, opaque: !file || savedExcerpt(state, file.chatId, text).incomplete };
}
