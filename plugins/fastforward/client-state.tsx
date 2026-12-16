import { type ApprovalPart, type ModelRef, type ThinkingEffort } from "@shared/types";
import { disclosureDecision } from "@/lib/disclosureDecision";
import { ApiError, apiRequest } from "@/lib/api";
import { t as translate } from "@/lib/i18n";
import { registerPluginEventHandler } from "@/lib/pluginUi";
import { registerDraftModelForSend } from "@/lib/pluginEvents";
import { registerLogoutCleanup, useApp } from "@/lib/store";
import { create } from "zustand";
import {
  DEFAULT_COMPUTER_USE_THINKING_EFFORT,
  resolveComputerUseSelection,
  type ComputerUseModelSelection,
} from "./core/computer-use-model";
import { buildPreparedPrompt, type FastForwardProposal } from "./core/prompt-builder";
import type { FastForwardHotkey, FastForwardSettings, FastForwardStatus } from "./settings";
import type { ComputerUseTimingReport } from "./types";

// Kept in this page's memory. A duplicated tab must get its own identity.
let tabKey: string | undefined;
const receiver = (draftKey: string) => ({ draftKey, tab: tabKey ??= crypto.randomUUID() });
const AUTO_ENABLE_TTL_MS = 15_000;

export const ffApi = {
  status: () => apiRequest<FastForwardStatus>("GET", "/plugins/fastforward/status"),
  timings: () => apiRequest<ComputerUseTimingReport>("GET", "/plugins/fastforward/timings"),
  update: (patch: Partial<FastForwardSettings>) => apiRequest<FastForwardStatus>("POST", "/plugins/fastforward/settings", patch),
  infer: (draftKey: string, opts?: { toggle?: boolean }) =>
    apiRequest("POST", "/plugins/fastforward/infer", { ...receiver(draftKey), ...(opts?.toggle ? { toggle: true } : {}) }),
  forget: (seconds = 3600) => apiRequest<{ ok: boolean }>("POST", "/plugins/fastforward/forget", { seconds }),
  stopObservation: () => apiRequest<{ ok: boolean }>("POST", "/plugins/fastforward/stop-observation", {}),
  abort: () => apiRequest<{ ok: boolean; stopped: number }>("POST", "/plugins/fastforward/abort", {}),
  openPermission: (kind: "accessibility" | "screen-recording" | "input-monitoring") =>
    apiRequest<{
      ok: boolean;
      granted: boolean;
      prompted?: string[];
      openedPane?: string | null;
      responsibleAppName: string;
      responsibleAppPath: string;
    }>("POST", "/plugins/fastforward/open-permission", { kind }),
  openPermissions: (kinds: ("accessibility" | "screen-recording" | "input-monitoring")[]) =>
    apiRequest<{
      ok: boolean;
      granted: boolean;
      prompted?: string[];
      openedPane?: string | null;
      responsibleAppName: string;
      responsibleAppPath: string;
    }>("POST", "/plugins/fastforward/open-permission", { kinds }),
  revealApp: () => apiRequest<{ ok: boolean }>("POST", "/plugins/fastforward/reveal-app", {}),
  testHotkey: (seconds = 20) =>
    apiRequest<{ ok: boolean; eventTapActive: boolean; eventTapMode: "active" | "listen-only" | "inactive" }>(
      "POST",
      "/plugins/fastforward/test-hotkey",
      { seconds },
    ),
};

type DraftSelection = { model: ModelRef | null; thinkingEffort: ThinkingEffort | null };
interface DraftProposal {
  proposal: FastForwardProposal;
  selection: ComputerUseModelSelection | null;
  original: DraftSelection | null;
  effectiveModel: ModelRef | null;
  useAlternative: boolean;
  droppedFields: string[];
}

const draftProposals = new Map<string, DraftProposal>();

