// Central Zustand application store.

import { mergeProviderModels, providerHasFullCatalog } from "@/features/models/modelCatalog";
import type { ScreenQuestion } from "./screenParts";
import { acceptedDraftModel } from "./pluginEvents";
import { normalizeLocale } from "@shared/brand";
import type { ChatAbout } from "@shared/chat-about";
import {
  DEFAULT_THINKING_EFFORT,
  type AppId,
  type ApprovalPart,
  type Artifact,
  type Attachment,
  type Bootstrap,
  type Chat,
  type ChatMessage,
  type Connection,
  type CustomMcpServer,
  type FolderGrant,
  type Memory,
  type MemoryGraph,
  type MemorySearchStatus,
  type MemorySuggestion,
  type ModelInfo,
  type ModelRef,
  type OtherApp,
  type OtherAppStatusResult,
  type Personality,
  type Plugin,
  type Project,
  type ProviderInfo,
  type RuntimeStatus,
  type ScheduledTask,
  type Settings,
  type SetupState,
  type SignInState,
  type ThinkingEffort,
} from "@shared/types";
import type { DockSummary } from "@shared/docks";
import { type Pages, type TasksPage, withNewer } from "@shared/pages";
import type { ShownSkill, SkillStart } from "@shared/saved-skills";
import type { StartTab } from "@shared/start-layout";
import type { SavedTile } from "@shared/tiles";
import { create } from "zustand";
import { api, ApiError, clearRequestKey, isUnauthorizedError, setOnUnauthorized } from "./api";
import { lockBrowserData } from "./browserData";
import { proofMarker } from "./browserProof";
import { openBrowserData, redeemLaunchKey, takeHandedIdFromHash, takeLaunchKeyFromHash } from "./browserSession";
import { checkAttachmentSizes, clearAttachmentCache, sendDraft } from "./attachments";
import { ConversationCache, dockDraftKey, dockDraftKeys, withoutOldest } from "./conversationCache";
import type { ScreenSight } from "@shared/screen";
import { askedHere, dockFocus, useDockHere } from "./dock-link";
import { connectEvents, disconnectEvents, inBootstrap, inChat, readWithEvents, retryDelay, withEvents } from "./events";
import { bindLocaleSource, t } from "./i18n";
import { forgetLocal, readDrafts, readFlag, startedOver, STORAGE_KEYS } from "./storage";
import { type ActivityFocus, createFreshSensitiveState, type HandedOver, type ShowToast, type SkillReview, type Toast } from "./storeDefaults";

export { createFreshSensitiveState, type ActivityFocus };

interface State {
  pendingPermission?: import("../../shared/dispatch-permissions.ts").DispatchPermission | null;
  permissionRevision?: number;
  status: "loading" | "ready" | "offline" | "locked";
  /** The runtime's own explanation when it refused to pair this browser because its vault is locked. */
  pairingError: string | null;
  resetWarnings: Bootstrap["resetWarnings"];
  setup: SetupState;
  settings: Settings;
  personality: Personality;
  providers: ProviderInfo[];
  providerCatalogs: Record<string, ModelInfo[]>;
  providerCatalogLoading: Record<string, boolean>;
  openrouterFreeModels: ModelInfo[];
  openrouterFreeModelsLoading: boolean;
  openrouterFreeModelsLoaded: boolean;
  chats: Chat[];
  projects: Project[];
  connections: Connection[];
  otherApps: OtherApp[];
  otherAppStatuses: Record<string, OtherAppStatusResult>;
  mcpServers: CustomMcpServer[];
  plugins: Plugin[];
  memories: Memory[];
  memorySuggestions: MemorySuggestion[];
  graph: MemoryGraph;
  memorySearch: MemorySearchStatus | null;
  artifacts: Artifact[];
  folders: FolderGrant[];
  schedules: ScheduledTask[];
  tiles: SavedTile[];
  pages: Pages;
  /** The person's own to-do note as tasks, or null until a page has read it. */
  tasksPage: TasksPage | null;
  today: Bootstrap["today"];
  jobs: Bootstrap["jobs"];
  savedSkills: ShownSkill[];
  /** The skill on screen for review: a new one from a chat, or one there is. */
  skillReview: SkillReview | null;
  handedId: string | null;
  handedOver: HandedOver | null;
  notesVersion: number;
  /** The last change announced for each Canvas dock. 0 means it was deleted. */
  dockRevisions: Record<string, number>;
  runtime: RuntimeStatus | null;
  signIns: Record<string, SignInState>;

  messages: Record<string, ChatMessage[]>;
  loaded: Record<string, boolean>;
  drafts: Record<string, string>;

