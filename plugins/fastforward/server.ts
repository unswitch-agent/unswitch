import { message, translator } from "../../shared/messages.ts";
import { eraseDesktopState, refreshDesktopLocation, setDesktopWindowOpacity, setWinOverlayState } from "./core/agent-desktop-cli.ts";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import type { HostCapabilities, DesktopSettings, ObserverPermissions } from "../../server/broker/host-permissions.ts";
import { getBrokerClient, isBrokerActive } from "../../server/broker/client.ts";
import { desktopChatKey } from "../../server/broker/desktop-state.ts";
import fs from "node:fs";
import os from "node:os";
import { cookieOf, onHostOnly } from "../../server/security/gate.ts";
import { reviewJson } from "../../shared/review-json.ts";
import { createHash } from "node:crypto";
import type { ApprovalPart, ApprovalPreview } from "../../shared/types.ts";
import { getDesktopTimings, summarizeDesktopTimings } from "../../server/desktop/telemetry.ts";
import type { ComputerUseTimingReport } from "./types.ts";
import type { Exposure } from "../../shared/disclosure.ts";
import { applyDisclosureReview } from "../../server/disclosure/policy.ts";
import { invalidatePendingSends } from "../../server/security/permission-revision.ts";
import path from "node:path";
import { Hono } from "hono";
import { hasActiveExtension, publishExtensions, type BuiltInHarnessPlugin, type PluginContext } from "../../server/core/plugins.ts";
import { registerDesktopFullControlHook, registerDesktopReadConsentHooks } from "../../server/connectors/health-consent.ts";
import { completeOnce, firstConnectedModel, listProviders, modelSupportsVision, type CompleteImageBlock } from "../../server/core/providers.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { stopAllRuns, stopRun } from "../../server/engine/run.ts";
import { optionalJsonObject, plainError } from "../../server/routes/validation.ts";
import { DATA_DIR, emit, isResetting, LOCAL_USER, newId, user } from "../../server/store/db.ts";
import {
  type AgentDesktopCheck,
  checkAgentDesktop,
  DesktopSessionManager,
  locateAgentDesktop,
} from "./core/agent-desktop.ts";
import { resolveComputerUseSelection } from "./core/computer-use-model.ts";
import { DesktopObservationSession, type FallbackEpisodeFailure } from "./core/desktop-observer.ts";
import { extractEpisodeKeyframes, formatEpisodePrompt, type Episode, type EpisodeKeyframe } from "./core/episode.ts";
import { isBlockedAppName, isBlockedBundleId, isUnswitchWindowTitle, shapeOf } from "../../server/desktop/guardrails.ts";
import { liveDesktopController, registerLiveDesktopRuntimeHooks } from "../../server/desktop/live-stream.ts";
import { createFastForwardLiveDesktopHooks } from "./live-desktop-hooks.ts";
import { LiveDesktopIndicator } from "./live-desktop-indicator.ts";
import { INTENT_SYSTEM_PROMPT, parseIntentGuess, verifyIntentGrounding } from "./core/intent.ts";
import { createFastForwardProposal, type FastForwardProposal } from "./core/prompt-builder.ts";
import { FASTFORWARD_MANIFEST, fastForwardInstructions } from "./manifest.ts";
import {
  collectFallbackEpisodeDetailed,
  fetchMacAppSigningStatus,
  focusUnswitchWindow,
  observerBridge,
  revealMacAppInFinder,
  type PrivacyPane,
} from "./observer-bridge.ts";
import {
  currentSettings,
  defaultBlockedBundleIds,
  setHostCapabilities,
  type FastForwardSettings,
  type FastForwardStatus,
  type NativePermissions,
  updateSettings,
} from "./settings.ts";
import { OWN_PORTS, type DesktopToolDeps, desktopTools } from "./desktop-tools.ts";
export { type DesktopToolDeps } from "./desktop-tools.ts";

// Computer Use & Fast-Forward plugin entrypoint:
//   - Registers 10 `desktop_*` tools when Computer Use is enabled (all routed through RunSession.gate)
//   - Manages RAM-only screen episode synthesis into editable composer prompts (Fast-Forward)
//   - Coordinates the macOS native observer & 100% on-device inline ghost-text writer helper
//   - Exposes `/api/plugins/fastforward/*` routes and lifecycle hooks

/** The ports Unswitch's own UI is served on, for every "is this Unswitch's own window?" check. */
let nativeOverlayActive = false;
let winObservationOverlayActive = false;
let computerUseCueActive = false;
let computerUseWindowModified = false;
const chatsWaitingForPrompt = new Set<string>();
let obsCueRevision = 0;
let cueRevision = 0;

/**
 * Keeps the Unswitch browser window out of the way during Computer Use:
 * - Windows & Linux (Hyprland / Sway / X11): dims the window to 50% opacity via the Vault Broker.
 * - macOS: minimizes the window via Accessibility (since SIP/WindowServer blocks cross-process alpha).
 * Always restores immediately when done, paused, cancelled (Esc), during Live Desktop streaming, or while an approval/connect prompt is open.
 */
function syncComputerUseWindowVisibility(opts: { forceRestore?: boolean; bringToFront?: boolean } = {}): void {
  const shouldHideOrDim =
    computerUseCueActive &&
    chatsWaitingForPrompt.size === 0 &&
    !liveIndicator.active &&
    !opts.forceRestore;
  const platform = detectHostPlatform();
  if (shouldHideOrDim && !computerUseWindowModified) {
    computerUseWindowModified = true;
    if ((platform === "win32" || platform === "linux") && isBrokerActive()) {
      void setDesktopWindowOpacity(0.5).catch(() => false);
    } else if (platform === "darwin") {
      void observerBridge.setUnswitchWindowMinimized(true).catch(() => false);
    }
  } else if (!shouldHideOrDim && (computerUseWindowModified || opts.forceRestore)) {
    computerUseWindowModified = false;
    if ((platform === "win32" || platform === "linux") && isBrokerActive()) {
      void setDesktopWindowOpacity(1.0).catch(() => false);
    } else if (platform === "darwin") {
      void observerBridge.setUnswitchWindowMinimized(false, { bringToFront: opts.bringToFront === true }).catch(() => false);
    }
  }
}

function restoreComputerUseWindow(opts: { force?: boolean; bringToFront?: boolean } = {}): void {
  computerUseCueActive = false;
  chatsWaitingForPrompt.clear();
  syncComputerUseWindowVisibility({ forceRestore: opts.force, bringToFront: opts.bringToFront });
}

function escHintForLocale(locale: string | undefined): string {
  return message(locale, "plugin.fastforward.stop");
}

function publishObservationOverlay(observing: boolean, bufferedScreens: number): void {
  const rev = ++obsCueRevision;
  const isWinBroker = detectHostPlatform() === "win32" && isBrokerActive();
  const prevNative = winObservationOverlayActive;
  if (!observing) winObservationOverlayActive = false;
  emit(LOCAL_USER, {
    type: "plugin.event",
    pluginId: FASTFORWARD_MANIFEST.id,
    event: "observation_state",
    payload: { observing, bufferedScreens, ...(isWinBroker ? { nativeOverlay: observing ? prevNative : false } : {}) },
  });
  if (!isWinBroker) return;
  const t = translator(user(LOCAL_USER).settings.locale);
  const label = observing
    ? bufferedScreens > 0
      ? t("plugin.fastforward.observingCount", { count: bufferedScreens })
      : t("plugin.fastforward.observing")
    : "";
  const hintText = t("plugin.fastforward.toFinish");
  void setWinOverlayState({
    active: observing,
    style: "observation",
    label,
    keyText: "Alt+Shift+F",
    hintText,
  })
    .catch(() => false)
    .then((rendered) => {
      if (rev !== obsCueRevision) return;
      const nextNative = observing && rendered;
      const changed = nextNative !== winObservationOverlayActive;
      winObservationOverlayActive = nextNative;
      if (observing && changed) {
        emit(LOCAL_USER, {
          type: "plugin.event",
          pluginId: FASTFORWARD_MANIFEST.id,
          event: "observation_state",
          payload: { observing, bufferedScreens: desktopObserver.bufferedScreens, nativeOverlay: nextNative },
        });
      }
    });
}