interface FastForwardClientState {
  statusLoaded: boolean;
  platform: string;
  computerUseEnabled: boolean;
  liveStreamingEnabled: boolean;
  computerUseModel: ModelRef | null;
  computerUseEscalationModel: ModelRef | null;
  computerUseThinkingEffort: ThinkingEffort;
  promptPrepEnabled: boolean;
  paused: boolean;
  observing: boolean;
  observingNativeOverlay: boolean;
  bufferedScreens: number;
  hotkey: FastForwardHotkey;
  inferring: boolean;
  inferStage: "capturing" | "analyzing" | null;
  inferScreenCount: number;
  openNewChatSeq: number;
  reviewPending: boolean;
  computerUseActive: boolean;
  computerUseLabel: string;
  nativeOverlayActive: boolean;
  composerMounted: number;
  proposal: FastForwardProposal | null;
  suggestedModel: ComputerUseModelSelection | null;
  useAlternative: boolean;
  droppedFields: string[];
  activeDraftKey: string;
  proposalDraftKey: string | null;
  hotkeyTestHit: { hotkey: string; mode: string; at: number } | null;
  pendingAutoEnableAt: number | null;
  setActiveDraftKey: (key: string) => void;
  setHotkeyTestHit: (hit: { hotkey: string; mode: string; at: number } | null) => void;
  markPendingAutoEnable: () => void;
  consumePendingAutoEnable: () => boolean;
  incComposerMounted: () => void;
  decComposerMounted: () => void;
  applySettings: (s: Partial<FastForwardSettings>) => void;
  setInferring: (v: boolean, stage?: "capturing" | "analyzing" | null, screenCount?: number, openNewChat?: boolean) => void;
  setReviewPending: (reviewPending: boolean) => void;
  setPlatform: (platform: string) => void;
  setObserving: (observing: boolean, bufferedScreens?: number, nativeOverlay?: boolean) => void;
  setComputerUseState: (active: boolean, label?: string, nativeOverlay?: boolean) => void;
  setProposal: (proposal: FastForwardProposal | null, draftKey?: string) => void;
  toggleAlternative: (draftKey: string) => void;
  toggleField: (fieldName: string, draftKey: string) => void;
  dismissProposal: () => void;
}

function recomputePrompt(proposal: FastForwardProposal, useAlternative: boolean, droppedFields: string[]): string {
  const dropped = new Set(droppedFields);
  const keptData = proposal.data.filter((d) => !dropped.has(d.name));
  const task = useAlternative && proposal.alternative ? proposal.alternative : proposal.task;
  return buildPreparedPrompt({
    task,
    brief: useAlternative ? undefined : proposal.brief,
    source: proposal.source,
    destination: proposal.destination,
    doneWhen: useAlternative ? undefined : proposal.doneWhen,
    data: keptData,
  });
}

export function proposalOwnsDraft(key: string, proposal: FastForwardProposal, alternative: boolean, dropped: string[]): boolean {
  const original = alternative || dropped.length ? recomputePrompt(proposal, alternative, dropped) : proposal.prompt;
  return useFastForward.getState().proposalDraftKey === key && useApp.getState().drafts[key] === original;
}