  // Interface state
  navOpen: boolean;
  /** The menu stays beside the page on a wide window. */
  navDocked: boolean;
  paletteOpen: boolean;
  artifactId: string | null;
  noteDrawerPath: string | null;
  activityPanelOpen: boolean;
  activityFocus: ActivityFocus | null;
  connectApp: AppId | null;
  connectAddAnother: boolean;
  setupOtherApp: { id: string; name?: string; connected?: boolean } | null;
  modelDialog: boolean;
  modelDialogProvider: string | null;
  /** The view the person is pinning as an app of its own. */
  pinning: StartTab | null;
  featureReview?: { card: ApprovalPart; decide: (decision: "approve" | "deny", excludedPreviewIds?: string[], via?: "voice" | "click") => Promise<string | undefined> };
  voiceFor: string | null;
  /** What this window asks the person, only while voice mode is open. See src/features/screen/confirm.ts. */
  screenQuestion?: ScreenQuestion;
  /** Voice mode as a bar below the page, or over all of it. Unset until it opens. See voiceLayout.ts. */
  voiceBar?: boolean;
  voiceSuspendedByPlugin?: boolean;
  voiceNewChatOptions?: Pick<Chat, "model" | "thinkingEffort"> & { about?: ChatAbout };
  pendingModels: Record<string, ModelRef | null>;
  pendingEfforts: Record<string, ThinkingEffort | null>;
  toasts: Toast[];

  init: () => Promise<void>;
  clearSensitiveState: (opts?: { keepPairingError?: boolean }) => void;
  applyBootstrap: (b: Bootstrap) => void;
  set: (patch: Partial<State>) => void;
  /** Shows a saved result as a panel of the dock on this page, or beside the page when there is none. */
  openArtifact: (id: string, panelId?: string) => void;
  openNoteDrawer: (path: string) => void;
  closeNoteDrawer: () => void;
  openActivityPanel: (focus?: ActivityFocus) => void;
  closeActivityPanel: () => void;
  toggleActivityPanel: () => void;
  toast: ShowToast;
  dismissToast: (id: number, undo?: boolean) => void;
  setDraft: (key: string, text: string, memoryOnly?: boolean) => void;
  takeDraft: (key: string) => () => void;
  setPendingModel: (draftKey: string, model: ModelRef | null) => void;
  setPendingEffort: (draftKey: string, effort: ThinkingEffort | null) => void;
  applyDraftModelSelection: (draftKey: string, selection: { model: ModelRef | null; thinkingEffort: ThinkingEffort | null }) => Promise<boolean>;

  loadChat: (chatId: string, refresh?: AbortSignal) => Promise<boolean>;
  send: (
    chatId: string | null,
    text: string,
    opts?: {
      attachments?: Attachment[];
      projectId?: string | null;
      viaVoice?: boolean;
      signal?: AbortSignal;
      model?: ModelRef | null;
      thinkingEffort?: ThinkingEffort | null;
      card?: string;
      about?: ChatAbout;
      skill?: SkillStart;
      screen?: ScreenSight;
    },
  ) => Promise<string | null>;
  patchSettings: (patch: Partial<Settings>) => Promise<void>;
  setMemorySearch: (on: boolean) => Promise<void>;
  downloadSemanticModel: () => Promise<void>;
  patchSetup: (patch: Partial<SetupState>) => Promise<void>;
  savePersonality: (p: Personality) => Promise<boolean>;
  setProviders: (providers: ProviderInfo[], catalogs?: Record<string, ModelInfo[]>) => void;
  loadProviderCatalog: (providerId: string, opts?: { force?: boolean }) => Promise<ModelInfo[]>;
  loadReadyProviderCatalogs: () => Promise<void>;
  loadOpenRouterFreeModels: (opts?: { force?: boolean }) => Promise<ModelInfo[]>;
  upsertProject: (p: Project) => void;
  removeProject: (id: string) => void;
  replaceProjects: (projects: Project[]) => void;
  removeDockDraft: (dockId: string) => void;
  /** Every dock there is. What was typed on one that is gone is forgotten here too. */
  listDocks: () => Promise<DockSummary[]>;
  removeChat: (chatId: string) => void;
  removeChats: (chatIds: string[]) => void;
  upsertChat: (chat: Chat) => void;
  /** Resolves to the chats that are in the project now, or to undefined when the request failed. */
  moveChatsToProject: (chatIds: string[], projectId: string | null) => Promise<Chat[] | undefined>;
  deleteChats: (chatIds: string[]) => Promise<{ deletedIds: string[]; pluginCleanupFailed?: boolean } | undefined>;
}

const RELOAD_MS = 30_000;

let toastSeq = 0;
let initInFlight: Promise<void> | null = null;
let settingsSeq = 0;
let personalitySeq = 0;
const catalogInFlight = new Map<string, Promise<ModelInfo[]>>();
let openrouterFreeInFlight: Promise<ModelInfo[]> | null = null;
const logoutCleanups = new Set<() => void>();

/** Registers a plugin or feature callback invoked whenever sensitive client state is cleared on lock/logout. */
export function registerLogoutCleanup(fn: () => void): () => void {
  logoutCleanups.add(fn);
  return () => { logoutCleanups.delete(fn); };
}

