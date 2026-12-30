// Server-Sent Events (SSE) client & incremental state reducer for live runtime updates.

import type {
  Artifact,
  Chat,
  ChatMessage,
  Connection,
  CustomMcpServer,
  FolderGrant,
  JobInboxSummary,
  LiveDesktopStreamEvent,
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
  TodaySummary,
  ServerEvent,
  Settings,
  SignInState,
} from "@shared/types";
import { type Pages, withNewer } from "@shared/pages";
import type { ShownSkill } from "@shared/saved-skills";
import type { SavedTile } from "@shared/tiles";
import { api, invalidateListenerProof, isUnauthorizedError } from "./api";
import { askedHere } from "./dock-link";
import { replaceLiveOwner } from "./live-owner";
import { clearLiveReviews, isRetiredLiveSession, receiveLiveReview, retireLiveReview } from "./live-reviews";
import { clearLiveTranscripts, receiveLiveTranscript } from "./live-transcripts";
import { BASE } from "./pinned";
import { dispatchPluginEvent } from "./pluginEvents";
import { screenRequested } from "./screenEvents";
import { resetBrowserData } from "./storage";
import type { SkillReview } from "./storeDefaults";

export interface EventSlice {
  pendingPermission?: import("../../shared/dispatch-permissions.ts").DispatchPermission | null;
  permissionRevision?: number;
  status: "loading" | "ready" | "offline" | "locked";
  chats: Chat[];
  projects: Project[];
  replaceProjects: (projects: Project[]) => void;
  removeChat: (id: string) => void;
  removeDockDraft: (dockId: string) => void;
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
  tiles: SavedTile[];
  pages: Pages;
  today?: TodaySummary;
  jobs?: JobInboxSummary;
  savedSkills: ShownSkill[];
  skillReview: SkillReview | null;
  notesVersion: number;
  dockRevisions: Record<string, number>;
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

const liveDesktopListeners = new Set<(event: LiveDesktopStreamEvent) => void>();

export function subscribeLiveDesktopEvent(listener: (event: LiveDesktopStreamEvent) => void): () => void {
  liveDesktopListeners.add(listener);
  return () => {
    liveDesktopListeners.delete(listener);
  };
}

let localResetInFlight = false;
let handledResetInstallId: string | null = null;

/** Marks that this tab initiated `POST /api/reset`, preventing its SSE stream from aborting the request via reload. */
export function beginLocalReset(): void {
  localResetInFlight = true;
}

/** Completes the local reset suppression window, recording the new `installId` so the deferred SSE broadcast is ignored in this tab. */
export function finishLocalReset(installId?: string): void {
  localResetInFlight = false;
  if (installId) {
    clearLiveTranscripts();
    resetBrowserData(installId);
    handledResetInstallId = installId;
  }
}

function isLocalResetHandled(installId?: string): boolean {
  if (localResetInFlight) return true;
  if (installId && handledResetInstallId === installId) {
    handledResetInstallId = null;
    return true;
  }
  return false;
}

const reads = new Set<ServerEvent[]>();

/** Waits for an answer from the server, and gives it with the events that arrived meanwhile. The answer may be older than those. */
export async function readWithEvents<T>(read: () => Promise<T>): Promise<[T, ServerEvent[]]> {
  const events: ServerEvent[] = [];
  reads.add(events);
  try {
    return [await read(), events];
  } finally {
    reads.delete(events);
  }
}

/** What an answer shows once these events are applied to it. Each may already be in the answer, and then changes nothing. */
export function withEvents<S extends EventSlice>(answer: S, events: ServerEvent[]): S {
  const set: Setter = (patch) => { next = { ...next, ...(typeof patch === "function" ? patch(next) : patch) }; };
  let next: S = {
    ...answer,
    removeChat: (id: string) => set((s) => ({ chats: s.chats.filter((chat) => chat.id !== id) })),
    replaceProjects: (projects: Project[]) => set({ projects }),
  };
  for (const event of events) applyServerEvent(event, set, () => next);
  return next;
}

/** Events that say how something in the bootstrap is now, and do nothing else. */
const BOOTSTRAP_EVENTS: ReadonlySet<ServerEvent["type"]> = new Set([
  "chat.upsert", "chat.removed", "projects", "connections", "otherApps", "otherAppStatuses", "mcpServers", "providers", "runtime",
  "settings", "folders", "plugins", "memories", "memorySearch", "artifact", "artifact.removed", "tile", "tile.removed", "page",
  "schedules", "today", "jobs", "saved-skills",
]);
export const inBootstrap = (event: ServerEvent) => BOOTSTRAP_EVENTS.has(event.type);

const CHAT_EVENTS: ReadonlySet<ServerEvent["type"]> = new Set(["message.upsert", "message.removed", "part.upsert", "part.delta"]);
export const inChat = (chatId: string) => (event: ServerEvent) =>
  event.type === "chat.upsert" ? event.chat.id === chatId : CHAT_EVENTS.has(event.type) && "chatId" in event && event.chatId === chatId;

type Delta = Extract<ServerEvent, { type: "part.delta" }>;
/** A model can send a hundred pieces a second. The screen takes them in groups, 25 times a second. */
const DELTA_MS = 40;
let waiting: { deltas: Delta[]; timer: number; apply: (delta: Delta) => void } | null = null;

function flushDeltas(): void {
  if (!waiting) return;
  const { deltas, timer, apply } = waiting;
  waiting = null;
  window.clearTimeout(timer);
  for (const delta of deltas) apply(delta);
}

function dropDeltas(): void {
  if (waiting) window.clearTimeout(waiting.timer);
  waiting = null;
}

/** Applies events in their order, with the text for one block that arrives close together as one change. */
export function receiveServerEvent(event: ServerEvent, set: Setter, get: Getter): void {
  for (const events of reads) events.push(event);
  if (event.type !== "part.delta") {
    flushDeltas();
    applyServerEvent(event, set, get);
    return;
  }
  waiting ??= { deltas: [], timer: window.setTimeout(flushDeltas, DELTA_MS), apply: (delta) => applyServerEvent(delta, set, get) };
  const last = waiting.deltas.at(-1);
  if (last && last.partId === event.partId && last.messageId === event.messageId && last.chatId === event.chatId && last.at + last.delta.length === event.at) last.delta += event.delta;
  else waiting.deltas.push({ ...event });
}

export function applyServerEvent(event: ServerEvent, set: Setter, get: Getter): void {
  switch (event.type) {
    case "hello":
    case "permissions.changed":
      if (event.type === "hello") replaceLiveOwner(event.liveOwner);
      if (event.pendingPermission !== undefined) {
        set(s => ({ pendingPermission: event.pendingPermission, permissionRevision: (s.permissionRevision ?? 0) + 1 }));
      }
      return;
    case "reset":
      clearLiveReviews();
      clearLiveTranscripts();
      if (isLocalResetHandled(event.installId)) return;
      // The server keeps the requesting browser's session alive while revoking all other browsers;
      // preserve this origin's request key so the reload does not lock out the browser that asked.
      resetBrowserData(event.installId);
      window.location.replace(`${BASE}/`);
      return;
    case "chat.upsert":
      set((s) => {
        const exists = s.chats.some((c) => c.id === event.chat.id);
        return { chats: exists ? s.chats.map((c) => (c.id === event.chat.id ? event.chat : c)) : [event.chat, ...s.chats] };
      });
      return;
    case "projects":
      get().replaceProjects(event.projects);
      return;
    case "chat.removed":
      get().removeChat(event.chatId);
      return;
    case "message.upsert":
      set((s) => ({ messages: { ...s.messages, [event.chatId]: upsertMessage(s.messages[event.chatId], event.message) } }));
      return;
    case "message.removed":
      set((s) => {
        const list = s.messages[event.chatId];
        return list ? { messages: { ...s.messages, [event.chatId]: list.filter((m) => m.id !== event.messageId) } } : s;
      });
      return;
    case "part.upsert":
      retireLiveReview(event.chatId, event.messageId, event.part);
      set((s) => {
        const next = mapMessage(s.messages[event.chatId], event.messageId, (m) => ({ ...m, parts: upsertPart(m.parts, event.part) }));
        return next ? { messages: { ...s.messages, [event.chatId]: next } } : s;
      });
      return;
    case "part.delta":
      set((s) => {
        const next = mapMessage(s.messages[event.chatId], event.messageId, (m) => ({
          ...m,
          parts: (m.parts ?? []).map((p) => (p.id === event.partId && (p.type === "text" || p.type === "thinking") ? { ...p, text: p.text + event.delta.slice(Math.max(0, p.text.length - event.at)) } : p)),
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
    case "live.desktop": {
      const id = event.event.kind === "state" ? event.event.state.sessionId : event.event.sessionId;
      if (id && isRetiredLiveSession(id)) return;
      receiveLiveReview(event.event);
      if (event.event.kind === "review") return;
      receiveLiveTranscript(event.event);
      for (const listener of liveDesktopListeners) {
        try {
          listener(event.event);
        } catch {
          // Never let a subscriber break SSE event dispatch.
        }
      }
      return;
    }
    case "screen":
      screenRequested(event);
      return;
    case "notes.changed":
      set((s) => ({ notesVersion: s.notesVersion + 1 }));
      return;
    case "dock.changed":
      set((s) => ({ dockRevisions: { ...s.dockRevisions, [event.dockId]: event.revision } }));
      if (event.revision === 0) get().removeDockDraft(event.dockId);
      return;
    case "tile":
      set((s) => ({ tiles: s.tiles.some((tile) => tile.id === event.tile.id) ? s.tiles.map((tile) => tile.id === event.tile.id ? event.tile : tile) : [...s.tiles, event.tile] }));
      return;
    case "page":
      set((s) => ({ pages: withNewer(s.pages, event.page) }));
      return;
    case "tile.removed":
      set((s) => ({ tiles: s.tiles.filter((tile) => tile.id !== event.id) }));
      return;
    case "schedules":
      set({ schedules: event.schedules });
      return;
    case "today":
      if (event.today.revision >= (get().today?.revision ?? 0)) set({ today: event.today });
      return;
    case "jobs":
      if (event.summary.revision >= (get().jobs?.revision ?? 0)) set({ jobs: event.summary });
      return;
    case "skill.review":
      // Only the window that asked opens it, and it never takes the place of something the person has open.
      if (askedHere.has(event.chatId) && document.visibilityState === "visible" && !document.querySelector("[role=dialog]:not([data-voice-screen])")) set({ skillReview: { chatId: event.chatId } });
      return;
    case "saved-skills":
      set({ savedSkills: event.savedSkills });
      return;
    case "telebee.alert": {
      if (typeof Notification === "undefined" || !window.isSecureContext || Notification.permission !== "granted") return;
      if (window.matchMedia("(pointer: coarse)").matches) return;
      try {
        const alert = new Notification(event.title, { body: event.body, tag: `telebee:${event.chatId}` });
        alert.onclick = () => {
          alert.close();
          window.focus();
          window.location.hash = "";
          window.history.pushState({}, "", `${BASE}/chat/${encodeURIComponent(event.chatId)}`);
          window.dispatchEvent(new PopStateEvent("popstate"));
        };
      } catch {
        // Browser policies may block runtime notifications; the isolated chat remains visible in the sidebar.
      }
      return;
    }
  }
}

let activeSource: EventSource | null = null;
let pageLifecycle: AbortController | undefined;
let reconnectTimer: number | null = null;
let connectAttempt = 0;
const MAX_RETRY_MS = 30_000;
/** How long to wait before something that failed is tried again. */
export const retryDelay = (tries: number) => Math.min(MAX_RETRY_MS, 1000 * 2 ** tries);

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/** Immediately tears down the live SSE stream, pending reconnect timers, and lifecycle listeners (e.g. on logout/lock). */
export function disconnectEvents(): void {
  replaceLiveOwner();
  ++connectAttempt;
  dropDeltas();
  clearReconnectTimer();
  pageLifecycle?.abort();
  pageLifecycle = undefined;
  activeSource?.close();
  activeSource = null;
}

/** `onResync` resolves to false when it could not read what changed. */
type EventOptions = { set: Setter; get: Getter; onResync: () => Promise<boolean>; onLocked: () => void };

// On local HTTP, leave room for the signed browser preview and at least
// one ordinary request (approval, heartbeat, Stop). Only excess windows
// defer chat events. A newly focused window gets a slot and resyncs.
function withEventSlot(signal: AbortSignal, start: () => void, suspend: () => void, retry: () => void) {
  const locks = window.navigator.locks;
  if (!locks || window.location.protocol !== "http:") return start();

  let release: (() => void) | undefined;
  let timer: number | undefined;
  const wake = () => { if (!signal.aborted) retry(); };
  const cleanup = () => {
    window.clearTimeout(timer);
    window.removeEventListener("focus", wake);
    release?.();
  };
  signal.addEventListener("abort", cleanup, { once: true });
  const waitForFocus = () => {
    if (signal.aborted) return;
    cleanup();
    suspend();
    window.addEventListener("focus", wake, { once: true });
    timer = window.setTimeout(wake, 15_000);
  };
  const request = (slot: number, steal = false) => {
    if (signal.aborted) return;
    void locks.request("unswitch-events:" + slot, steal ? { steal: true } : { ifAvailable: true }, async lock => {
      if (signal.aborted) return;
      if (!lock) {
        if (slot < 4) request(slot + 1);
        else if (document.hasFocus()) request(slot, true);
        else waitForFocus();
        return;
      }
      await new Promise<void>(resolve => {
        release = resolve;
        start();
      });
    }).catch(() => {
      if (signal.aborted) return;
      // Lock theft revokes the old listener. If storage access blocks the
      // Locks API altogether, keep the standard authenticated stream.
      if (release) waitForFocus();
      else start();
    });
  };
  request(1);
}

/** Opens and maintains the `/api/events` SSE stream with automatic reconnect & resync. */
export function connectEvents(opts: EventOptions): void {
  if (opts.get().status === "locked") return;
  replaceLiveOwner();
  clearReconnectTimer();
  pageLifecycle?.abort();
  pageLifecycle = new AbortController();
  const { signal } = pageLifecycle;
  const lease = new AbortController();
  signal.addEventListener("abort", () => lease.abort(), { once: true });
  const suspend = () => {
    replaceLiveOwner();
    ++connectAttempt;
    clearReconnectTimer();
    activeSource?.close();
    activeSource = null;
  };
  window.addEventListener("pagehide", () => {
    lease.abort();
    suspend();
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
  withEventSlot(lease.signal, () => requestEventTicket(opts, attempt), suspend, () => connectEvents(opts));
}

function requestEventTicket(opts: EventOptions, attempt: number) {
  // An EventSource cannot send the request key, so the stream is opened with a ticket: asked for
  // with the key, good once and for 30 seconds. Every reconnect asks for a new one.
  void api.eventsTicket().then(
    ({ ticket }) => {
      if (attempt === connectAttempt && opts.get().status !== "locked") openStream(opts, ticket, attempt);
    },
    (err) => {
      if (attempt !== connectAttempt || opts.get().status === "locked") return;
      if (isUnauthorizedError(err)) return opts.onLocked();
      if (opts.get().status === "ready") opts.set({ status: "offline" });
      clearReconnectTimer();
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (attempt === connectAttempt && opts.get().status !== "locked") connectEvents(opts);
      }, 2000);
    },
  );
}

function openStream(opts: EventOptions, ticket: string, attempt: number): void {
  if (opts.get().status === "locked") return;
  const lock = () => opts.onLocked();
  const source = new EventSource(`/api/events?ticket=${encodeURIComponent(ticket)}`);
  activeSource = source;
  let closed = false;
  const sync = async (tries = 0): Promise<void> => {
    // The stream only says what changes from now on. Without this read, everything before that stays old.
    if (await opts.onResync() !== false) return;
    window.setTimeout(() => {
      if (!closed && activeSource === source && attempt === connectAttempt && opts.get().status !== "locked") void sync(tries + 1);
    }, retryDelay(tries));
  };

  source.onmessage = (e) => {
    if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
    try {
      receiveServerEvent(JSON.parse(e.data) as ServerEvent, opts.set, opts.get);
    } catch {
      // Ignore malformed frames rather than breaking the stream.
    }
  };

  source.onopen = () => {
    if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
    // The initial bootstrap also predates the subscription and can miss changes.
    void sync();
  };

  source.onerror = () => {
    if (activeSource !== source || attempt !== connectAttempt || opts.get().status === "locked") return;
    replaceLiveOwner();
    invalidateListenerProof();
    if (opts.get().status === "ready") opts.set({ status: "offline" });
    // The ticket in this stream's address is spent, so the browser's own retry would be refused.
    // Close it and reconnect through connectEvents, which gets a fresh one.
    if (source.readyState !== EventSource.OPEN) {
      closed = true;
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