function publishComputerUseCue(active: boolean, label: string): void {
  const revision = ++cueRevision;
  const escHint = escHintForLocale(user(LOCAL_USER).settings.locale);
  const isWinBroker = detectHostPlatform() === "win32" && isBrokerActive();
  computerUseCueActive = active;
  syncComputerUseWindowVisibility();
  // Live keeps the same warning visible through reads, clicks, quiet periods and local approvals.
  if (liveIndicator.active) return;
  const cuePromise = isWinBroker
    ? setWinOverlayState({ active, style: "computerUse", label, keyText: "Esc", hintText: escHint })
    : observerBridge.setComputerUseOverlay({ active, label, escHint });
  void cuePromise.catch(() => false).then(rendered => {
    if (revision !== cueRevision) return;
    nativeOverlayActive = active && rendered;
    emit(LOCAL_USER, {
      type: "plugin.event", pluginId: FASTFORWARD_MANIFEST.id, event: "computer_use_state",
      payload: { active, label, nativeOverlay: nativeOverlayActive },
    });
  });
}

const desktopSessions = new DesktopSessionManager({
  suppressCursorKeepalive: process.platform === "darwin",
  onStateChange: (state) => {
    publishComputerUseCue(state.active, state.label);
  },
});
// Live owns separate broker scopes, element references and consent. Ordinary
// chat cleanup (including the end of a delegated task) must never touch them.
const liveSessions = new DesktopSessionManager({ liveOnly: true, suppressCursorKeepalive: process.platform === "darwin" });
registerDesktopReadConsentHooks({
  list: () => desktopSessions.listReadConsents(),
  revoke: (chatId, target) => {
    const removed = desktopSessions.revokeReadConsent(chatId, target);
    if (removed) {
      void desktopSessions.end(chatId);
      if (isBrokerActive()) void eraseDesktopState({ chatKey: desktopChatKey(chatId) }).catch(() => undefined);
    }
    return removed;
  },
  listFullControl: () => desktopSessions.listFullControlConsents(),
  revokeFullControl: (chatId) => {
    const removed = desktopSessions.revokeFullControlConsent(chatId);
    if (removed) {
      desktopSessions.forgetSessionActionConsent(chatId);
      void desktopSessions.end(chatId);
      if (isBrokerActive()) void eraseDesktopState({ chatKey: desktopChatKey(chatId) }).catch(() => undefined);
    }
    return removed;
  },
});
function localContext(): PluginContext {
  return {
    userId: LOCAL_USER,
    locale: user(LOCAL_USER).settings.locale,
    getSetting: <T = unknown>(key: string) => user(LOCAL_USER).pluginSettings[FASTFORWARD_MANIFEST.id]?.[key] as T | undefined,
    setSetting: () => undefined,
    notifyCatalogChanged: () => undefined,
  };
}
registerDesktopFullControlHook((chatId) => {
  if (!pluginEnabled(LOCAL_USER)) return undefined;
  const s = currentSettings(localContext());
  return s.computerUseEnabled && !s.paused && s.computerUseAccess === "full-control" ? desktopSessions.fullControlGrant(chatId) : undefined;
});
function setWinLivePill(cue?: { label: string; escHint: string }): Promise<boolean> {
  return setWinOverlayState({ active: Boolean(cue), style: "liveDesktop", label: cue?.label, keyText: "Esc", hintText: cue?.escHint });
}
const liveIndicator = new LiveDesktopIndicator({
  locale: () => user(LOCAL_USER).settings.locale,
  show: (cue) => detectHostPlatform() === "win32" ? setWinLivePill(cue) : observerBridge.setComputerUseOverlay(cue),
  restore: () => {
    const publish = () => {
      const state = desktopSessions.activeState;
      publishComputerUseCue(state.active, state.label);
    };
    if (detectHostPlatform() !== "win32") return publish();
    void setWinLivePill().catch(() => false).then(publish);
  },
  lost: (chatId) => { void liveDesktopController.stop(chatId, "indicator_lost"); },
});
registerLiveDesktopRuntimeHooks(
  createFastForwardLiveDesktopHooks({
    sessions: liveSessions,
    // Live needs a native component that verifies both the captures and the sharing indicator. Linux has none yet.
    pluginEnabled: () => detectHostPlatform() !== "linux" && pluginEnabled(LOCAL_USER),
    localContext,
    indicator: liveIndicator,
    onSessionActiveChange: (_chatId, active) => {
      syncComputerUseWindowVisibility({ forceRestore: active });
    },
    onApprovalWaiting: (chatId, waiting) => {
      if (waiting) {
        chatsWaitingForPrompt.add(chatId);
        syncComputerUseWindowVisibility({ bringToFront: true });
      } else {
        chatsWaitingForPrompt.delete(chatId);
        syncComputerUseWindowVisibility();
      }
    },
  }),
);
// A fresh, private tab nonce and the authenticated session bind both review and delivery.
function reviewOwner(cookie: string, body: Record<string, unknown> | null): string | undefined {
  if (!cookie || typeof body?.tab !== "string" || !/^[a-f0-9-]{36}$/.test(body.tab) ||
      typeof body.draftKey !== "string" || !/^[a-zA-Z0-9_:-]{1,180}$/.test(body.draftKey)) return;
  return createHash("sha256").update(JSON.stringify([cookie, body.tab, body.draftKey])).digest("hex");
}
let inferenceOwner: string | undefined;
let inference: AbortController | null = null;
let inferStage: "capturing" | "analyzing" | null = null;
let inferScreenCount = 0;

let inferenceJob: ReturnType<typeof inferFastForward> | undefined;
let pendingReview: {
  card: ApprovalPart;
  hash: string;
  keyframes: EpisodeKeyframe[];
  decide: (allow: boolean, excludedPreviewIds?: string[]) => void;
} | undefined;
const RECENT_ERROR_TTL_MS = 20_000;
let recentError: { id: string; message: string; at: number } | null = null;
let lastSetupReady: boolean | null = null;

function fallbackMacOsMajor(): number {
  if (process.platform !== "darwin") return 0;
  const major = Number(os.release().split(".")[0]);
  if (!Number.isFinite(major)) return 0;
  return major >= 26 ? major : major >= 24 ? major - 9 : major;
}

export function computeSetupReady(
  platform: string,
  settings: FastForwardSettings,
  agentDesktop: Pick<AgentDesktopCheck, "installed" | "available" | "path">,
  native: NativePermissions,
  hostInfo?: { hostBridge?: FastForwardStatus["hostBridge"]; linuxSession?: FastForwardStatus["linuxSession"] },
): boolean {
  if (!settings.computerUseEnabled && !settings.promptPrepEnabled && !settings.ghostTextEnabled) {
    return false;
  }
  const cliInstalled = agentDesktop.installed ?? Boolean(agentDesktop.path ?? locateAgentDesktop());
  if (settings.computerUseEnabled && !cliInstalled) return false;
  if (!settings.paused) {
    if (platform === "win32" && hostInfo?.hostBridge?.required && !hostInfo.hostBridge.connected) {
      return false;
    }
    if (platform === "linux" && hostInfo?.linuxSession && !hostInfo.linuxSession.available) {
      return false;
    }
  }
  if (platform === "darwin" && !settings.paused) {
    if (settings.computerUseEnabled && (!native.accessibility || !agentDesktop.available)) return false;
    if (
      (settings.computerUseEnabled || settings.promptPrepEnabled || settings.ghostTextEnabled) &&
      !native.inputMonitoring &&
      !native.eventTapActive
    ) {
      return false;
    }
    if (settings.promptPrepEnabled && (!native.screenRecording || !native.eventTapActive)) return false;
    if (settings.ghostTextEnabled && (!native.accessibility || !native.eventTapActive)) return false;
  }
  return true;
}