/** Conversations on screen, with how many places show each of them. */
const shownChats = new Map<string, number>();
/** Conversations that were on screen before, the one that was left last at the end. */
const leftChats = new Set<string>();

/** Keeps a conversation current while it is on screen. Returns how to stop. */
export function showChat(chatId: string): () => void {
  shownChats.set(chatId, (shownChats.get(chatId) ?? 0) + 1);
  return () => {
    const left = (shownChats.get(chatId) ?? 1) - 1;
    if (left) shownChats.set(chatId, left);
    else {
      shownChats.delete(chatId);
      leftChats.delete(chatId);
      leftChats.add(chatId);
    }
  };
}

let sessionEpoch = 0;
/** Tells an answer whether this is still the session it was asked for in. After a lock it may not bring anything back. */
export function sameSession(): () => boolean {
  const epoch = sessionEpoch;
  return () => epoch === sessionEpoch;
}

export const useApp = create<State>((set, get) => {
  const cache = new ConversationCache();
  let installation: string | undefined;
  function invalidate() {
    sessionEpoch++;
    catalogInFlight.clear();
    openrouterFreeInFlight = null;
    cache.reset();
    clearAttachmentCache();
    for (const cleanup of logoutCleanups) {
      try { cleanup(); } catch { /* Best-effort plugin cleanup */ }
    }
  }
  const onScreen = (chatId: string) => shownChats.has(chatId) || chatId === get().voiceFor;
  /** Reads open chats again in place. Bounded, so it never saturates the broker's per-cookie challenge window (`F134`). */
  async function readAgain(chatIds: string[], stop: () => boolean): Promise<void> {
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, chatIds.length) }, async () => {
      while (cursor < chatIds.length && !stop()) await get().loadChat(chatIds[cursor++], AbortSignal.timeout(RELOAD_MS));
    }));
  }
  let retrying = false;
  /** Goes on reading the chats on screen that may show something old. Any other one is read when it is opened. */
  async function retryStale(): Promise<void> {
    if (retrying) return;
    retrying = true;
    for (let tries = 0; ; tries++) {
      await new Promise((resolve) => window.setTimeout(resolve, retryDelay(tries)));
      const left = [...cache.stale.keys()].filter(onScreen);
      if (!left.length) break;
      await readAgain(left, () => get().status === "locked");
    }
    retrying = false;
  }
  let resyncs = 0;
  /** Resolves to false when it has to be tried again. */
  async function resync(): Promise<boolean> {
    const epoch = sessionEpoch, run = ++resyncs;
    const outdated = () => epoch !== sessionEpoch || run !== resyncs || get().status === "locked";
    try {
      const before = get();
      const [boot, events] = await readWithEvents(() => api.bootstrap());
      if (outdated()) return true;
      const latest = get();
      const now = withEvents({ ...latest, ...boot }, events.filter(inBootstrap));
      const known = new Set([...before.chats, ...now.chats].map((c) => c.id));
      get().applyBootstrap(boot.installId !== installation ? boot : {
        ...now,
        // A chat this window just made may be here before its event is.
        chats: [...latest.chats.filter((c) => !known.has(c.id)), ...now.chats],
        // A look this window asked for is not sent to every window, so it may be newer without an event.
        ...(latest.pages !== before.pages && { pages: withNewer(now.pages, latest.pages) }),
        // No event tells about these, so what was changed here meanwhile stays.
        ...(latest.setup !== before.setup && { setup: latest.setup }),
        ...(latest.personality !== before.personality && { personality: latest.personality }),
        ...(latest.resetWarnings !== before.resetWarnings && { resetWarnings: latest.resetWarnings }),
      });
      // What is on screen is read again in place, so nobody loses the line they are reading. Any other
      // chat is read when it is opened next.
      const loaded = Object.keys(get().loaded).filter(onScreen);
      set({ loaded: Object.fromEntries(loaded.map((id) => [id, true])), dockRevisions: {} });
      await readAgain(loaded, outdated);
      // A dock may have been deleted while no event could say so.
      if (dockDraftKeys(get()).length) await get().listDocks().catch(() => undefined);
      return true;
    } catch (err) {
      if (outdated()) return true;
      if (isUnauthorizedError(err)) {
        get().clearSensitiveState();
        return true;
      }
      set({ status: "offline" });
      return false;
    }
  }

  let pendingLaunchKey: string | null = null;

  return {
    status: "loading",
    pairingError: null,
    ...createFreshSensitiveState(),
    drafts: readDrafts(),

    // Not part of what a pairing clears: a new window can bring files along with its pairing link.
    handedId: null,
    navOpen: false,
    navDocked: readFlag(STORAGE_KEYS.navDocked),
    paletteOpen: false,

    clearSensitiveState: (opts) => {
      invalidate();
      installation = undefined;
      disconnectEvents();
      clearRequestKey();
      if (opts?.keepPairingError) lockBrowserData();
      else forgetLocal();
      set({
        status: "locked",
        ...(opts?.keepPairingError ? {} : { pairingError: null }),
        ...createFreshSensitiveState(),
        drafts: {},
      });
    },

    init: async () => {
      const handedId = takeHandedIdFromHash();
      if (handedId) set({ handedId });
      // Always eagerly scrub `#k=` from the URL hash even if an earlier `init()` is still in flight.
      pendingLaunchKey = takeLaunchKeyFromHash() ?? pendingLaunchKey;
      if (initInFlight) return initInFlight;
      const epoch = sessionEpoch;
      const run = (async () => {
        try {
          if (pendingLaunchKey) {
            const key = pendingLaunchKey;
            pendingLaunchKey = null;
            const pairingError = await redeemLaunchKey(key);
            if (epoch !== sessionEpoch) return;
            set({ pairingError });
          }
          const boot = await api.bootstrap();
          if (epoch !== sessionEpoch) return;
          startedOver(boot.installId);
          const opened = await openBrowserData(boot.installId);
          if (epoch !== sessionEpoch) return;
          if (!installation) set({ drafts: readDrafts(), navDocked: readFlag(STORAGE_KEYS.navDocked) });
          get().applyBootstrap(boot);
          if (!opened) get().toast(t("errors.browserStorage"), "bad");
          connectEvents({ set, get, onResync: resync, onLocked: () => get().clearSensitiveState() });
        } catch (err) {
          if (epoch !== sessionEpoch) return;
          if (isUnauthorizedError(err)) return get().clearSensitiveState({ keepPairingError: true });
          set({ status: "offline" });
          setTimeout(() => { if (epoch === sessionEpoch && get().status === "offline") void get().init(); }, 2000);
        } finally {
          initInFlight = null;
          if (pendingLaunchKey) void get().init();
        }
      })();
      initInFlight = run;
      return run;
    },

    applyBootstrap: (b) => {
      const restarted = startedOver(b.installId) || (installation !== undefined && installation !== b.installId);
      installation = b.installId;
      if (restarted) {
        invalidate();
        if (proofMarker()) {
          void openBrowserData(b.installId).catch(() => false).then(ok => {
            if (!ok && installation === b.installId) get().toast(t("errors.browserStorage"), "bad");
          });
        }
      }
      set((s) => {
        const nextCatalogs: Record<string, ModelInfo[]> = {};
        if (!restarted) {
          for (const p of b.providers) {
            if (p.status === "ready" && providerHasFullCatalog(p) && s.providerCatalogs[p.id]) {
              nextCatalogs[p.id] = mergeProviderModels(p.models, s.providerCatalogs[p.id]);
            }
          }
        }
        return {
          ...(restarted ? { ...createFreshSensitiveState(), drafts: {} } : cache.reconcile(s, b)),
          status: "ready",
          pairingError: null,
          resetWarnings: b.resetWarnings,
          setup: b.setup,
          settings: { ...createFreshSensitiveState().settings, ...b.settings, locale: normalizeLocale(b.settings?.locale) },
          personality: b.personality,
          providers: b.providers,
          providerCatalogs: nextCatalogs,
          chats: b.chats,
          projects: b.projects,
          connections: b.connections,
          otherApps: b.otherApps ?? [],
          ...(restarted || !b.runtime?.composioConnected
            ? { otherAppStatuses: {} }
            : { otherAppStatuses: { ...s.otherAppStatuses, ...b.otherAppStatuses } }),
          mcpServers: b.mcpServers ?? [],
          plugins: b.plugins,
          memories: b.memories,
          memorySuggestions: b.memorySuggestions ?? [],
          graph: b.graph ?? { entities: [], relations: [] },
          memorySearch: b.memorySearch ?? null,
          artifacts: b.artifacts,
          folders: b.folders ?? [],
          schedules: b.schedules ?? [],
          tiles: b.tiles ?? [],
          pages: b.pages ?? s.pages,
          today: b.today,
          jobs: b.jobs,
          savedSkills: b.savedSkills ?? [],
          runtime: b.runtime,
        };
      });
      const refs: Array<ModelRef | null | undefined> = [
        b.settings?.defaultModel,
        ...b.chats.map((c) => c.model),
        ...(b.schedules ?? []).map((sc) => sc.model),
      ];
      const missingProviders = new Set<string>();
      for (const ref of refs) {
        if (!ref) continue;
        const p = b.providers.find((x) => x.id === ref.provider);
        if (p && p.status === "ready" && providerHasFullCatalog(p) && !p.models.some((m) => m.id === ref.id)) {
          missingProviders.add(p.id);
        }
      }
      for (const pid of missingProviders) {
        void get().loadProviderCatalog(pid);
      }
    },

    set: (patch) => set(patch.artifactId ? { ...patch, noteDrawerPath: null } : patch),
    openArtifact: (id, panelId) => {
      // Voice Mode covers the dock unless it is a bar, so there a result opens inside Voice Mode.
      if (get().voiceFor && !get().voiceBar || !useDockHere.getState().dock?.show({ type: "file", artifactId: id }, panelId)) get().set({ artifactId: id });
    },
    openNoteDrawer: (path) => {
      if (!useDockHere.getState().dock?.show({ type: "note", path })) set({ noteDrawerPath: path, artifactId: null, activityPanelOpen: false });
    },
    closeNoteDrawer: () => set({ noteDrawerPath: null }),
    openActivityPanel: (focus) => set({ activityPanelOpen: true, artifactId: null, noteDrawerPath: null, ...(focus ? { activityFocus: focus } : {}) }),
    closeActivityPanel: () => set({ activityPanelOpen: false }),
    toggleActivityPanel: () => set((s) => (s.activityPanelOpen && !s.artifactId && !s.noteDrawerPath ? { activityPanelOpen: false } : { activityPanelOpen: true, artifactId: null, noteDrawerPath: null })),

    toast: (text, tone = "neutral", undo, open) => {
      const id = ++toastSeq;
      set((s) => ({ toasts: [...s.toasts, { id, text, tone, ...(undo ? { undo } : {}), ...(open ? { open } : {}) }] }));
      for (const old of get().toasts.filter((t) => undo ? t.undo : open && t.open).slice(0, -3)) get().dismissToast(old.id);
      // Whoever is about to press the button gets the time to do it.
      const leave = (): unknown => (undo || open) && document.querySelector(`[data-toast="${id}"]:is(:hover, :focus-within)`) ? setTimeout(leave, 2000) : get().dismissToast(id);
      if (!open) setTimeout(leave, undo ? 10_000 : 5000);
      else {
        // It stands for a notification, and the person may have left the computer with this window in front. So it waits for them.
        const signs = ["pointermove", "pointerdown", "keydown", "wheel"];
        const back = () => { for (const sign of signs) window.removeEventListener(sign, back); setTimeout(leave, 10_000); };
        for (const sign of signs) window.addEventListener(sign, back, { passive: true });
      }
      return id;
    },
    dismissToast: (id, undo) => {
      const item = get().toasts.find((t) => t.id === id);
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
      if (undo) item?.undo?.run();
      else item?.undo?.otherwise?.();
    },

    setDraft: (key, text, memoryOnly) =>
      set((s) => {
        const drafts = { ...s.drafts };
        if (text) drafts[key] = text;
        else delete drafts[key];
        cache.edit(key, text, memoryOnly);
        return { drafts };
      }),

    takeDraft: key => {
      const text = get().drafts[key];
      const privateDraft = cache.isPrivate(key);
      const valid = cache.guard(key);
      get().setDraft(key, "");
      return () => {
        if (text && valid() && !get().drafts[key]) get().setDraft(key, text, privateDraft);
      };
    },

    setPendingModel: (draftKey, model) =>
      set((s) => ({
        pendingModels: { ...s.pendingModels, [draftKey]: model },
        ...(s.voiceFor === draftKey
          ? { voiceNewChatOptions: { ...s.voiceNewChatOptions, model, thinkingEffort: s.pendingEfforts[draftKey] ?? null } }
          : {}),
      })),

    setPendingEffort: (draftKey, effort) =>
      set((s) => ({
        pendingEfforts: { ...s.pendingEfforts, [draftKey]: effort },
        ...(s.voiceFor === draftKey
          ? { voiceNewChatOptions: { ...s.voiceNewChatOptions, model: s.pendingModels[draftKey] ?? null, thinkingEffort: effort } }
          : {}),
      })),

    applyDraftModelSelection: async (draftKey, selection) => {
      const state = get();
      const defaultModel = state.settings.defaultModel;
      const defaultEffort = state.settings.defaultThinkingEffort ?? DEFAULT_THINKING_EFFORT;
      const sameRef = Boolean(
        selection.model &&
        defaultModel &&
        selection.model.provider === defaultModel.provider &&
        selection.model.id === defaultModel.id,
      );
      const normalizedModel = sameRef ? null : selection.model;
      const normalizedEffort = selection.thinkingEffort && selection.thinkingEffort !== defaultEffort
        ? selection.thinkingEffort
        : null;

      if (draftKey === "new" || draftKey.startsWith("new:")) {
        set((s) => ({
          pendingModels: { ...s.pendingModels, [draftKey]: normalizedModel },
          pendingEfforts: { ...s.pendingEfforts, [draftKey]: normalizedEffort },
          ...(s.voiceFor === draftKey
            ? { voiceNewChatOptions: { ...s.voiceNewChatOptions, model: normalizedModel, thinkingEffort: normalizedEffort } }
            : {}),
        }));
        return true;
      }

      const valid = cache.guard(draftKey);
      const existing = state.chats.find((c) => c.id === draftKey);
      if (!existing || existing.running) return false;
      set((s) => ({
        chats: s.chats.map((c) => (c.id === draftKey ? { ...c, model: normalizedModel, thinkingEffort: normalizedEffort } : c)),
      }));
      try {
        const updated = await api.patchChat(draftKey, { model: normalizedModel, thinkingEffort: normalizedEffort });
        if (!valid()) return false;
        set((s) => ({
          chats: s.chats.map((c) => (c.id === draftKey ? updated : c)),
        }));
        return true;
      } catch {
        if (!valid()) return false;
        set((s) => ({
          chats: s.chats.map((c) => (c.id === draftKey ? existing : c)),
        }));
        return false;
      }
    },

    loadChat: async (chatId, refresh) => {
      const stale = cache.stale.has(chatId);
      if (!refresh && get().loaded[chatId] && !stale) return true;
      const { valid, overtaken, show, fail } = cache.read(chatId);
      try {
        const [answer, events] = await readWithEvents(() => api.getChat(chatId, refresh));
        if (!valid() || get().status === "locked") return false;
        if (overtaken()) return true;
        show();
        const read = withEvents({ ...get(), chats: [answer.chat], messages: { [chatId]: answer.messages } }, events.filter(inChat(chatId)));
        const [chat] = read.chats;
        set((s) => ({
          loaded: { ...s.loaded, [chatId]: true },
          messages: { ...s.messages, ...read.messages },
          chats: s.chats.some((c) => c.id === chatId) ? s.chats.map((c) => (c.id === chatId ? chat : c)) : [chat, ...s.chats],
        }));
        // A long session would otherwise keep every chat it opened. One that is in use or waits for the person stays.
        set((s) => {
          const kept = new Set([chatId, s.voiceFor, ...shownChats.keys(), ...s.chats.filter((c) => c.running || c.waiting).map((c) => c.id)]);
          const age = [...leftChats];
          return withoutOldest(s, Object.keys(s.messages).filter((id) => !kept.has(id)).sort((a, b) => age.indexOf(a) - age.indexOf(b)));
        });
        return true;
      } catch (err) {
        if (!valid() || get().status === "locked") return false;
        if (overtaken()) return true;
        if (err instanceof ApiError && err.status === 404) { get().removeChat(chatId); return false; }
        // Said once. After that it is tried again quietly, unless the person asks for the chat.
        if (!refresh || !stale) get().toast(err instanceof Error ? err.message : t("errors.openChatFailed"), "bad");
        if (get().loaded[chatId]) {
          fail();
          void retryStale();
        }
        return true;
      }
    },

    send: async (chatId, text, opts = {}) => {
      const draftKey = chatId ?? (opts.projectId ? `new:${opts.projectId}` : "new");
      const current = cache.guard(draftKey);
      try {
        opts.signal?.throwIfAborted();
        checkAttachmentSizes(opts.attachments);
        const selection = acceptedDraftModel(draftKey, text);
        if (selection) {
          if (!chatId) opts = { ...opts, ...selection };
          else if (!await get().applyDraftModelSelection(chatId, selection)) throw new Error(t("errors.sendFailed"));
        }
        const chat = chatId ? get().chats.find(c => c.id === chatId) : undefined;
        const destination = (chatId ? chat?.pinnedRoute ?? chat?.model : opts.model) ?? get().settings.defaultModel;
        const dock = chatId ? await dockFocus(chatId) : undefined;
        const sent = await sendDraft(chatId, text, opts, {
          destination,
          dock,
          current, chatGuard: id => cache.guard(id),
          findEmpty: id => get().loaded[id] && !get().messages[id]?.length ? get().chats.find(c => c.id === id && !c.running) : undefined,
          created: chat => set((s) => ({
            chats: s.chats.some((c) => c.id === chat.id) ? s.chats : [chat, ...s.chats],
            loaded: { ...s.loaded, [chat.id]: true },
            messages: { ...s.messages, [chat.id]: s.messages[chat.id] ?? [] },
          })),
          retained: () => get().toast(t("errors.attachmentsRetained")),
        });
        if (sent) askedHere.add(sent);
        return sent;
      } catch (err) {
        if (current() && !opts.signal?.aborted) get().toast(err instanceof Error ? err.message : t("errors.sendFailed"), "bad");
        return null;
      }
    },

    patchSettings: async (patch) => {
      const epoch = sessionEpoch;
      const seq = ++settingsSeq;
      const before = get().settings;
      set({ settings: { ...before, ...patch } });
      try {
        const saved = await api.patchSettings(patch);
        if (epoch !== sessionEpoch) return;
        if (seq === settingsSeq) set({ settings: saved });
      } catch (err) {
        if (epoch !== sessionEpoch) return;
        if (seq === settingsSeq) set({ settings: before });
        get().toast(err instanceof Error ? err.message : t("errors.saveSettingFailed"), "bad");
      }
    },

    setMemorySearch: async (on) => {
      const epoch = sessionEpoch;
      try {
        const status = await api.setMemorySearch(on);
        if (epoch !== sessionEpoch) return;
        set((s) => ({ memorySearch: status, settings: { ...s.settings, memorySearch: status.enabled } }));
      } catch (err) {
        if (epoch === sessionEpoch) get().toast(err instanceof Error ? err.message : t("errors.changeSettingFailed"), "bad");
      }
    },

    downloadSemanticModel: async () => {
      const epoch = sessionEpoch;
      try {
        const status = await api.downloadSemanticModel();
        if (epoch !== sessionEpoch) return;
        set({ memorySearch: status });
      } catch (err) {
        if (epoch === sessionEpoch) get().toast(err instanceof Error ? err.message : t("errors.changeSettingFailed"), "bad");
      }
    },

    patchSetup: async (patch) => {
      const epoch = sessionEpoch;
      set((s) => ({ setup: { ...s.setup, ...patch } }));
      try {
        const setup = await api.patchSetup(patch);
        if (epoch === sessionEpoch) set({ setup });
      } catch {
        // Setup progress is saved again on the next step.
      }
    },

    savePersonality: async (p) => {
      const epoch = sessionEpoch;
      const seq = ++personalitySeq;
      const before = get().personality;
      set({ personality: p });
      try {
        const saved = await api.putPersonality(p);
        if (epoch !== sessionEpoch) return false;
        if (seq === personalitySeq) set({ personality: saved });
        return true;
      } catch (err) {
        if (epoch !== sessionEpoch) return false;
        if (seq === personalitySeq) set({ personality: before });
        get().toast(err instanceof Error ? err.message : t("errors.saveFailed"), "bad");
        return false;
      }
    },

    setProviders: (providers, catalogs) =>
      set((s) => {
        const nextCatalogs: Record<string, ModelInfo[]> = {};
        for (const p of providers) {
          const catalog = catalogs?.[p.id] ?? s.providerCatalogs[p.id];
          if (p.status === "ready" && providerHasFullCatalog(p) && catalog) {
            nextCatalogs[p.id] = mergeProviderModels(p.models, catalog);
          }
        }
        return { providers, providerCatalogs: nextCatalogs };
      }),

    loadProviderCatalog: async (providerId, opts) => {
      const provider = get().providers.find((p) => p.id === providerId);
      if (!provider || !providerHasFullCatalog(provider)) return provider?.models ?? [];
      if (!opts?.force && get().providerCatalogs[providerId]) return get().providerCatalogs[providerId];
      const existing = !opts?.force ? catalogInFlight.get(providerId) : undefined;
      if (existing) return existing;

      const epoch = sessionEpoch;
      set((s) => ({
        providerCatalogLoading: { ...s.providerCatalogLoading, [providerId]: true },
      }));
      const promise = (async () => {
        try {
          const loaded = await api.providerModels(providerId);
          if (epoch !== sessionEpoch || get().status === "locked") return provider.models;
          const latest = get().providers.find((p) => p.id === providerId);
          const merged = mergeProviderModels(latest?.models ?? provider.models, loaded);
          const free = providerId === "openrouter" ? loaded.filter((m) => m.free).slice(0, 3) : [];
          set((s) => ({
            providerCatalogs: { ...s.providerCatalogs, [providerId]: merged },
            ...(free.length > 0 ? { openrouterFreeModels: free, openrouterFreeModelsLoaded: true } : {}),
          }));
          return merged;
        } catch {
          return get().providers.find((p) => p.id === providerId)?.models ?? provider.models;
        } finally {
          if (epoch === sessionEpoch) catalogInFlight.delete(providerId);
          set((s) => {
            if (epoch !== sessionEpoch || !s.providerCatalogLoading[providerId]) return s;
            const next = { ...s.providerCatalogLoading };
            delete next[providerId];
            return { providerCatalogLoading: next };
          });
        }
      })();
      catalogInFlight.set(providerId, promise);
      return promise;
    },

    loadReadyProviderCatalogs: async () => {
      const targets = get().providers.filter((p) => p.status === "ready" && providerHasFullCatalog(p));
      if (targets.length === 0) return;
      await Promise.all(targets.map((p) => get().loadProviderCatalog(p.id)));
    },

    loadOpenRouterFreeModels: async (opts) => {
      if (!opts?.force && get().openrouterFreeModelsLoaded) return get().openrouterFreeModels;
      if (!opts?.force && openrouterFreeInFlight) return openrouterFreeInFlight;
      const epoch = sessionEpoch;
      set({ openrouterFreeModelsLoading: true });
      const promise = (async () => {
        try {
          const loaded = await api.openrouterFreeModels();
          if (epoch !== sessionEpoch || get().status === "locked") return get().openrouterFreeModels;
          const free = Array.isArray(loaded) ? loaded.slice(0, 3) : [];
          set({ openrouterFreeModels: free, openrouterFreeModelsLoaded: true });
          return free;
        } catch {
          return get().openrouterFreeModels;
        } finally {
          if (epoch === sessionEpoch) {
            openrouterFreeInFlight = null;
            set({ openrouterFreeModelsLoading: false });
          }
        }
      })();
      openrouterFreeInFlight = promise;
      return promise;
    },
    upsertProject: (p) => set((s) => ({ projects: s.projects.some((x) => x.id === p.id) ? s.projects.map((x) => (x.id === p.id ? p : x)) : [p, ...s.projects] })),
    removeProject: (id) => set((s) => ({ ...cache.remove(s, [`new:${id}`]), projects: s.projects.filter((p) => p.id !== id) })),
    replaceProjects: projects => set(s => {
      const ids = new Set(projects.map(p => p.id));
      return { projects, ...cache.remove(s, s.projects.filter(p => !ids.has(p.id)).map(p => `new:${p.id}`)) };
    }),
    removeDockDraft: id => set(s => cache.remove(s, [dockDraftKey(id)])),
    listDocks: async () => {
      const epoch = sessionEpoch;
      // A dock made while the list is on its way isn't in it, so only what was typed before that is compared.
      const typed = dockDraftKeys(get());
      const { docks } = await api.listDocks();
      const there = new Set(docks.map(({ id }) => dockDraftKey(id)));
      if (epoch === sessionEpoch) set(s => cache.remove(s, typed.filter(key => !there.has(key))));
      return docks;
    },
    removeChat: id => set(s => ({ ...cache.remove(s, [id]), chats: s.chats.filter(c => c.id !== id) })),
    removeChats: ids => {
      const idSet = new Set(ids);
      set(s => ({ ...cache.remove(s, ids), chats: s.chats.filter(c => !idSet.has(c.id)) }));
    },
    upsertChat: (chat) =>
      set((s) => ({
        chats: s.chats.map((c) => c.id === chat.id ? chat : c),
      })),
    moveChatsToProject: async (chatIds, projectId) => {
      const already = get().chats.filter((c) => c.projectId === projectId && chatIds.includes(c.id));
      if (already.length === chatIds.length) return already;
      const epoch = sessionEpoch;
      const res = await attempt(() => api.batchMoveChats(chatIds, projectId));
      if (epoch !== sessionEpoch || !res) return undefined;
      const updatedById = new Map(res.chats.map((c) => [c.id, c]));
      const now = Date.now();
      set((s) => ({
        chats: s.chats.map((c) => updatedById.get(c.id) ?? c),
        artifacts: s.artifacts.map((a) => {
          const moved = updatedById.get(a.chatId);
          return moved ? { ...a, projectId: moved.projectId } : a;
        }),
        projects: projectId && res.chats.length > 0
          ? s.projects.map((p) => (p.id === projectId ? { ...p, updatedAt: Math.max(p.updatedAt, now) } : p))
          : s.projects,
      }));
      const count = res.chats.length;
      if (count > 0 && projectId) {
        const project = get().projects.find((p) => p.id === projectId)?.name;
        if (project) get().toast(t("projects.movedChatsToast", { count, project }), "ok");
      } else if (count > 0) {
        get().toast(t("chatMenu.removedChatsFromProjectToast", { count }), "neutral");
      }
      return res.chats;
    },
    deleteChats: async (chatIds) => {
      if (chatIds.length === 0) return { deletedIds: [] };
      const epoch = sessionEpoch;
      const res = await attempt(() => api.batchDeleteChats(chatIds));
      if (epoch !== sessionEpoch || !res) return undefined;
      get().removeChats(res.deletedIds);
      if (res.pluginCleanupFailed) get().toast(t("chatMenu.cleanupFailed"), "bad");
      else if (res.deletedIds.length > 0) get().toast(t("chatMenu.deletedChatsToast", { count: res.deletedIds.length }), "ok");
      return res;
    },
  };
});

