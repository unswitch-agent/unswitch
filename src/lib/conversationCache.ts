import type { Bootstrap, ChatMessage, ModelRef, ThinkingEffort } from "@shared/types";
import { editDrafts } from "./browserData";
import { clearLiveTranscripts } from "./live-transcripts";

interface ConversationState {
  drafts: Record<string, string>;
  loaded: Record<string, boolean>;
  messages: Record<string, ChatMessage[]>;
  pendingModels: Record<string, ModelRef | null>;
  pendingEfforts: Record<string, ThinkingEffort | null>;
  voiceFor: string | null;
}

/** Where the words typed on a dock wait until its first message starts a conversation. */
export const dockDraftKey = (id: string) => `dock:${id}`;
export const dockDraftKeys = ({ drafts, pendingModels, pendingEfforts }: Pick<ConversationState, "drafts" | "pendingModels" | "pendingEfforts">) =>
  Object.keys({ ...drafts, ...pendingModels, ...pendingEfforts }).filter(key => key.startsWith(dockDraftKey("")));

function without<T>(items: Record<string, T>, gone: Set<string>): Record<string, T> {
  const next = { ...items };
  for (const id of gone) delete next[id];
  return next;
}

/** Invalidate pending reads and draft rollbacks even if an import later reuses a removed id. */
export class ConversationCache {
  private readonly active = new Map<string, object>();
  private readonly privateDrafts = new Set<string>();

  guard(key: string): () => boolean {
    const token = this.active.get(key) ?? {};
    this.active.set(key, token);
    return () => this.active.get(key) === token;
  }

  reset() {
    clearLiveTranscripts();
    this.active.clear();
    this.privateDrafts.clear();
  }

  isPrivate(key: string) {
    return this.privateDrafts.has(key);
  }

  edit(key: string, text: string, memoryOnly?: boolean) {
    // Only touch this key. Rewriting the entire tab's snapshot can resurrect deleted drafts.
    if (!text) this.privateDrafts.delete(key);
    else if (memoryOnly) this.privateDrafts.add(key);
    void editDrafts([key], this.isPrivate(key) ? undefined : text);
  }

  remove(state: ConversationState, keys: string[]) {
    if (!keys.length) return {};
    const gone = new Set(keys);
    for (const key of gone) {
      clearLiveTranscripts(key);
      this.privateDrafts.delete(key);
      this.active.delete(key);
    }
    void editDrafts(keys);
    return {
      drafts: without(state.drafts, gone),
      loaded: without(state.loaded, gone),
      messages: without(state.messages, gone),
      pendingModels: without(state.pendingModels, gone),
      pendingEfforts: without(state.pendingEfforts, gone),
      ...(state.voiceFor && gone.has(state.voiceFor) ? { voiceFor: null, voiceNewChatOptions: undefined } : {}),
    };
  }

  reconcile(state: ConversationState, { chats, projects, tiles = [] }: Pick<Bootstrap, "chats" | "projects" | "tiles">) {
    const live = new Set<string>(["new", ...chats.map(c => c.id), ...projects.map(p => `new:${p.id}`), ...tiles.map(tile => tile.id)]);
    // The bootstrap doesn't list docks. See `listDocks` in the store.
    const gone = (key: string) => !live.has(key) && !key.startsWith(dockDraftKey(""));
    const keys = new Set([...this.active.keys(), ...Object.keys(state.drafts), ...Object.keys(state.loaded),
      ...Object.keys(state.messages), ...Object.keys(state.pendingModels), ...Object.keys(state.pendingEfforts)]);
    if (state.voiceFor) keys.add(state.voiceFor);
    return this.remove(state, [...keys].filter(gone));
  }
}