function recordError(userId: string, message: string): void {
  const entry = { id: newId("ff-err"), message, at: Date.now() };
  recentError = entry;
  emit(userId, { type: "plugin.event", pluginId: FASTFORWARD_MANIFEST.id, event: "error", payload: { id: entry.id, message } });
}

function startInference(
  ctx: PluginContext,
  owner?: string,
  opts?: { focusAfterCapture?: boolean; preCapturedEpisode?: Episode; fallbackFailure?: FallbackEpisodeFailure; fallbackDetail?: string; openNewChat?: boolean },
) {
  recentError = null;
  inferenceOwner = owner;
  setInferringState(ctx.userId, true, "capturing", 0, opts?.openNewChat === true);
  inferenceJob = inferFastForward(ctx.userId, ctx, opts).finally(() => {
    inferenceJob = undefined;
    inferenceOwner = undefined;
    setInferringState(ctx.userId, false);
  });
  return inferenceJob;
}

class ScreenReviewDeclined extends Error {}

function reviewDesktopText(
  userId: string,
  destination: string,
  outgoing: { systemPrompt: string; prompt: string },
  keyframes: EpisodeKeyframe[],
  risk: Exposure,
  signal: AbortSignal,
): Promise<CompleteImageBlock[]> {
  signal.throwIfAborted();
  const locale = user(userId).settings.locale;
  const t = translator(locale);
  const hasKeyframes = keyframes.length > 0;
  const reviewedPayload = hasKeyframes
    ? {
        ...outgoing,
        keyframes: keyframes.map((kf) => ({
          id: kf.id,
          screen: kf.screen,
          app: kf.app,
          window: kf.window,
          trigger: kf.trigger,
          caption: kf.caption,
          mimeType: kf.mimeType,
          bytes: kf.bytes,
          sha256: kf.sha256,
        })),
      }
    : outgoing;
  const details = reviewJson(reviewedPayload);
  const title = hasKeyframes
    ? t("plugin.fastforward.sendSnapshots", { count: keyframes.length })
    : t("plugin.fastforward.sendText");
  const fields: ApprovalPart["fields"] = [
    { label: t("plugin.fastforward.model"), value: destination },
    ...(hasKeyframes
      ? [{
          label: t("plugin.fastforward.snapshots"),
          value: t("plugin.fastforward.snapshotDetails", { count: keyframes.length }),
        }]
      : []),
  ];
  const request = { kind: "send" as const, app: "desktop" as const, noAlways: true, oneTimeReason: "desktop-action" as const, account: destination, details, title, fields };
  const review = applyDisclosureReview({ outcome: "ask", request }, { card: request, destination, outgoing: reviewedPayload }, risk, locale);
  const previews: ApprovalPreview[] | undefined = hasKeyframes
    ? keyframes.map((kf) => ({ id: kf.id, label: kf.label, mimeType: kf.mimeType, data: kf.data }))
    : undefined;
  const card: ApprovalPart = {
    ...request,
    fields: review.outcome === "ask" ? review.request.fields : request.fields,
    ...(previews ? { previews } : {}),
    type: "approval",
    id: newId("ff-review"),
    reason: "desktop-inference",
    status: "pending",
    verifyDisplayedRequest: true,
    canAlways: false,
  };
  const until = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  return new Promise<CompleteImageBlock[]>((resolve, reject) => {
    const abort = () => finish(false, undefined, until.reason);
    const finish = (allow: boolean, excludedPreviewIds?: string[], reason?: unknown) => {
      if (pendingReview?.card !== card) return;
      pendingReview = undefined;
      until.removeEventListener("abort", abort);
      emit(userId, { type: "plugin.event", pluginId: "fastforward", event: "review", payload: {} });
      if (!allow) {
        reject(reason ?? new ScreenReviewDeclined());
        return;
      }
      const excluded = new Set(excludedPreviewIds ?? []);
      const kept = keyframes
        .filter((kf) => !excluded.has(kf.id))
        .map((kf): CompleteImageBlock => ({ data: kf.data, mimeType: kf.mimeType, caption: kf.caption }));
      resolve(kept);
    };
    pendingReview = { card, hash: createHash("sha256").update(details).digest("hex"), keyframes, decide: finish };
    until.addEventListener("abort", abort, { once: true });
    emit(userId, { type: "plugin.event", pluginId: "fastforward", event: "review", payload: {} });
  });
}

function stopInference(message: string) {
  inference?.abort(new DOMException(message, "AbortError"));
}

function setInferringState(
  userId: string,
  active: boolean,
  stage: "capturing" | "analyzing" | null = null,
  screenCount = 0,
  openNewChat = false,
): void {
  inference = active ? inference ?? new AbortController() : null;
  inferStage = active ? stage : null;
  inferScreenCount = active ? screenCount : 0;
  emit(userId, {
    type: "plugin.event",
    pluginId: FASTFORWARD_MANIFEST.id,
    event: "inferring",
    payload: { active, stage: inferStage, screenCount: inferScreenCount, ...(active && openNewChat ? { openNewChat: true } : {}) },
  });
}

export function buildDesktopTools(ctx: PluginContext, sessions = desktopSessions, deps?: DesktopToolDeps): ToolSpec[] {
  return desktopTools(ctx, sessions, deps);
}

/** Formats an actionable macOS error when Fast-Forward captured zero screens and zero events. */
export function describeEmptyMacCaptureError(
  perms: Pick<NativePermissions, "screenRecording" | "accessibility" | "secureInput"> | null,
  skipReason: string | null,
): string {
  if (perms && !perms.screenRecording) {
    return "Screen Recording permission is needed before Fast-Forward can see your screen. Grant it in Settings → Permissions (and toggle Unswitch off and back on if it was already listed), then try again.";
  }
  if ((perms && !perms.accessibility) || skipReason === "accessibility_unavailable") {
    return "Accessibility permission is needed so Unswitch can safely inspect windows for password fields before capturing. Grant Accessibility in Settings → Permissions (or System Settings → Privacy & Security → Accessibility) and try again.";
  }
  if (skipReason === "secure_input" || perms?.secureInput) {
    return "macOS Secure Input is active (for example in a password field or password manager), so Unswitch paused screen capture. Move focus out of the protected field and try again.";
  }
  if (skipReason === "unreadable_secure_field") {
    return "Unswitch detected a password field whose screen area could not be verified for redaction, so it skipped capturing that window for privacy.";
  }
  if (skipReason === "redaction_ambiguous") {
    return "Multiple overlapping windows from the same app matched the same position, so Unswitch could not safely verify password redaction. Bring only the target window forward or separate overlapping windows, then try again.";
  }
  if (skipReason === "redaction_incomplete") {
    return "Unswitch could not verify accessibility coverage on that window (for example an unresponsive renderer, a very complex page, or an app running under another macOS user account), so it skipped capture to avoid missing password fields.";
  }
  if (skipReason === "blocked_app") {
    return "That app is blocked from capture for privacy (such as terminals, password managers, or System Settings). Switch to a non-blocked app window and try again.";
  }
  if (skipReason === "only_unswitch") {
    return "Only Unswitch was focused during observation, and Unswitch skips its own window. Switch to the app window you want to show before tapping Right Option again.";
  }
  if (skipReason === "no_frames_captured") {
    return "Unswitch saw your target window, but macOS ScreenCaptureKit did not deliver a frame in time. Make sure Screen Recording is enabled for Unswitch, keep the window visible on screen for a moment, and try again.";
  }
  if (skipReason === "window_not_matched" || skipReason === "stream_error") {
    return "macOS ScreenCaptureKit could not attach to that window. Make sure the window is visible on screen (not minimized) and try tapping Right Option again.";
  }
  return "No screen activity was captured yet. Switch to the app(s) you want to show, tap Right Option to start observing, perform your steps, then tap Right Option again to generate the prompt.";
}

