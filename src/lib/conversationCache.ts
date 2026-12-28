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

/** How much text the chats that are not on screen may hold. */
const MAX_HIDDEN_CHARS = 10_000_000;
const sizes = new WeakMap<ChatMessage[], number>();

/** A list is replaced when something in it changes, so it is measured once. */
function charsOf(messages: ChatMessage[]): number {
  let chars = sizes.get(messages);
  if (chars === undefined) sizes.set(messages, chars = JSON.stringify(messages).length);
  return chars;
}

/** Forgets the messages of the oldest chats above the limit. They are read again when they are opened, and drafts stay. `hidden` starts with the oldest. */
export function withoutOldest({ loaded, messages }: Pick<ConversationState, "loaded" | "messages">, hidden: string[]): Partial<ConversationState> {
  let chars = hidden.reduce((sum, id) => sum + charsOf(messages[id] ?? []), 0);
  const gone = new Set<string>();
  for (const id of hidden) {
    if (chars <= MAX_HIDDEN_CHARS) break;
    chars -= charsOf(messages[id] ?? []);
    gone.add(id);
  }
  return gone.size ? { loaded: without(loaded, gone), messages: without(messages, gone) } : {};
}

/** Invalidate pending reads and draft rollbacks even if an import later reuses a removed id. */
export class ConversationCache {
  private readonly active = new Map<string, object>();
  private readonly privateDrafts = new Set<string>();
  private reads = 0;
  /** The read whose answer each chat shows, and the last one that failed since. */
  private readonly shown = new Map<string, number>();
  private readonly failed = new Map<string, number>();

  guard(key: string): () => boolean {
    const token = this.active.get(key) ?? {};
    this.active.set(key, token);
    return () => this.active.get(key) === token;
  }

  /** One read of a chat. A later one can be answered first, and then this one has nothing to add. */
  read(key: string) {
    const valid = this.guard(key), order = ++this.reads;
    return {
      valid,
      overtaken: () => order < (this.shown.get(key) ?? 0),
      show: () => {
        this.shown.set(key, order);
        if (order > (this.failed.get(key) ?? 0)) this.failed.delete(key);
      },
      fail: () => { this.failed.set(key, Math.max(order, this.failed.get(key) ?? 0)); },
    };
  }

  /** Chats that may show something old, because the last read of them failed. */
  get stale(): ReadonlyMap<string, number> { return this.failed; }

  reset() {
    clearLiveTranscripts();
    this.active.clear();
    this.shown.clear();
    this.failed.clear();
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
      this.shown.delete(key);
      this.failed.delete(key);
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
