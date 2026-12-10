// Server-Sent Events (SSE) client & incremental state reducer for live runtime updates.

import type {
  Artifact,
  Chat,
  ChatMessage,
  Connection,
  CustomMcpServer,
  FolderGrant,
  Memory,
  MemoryGraph,
  MemorySearchStatus,
  MemorySuggestion,
  OtherApp,
  OtherAppStatusResult,
  Part,
  Plugin,
  Project,
  ProviderInfo,
  RuntimeStatus,
  ScheduledTask,
  ServerEvent,
  Settings,
  SignInState,
} from "@shared/types";
import { api, invalidateListenerProof, isUnauthorizedError } from "./api";
import { dispatchPluginEvent } from "./pluginEvents";
import { forgetLocal, PRESERVED_AFTER_BOOTSTRAP } from "./storage";

export interface EventSlice {
  status: "loading" | "ready" | "offline" | "locked";
  chats: Chat[];
  projects: Project[];
  messages: Record<string, ChatMessage[]>;
  connections: Connection[];
  otherApps: OtherApp[];
  otherAppStatuses: Record<string, OtherAppStatusResult>;
  mcpServers: CustomMcpServer[];
  providers: ProviderInfo[];
  runtime: RuntimeStatus | null;
  settings: Settings;
  signIns: Record<string, SignInState>;
  folders: FolderGrant[];
  plugins: Plugin[];
  memories: Memory[];
  memorySuggestions: MemorySuggestion[];
  graph: MemoryGraph;
  memorySearch: MemorySearchStatus | null;
  artifacts: Artifact[];
  artifactId?: string | null;
  schedules: ScheduledTask[];
  notesVersion: number;
}

function upsertMessage(list: ChatMessage[] | undefined, message: ChatMessage): ChatMessage[] {
  const current = list ?? [];
  const i = current.findIndex((m) => m.id === message.id);
  if (i === -1) return [...current, message];
  const next = current.slice();
  next[i] = message;
  return next;
}

function mapMessage(list: ChatMessage[] | undefined, messageId: string, fn: (m: ChatMessage) => ChatMessage): ChatMessage[] | undefined {
  if (!list) return undefined;
  const i = list.findIndex((m) => m.id === messageId);
  if (i === -1) return undefined;
  const next = list.slice();
  next[i] = fn(list[i]);
  return next;
}

function upsertPart(parts: Part[] | undefined, part: Part): Part[] {
  const current = parts ?? [];
  const i = current.findIndex((p) => p.id === part.id);
  if (i === -1) return [...current, part];
  const next = current.slice();
  next[i] = part;
  return next;
}

type Setter = (partial: Partial<EventSlice> | ((state: EventSlice) => Partial<EventSlice>)) => void;
type Getter = () => EventSlice;

let messageEventSeq = 0;
const chatEventSeq = new Map<string, number>();
let localResetInFlight = false;
let handledResetInstallId: string | null = null;

/** Marks that this tab initiated `POST /api/reset`, preventing its SSE stream from aborting the request via reload. */
export function beginLocalReset(): void {
  localResetInFlight = true;
}

/** Completes the local reset suppression window, recording the new `installId` so the deferred SSE broadcast is ignored in this tab. */
export function finishLocalReset(installId?: string): void {
  localResetInFlight = false;
  if (installId) handledResetInstallId = installId;
}

function isLocalResetHandled(installId?: string): boolean {
  if (localResetInFlight) return true;
  if (installId && handledResetInstallId === installId) {
    handledResetInstallId = null;
    return true;
  }
  return false;
}

function bumpChatEvent(chatId: string): void {
  chatEventSeq.set(chatId, ++messageEventSeq);
}

/** Monotonic sequence counter for message/part SSE mutations on a chat (used to avoid stale resync clobbers). */
export function getChatEventSeq(chatId: string): number {
  return chatEventSeq.get(chatId) ?? 0;
}