/** Synthesizes a grounded, editable Fast-Forward prompt from recent in-memory desktop activity. */
async function inferFastForward(
  userId: string,
  ctx: PluginContext,
  opts?: { focusAfterCapture?: boolean; preCapturedEpisode?: Episode; fallbackFailure?: FallbackEpisodeFailure; fallbackDetail?: string },
): Promise<{ ok: true; proposal: FastForwardProposal } | { ok: false; error: string }> {
  const signal = inference!.signal;
  const settings = currentSettings(ctx);
  if (!settings.promptPrepEnabled) {
    return {
      ok: false,
      error: "Fast-Forward Prompt Preparation is turned off. Enable it under Skills → Computer Use & Fast-Forward.",
    };
  }
  if (settings.paused) {
    return {
      ok: false,
      error: "Observation is currently paused. Resume it in Skills → Computer Use & Fast-Forward first.",
    };
  }

  let sourceMode: "observer" | "accessibility-fallback" = "observer";
  let episode = opts?.preCapturedEpisode ?? (await observerBridge.snapshotEpisode());
  signal?.throwIfAborted();
  const hostPlatform = detectHostPlatform();
  let fallbackFailure: FallbackEpisodeFailure | undefined = opts?.fallbackFailure;
  let fallbackDetail: string | undefined = opts?.fallbackDetail;
  if (opts?.preCapturedEpisode) {
    sourceMode = "accessibility-fallback";
  } else if (hostPlatform !== "darwin" && (!episode || (episode.screens.length === 0 && episode.events.length === 0))) {
    // Never fall back on macOS to agent-desktop list-windows/snapshot across arbitrary background apps
    // (which triggers unexpected per-app host permission popups when Screen Recording observed nothing).
    sourceMode = "accessibility-fallback";
    const fallback = await collectFallbackEpisodeDetailed(settings);
    episode = fallback.episode;
    fallbackFailure = fallback.failure;
    fallbackDetail = fallback.detail;
    if (opts?.focusAfterCapture) {
      focusUnswitchWindow();
    }
  }

  signal?.throwIfAborted();
  if (episode) {
    const allowedScreen = (sc: { app: string; bundleId?: string; window?: string }) =>
      !isBlockedBundleId(sc.bundleId, settings.extraBlockedBundleIds) &&
      !isBlockedAppName(sc.app, settings.extraBlockedBundleIds) &&
      !isUnswitchWindowTitle(sc.window, OWN_PORTS);
    const filteredScreens = episode.screens.filter(allowedScreen);
    const filteredEvents = episode.events.filter(
      (ev) =>
        !isBlockedBundleId(ev.bundleId, settings.extraBlockedBundleIds) &&
        !isBlockedAppName(ev.app, settings.extraBlockedBundleIds) &&
        !isUnswitchWindowTitle(ev.window, OWN_PORTS),
    );
    episode = {
      screens: filteredScreens,
      events: filteredEvents,
    };
  }

  if (!episode || (episode.screens.length === 0 && episode.events.length === 0)) {
    if (hostPlatform === "darwin") {
      if (observerBridge.snapshotError) {
        return {
          ok: false,
          error: "The macOS screen observer stopped while capturing your recording. Try pressing Right Option again.",
        };
      }
      const perms = await observerBridge.permissions().catch(() => null);
      signal?.throwIfAborted();
      return {
        ok: false,
        error: describeEmptyMacCaptureError(perms, observerBridge.snapshotSkipReason),
      };
    }
    const fallbackError =
      fallbackFailure === "no-binary"
        ? "Desktop helper (agent-desktop) was not found. Reinstall Unswitch or run npm install -g agent-desktop."
        : fallbackFailure === "list-failed"
          ? fallbackDetail || "Could not list open desktop windows. Launch Unswitch from the Start Menu or Desktop shortcut and try again."
          : fallbackFailure === "only-protected"
            ? "No other accessible app windows are open. Switch to the app you want to capture (outside terminals and password managers) and press Alt+Shift+F."
            : fallbackFailure === "snapshot-empty"
              ? "Could not read text from the open app window. Make sure the target window is visible (not minimized) and press Alt+Shift+F again."
              : "No open accessible desktop windows were found. Make sure agent-desktop is installed and an app window is open.";
    return {
      ok: false,
      error: fallbackError,
    };
  }

  const formatted = formatEpisodePrompt(episode);
  const selectedModel = () => currentSettings(ctx).inferenceModel ?? user(userId).settings.defaultModel ?? firstConnectedModel();
  const model = await selectedModel();
  if (!model) {
    return {
      ok: false,
      error: "Connect an AI model in Settings first so Fast-Forward can prepare your prompt.",
    };
  }

  const visionReady = modelSupportsVision(model);
  const keyframes = visionReady ? extractEpisodeKeyframes(formatted.screens) : [];
  const candidateImages: CompleteImageBlock[] = keyframes.map((kf) => ({
    data: kf.data,
    mimeType: kf.mimeType,
    caption: kf.caption,
  }));
  let sentKeyframeCount = 0;

  if (inference) {
    setInferringState(userId, true, "analyzing", episode.screens.length);
  }

  signal?.throwIfAborted();
  const raw = await completeOnce(model, INTENT_SYSTEM_PROMPT, formatted.prompt, {
    purpose: "desktop-intent", userId, sources: ["desktop"],
    ...(candidateImages.length ? { images: candidateImages } : {}),
    review: async (outgoing, risk) => {
      const kept = await reviewDesktopText(userId, model.provider + " / " + model.id, outgoing, keyframes, risk, signal);
      sentKeyframeCount = kept.length;
      return kept;
    },
    stillAllowed: async () => {
      const selected = await selectedModel();
      const active = currentSettings(ctx);
      return selected?.provider === model.provider && selected.id === model.id && pluginEnabled(userId) && active.promptPrepEnabled && !active.paused &&
        JSON.stringify(active) === JSON.stringify(settings);
    },
    signal,
    maxTokens: 4096,
  });

  signal?.throwIfAborted();
  const parsed = parseIntentGuess(raw);
  if (!parsed) {
    console.warn(`[fastforward] Could not parse intent JSON (model=${model.provider}/${model.id}, keyframes=${sentKeyframeCount}); shape=${shapeOf(raw)}`);
    return {
      ok: false,
      error: "Could not infer a clear task from your recent screens yet. Do one more step and try again.",
    };
  }

  const grounded = verifyIntentGrounding(parsed, episode);
  const proposal = createFastForwardProposal(newId("ff"), grounded, {
    sourceMode,
    screenCount: episode.screens.length,
    eventCount: episode.events.length,
    ...(sentKeyframeCount > 0 ? { keyframeCount: sentKeyframeCount } : {}),
  });

  return { ok: true, proposal };
}

function stopDesktopRuns(source: "escape" | "listener-lost") {
  void liveDesktopController.stopAll(source);
  const activeChats = desktopSessions.activeChatIds();
  desktopSessions.forgetSessionActionConsent();
  let stopped = 0;
  for (const chatId of activeChats) {
    desktopSessions.forgetFullControlConsent(chatId);
    if (stopRun(chatId)) stopped++;
  }
  if (activeChats.length) void desktopSessions.endAll();
  restoreComputerUseWindow({ bringToFront: source === "escape" });
  if (stopped) emit(LOCAL_USER, { type: "plugin.event", pluginId: FASTFORWARD_MANIFEST.id, event: "aborted", payload: { source, stopped } });
}

function triggerHotkeyInference(ctx: PluginContext): void {
  if (inference || isResetting()) return;
  const settings = currentSettings(ctx);
  if (!settings.promptPrepEnabled || settings.paused) return;
  const isMac = detectHostPlatform() === "darwin";
  if (settings.focusOnHotkey && isMac) {
    focusUnswitchWindow();
  }
  void startInference(ctx, undefined, { focusAfterCapture: settings.focusOnHotkey && !isMac, openNewChat: true })
    .then((res) => {
      if (!res.ok) {
        recordError(ctx.userId, res.error);
      }
    })
    .catch((err) => {
      if (err instanceof ScreenReviewDeclined) return;
      if (err instanceof Error && err.name === "AbortError") return;
      recordError(ctx.userId, plainError(err, "Fast-Forward preparation stopped."));
    });
}