setOnUnauthorized(() => {
  useApp.getState().clearSensitiveState();
});

bindLocaleSource(
  () => useApp.getState().settings.locale,
  (listener) => useApp.subscribe(listener),
);

// ---------- Selectors ----------

export function findModel(
  providers: ProviderInfo[],
  ref: ModelRef | null | undefined,
  catalogs?: Record<string, ModelInfo[]>,
  extraModels?: readonly ModelInfo[],
): ModelInfo | null {
  if (!ref) return null;
  const provider = providers.find((p) => p.id === ref.provider);
  const known = provider?.models.find((m) => m.id === ref.id);
  if (known) return known;
  const fromCatalog = catalogs?.[ref.provider]?.find((m) => m.id === ref.id);
  if (fromCatalog) return fromCatalog;
  const fromExtra = extraModels?.find((m) => m.provider === ref.provider && m.id === ref.id);
  if (fromExtra) return fromExtra;
  return { provider: ref.provider, id: ref.id, name: ref.id };
}

export async function attempt<T>(fn: () => Promise<T>, fallbackMessage?: string): Promise<T | undefined> {
  const epoch = sessionEpoch;
  try {
    const result = await fn();
    return epoch === sessionEpoch ? result : undefined;
  } catch (err) {
    if (epoch !== sessionEpoch) return undefined;
    useApp.getState().toast(err instanceof Error ? err.message : (fallbackMessage ?? t("errors.requestFailed")), "bad");
    return undefined;
  }
}