export function applyServerEvent(event: ServerEvent, set: Setter, get: Getter): void {
  switch (event.type) {
    case "hello":
      return;
    case "reset":
      if (isLocalResetHandled(event.installId)) return;
      // The server keeps the requesting browser's session alive while revoking all other browsers;
      // preserve this origin's request key so the reload does not lock out the browser that asked.
      forgetLocal(PRESERVED_AFTER_BOOTSTRAP);
      window.location.replace("/");
      return;
    case "chat.upsert":
      set((s) => {
        const exists = s.chats.some((c) => c.id === event.chat.id);
        return { chats: exists ? s.chats.map((c) => (c.id === event.chat.id ? event.chat : c)) : [event.chat, ...s.chats] };
      });
      return;
    case "projects":
      set({ projects: event.projects });
      return;
    case "chat.removed":
      bumpChatEvent(event.chatId);
      set((s) => {
        const { [event.chatId]: _gone, ...messages } = s.messages;
        return { chats: s.chats.filter((c) => c.id !== event.chatId), messages };
      });
      return;
    case "message.upsert":
      bumpChatEvent(event.chatId);
      set((s) => ({ messages: { ...s.messages, [event.chatId]: upsertMessage(s.messages[event.chatId], event.message) } }));
      return;
    case "message.removed":
      bumpChatEvent(event.chatId);
      set((s) => {
        const list = s.messages[event.chatId];
        return list ? { messages: { ...s.messages, [event.chatId]: list.filter((m) => m.id !== event.messageId) } } : s;
      });
      return;
    case "part.upsert":
      bumpChatEvent(event.chatId);
      set((s) => {
        const next = mapMessage(s.messages[event.chatId], event.messageId, (m) => ({ ...m, parts: upsertPart(m.parts, event.part) }));
        return next ? { messages: { ...s.messages, [event.chatId]: next } } : s;
      });
      return;
    case "part.delta":
      bumpChatEvent(event.chatId);
      set((s) => {
        const next = mapMessage(s.messages[event.chatId], event.messageId, (m) => ({
          ...m,
          parts: (m.parts ?? []).map((p) => (p.id === event.partId && p.type === "text" ? { ...p, text: p.text + event.delta } : p)),
        }));
        return next ? { messages: { ...s.messages, [event.chatId]: next } } : s;
      });
      return;
    case "connections":
      set({ connections: event.connections });
      return;
    case "otherApps":
      set({ otherApps: event.apps });
      return;
    case "otherAppStatuses":
      set({ otherAppStatuses: event.statuses });
      return;
    case "mcpServers":
      set({ mcpServers: event.servers });
      return;
    case "providers":
      set({ providers: event.providers });
      return;
    case "runtime":
      set({ runtime: event.runtime });
      return;
    case "settings":
      set({ settings: event.settings });
      return;
    case "signin":
      set((s) => ({ signIns: { ...s.signIns, [event.state.providerId]: event.state } }));
      return;
    case "folders":
      set({ folders: event.folders });
      return;
    case "plugins":
      set({ plugins: event.plugins });
      return;
    case "memories":
      set({
        memories: event.memories,
        graph: event.graph ?? get().graph,
        ...(event.suggestions ? { memorySuggestions: event.suggestions } : {}),
      });
      return;
    case "memorySearch":
      set((s) => ({ memorySearch: event.status, settings: { ...s.settings, memorySearch: event.status.enabled } }));
      return;
    case "artifact":
      set((s) => ({ artifacts: [event.artifact, ...s.artifacts.filter((a) => a.id !== event.artifact.id)] }));
      return;
    case "artifact.removed":
      set(s => ({ artifacts: s.artifacts.filter(a => a.id !== event.id), ...(s.artifactId === event.id && { artifactId: null }) }));
      return;
    case "plugin.event":
      dispatchPluginEvent(event.pluginId, event.event, event.payload);
      return;
    case "notes.changed":
      set((s) => ({ notesVersion: s.notesVersion + 1 }));
      return;
    case "schedules":
      set({ schedules: event.schedules });
      return;
  }
}

let activeSource: EventSource | null = null;
let pageLifecycle: AbortController | undefined;
let reconnectTimer: number | null = null;
let connectAttempt = 0;

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/** Immediately tears down the live SSE stream, pending reconnect timers, and lifecycle listeners (e.g. on logout/lock). */
export function disconnectEvents(): void {
  ++connectAttempt;
  clearReconnectTimer();
  pageLifecycle?.abort();
  pageLifecycle = undefined;
  activeSource?.close();
  activeSource = null;
}

/** Opens and maintains the `/api/events` SSE stream with automatic reconnect & resync. */
export function connectEvents(opts: { set: Setter; get: Getter; onResync: () => Promise<void>; onLocked: () => void }): void {
  if (opts.get().status === "locked") return;
  const lock = () => opts.onLocked();
  clearReconnectTimer();
  pageLifecycle?.abort();
  pageLifecycle = new AbortController();
  const { signal } = pageLifecycle;
  // Cached documents share the browser's per-origin connection budget with the visible UI.
  window.addEventListener("pagehide", () => {
    ++connectAttempt;
    clearReconnectTimer();
    activeSource?.close();
    activeSource = null;
  }, { signal });
  window.addEventListener("pageshow", event => {
    if (event.persisted && opts.get().status !== "locked") {
      opts.set({ status: "offline" });
      connectEvents(opts);
    }
  }, { signal });
  activeSource?.close();
  activeSource = null;
  const attempt = ++connectAttempt;
  // An EventSource cannot send the request key, so the stream is opened with a ticket: asked for
  // with the key, good once and for 30 seconds. Every reconnect asks for a new one.
  void api.eventsTicket().then(
    ({ ticket }) => {
      if (attempt === connectAttempt && opts.get().status !== "locked") openStream(opts, ticket, attempt);
    },
    (err) => {
      if (attempt !== connectAttempt || opts.get().status === "locked") return;
      if (isUnauthorizedError(err)) return lock();
      if (opts.get().status === "ready") opts.set({ status: "offline" });
      clearReconnectTimer();
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (attempt === connectAttempt && opts.get().status !== "locked") connectEvents(opts);
      }, 2000);
    },
  );
}

function openStream(opts: { set: Setter; get: Getter; onResync: () => Promise<void>; onLocked: () => void }, ticket: string, attempt: number): void {
  if (opts.get().status === "locked") return;
  const lock = () => opts.onLocked();
  let opened = opts.get().status === "offline";
  const source = new EventSource(`/api/events?ticket=${encodeURIComponent(ticket)}`);
  activeSource = source;

  source.onmessage = (e) => {
    if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
    try {
      applyServerEvent(JSON.parse(e.data) as ServerEvent, opts.set, opts.get);
    } catch {
      // Ignore malformed frames rather than breaking the stream.
    }
  };

  source.onopen = () => {
    if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
    if (opened || opts.get().status === "offline") void opts.onResync();
    opened = true;
  };

  source.onerror = () => {
    if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
    invalidateListenerProof();
    if (opts.get().status === "ready") opts.set({ status: "offline" });
    // The ticket in this stream's address is spent, so the browser's own retry would be refused.
    // Close it and reconnect through connectEvents, which gets a fresh one.
    if (source.readyState !== EventSource.OPEN) {
      source.close();
      clearReconnectTimer();
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
        void api.session().then(
          (s) => {
            if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
            if (s.ok) connectEvents(opts);
            else lock();
          },
          () => {
            if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
            connectEvents(opts);
          },
        );
      }, 2000);
    }
  };
}