const desktopObserver = new DesktopObservationSession({
  onStateChange: (observing, bufferedScreens) => {
    if (observing && pendingReview) {
      stopInference("Started a new screen observation.");
    }
    publishObservationOverlay(observing, bufferedScreens);
  },
});

let hotkeyTransitionQueue: Promise<unknown> = Promise.resolve();

async function handleDesktopHotkeyToggle(
  ctx: PluginContext,
  opts: { owner?: string; emitError?: boolean } = {},
): Promise<{ ok: true; observing: boolean; bufferedScreens?: number } | { ok: false; error: string }> {
  type TransitionResult =
    | { ok: true; observing: boolean; bufferedScreens?: number; stopJob?: ReturnType<typeof startInference> }
    | { ok: false; error: string };
  const transition: Promise<TransitionResult> = hotkeyTransitionQueue
    .catch(() => undefined)
    .then(async (): Promise<TransitionResult> => {
      if (isResetting()) return { ok: false, error: "Desktop settings were reset." };
      if (inference) return { ok: false, error: "Fast-Forward is already reading your recent context." };
      const settings = currentSettings(ctx);
      if (!settings.promptPrepEnabled) {
        return {
          ok: false,
          error: "Fast-Forward Prompt Preparation is turned off. Enable it under Skills → Computer Use & Fast-Forward.",
        };
      }
      if (settings.paused) {
        return {
          ok: false,
          error: "Observation is currently paused. Resume it in Skills → Computer Use & Fast-Forward first.",
        };
      }
      if (!desktopObserver.isObserving) {
        recentError = null;
        const started = await desktopObserver.start(settings);
        if (!started.ok) {
          if (opts.emitError) recordError(ctx.userId, started.error);
          return started;
        }
        return { ok: true, observing: true, bufferedScreens: 0 };
      }

      const captured = await desktopObserver.stopAndCollect();
      if (settings.focusOnHotkey) {
        focusUnswitchWindow();
      }
      const stopJob = startInference(ctx, opts.owner, {
        preCapturedEpisode: captured.episode,
        fallbackFailure: captured.failure,
        fallbackDetail: captured.detail,
        openNewChat: true,
      });
      return { ok: true, observing: false, stopJob };
    });
  // Release the transition queue lock as soon as observer start/stop finishes so up to 120s
  // of review/inference never blocks subsequent hotkey cancellations or restarts.
  hotkeyTransitionQueue = transition;
  const outcome = await transition;
  if (!outcome.ok) return outcome;
  const { stopJob } = outcome;
  if (!stopJob) return { ok: true, observing: outcome.observing, ...(outcome.bufferedScreens !== undefined ? { bufferedScreens: outcome.bufferedScreens } : {}) };
  if (opts.emitError) {
    void stopJob
      .then((res) => {
        if (!res.ok) recordError(ctx.userId, res.error);
      })
      .catch((err) => {
        if (err instanceof ScreenReviewDeclined) return;
        if (err instanceof Error && err.name === "AbortError") return;
        recordError(ctx.userId, plainError(err, "Fast-Forward preparation stopped."));
      });
    return { ok: true, observing: false };
  }
  const res = await stopJob;
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, observing: false };
}

function syncWinHotkey(enabled: boolean, settings: FastForwardSettings): void {
  if (detectHostPlatform() !== "win32" || !isBrokerActive()) return;
  const active = enabled && settings.promptPrepEnabled && !settings.paused && settings.hotkey !== "off";
  void getBrokerClient()
    .call("agentDesktop.setHotkey", { active, focusOnHotkey: settings.focusOnHotkey })
    .catch(() => undefined);
}

let activeCtxProvider: (() => PluginContext) | null = null;
let hostEventUnsub: (() => void) | null = null;

function wireBridgeHandlers(ctxProvider: () => PluginContext): void {
  activeCtxProvider = ctxProvider;
  if (!hostEventUnsub && isBrokerActive()) {
    const client = getBrokerClient();
    if (typeof client.onHostEvent === "function") {
      hostEventUnsub = client.onHostEvent((event, payload) => {
        if (event === "hardware_escape") {
          void desktopObserver.cancel();
          stopInference("Prompt preparation stopped.");
          stopDesktopRuns("escape");
          return;
        }
        if (event === "observation_activity") {
          desktopObserver.recordHostActivity(payload);
          return;
        }
        if (event === "fastforward_hotkey") {
          const ctx = activeCtxProvider?.();
          if (!ctx || !pluginEnabled(ctx.userId)) return;
          const settings = currentSettings(ctx);
          if (settings.hotkey === "off") return;
          if (detectHostPlatform() === "darwin") {
            triggerHotkeyInference(ctx);
          } else {
            void handleDesktopHotkeyToggle(ctx, { emitError: true });
          }
        }
      });
    }
  }
  observerBridge.setHandlers({
    onHotkey: () => triggerHotkeyInference(ctxProvider()),
    onHotkeyTestDetected: ({ hotkey, mode }) => {
      const ctx = ctxProvider();
      emit(ctx.userId, {
        type: "plugin.event",
        pluginId: FASTFORWARD_MANIFEST.id,
        event: "hotkey_test_detected",
        payload: { hotkey, mode, at: Date.now() },
      });
    },
    onHotkeyBlocked: ({ reason, app }) => {
      const ctx = ctxProvider();
      const t = translator(user(ctx.userId).settings.locale);
      const message =
        reason === "secure-input"
          ? t("plugin.fastforward.hotkeyBlocked")
          : t("plugin.fastforward.protected", { app: app || t("plugin.fastforward.protectedApp") });
      recordError(ctx.userId, message);
    },
    onObservationState: (observing) => {
      const ctx = ctxProvider();
      if (observing && pendingReview) {
        stopInference("Started a new screen observation.");
      }
      emit(ctx.userId, {
        type: "plugin.event",
        pluginId: FASTFORWARD_MANIFEST.id,
        event: "observation_state",
        payload: { observing },
      });
    },
    onEscape: () => {
      stopInference("Prompt preparation stopped.");
      stopDesktopRuns("escape");
    },
    onDesktopEscape: () => stopDesktopRuns("escape"),
    onOverlayLost: (label) => {
      ++cueRevision;
      stopDesktopRuns("listener-lost");
      nativeOverlayActive = false;
      emit(LOCAL_USER, {
        type: "plugin.event",
        pluginId: FASTFORWARD_MANIFEST.id,
        event: "computer_use_state",
        payload: { active: desktopSessions.activeState.active, label, nativeOverlay: false },
      });
    },
    onPermissionRequired: (_permission, responsibleAppName) => {
      const ctx = ctxProvider();
      const t = translator(user(ctx.userId).settings.locale);
      const message = t("plugin.fastforward.recordingPermission", { app: responsibleAppName });
      recordError(ctx.userId, message);
    },
  });
}

const PLUGIN_OFF_MESSAGE = "Turn on Computer Use & Fast-Forward under Skills first.";
// These open a window or wait for a key on this computer, where a person with a phone may not be.
const onScreenHere = onHostOnly("Do this on the computer that Computer Use controls.");

function pluginEnabled(userId: string): boolean {
  return hasActiveExtension(userId, FASTFORWARD_MANIFEST.id);
}

/** What the status routes report while the plugin is switched off: stored state only, nothing executed. */
function idleNativePermissions(): NativePermissions {
  return {
    supported: process.platform === "darwin",
    running: observerBridge.isRunning,
    accessibility: false,
    screenRecording: false,
    inputMonitoring: false,
    secureInput: false,
    onDeviceModelAvailable: false,
    frontmostApp: "",
    frontmostBundleId: "",
    bufferedScreens: 0,
    bufferedEvents: 0,
    responsibleAppName: "",
    responsibleAppPath: "",
    eventTapActive: false,
    eventTapMode: "inactive",
  };
}