function sameModelRef(a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean {
  if (!a && !b) return true;
  return Boolean(a && b && a.provider === b.provider && a.id === b.id);
}

function readDraftSelection(draftKey: string): DraftSelection | null {
  const app = useApp.getState();
  if (draftKey === "new" || draftKey.startsWith("new:")) {
    return {
      model: app.pendingModels[draftKey] ?? null,
      thinkingEffort: app.pendingEfforts[draftKey] ?? null,
    };
  }
  const chat = app.chats.find((c) => c.id === draftKey);
  if (!chat || chat.running) return null;
  return {
    model: chat.model ?? null,
    thinkingEffort: chat.thinkingEffort ?? null,
  };
}

function displayedProposal(key: string) {
  const entry = draftProposals.get(key);
  return {
    proposal: entry?.proposal ?? null,
    proposalDraftKey: entry ? key : null,
    suggestedModel: entry?.selection ?? null,
    useAlternative: entry?.useAlternative ?? false,
    droppedFields: entry?.droppedFields ?? [],
  };
}

export const useFastForward = create<FastForwardClientState>((set, get) => ({
  statusLoaded: false,
  platform: "",
  computerUseEnabled: false,
  liveStreamingEnabled: false,
  computerUseModel: null,
  computerUseEscalationModel: null,
  computerUseThinkingEffort: DEFAULT_COMPUTER_USE_THINKING_EFFORT,
  promptPrepEnabled: false,
  paused: false,
  observing: false,
  observingNativeOverlay: false,
  bufferedScreens: 0,
  hotkey: "right-option",
  inferring: false,
  inferStage: null,
  inferScreenCount: 0,
  openNewChatSeq: 0,
  reviewPending: false,
  computerUseActive: false,
  computerUseLabel: "",
  nativeOverlayActive: false,
  composerMounted: 0,
  proposal: null,
  suggestedModel: null,
  useAlternative: false,
  droppedFields: [],
  activeDraftKey: "",
  proposalDraftKey: null,
  hotkeyTestHit: null,
  pendingAutoEnableAt: null,

  setHotkeyTestHit: (hotkeyTestHit) => set({ hotkeyTestHit }),
  markPendingAutoEnable: () => set({ pendingAutoEnableAt: Date.now() }),
  consumePendingAutoEnable: () => {
    const at = get().pendingAutoEnableAt;
    if (at === null) return false;
    set({ pendingAutoEnableAt: null });
    return Date.now() - at < AUTO_ENABLE_TTL_MS;
  },
  setActiveDraftKey: key => {
    if (key === get().activeDraftKey) return;
    set({ activeDraftKey: key, ...displayedProposal(key) });
    clearScreenReview();
    if (key) void syncScreenReview();
  },
  incComposerMounted: () => set((s) => ({ composerMounted: s.composerMounted + 1 })),
  decComposerMounted: () => set((s) => ({ composerMounted: Math.max(0, s.composerMounted - 1) })),

  applySettings: (s) =>
    set((curr) => ({
      statusLoaded: true,
      computerUseEnabled: typeof s.computerUseEnabled === "boolean" ? s.computerUseEnabled : curr.computerUseEnabled,
      liveStreamingEnabled: typeof s.liveStreamingEnabled === "boolean" ? s.liveStreamingEnabled : curr.liveStreamingEnabled,
      computerUseModel: s.computerUseModel !== undefined ? s.computerUseModel : curr.computerUseModel,
      computerUseEscalationModel:
        s.computerUseEscalationModel !== undefined ? s.computerUseEscalationModel : curr.computerUseEscalationModel,
      computerUseThinkingEffort: s.computerUseThinkingEffort ?? curr.computerUseThinkingEffort,
      promptPrepEnabled: typeof s.promptPrepEnabled === "boolean" ? s.promptPrepEnabled : curr.promptPrepEnabled,
      paused: typeof s.paused === "boolean" ? s.paused : curr.paused,
      hotkey: s.hotkey ?? curr.hotkey,
    })),

  setInferring: (v, stage = null, screenCount = 0, openNewChat = false) =>
    set((curr) => ({
      inferring: v,
      inferStage: v ? (stage ?? "analyzing") : null,
      inferScreenCount: v ? screenCount : 0,
      openNewChatSeq: v && openNewChat ? curr.openNewChatSeq + 1 : curr.openNewChatSeq,
    })),

  setReviewPending: (reviewPending) => set({ reviewPending }),

  setPlatform: (platform) => set({ platform }),

  setObserving: (observing, bufferedScreens, nativeOverlay) =>
    set((curr) => ({
      observing,
      observingNativeOverlay: observing ? (nativeOverlay ?? curr.observingNativeOverlay) : false,
      bufferedScreens: observing ? (bufferedScreens ?? curr.bufferedScreens) : 0,
    })),

  setComputerUseState: (active, label = "", nativeOverlay = false) =>
    set({
      computerUseActive: active,
      computerUseLabel: active ? label : "",
      nativeOverlayActive: active && nativeOverlay,
    }),

  setProposal: (proposal, draftKey) => {
    const targetKey = draftKey ?? get().activeDraftKey;
    if (!targetKey) return;
    const app = useApp.getState();
    if (!proposal) {
      draftProposals.delete(targetKey);
    } else if (!app.drafts[targetKey]) {
      const original = readDraftSelection(targetKey);
      const effectiveModel = original?.model ?? app.settings.defaultModel ?? null;
      const selection = original && get().computerUseEnabled && !get().paused
        ? resolveComputerUseSelection(get(), effectiveModel, app.providers)
        : null;
      draftProposals.set(targetKey, { proposal, original, effectiveModel, selection, useAlternative: false, droppedFields: [] });
      app.setDraft(targetKey, proposal.prompt, true);
      if (targetKey === get().activeDraftKey) document.getElementById("composer-input")?.focus();
    }
    if (targetKey === get().activeDraftKey) set({ ...displayedProposal(targetKey), inferring: false, inferStage: null, inferScreenCount: 0 });
  },

  toggleAlternative: (draftKey) => {
    const { proposal, useAlternative, droppedFields } = get();
    if (!proposal || !proposal.alternative) return;
    if (!proposalOwnsDraft(draftKey, proposal, useAlternative, droppedFields)) return;
    const nextAlt = !useAlternative;
    draftProposals.get(draftKey)!.useAlternative = nextAlt;
    set({ useAlternative: nextAlt });
    useApp.getState().setDraft(draftKey, recomputePrompt(proposal, nextAlt, droppedFields));
  },

  toggleField: (fieldName, draftKey) => {
    const { proposal, useAlternative, droppedFields } = get();
    if (!proposal) return;
    if (!proposalOwnsDraft(draftKey, proposal, useAlternative, droppedFields)) return;
    const exists = droppedFields.includes(fieldName);
    const nextDropped = exists ? droppedFields.filter((f) => f !== fieldName) : [...droppedFields, fieldName];
    draftProposals.get(draftKey)!.droppedFields = nextDropped;
    set({ droppedFields: nextDropped });
    useApp.getState().setDraft(draftKey, recomputePrompt(proposal, useAlternative, nextDropped));
  },

  dismissProposal: () => {
    const key = get().activeDraftKey;
    draftProposals.delete(key);
    set(displayedProposal(key));
  },
}));

registerDraftModelForSend((key, text) => {
  const entry = draftProposals.get(key);
  if (!entry) return;
  const state = useFastForward.getState();
  const current = readDraftSelection(key);
  const expected = entry.useAlternative || entry.droppedFields.length
    ? recomputePrompt(entry.proposal, entry.useAlternative, entry.droppedFields)
    : entry.proposal.prompt;
  draftProposals.delete(key);
  if (key === state.activeDraftKey) useFastForward.setState(displayedProposal(key));
  if (!state.computerUseEnabled || state.paused || text.trim() !== expected.trim() || !entry.original || !current ||
      !sameModelRef(current.model, entry.original.model) || current.thinkingEffort !== entry.original.thinkingEffort) return;
  const app = useApp.getState();
  const effective = current.model ?? app.settings.defaultModel;
  if (!sameModelRef(effective, entry.effectiveModel) || !entry.selection) return;
  const live = resolveComputerUseSelection(state, effective, app.providers);
  if (!live || !sameModelRef(live.model, entry.selection.model) || live.thinkingEffort !== entry.selection.thinkingEffort) return;
  return live;
});

// Voice can open over a mounted text composer. Restore its receiver when the overlay closes.
const receivers = new Map<symbol, string>();
export function mountReviewReceiver(key: string) {
  const token = Symbol();
  receivers.set(token, key);
  useFastForward.getState().setActiveDraftKey(key);
  return () => {
    receivers.delete(token);
    useFastForward.getState().setActiveDraftKey([...receivers.values()].at(-1) ?? "");
  };
}

let reviewRevision = 0;
let dismissedClaim: string | undefined;
const seenErrorIds = new Set<string>();
function toastErrorOnce(message: string) {
  const state = useApp.getState();
  if (state.toasts.some((item) => item.tone === "bad" && item.text === message)) return;
  state.toast(message, "bad");
}
function clearScreenReview() {
  ++reviewRevision;
  useApp.getState().set({ featureReview: undefined });
}
async function syncScreenReview(claim?: string): Promise<void> {
  const draftKey = useFastForward.getState().activeDraftKey;
  if (!draftKey || useApp.getState().status === "locked") return;
  const owner = receiver(draftKey);
  const revision = ++reviewRevision;
  const stillHere = () => draftKey === useFastForward.getState().activeDraftKey && tabKey === owner.tab && useApp.getState().status !== "locked";
  try {
    const result = await apiRequest<{ card?: ApprovalPart; choose?: string }>("POST", "/plugins/fastforward/review", { ...owner, claim });
    if (revision !== reviewRevision || !stillHere()) return;
    const { choose, card } = result;
    if (choose && choose !== dismissedClaim) {
      useFastForward.getState().setReviewPending(true);
      useApp.getState().set({ featureReview: { card: { type: "approval", id: "choose-" + choose, kind: "read", app: "desktop",
        reason: "desktop-receiver", title: translate("fastforward.chooseChat"), fields: [], canAlways: false, oneTimeReason: "desktop-action", status: "pending" },
        async decide(choice) {
          if (!stillHere() || useApp.getState().featureReview?.card.id !== "choose-" + choose) return;
          if (choice === "approve") await syncScreenReview(choose);
          else {
            dismissedClaim = choose;
            useFastForward.getState().setReviewPending(false);
            clearScreenReview();
            void apiRequest("POST", "/plugins/fastforward/review", { ...owner, cancelClaim: choose }).catch(() => undefined);
          }
          return undefined;
        } } });
    } else if (card) {
      useFastForward.getState().setReviewPending(true);
      useApp.getState().set({ featureReview: { card, async decide(decision, excludedPreviewIds, via = "click") {
        if (!stillHere() || useApp.getState().featureReview?.card.id !== card.id) return;
        const proof = decision === "approve" ? await disclosureDecision(card) : {};
        if (!stillHere() || useApp.getState().featureReview?.card.id !== card.id) return;
        let result: { proposal?: FastForwardProposal };
        try {
          result = await apiRequest<{ proposal?: FastForwardProposal }>("POST", "/plugins/fastforward/decision", {
            ...owner,
            partId: card.id,
            decision,
            via,
            ...proof,
            ...(decision === "approve" && excludedPreviewIds?.length ? { excludedPreviewIds } : {}),
          });
        } catch (err) {
          if (err instanceof ApiError && err.status >= 400 && useApp.getState().featureReview?.card.id === card.id) {
            useFastForward.getState().setReviewPending(false);
            clearScreenReview();
          }
          throw err;
        }
        if (useApp.getState().featureReview?.card.id === card.id) {
          useFastForward.getState().setReviewPending(false);
          clearScreenReview();
        }
        if (result.proposal && owner.tab === tabKey && useApp.getState().status !== "locked") {
          useFastForward.getState().setProposal(result.proposal, draftKey);
          if (stillHere()) return result.proposal.prompt;
        }
      } } });
    } else {
      useFastForward.getState().setReviewPending(false);
      clearScreenReview();
    }
  } catch (error) {
    if (revision === reviewRevision) clearScreenReview();
    if (claim) throw error;
  }
}
let statusFetchInFlight = false;
registerLogoutCleanup(() => {
  draftProposals.clear();
  ++reviewRevision;
  receivers.clear();
  tabKey = undefined;
  dismissedClaim = undefined;
  seenErrorIds.clear();
  statusFetchInFlight = false;
  useFastForward.setState({
    statusLoaded: false,
    platform: "",
    computerUseEnabled: false,
    liveStreamingEnabled: false,
    computerUseModel: null,
    computerUseEscalationModel: null,
    computerUseThinkingEffort: DEFAULT_COMPUTER_USE_THINKING_EFFORT,
    promptPrepEnabled: false,
    paused: false,
    observing: false,
    observingNativeOverlay: false,
    bufferedScreens: 0,
    inferring: false,
    inferStage: null,
    inferScreenCount: 0,
    openNewChatSeq: 0,
    reviewPending: false,
    computerUseActive: false,
    computerUseLabel: "",
    nativeOverlayActive: false,
    proposal: null,
    suggestedModel: null,
    proposalDraftKey: null,
    activeDraftKey: "",
    useAlternative: false,
    droppedFields: [],
    hotkeyTestHit: null,
    pendingAutoEnableAt: null,
  });
});

export function syncStatus(force = false): void {
  if (statusFetchInFlight || useApp.getState().status === "locked") return;
  if (!force && useFastForward.getState().statusLoaded) return;
  const revision = reviewRevision;
  statusFetchInFlight = true;
  void ffApi
    .status()
    .then((s) => {
      if (useApp.getState().status === "locked") return;
      const st = useFastForward.getState();
      st.setPlatform(s.platform || "");
      st.setReviewPending(s.reviewPending === true);
      if (s.reviewPending && revision === reviewRevision) void syncScreenReview();
      if (s.lastError && !seenErrorIds.has(s.lastError.id)) {
        seenErrorIds.add(s.lastError.id);
        toastErrorOnce(s.lastError.message);
      }
      st.applySettings(s.settings);
      st.setObserving(
        s.native?.observing === true,
        typeof s.native?.bufferedScreens === "number" ? s.native.bufferedScreens : 0,
        s.observingNativeOverlay === true,
      );
      if (s.inferring) {
        st.setInferring(true, s.inferStage ?? "analyzing", s.inferScreenCount ?? 0);
      } else if (st.inferring) {
        st.setInferring(false);
      }
      st.setComputerUseState(
        s.computerUseActive === true,
        typeof s.computerUseLabel === "string" ? s.computerUseLabel : "",
        s.nativeOverlayActive === true,
      );

    })
    .catch(() => undefined)
    .finally(() => {
      statusFetchInFlight = false;
    });
}

export function ensureStatusLoaded(): void {
  syncStatus(false);
}

// ---------- SSE Event Handler ----------

registerPluginEventHandler("fastforward", (event, payload) => {
  if (useApp.getState().status === "locked") return;
  const data = (payload ?? {}) as Record<string, unknown>;
  if (event === "review") {
    if (useFastForward.getState().activeDraftKey) {
      void syncScreenReview();
    } else {
      syncStatus(true);
    }
    return;
  }
  if (event === "status" && data.settings && typeof data.settings === "object") {
    useFastForward.getState().applySettings(data.settings as Partial<FastForwardSettings>);
    if (data.enabled === false) {
      draftProposals.clear();
      useFastForward.setState({ pendingAutoEnableAt: null });
      useFastForward.getState().dismissProposal();
    }
    return;
  }
  if (event === "inferring") {
    const stage = data.stage === "capturing" || data.stage === "analyzing" ? data.stage : null;
    const screenCount = typeof data.screenCount === "number" ? data.screenCount : 0;
    useFastForward.getState().setInferring(data.active === true, stage, screenCount, data.openNewChat === true);
    return;
  }
  if (event === "cleared") {
    draftProposals.clear();
    useFastForward.getState().dismissProposal();
    return;
  }
  if (event === "error" && typeof data.message === "string") {
    if (typeof data.id === "string") {
      if (seenErrorIds.has(data.id)) return;
      seenErrorIds.add(data.id);
    }
    useFastForward.getState().setInferring(false);
    toastErrorOnce(data.message);
    return;
  }
  if (event === "computer_use_state") {
    useFastForward
      .getState()
      .setComputerUseState(
        data.active === true,
        typeof data.label === "string" ? data.label : "",
        data.nativeOverlay === true,
      );
    return;
  }
  if (event === "observation_state") {
    const count = typeof data.bufferedScreens === "number" ? data.bufferedScreens : undefined;
    const nativeOverlay = typeof data.nativeOverlay === "boolean" ? data.nativeOverlay : undefined;
    useFastForward.getState().setObserving(data.observing === true, count, nativeOverlay);
    return;
  }
  if (event === "hotkey_test_detected") {
    useFastForward.getState().setHotkeyTestHit({
      hotkey: typeof data.hotkey === "string" ? data.hotkey : "right-option",
      mode: typeof data.mode === "string" ? data.mode : "inactive",
      at: typeof data.at === "number" ? data.at : Date.now(),
    });
    return;
  }
  if (event === "aborted") {
    useFastForward.getState().setComputerUseState(false);
    useApp.getState().toast(translate("fastforward.abortedToast"), "neutral");
  }
});