type CapabilityChange = { desktop?: Partial<DesktopSettings>; observer?: Partial<ObserverPermissions>; paused?: boolean };
const disableCapabilities: CapabilityChange = { desktop: { enabled: false, physical: false, liveStreaming: false }, observer: { prompt: false, ghost: false }, paused: false };

let permissionUpdate = Promise.resolve();
function syncCapabilities(change: CapabilityChange = {}, requireEnabled = false) {
  const update = permissionUpdate.then(async () => {
    if (requireEnabled && !pluginEnabled(LOCAL_USER)) throw new Error(PLUGIN_OFF_MESSAGE);
    setHostCapabilities(await getBrokerClient().call<HostCapabilities>("permissions.capabilities", change));
  });
  permissionUpdate = update.catch(() => {});
  return update;
}

/** Change only switches explicitly sent by Settings. Ordinary preferences cannot enroll a feature. */
function capabilityChange(patch: Partial<FastForwardSettings>, next: FastForwardSettings): CapabilityChange {
  const desktop: Partial<DesktopSettings> = {}, observer: Partial<ObserverPermissions> = {};
  if (typeof patch.computerUseEnabled === "boolean") desktop.enabled = next.computerUseEnabled;
  if (typeof patch.allowPhysicalInput === "boolean") desktop.physical = next.allowPhysicalInput;
  if (typeof patch.fullControlCommitGate === "boolean") desktop.commitGate = next.fullControlCommitGate;
  if (typeof patch.liveStreamingEnabled === "boolean") desktop.liveStreaming = next.liveStreamingEnabled;
  if (patch.extraBlockedBundleIds !== undefined) desktop.blocked = next.extraBlockedBundleIds;
  if (patch.computerUseAccess !== undefined || patch.computerUseEnabled === true) {
    desktop.readOnly = next.computerUseAccess === "read-only";
    desktop.fullControl = next.computerUseAccess === "full-control";
  }
  if (typeof patch.promptPrepEnabled === "boolean") observer.prompt = next.promptPrepEnabled;
  if (typeof patch.ghostTextEnabled === "boolean") observer.ghost = next.ghostTextEnabled;
  if (typeof patch.shareTypedContext === "boolean") observer.typed = next.shareTypedContext;
  if (typeof patch.localLLMEnabled === "boolean" || (patch.localLLMURL !== undefined && next.localLLMEnabled)) {
    observer.endpoint = next.localLLMEnabled ? next.localLLMURL : "";
  }
  const change: CapabilityChange = {};
  if (Object.keys(desktop).length) change.desktop = desktop;
  if (Object.keys(observer).length) change.observer = observer;
  if (typeof patch.paused === "boolean") change.paused = next.paused;
  return change;
}
async function buildStatus(ctx: PluginContext): Promise<FastForwardStatus> {
  const settings = currentSettings(ctx);
  const enabled = pluginEnabled(ctx.userId);
  const hasDesktopFeature = settings.computerUseEnabled || settings.promptPrepEnabled || settings.ghostTextEnabled;
  type BrokerHostStatus = {
    platform: string;
    winBridge?: { required: boolean; connected: boolean };
    linuxSession?: { available: boolean; backend: "wayland" | "x11" | "none"; atSpiAvailable: boolean };
  };
  const hostStatus = await getBrokerClient()
    .call<BrokerHostStatus>("agentDesktop.hostStatus")
    .catch(() => ({ platform: detectHostPlatform() }) as BrokerHostStatus);
  const hostPlatform = hostStatus.platform || detectHostPlatform();

  // While the plugin is off, neither the agent-desktop binary nor the native helper (nor ps) is run.
  const [agentDesktop, nativeRaw, signing] = enabled
    ? await Promise.all([
        checkAgentDesktop({ runChecks: hasDesktopFeature && !settings.paused }),
        !settings.paused && hasDesktopFeature && hostPlatform === "darwin"
          ? observerBridge.permissions()
          : idleNativePermissions(),
        hostPlatform === "darwin" ? fetchMacAppSigningStatus() : Promise.resolve({ adHocSigned: false }),
      ])
    : [
        { available: false, installed: false, status: "needs-feature" as const, path: null, detail: "Not checked while Computer Use & Fast-Forward is turned off." },
        idleNativePermissions(),
        { adHocSigned: false },
      ];
  const native: NativePermissions =
    enabled && hostPlatform === "darwin"
      ? {
          ...nativeRaw,
          adHocSigned: signing.adHocSigned,
          macOSMajorVersion: nativeRaw.macOSMajorVersion ?? fallbackMacOsMajor(),
        }
      : enabled && hostPlatform !== "darwin"
        ? {
            ...nativeRaw,
            observing: desktopObserver.isObserving,
            bufferedScreens: desktopObserver.bufferedScreens,
          }
        : nativeRaw;
  if (enabled) {
    const nextReady = computeSetupReady(hostPlatform, settings, agentDesktop, native, {
      hostBridge: hostStatus.winBridge,
      linuxSession: hostStatus.linuxSession,
    });
    if (nextReady !== lastSetupReady) {
      lastSetupReady = nextReady;
      publishExtensions(ctx.userId);
    }
  } else {
    lastSetupReady = null;
  }
  const cu = desktopSessions.activeState;
  const activeError = recentError && Date.now() - recentError.at < RECENT_ERROR_TTL_MS ? recentError : null;
  if (!activeError) recentError = null;
  return {
    enabled,
    platform: hostPlatform,
    settings,
    defaultBlockedBundleIds: defaultBlockedBundleIds(),
    agentDesktop,
    native,
    ...(hostStatus.winBridge ? { hostBridge: hostStatus.winBridge } : {}),
    ...(hostStatus.linuxSession ? { linuxSession: hostStatus.linuxSession } : {}),
    inferring: inference !== null,
    inferStage,
    inferScreenCount,
    reviewPending: Boolean(pendingReview),
    ...(activeError ? { lastError: { id: activeError.id, message: activeError.message } } : {}),
    computerUseActive: cu.active,
    computerUseLabel: cu.label,
    nativeOverlayActive: cu.active && nativeOverlayActive,
    observingNativeOverlay: desktopObserver.isObserving && winObservationOverlayActive,
  };
}

export const fastForwardPlugin: BuiltInHarnessPlugin = {
  manifest: FASTFORWARD_MANIFEST,
  allowDisabledPostPaths: ["/forget", "/abort"],
  needsSetup: (ctx) => {
    const s = currentSettings(ctx);
    if (!s.computerUseEnabled && !s.promptPrepEnabled && !s.ghostTextEnabled) return true;
    if (s.computerUseEnabled && !locateAgentDesktop()) return true;
    return lastSetupReady === false;
  },

  instructions: (ctx) => fastForwardInstructions(currentSettings(ctx)),

  tools: (ctx) => buildDesktopTools(ctx, desktopSessions),

  routes: (runtime) => {
    const router = new Hono();

    router.get("/status", async (c) => {
      const ctx = runtime.contextFor(LOCAL_USER);
      return c.json(await buildStatus(ctx));
    });

    // Durations and tool names only, kept in memory until Unswitch restarts.
    router.get("/timings", (c) => {
      const report: ComputerUseTimingReport = {
        summary: summarizeDesktopTimings(),
        steps: getDesktopTimings().map(({ ts, tool, outcome, durations }) => ({ ts, tool, outcome, durations })),
      };
      return c.json(report);
    });

    router.post("/settings", async (c) => {
      const ctx = runtime.contextFor(LOCAL_USER);
      const patch = await optionalJsonObject(c);
      if (!patch) return c.json({ error: "Send a JSON object." }, 400);
      const proposed = updateSettings(ctx, patch, false);
      if (!proposed.ok) return c.json({ error: proposed.problem }, 400);
      const enabled = pluginEnabled(LOCAL_USER);
      if (!enabled) return c.json({ error: PLUGIN_OFF_MESSAGE }, 409);
      const change = capabilityChange(patch, proposed.settings);
      if (Object.keys(change).length || patch.inferenceModel !== undefined) {
        await desktopObserver.cancel();
        stopInference("Desktop settings changed. Start prompt preparation again.");
      }
      if (Object.keys(change).length) {
        // Ask the native observer to exit gracefully before the broker revokes capabilities and SIGKILLs observers,
        // so ScreenCaptureKit cleanly clears the macOS menu-bar indicator.
        await observerBridge.stopAsync().catch(() => {});
      }
      try {
        await syncCapabilities(change, true);
      } catch (error) {
        await observerBridge.sync(pluginEnabled(LOCAL_USER), currentSettings(ctx)).catch(() => {});
        return c.json({ error: plainError(error, "Permission was declined.") }, 403);
      }
      const updated = updateSettings(ctx, patch);
      if (!updated.ok) return c.json({ error: updated.problem }, 400);
      const ffSettings = user(LOCAL_USER).pluginSettings.fastforward;
      if (ffSettings) invalidatePendingSends(ffSettings);

      wireBridgeHandlers(() => runtime.contextFor(LOCAL_USER));
      await observerBridge.sync(pluginEnabled(LOCAL_USER), updated.settings);
      syncWinHotkey(pluginEnabled(LOCAL_USER), updated.settings);
      if (!updated.settings.computerUseEnabled || updated.settings.paused || !updated.settings.liveStreamingEnabled || updated.settings.computerUseAccess !== "full-control") {
        await liveDesktopController.stopAll("settings_changed");
      }
      if (!updated.settings.computerUseEnabled || updated.settings.paused) {
        await desktopSessions.endAll();
        restoreComputerUseWindow();
        desktopSessions.forgetFullControlConsent();
      } else if (updated.settings.computerUseAccess !== "full-control") {
        desktopSessions.forgetFullControlConsent();
      }
      if (patch.computerUseAccess !== undefined || patch.fullControlCommitGate !== undefined) {
        desktopSessions.forgetSessionActionConsent();
      }
      emit(LOCAL_USER, {
        type: "plugin.event",
        pluginId: FASTFORWARD_MANIFEST.id,
        event: "status",
        payload: { settings: updated.settings },
      });
      lastSetupReady = null;
      return c.json(await buildStatus(ctx));
    });

    router.post("/infer", async (c) => {
      const ctx = runtime.contextFor(LOCAL_USER);
      if (!pluginEnabled(LOCAL_USER)) {
        return c.json({ error: PLUGIN_OFF_MESSAGE }, 400);
      }
      const rawBody = await optionalJsonObject(c);
      const owner = reviewOwner(cookieOf(c), rawBody);
      if (!owner) return c.json({ error: "Choose a conversation for this preparation." }, 400);
      if (inference) {
        return c.json({ error: "Fast-Forward is already reading your recent context." }, 429);
      }
      try {
        if (rawBody?.toggle === true && detectHostPlatform() !== "darwin") {
          const res = await handleDesktopHotkeyToggle(ctx, { owner });
          if (!res.ok) return c.json({ error: res.error }, 422);
          return c.json(res);
        }
        const res = await startInference(ctx, owner);
        if (!res.ok) return c.json({ error: res.error }, 422);
        return c.json({ ok: true });
      } catch (err) {
        if (err instanceof ScreenReviewDeclined) return c.json({ canceled: true });
        return c.json({ error: plainError(err, "Fast-Forward inference failed.") },
          err instanceof Error && err.name === "AbortError" ? 409 : 500);
      }
    });

    // The global event only wakes clients. Contents and the one-use decision stay with the owner.
    router.post("/review", async c => {
      const body = await optionalJsonObject(c);
      const owner = reviewOwner(cookieOf(c), body);
      if (!owner) return c.json({ error: "Invalid review destination." }, 400);
      const pending = pendingReview;
      if (!pending) return c.json({ card: null });
      if (!inferenceOwner && typeof body?.cancelClaim === "string" && body.cancelClaim === pending.card.id) {
        pending.decide(false);
        return c.json({ card: null });
      }
      if (!inferenceOwner) {
        if (body?.claim !== pending.card.id) return c.json({ choose: pending.card.id });
        inferenceOwner = owner;
        emit(LOCAL_USER, { type: "plugin.event", pluginId: "fastforward", event: "review", payload: {} });
      }
      return c.json({ card: inferenceOwner === owner ? pending.card : null });
    });
    router.post("/decision", async c => {
      const body = await optionalJsonObject(c);
      const pending = pendingReview, job = inferenceJob;
      if (!body || !inferenceOwner || inferenceOwner !== reviewOwner(cookieOf(c), body) || !pending || !job || body.partId !== pending.card.id || body.always !== undefined ||
          (body.via !== undefined && body.via !== "click" && body.via !== "voice") ||
          (body.decision !== "approve" && body.decision !== "deny") ||
          (body.decision === "approve" && body.displayedHash !== pending.hash)) {
        return c.json({ error: "This screen review is no longer valid." }, 409);
      }
      let excludedPreviewIds: string[] | undefined;
      if (body.excludedPreviewIds !== undefined) {
        if (!Array.isArray(body.excludedPreviewIds) || body.excludedPreviewIds.some((id) => typeof id !== "string")) {
          return c.json({ error: "Invalid excluded preview list." }, 400);
        }
        const validIds = new Set(pending.keyframes.map((kf) => kf.id));
        excludedPreviewIds = body.excludedPreviewIds.filter((id) => validIds.has(id));
      }
      pending.decide(body.decision === "approve", excludedPreviewIds);
      if (body.decision === "deny") return c.json({ ok: true });
      try {
        const result = await job;
        if (!result.ok) return c.json({ error: result.error }, 422);
        const ctx = runtime.contextFor(LOCAL_USER);
        const settings = currentSettings(ctx);
        if (settings.computerUseEnabled && !settings.paused) {
          const state = user(ctx.userId);
          const target = state.chats.find(chat => chat.id === body.draftKey);
          const model = target?.model ?? state.settings.defaultModel;
          const selection = resolveComputerUseSelection(settings, model, await listProviders());
          if (selection) result.proposal.computerUseSelection = selection;
        }
        return c.json({ proposal: result.proposal });
      } catch (err) {
        const status = err instanceof Error && err.name === "AbortError" ? 409 : 502;
        return c.json({ error: plainError(err, "Preparation stopped.") }, status);
      }
    });

    router.post("/forget", async (c) => {
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Send a JSON object." }, 400);
      const seconds = Math.max(60, Math.min(86_400, Math.round(Number(body.seconds) || 3600)));
      recentError = null;
      await desktopObserver.cancel();
      stopInference("Recent desktop context was cleared.");
      try {
        await observerBridge.forget(seconds);
      } catch (err) {
        const msg = plainError(err, "Could not clear the native observer buffer.");
        const status = /timed out/i.test(msg) ? 504 : 502;
        return c.json({ error: msg }, status);
      }
      emit(LOCAL_USER, { type: "plugin.event", pluginId: FASTFORWARD_MANIFEST.id, event: "cleared", payload: { seconds } });
      return c.json({ ok: true });
    });

    router.post("/open-permission", onScreenHere, async (c) => {
      // Requesting a permission can compile and run the native helper, so it needs the plugin on.
      if (!pluginEnabled(LOCAL_USER)) return c.json({ error: PLUGIN_OFF_MESSAGE }, 400);
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Send a JSON object." }, 400);
      const isValidKind = (v: unknown): v is PrivacyPane =>
        v === "accessibility" || v === "screen-recording" || v === "input-monitoring";
      if (body.kinds !== undefined) {
        if (!Array.isArray(body.kinds) || body.kinds.length === 0 || body.kinds.length > 3 || !body.kinds.every(isValidKind)) {
          return c.json({ error: "Specify accessibility, screen-recording, or input-monitoring." }, 400);
        }
        const unique = [...new Set(body.kinds)];
        lastSetupReady = null;
        return c.json(await observerBridge.requestPermissions(unique));
      }
      const kind = isValidKind(body.kind) ? body.kind : null;
      if (!kind) return c.json({ error: "Specify accessibility, screen-recording, or input-monitoring." }, 400);
      lastSetupReady = null;
      return c.json(await observerBridge.requestPermission(kind));
    });

    router.post("/reveal-app", onScreenHere, async (c) => {
      if (!pluginEnabled(LOCAL_USER)) return c.json({ error: PLUGIN_OFF_MESSAGE }, 400);
      return c.json({ ok: await revealMacAppInFinder() });
    });

    router.post("/test-hotkey", onScreenHere, async (c) => {
      if (!pluginEnabled(LOCAL_USER)) return c.json({ error: PLUGIN_OFF_MESSAGE }, 400);
      const ctx = runtime.contextFor(LOCAL_USER);
      const settings = currentSettings(ctx);
      if (settings.paused || (!settings.promptPrepEnabled && !settings.ghostTextEnabled && !settings.computerUseEnabled)) {
        return c.json({ error: "Turn on Computer Use, Fast-Forward, or Ghost-Text first." }, 409);
      }
      const body = await optionalJsonObject(c);
      const rawSec = body && typeof body.seconds === "number" ? body.seconds : 20;
      const seconds = Number.isFinite(rawSec) ? Math.max(0, Math.min(30, Math.round(rawSec))) : 20;
      const res = await observerBridge.startHotkeyTest(seconds);
      if (!res.ok) {
        return c.json({ error: "The macOS hotkey listener is not running yet.", ...res }, 409);
      }
      return c.json(res);
    });

    router.post("/stop-observation", async (c) => {
      if (detectHostPlatform() !== "darwin") {
        await desktopObserver.cancel();
        return c.json({ ok: true });
      }
      try {
        await observerBridge.stopObservation();
      } catch (err) {
        const msg = plainError(err, "Could not stop native observation.");
        const status = /timed out/i.test(msg) ? 504 : 502;
        return c.json({ error: msg }, status);
      }
      emit(LOCAL_USER, {
        type: "plugin.event",
        pluginId: FASTFORWARD_MANIFEST.id,
        event: "observation_state",
        payload: { observing: false },
      });
      return c.json({ ok: true });
    });

    router.post("/abort", async (c) => {
      recentError = null;
      await liveDesktopController.stopAll("abort");
      await desktopObserver.cancel();
      stopInference("Prompt preparation stopped.");
      const stopped = stopAllRuns(LOCAL_USER);
      desktopSessions.forgetFullControlConsent();
      await eraseDesktopState();
      await desktopSessions.endAll();
      restoreComputerUseWindow({ bringToFront: true });
      return c.json({ ok: true, stopped });
    });

    return router;
  },

  onBrokerReady: async () => {
    lastSetupReady = null;
    const enabled = pluginEnabled(LOCAL_USER);
    await syncCapabilities(enabled ? {} : disableCapabilities);
    await refreshDesktopLocation();
    if (enabled) {
      wireBridgeHandlers(localContext);
      const settings = currentSettings(localContext());
      await observerBridge.sync(true, settings).catch(() => undefined);
      syncWinHotkey(true, settings);
    }
  },
  onStart: async (ctx) => {
    wireBridgeHandlers(() => ctx);
    await observerBridge.sync(true, currentSettings(ctx));
    syncWinHotkey(true, currentSettings(ctx));
  },

  onLocaleChanged: async (ctx) => {
    if (!pluginEnabled(ctx.userId)) return;
    wireBridgeHandlers(() => ctx);
    await observerBridge.sync(true, currentSettings(ctx));
  },

  onToggle: async (ctx, enabled) => {
    lastSetupReady = null;
    if (!enabled) {
      recentError = null;
      stopInference("Fast-Forward is off.");
      // Revoke broker host capabilities FIRST so a cleanup error never leaves desktop powers active while disabled.
      let revokeErr: unknown;
      try {
        await liveDesktopController.stopAll("plugin_disabled");
        setHostCapabilities(await getBrokerClient().call<HostCapabilities>("permissions.revokeDesktop", {}));
      } catch (err) {
        revokeErr = err;
      } finally {
        await desktopObserver.cancel().catch(() => undefined);
        await observerBridge.sync(false, currentSettings(ctx)).catch(() => undefined);
        await desktopSessions.endAll().catch(() => undefined);
        restoreComputerUseWindow();
        desktopSessions.forgetReadConsent();
        desktopSessions.forgetFullControlConsent();
      }
      if (revokeErr) throw revokeErr;
      updateSettings(ctx, { desktopNeedsReauthorization: false });
    } else {
      // Enabling the plugin always starts with desktop features off — never inherit stale capabilities.
      setHostCapabilities(await getBrokerClient().call<HostCapabilities>("permissions.revokeDesktop", {}));
    }
    if (enabled) {
      wireBridgeHandlers(() => ctx);
      await observerBridge.sync(true, currentSettings(ctx));
      syncWinHotkey(true, currentSettings(ctx));
    } else {
      syncWinHotkey(false, currentSettings(ctx));
    }
    emit(ctx.userId, {
      type: "plugin.event",
      pluginId: FASTFORWARD_MANIFEST.id,
      event: "status",
      payload: { enabled, settings: currentSettings(ctx) },
    });
  },

  onToolStart: async (chatId, _toolName, spec) => {
    // Immediately dismiss any active Computer Use session & second cursor when the run switches to
    // a connection flow or structured API/MCP connector tool instead of operating the desktop UI.
    if (spec?.dismissesDesktopSession) {
      await desktopSessions.end(chatId);
    } else if (spec?.app === "desktop" && computerUseCueActive) {
      syncComputerUseWindowVisibility();
    }
  },

  onConnectionReady: async (chatId) => {
    chatsWaitingForPrompt.delete(chatId);
    await desktopSessions.end(chatId);
    syncComputerUseWindowVisibility();
  },

  onUserPromptWaiting: (chatId, waiting, resuming) => {
    if (waiting) {
      chatsWaitingForPrompt.add(chatId);
      syncComputerUseWindowVisibility({ bringToFront: true });
    } else {
      chatsWaitingForPrompt.delete(chatId);
      if (resuming) {
        syncComputerUseWindowVisibility();
      }
    }
  },

  onRunEnd: async (chatId) => {
    // The chat turn is over: this is the only place the per-turn step allowance resets.
    chatsWaitingForPrompt.delete(chatId);
    await desktopSessions.endRun(chatId);
    syncComputerUseWindowVisibility();
  },

  onChatDeleted: async (chatId) => {
    await liveDesktopController.stop(chatId, "chat_deleted");
    chatsWaitingForPrompt.delete(chatId);
    desktopSessions.forgetReadConsent(chatId);
    desktopSessions.forgetFullControlConsent(chatId);
    await desktopSessions.endRun(chatId);
    syncComputerUseWindowVisibility();
    await eraseDesktopState({ chatKey: desktopChatKey(chatId) });
  },

  onReset: async () => {
    lastSetupReady = null;
    recentError = null;
    await liveDesktopController.stopAll("reset");
    await desktopObserver.cancel();
    stopInference("Desktop settings were reset.");
    setHostCapabilities();
    await observerBridge.stopAsync();
    syncWinHotkey(false, currentSettings(localContext()));
    await desktopSessions.endAll();
    await eraseDesktopState();
    restoreComputerUseWindow({ force: true });
    desktopSessions.forgetReadConsent();
    desktopSessions.forgetFullControlConsent();
    const adHome = path.join(DATA_DIR, "agent-desktop");
    try {
      if (fs.existsSync(adHome)) fs.rmSync(adHome, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  },
};

export { locateAgentDesktop };
