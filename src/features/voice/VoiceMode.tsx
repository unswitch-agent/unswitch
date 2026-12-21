import { PendingPermission } from "@/features/chat/DispatchPermissions";
import { SPEECH_LANGUAGES } from "@shared/voice";
import { ArtifactPanel } from "@/features/chat/ArtifactPanel";
import { AssistantMessage } from "@/features/chat/MessageView";
import { ArtifactIcon } from "@/design/icons";
import { ErrorBoundary } from "@/design/ErrorBoundary";
import { Button, cn, IconButton, Spinner } from "@/design/ui";
import { api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { hasArtifactRenderer, PluginArtifactVoice, PluginComposerActions, PluginSidePanels } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import { BarChart3, ChevronLeft, ChevronRight, CircleAlert, EyeOff, Keyboard, Maximize2, Mic, MicOff, Minimize2, Paperclip, Radio, Square, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import type { MicProblem } from "./capture";
import { LiveDesktopConsentModal, LiveDesktopIndicatorBar } from "./LiveDesktopBar";
import { useLiveDesktop } from "./useLiveDesktop";
import { useVoiceSession } from "./useVoiceSession";
import { VoiceApprovalCard, VoiceConnectCard, VoiceLinkCard } from "./VoiceCards";
import { type Phase, VoiceOrb } from "./VoiceOrb";
import { voiceReplyDetails } from "./voiceReply";
import { VoiceSetup } from "./VoiceSetup";

const SIDE_BUTTON = "grid size-13 place-items-center rounded-full border border-line-strong text-ink-2 transition-colors hover:bg-hover hover:text-ink";

const PHASE_KEY: Record<Phase, MessageKey> = {
  ready: "voice.phase.ready",
  listening: "voice.phase.listening",
  thinking: "voice.phase.thinking",
  speaking: "voice.phase.speaking",
  waiting: "voice.phase.waiting",
  muted: "voice.phase.muted",
};

const MIC_HELP_KEYS: Record<MicProblem, { title: MessageKey; body: MessageKey }> = {
  denied: { title: "voice.mic.denied.title", body: "voice.mic.denied.body" },
  unavailable: { title: "voice.mic.unavailable.title", body: "voice.mic.unavailable.body" },
  failed: { title: "voice.mic.failed.title", body: "voice.mic.failed.body" },
};

type StageMode = "none" | "stage" | "expanded";

/**
 * Live voice. Speech is turned into text on this computer and sent to the same assistant as
 * typing, through the same chat: same memory, same tools, same reviews. The reply is read aloud
 * sentence by sentence as it arrives, and visual artifacts appear live on screen while talking.
 * A pending review accepts a button press or an explicit spoken decision for that card.
 */
function VoiceSession({
  voiceFor,
  onClose,
  onStageChange,
  onArtifactOverlayChange,
}: {
  voiceFor: string;
  onClose: () => void;
  onStageChange: (mode: StageMode) => void;
  onArtifactOverlayChange: (open: boolean) => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const s = useVoiceSession(voiceFor);
  const plugins = useApp(state => state.plugins);
  const picker = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const artifactId = useApp((s) => s.artifactId);
  const hasOpenArtifact = useApp((s) => Boolean(s.artifactId && s.artifacts.some((a) => a.id === s.artifactId)));
  const replyDetails = useMemo(
    () => voiceReplyDetails(s.lastAssistant, s.detailsOnScreen, (kind) => hasArtifactRenderer(kind, "Voice")),
    [s.lastAssistant, s.detailsOnScreen],
  );
  const [detailsOpen, setDetailsOpen] = useState(replyDetails.autoOpen);
  const autoOpenDetails = replyDetails.autoOpen;
  const setMediaPlaying = s.setMediaPlaying;
  const ensureLiveChatId = useCallback(async (): Promise<string | null> => {
    if (s.chatId) return s.chatId;
    const projectId = voiceFor.startsWith("new:") ? voiceFor.slice(4) : null;
    const newOpts = useApp.getState().voiceNewChatOptions;
    let created = await api.createChat(projectId);
    if (newOpts?.model || newOpts?.thinkingEffort) {
      // A failed local-only selection must never fall through to a cloud default.
      created = await api.patchChat(created.id, {
        ...(newOpts.model ? { model: newOpts.model } : {}),
        ...(newOpts.thinkingEffort ? { thinkingEffort: newOpts.thinkingEffort } : {}),
      });
    }
    const store = useApp.getState();
    store.set({
      chats: store.chats.some((c) => c.id === created.id) ? store.chats : [created, ...store.chats],
      loaded: { ...store.loaded, [created.id]: true },
      messages: { ...store.messages, [created.id]: store.messages[created.id] ?? [] },
      voiceFor: created.id,
      voiceNewChatOptions: undefined,
    });
    navigate(`/chat/${created.id}`);
    return created.id;
  }, [s.chatId, voiceFor, navigate]);
  const live = useLiveDesktop(s.chatId, {
    muted: s.muted || s.mediaPlaying || s.speaking,
    hasStandardApproval: Boolean(s.approval),
    ensureChatId: ensureLiveChatId,
    onAudioOwnershipChange: s.onLiveAudioOwnershipChange,
  });

  useEffect(() => {
    setDetailsOpen(autoOpenDetails);
  }, [s.lastAssistant?.id, autoOpenDetails]);

  const syncMediaPlaying = useCallback(() => {
    const root = contentRef.current;
    const anyPlaying = root
      ? Array.from(root.querySelectorAll("audio, video")).some((el) => el instanceof HTMLMediaElement && !el.paused && !el.ended)
      : false;
    setMediaPlaying(anyPlaying);
  }, [setMediaPlaying]);

  const liveSpeaking = live.speaking && !s.speaking;
  const livePaused = live.active && (live.session.phase === "paused" || live.session.paused || live.session.approvalPaused);
  const orbPhase = livePaused ? "muted" : liveSpeaking ? "speaking" : s.phase;
  const label = livePaused ? t("voice.liveDesktop.pausedBadge") : liveSpeaking ? t("voice.phase.speaking")
    : s.suspended && s.mic === "on" ? t("voice.tapToStart") : s.phase === "ready" && s.hasSpoken ? t("voice.yourTurn") : t(PHASE_KEY[s.phase]);
  const line = !live.active && (s.phase === "speaking" || s.phase === "ready" || s.phase === "muted" || (s.engine?.provider === "none" && !s.transcribing))
    ? s.caption : "";
  const hint = !liveSpeaking && s.phase === "thinking"
    ? s.bargeInHolding
      ? t("voice.bargeIn.holding")
      : s.step?.type === "activity"
        ? s.step.label
        : s.transcribing
          ? t("voice.transcribingHint")
          : s.bargeInActive
            ? t("voice.bargeIn.listening")
            : ""
    : "";
  const showBargeInToggle = Boolean(s.desktopRunning && s.ready && s.mic === "on" && !s.approval && !s.speaking);
  const audioAvailable = live.active || (s.ready && s.mic === "on");
  const micProblem = !live.active && s.mic !== "on" && s.mic !== "starting" ? MIC_HELP_KEYS[s.mic] : null;

  // Pending approvals, connect prompts, and sign-in links always take priority over visuals and artifact overlays.
  const dispatch = useApp(state => state.pendingPermission && (!state.pendingPermission.chatId || state.pendingPermission.chatId === s.chatId)
    ? state.pendingPermission : null);
  const hasPriorityCard = Boolean(dispatch || s.approval || s.connect || s.link);
  const showComposerActions = !live.active && s.ready && !hasPriorityCard;
  const fallbackReason = live.active ? null : s.localFallbackReason ?? s.engine?.fallbackReason ?? null;
  const showFullReply = Boolean(s.lastAssistant && !hasPriorityCard && (live.active || s.ready) && replyDetails.show);
  const showCaption = Boolean(line) && !(showFullReply && detailsOpen && s.phase !== "speaking");
  const showArtifactOverlay = hasOpenArtifact && !hasPriorityCard;
  const showVisualStage = Boolean(audioAvailable && !hasPriorityCard && s.activeVisual && !s.visualHidden);
  const canRestoreVisual = Boolean(audioAvailable && !hasPriorityCard && s.visuals.length > 0 && s.visualHidden);
  const stageMode: StageMode = showVisualStage && s.visualExpanded ? "expanded" : s.approval || showVisualStage || showArtifactOverlay ? "stage" : "none";

  useEffect(() => {
    syncMediaPlaying();
  }, [artifactId, hasOpenArtifact, hasPriorityCard, s.ready, showVisualStage, s.activeVisual?.id, s.lastAssistant?.id, syncMediaPlaying]);

  useEffect(() => {
    onStageChange(stageMode);
  }, [stageMode, onStageChange]);

  useEffect(() => {
    onArtifactOverlayChange(showArtifactOverlay);
  }, [showArtifactOverlay, onArtifactOverlayChange]);

  const orbPress = liveSpeaking ? live.interrupt : s.suspended ? s.resumeAudio : s.phase === "speaking" ? s.interrupt : undefined;
  const orbPressLabel = liveSpeaking && s.muted ? t("voice.interruptHint")
    : !liveSpeaking && s.suspended ? t("voice.startVoice") : t("voice.stopSpeaking");
  const interruptLive = live.interrupt;
  useEffect(() => {
    if (!liveSpeaking || hasPriorityCard || showArtifactOverlay || live.consentOpen || s.mediaPlaying) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.defaultPrevented || event.repeat || event.isComposing ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      // Leave Space to focused controls, editors, other panels and any nested dialogs.
      const target = event.target === window ? document.activeElement : event.target;
      const sheet = contentRef.current?.closest('[role="dialog"]');
      if (!sheet || (target !== sheet && target !== document.body && target !== contentRef.current)) return;
      event.preventDefault();
      interruptLive();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [liveSpeaking, hasPriorityCard, showArtifactOverlay, live.consentOpen, s.mediaPlaying, interruptLive]);

  function approvalStatus() {
    if (s.decisionBusy) return t("voice.approval.submitting");
    if (live.active) return t("voice.liveDesktop.localApprovalNote");
    if (s.suspended && s.mic === "on") return <Button onClick={s.resumeAudio}>{t("voice.tapToStart")}</Button>;
    if (micProblem) return <>{t(micProblem.title)} <Button onClick={s.retryMic}>{t("common.tryAgain")}</Button></>;
    if (s.muted) return t("voice.phase.muted");
    if (!s.ready || s.mic !== "on") return t("voice.approval.unavailable");
    if (s.transcribing) return t("voice.transcribingHint");
    return <>{s.speaking ? t("voice.approval.reading") : t("voice.approval.listening")} {s.prompt?.commands}</>;
  }

  return (
    <div
      ref={contentRef}
      className="relative flex min-h-0 flex-1 flex-col"
      onPlayCapture={(e) => {
        if (e.target instanceof HTMLMediaElement) s.setMediaPlaying(true);
      }}
      onPauseCapture={(e) => {
        if (e.target instanceof HTMLMediaElement) syncMediaPlaying();
      }}
      onEndedCapture={(e) => {
        if (e.target instanceof HTMLMediaElement) syncMediaPlaying();
      }}
      onAbortCapture={(e) => {
        if (e.target instanceof HTMLMediaElement) syncMediaPlaying();
      }}
      onEmptiedCapture={(e) => {
        if (e.target instanceof HTMLMediaElement) syncMediaPlaying();
      }}
      onErrorCapture={(e) => {
        if (e.target instanceof HTMLMediaElement) syncMediaPlaying();
      }}
    >
      <header className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 py-1 pr-2 pl-4 sm:pl-5">
        <div className="flex min-w-0 items-center gap-2">
          <Dialog.Title className="text-sm font-medium text-ink-2">{t("voice.title")}</Dialog.Title>
          {!live.active && (s.engine?.provider === "elevenlabs" || s.localFallbackReason || s.engine?.fallbackReason) && (() => {
            const activeFallback = s.localFallbackReason ?? s.engine?.fallbackReason ?? null;
            const badgeLabel = activeFallback === "privacy"
              ? t("voice.localPrivacyBadge")
              : activeFallback === "key-unavailable"
                ? t("voice.localKeyUnavailableBadge")
                : activeFallback === "unverified-reply"
                  ? t("voice.localUnverifiedBadge")
                  : `ElevenLabs · ${t("voice.streamingBadge")}`;
            return (
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold",
                  activeFallback ? "bg-sunken text-ink-2" : "bg-accent-soft text-accent",
                )}
              >
                {badgeLabel}
              </span>
            );
          })()}
          {live.available && !live.active && !s.approval && (
            <button
              type="button"
              onClick={() => void live.openConsentDialog()}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-warn-line bg-warn-soft/70 px-3 text-xs font-semibold text-ink transition-colors hover:brightness-95"
            >
              <Radio className="size-3.5 text-warn" aria-hidden />
              <span>{t("voice.liveDesktop.launchButton")}</span>
            </button>
          )}
          {canRestoreVisual && (
            <button
              type="button"
              onClick={s.showVisual}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-accent-line bg-accent-soft px-3 text-xs font-semibold text-accent transition-colors hover:brightness-95"
            >
              <BarChart3 className="size-3.5" aria-hidden />
              <span>{t("voice.visual.show")}</span>
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1">
          {!live.active && !s.approval && (
            <select aria-label={t("voice.inputLanguage")} title={t("voice.inputLanguage")} value={s.speechLanguage}
              onChange={e => s.chooseSpeechLanguage(e.target.value)} className="h-10 max-w-28 rounded-lg border border-line bg-surface px-1 text-xs text-ink">
              <option value="default">{t("voice.inputDefault")}</option>
              <option value="auto">{t("voice.inputAuto")}</option>
              {SPEECH_LANGUAGES.map(code => (
                <option key={code} value={code}>{new Intl.DisplayNames([code], { type: "language" }).of(code)}</option>
              ))}
            </select>
          )}
          {!live.active && s.ready && s.engine && s.compatibleVoices.length > 1 && (
            <select
              value={s.voice || s.compatibleVoices[0]?.id || ""}
              onChange={(e) => s.chooseVoice(e.target.value)}
              aria-label={t("voice.selectVoiceAria")}
              className="h-10 max-w-36 rounded-lg border border-line bg-surface px-2 text-[0.8125rem] text-ink-2 hover:border-line-strong sm:max-w-44"
            >
              {s.compatibleVoices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          )}
          <Dialog.Close asChild>
            <IconButton label={t("voice.close")} tip={false} size="lg">
              <X className="size-5" />
            </IconButton>
          </Dialog.Close>
        </div>
      </header>

      {live.active && (
        <LiveDesktopIndicatorBar
          session={live.session}
          audioStalled={live.audioStalled}
          busy={live.busy}
          error={live.consentOpen ? null : live.error}
          userTranscript={live.userTranscript}
          assistantTranscript={live.assistantTranscript}
          onPause={() => void live.pauseLive()}
          onResume={() => void live.resumeLive()}
          onStop={() => void live.stopLive()}
        />
      )}

      {!live.active && !live.consentOpen && live.error && (
        <p role="alert" className="mx-3 mb-2 max-h-20 overflow-y-auto rounded-xl bg-warn-soft px-3 py-2 text-xs text-bad [overflow-wrap:anywhere]">
          {live.error}
        </p>
      )}

      {dispatch ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
          <div className="mx-auto max-w-[46rem]"><PendingPermission chatId={dispatch.chatId} /></div>
        </div>
      ) : s.approval && s.prompt ? (
        <VoiceApprovalCard
          key={s.approval.id}
          approval={s.approval}
          prompt={s.prompt}
          busy={s.decisionBusy}
          onDecide={s.decide}
          excludedPreviewIds={s.excludedPreviews}
          onTogglePreview={s.toggleExcludedPreview}
          status={<>{s.note && <p role="alert">{s.note}</p>}{approvalStatus()}</>}
        />
      ) : (s.connect && s.chatId) || s.link ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 whitespace-pre-wrap [overflow-wrap:anywhere]">
          <div className="flex min-h-full flex-col items-center justify-center text-center">
            {s.connect && s.chatId ? <VoiceConnectCard connect={s.connect} chatId={s.chatId} /> : s.link && <VoiceLinkCard link={s.link} onDismiss={s.link.otherApp ? s.dismissLink : undefined} />}
          </div>
        </div>
      ) : !s.ready && !live.active ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6">
          <VoiceSetup engine={s.engine} note={s.engineNote} onDownload={() => void s.prepare()} onRetry={() => void s.refresh()} />
        </div>
      ) : micProblem && !liveSpeaking ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
          <span className="grid size-16 place-items-center rounded-full bg-warn-soft text-warn" aria-hidden>
            <MicOff className="size-7" />
          </span>
          <p className="mt-5 font-display text-2xl text-ink">{t(micProblem.title)}</p>
          <p className="mt-2 max-w-sm text-sm leading-relaxed text-ink-2">{t(micProblem.body)}</p>
          <Button variant="primary" className="mt-6" onClick={s.retryMic}>
            {t("common.tryAgain")}
          </Button>
        </div>
      ) : showVisualStage && s.activeVisual ? (
        <div className={cn("flex min-h-0 flex-1 flex-col", s.visualExpanded ? "px-2 sm:px-5" : "px-3 sm:px-6")}>
          {/* Compact top voice bar (folded into the visual header when expanded to maximize chart area) */}
          {!s.visualExpanded && (
            <div className="mb-2.5 flex shrink-0 items-center gap-3 rounded-2xl border border-line bg-sunken/70 px-3 py-2">
              <VoiceOrb phase={orbPhase} level={s.level} onPress={orbPress} pressLabel={orbPressLabel} compact />
              <div className="min-w-0 flex-1" aria-live="polite">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-semibold text-ink" role="status">
                    {label}
                  </span>
                  {hint && <span className="truncate text-xs text-ink-3">· {hint}</span>}
                </div>
                {showCaption ? (
                  <p className="line-clamp-2 text-xs leading-snug text-ink-2 sm:text-[0.8125rem]">{line}</p>
                ) : !line && orbPhase === "speaking" ? (
                  <p className="truncate text-xs text-ink-3">{t("voice.interruptHint")}</p>
                ) : !line && !showFullReply && s.phase === "ready" && !s.suspended ? (
                  <p className="truncate text-xs text-ink-3">{t("voice.startTalkingHint")}</p>
                ) : null}
                <VoiceFallbackNotice
                  reason={fallbackReason}
                  trusting={s.trustingElevenLabs}
                  onTrust={() => void s.trustElevenLabs()}
                  compact
                />
              </div>
            </div>
          )}

          {/* Live interactive visual stage */}
          <section
            aria-label={s.activeVisual.title}
            className="flex min-h-0 flex-1 animate-fade flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-soft"
          >
            <header className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 sm:px-4">
              {s.visualExpanded ? (
                <VoiceOrb phase={orbPhase} level={s.level} onPress={orbPress} pressLabel={orbPressLabel} compact />
              ) : (
                <ArtifactIcon kind={s.activeVisual.kind} size="xs" />
              )}
              <div className="min-w-0 flex-1">
                <h3 className="truncate text-sm font-semibold text-ink">{s.activeVisual.title}</h3>
                {s.visualExpanded && (
                  <p className="truncate text-xs text-ink-3" aria-live="polite">
                    {liveSpeaking ? t("voice.interruptHint") : line || hint || label}
                  </p>
                )}
              </div>

              {s.visuals.length > 1 && (
                <div className="flex shrink-0 items-center gap-0.5 rounded-xl border border-line bg-sunken px-1 py-0.5">
                  <button
                    type="button"
                    onClick={() => s.stepVisual(-1)}
                    disabled={s.activeVisualIndex <= 0}
                    aria-label={t("voice.visual.prev")}
                    className="grid size-8 place-items-center rounded-lg text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-35"
                  >
                    <ChevronLeft className="size-4" />
                  </button>
                  <span className="px-1 text-xs font-medium text-ink-2 tabular-nums">
                    {s.activeVisualIndex + 1} / {s.visuals.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => s.stepVisual(1)}
                    disabled={s.activeVisualIndex >= s.visuals.length - 1}
                    aria-label={t("voice.visual.next")}
                    className="grid size-8 place-items-center rounded-lg text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-35"
                  >
                    <ChevronRight className="size-4" />
                  </button>
                </div>
              )}

              <button
                type="button"
                onClick={s.toggleVisualExpanded}
                aria-label={s.visualExpanded ? t("voice.visual.collapse") : t("voice.visual.expand")}
                className="grid size-9 shrink-0 place-items-center rounded-xl text-ink-2 transition-colors hover:bg-hover hover:text-ink"
              >
                {s.visualExpanded ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
              </button>
              <button
                type="button"
                onClick={s.hideVisual}
                aria-label={t("voice.visual.hide")}
                className="grid size-9 shrink-0 place-items-center rounded-xl text-ink-2 transition-colors hover:bg-hover hover:text-ink"
              >
                <EyeOff className="size-4" />
              </button>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <ErrorBoundary compact resetKey={s.activeVisual.id}>
                <PluginArtifactVoice artifact={s.activeVisual} expanded={s.visualExpanded} />
              </ErrorBoundary>
            </div>
          </section>

          {s.note && (
            <p className="mt-2 flex items-start gap-2 text-left text-xs text-ink-2" role="alert">
              <CircleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
              {s.note}
            </p>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto overscroll-contain px-6">
          <div className={cn("flex flex-1 flex-col items-center justify-center", live.active && !liveSpeaking && "[@media(max-height:30rem)]:hidden")}>
            {s.mic === "starting" && !live.active && !live.consentOpen ? (
              <div className="flex flex-col items-center text-ink-3" role="status">
                <Spinner className="size-6" />
                <p className="mt-3 text-sm">{t("voice.waitingMic")}</p>
              </div>
            ) : (
              <>
                <VoiceOrb phase={orbPhase} level={s.level} onPress={orbPress} pressLabel={orbPressLabel} />
                <p className="mt-4 font-display text-2xl text-ink" role="status" aria-live="polite">
                  {label}
                </p>
                {orbPhase === "speaking" && <p className="mt-1 text-[0.8125rem] text-ink-3">{t("voice.interruptHint")}</p>}
                {showBargeInToggle && (
                  <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                    {!s.bargeInMuted && !s.muted && (
                      <span className="text-xs text-ink-3">
                        {s.bargeInHolding ? t("voice.bargeIn.holding") : t("voice.bargeIn.listening")}
                      </span>
                    )}
                    <button
                      type="button"
                      aria-pressed={s.bargeInMuted}
                      onClick={() => s.setBargeInMuted((m) => !m)}
                      className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-line bg-sunken px-3 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                    >
                      {s.bargeInMuted ? <MicOff className="size-3.5" aria-hidden /> : <Mic className="size-3.5" aria-hidden />}
                      <span>{s.bargeInMuted ? t("voice.bargeIn.unmute") : t("voice.bargeIn.mute")}</span>
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          <div
            className={cn(
              "flex w-full shrink-0 flex-col items-center justify-start text-center whitespace-pre-wrap [overflow-wrap:anywhere]",
              showFullReply && detailsOpen && !showCaption && !hint && !s.note ? "min-h-4" : "min-h-36",
            )}
            aria-live="polite"
          >
            {showCaption && <p className={cn("max-w-sm text-[1.0625rem] leading-relaxed", s.phase === "speaking" ? "text-ink" : "text-ink-2")}>{line}</p>}
            {hint && <p className="mt-1.5 max-w-sm text-sm text-ink-3">{hint}</p>}

            {orbPhase === "ready" && !line && !showFullReply && s.mic === "on" && !s.suspended && <p className="max-w-xs text-[0.9375rem] text-ink-3">{t("voice.startTalkingHint")}</p>}
            <VoiceFallbackNotice
              reason={fallbackReason}
              trusting={s.trustingElevenLabs}
              onTrust={() => void s.trustElevenLabs()}
            />
            {s.note && (
              <p className="mt-3 flex max-w-sm items-start gap-2 text-left text-sm text-ink-2" role="alert">
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
                {s.note}
              </p>
            )}
          </div>
        </div>
      )}

      {showFullReply && s.lastAssistant && (
        <details
          key={s.lastAssistant.id}
          open={detailsOpen}
          onToggle={(e) => setDetailsOpen(e.currentTarget.open)}
          className="mx-4 mb-1 max-h-[38dvh] shrink-0 overflow-y-auto overscroll-contain rounded-lg border border-line px-3 py-2 [overflow-wrap:anywhere]"
        >
          <summary className="cursor-pointer rounded font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent">{t("voice.fullReply")}</summary>
          <AssistantMessage message={s.lastAssistant} inVoice />
        </details>
      )}
      <footer className={cn(
        "shrink-0",
        live.active ? "px-3 py-2 sm:px-6" : "px-6",
        !live.active && (s.approval ? "py-2" : showVisualStage ? "pt-3 pb-3.5" : "pt-4 pb-5"),
      )}>
        {!live.active && s.failedMessage && !hasPriorityCard && (
          <div className="mb-2 flex flex-wrap items-center justify-center gap-2 text-sm" role="alert">
            {t("voice.sendError")} <Button onClick={() => void s.retrySend()}>{t("common.tryAgain")}</Button>
          </div>
        )}
        {!live.active && s.files.length > 0 && !hasPriorityCard && (
          <ul aria-label={t("chat.attachedFiles")} className="mx-auto mb-2 max-h-16 max-w-md overflow-y-auto px-1 text-sm">
            {s.files.map((file, index) => <li key={index} className="flex items-center gap-1">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.name}</span>
              <IconButton label={t("chat.removeFile", { name: file.name })} onClick={() => s.setFiles(files => files.filter((_, i) => i !== index))}>
                <X className="size-4" />
              </IconButton>
            </li>)}
          </ul>
        )}
        <div className="flex flex-wrap items-center justify-center gap-3 sm:gap-4">
          <div className={showComposerActions ? "contents" : "hidden"} inert={!showComposerActions}>
            <PluginComposerActions draftKey={voiceFor} enabledPluginIds={new Set(plugins.filter(p => p.state === "ready").map(p => p.id))} />
          </div>
          {showComposerActions && (
            <>
              <input type="file" ref={picker} hidden multiple onChange={event => {
                const selected = Array.from(event.currentTarget.files ?? []);
                s.setFiles(files => [...files, ...selected].slice(0, 8));
                event.currentTarget.value = "";
              }} />
              <button type="button" aria-label={t("chat.attachFiles")} disabled={s.phase === "thinking"} onClick={() => picker.current?.click()} className={SIDE_BUTTON}>
                <Paperclip className="size-5" />
              </button>
            </>
          )}
          <button type="button" aria-label={t("voice.typeInstead")} onClick={onClose} className={SIDE_BUTTON}>
            <Keyboard className="size-5" />
          </button>
          {s.ready && s.mic === "on" && (s.phase === "thinking" || s.phase === "speaking") && !s.transcribing ? (
            <button type="button" aria-label={t("common.stop")} onClick={s.interrupt} className="grid size-16 place-items-center rounded-full bg-ink text-surface shadow-float transition-opacity hover:opacity-90">
              <Square className="size-5 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              aria-label={livePaused ? t("voice.phase.muted") : s.muted ? t("voice.unmuteMic") : t("voice.muteMic")}
              aria-pressed={s.muted}
              disabled={!audioAvailable || livePaused}
              onClick={() => s.setMuted((m) => !m)}
              className={cn(
                "grid size-16 place-items-center rounded-full shadow-float transition-colors disabled:opacity-40",
                livePaused || s.muted ? "bg-sunken text-ink-2" : "bg-accent text-accent-ink",
              )}
            >
              {livePaused || s.muted ? <MicOff className="size-6" /> : <Mic className="size-6" />}
            </button>
          )}
          <button type="button" aria-label={t("voice.endVoice")} onClick={onClose} className={SIDE_BUTTON}>
            <X className="size-5" />
          </button>
        </div>
        <p id="voice-note" className={cn("mt-3 text-center text-xs leading-relaxed text-ink-3", s.approval ? "sr-only" : showVisualStage && "sr-only sm:not-sr-only")}>
          {live.active ? t("voice.liveDesktop.footer") : t("voice.footerNote")}
        </p>
      </footer>
      {showArtifactOverlay && <ArtifactPanel overlay />}
      {!hasPriorityCard && (
        <PluginSidePanels
          enabledPluginIds={new Set(plugins.filter((p) => p.state === "ready").map((p) => p.id))}
          overlay
        />
      )}
      {live.consentOpen && (
        <LiveDesktopConsentModal
          apps={live.apps}
          loadingApps={live.loadingApps}
          busy={live.busy}
          error={live.error}
          permissionWarning={live.permissionWarning}
          onCancel={live.closeConsentDialog}
          onConfirm={live.startLive}
        />
      )}
    </div>
  );
}

function VoiceFallbackNotice({
  reason,
  trusting,
  onTrust,
  compact,
}: {
  reason: string | null;
  trusting: boolean;
  onTrust: () => void;
  compact?: boolean;
}) {
  const t = useT();
  if (reason === "privacy") {
    return (
      <div className={compact ? "mt-1 flex flex-wrap items-center gap-2" : "mt-1.5 flex max-w-sm flex-col items-center gap-2"}>
        <p className={compact ? "text-xs leading-snug text-ink-3" : "text-xs leading-relaxed text-ink-3"}>
          {t("voice.privacyLocalFallback")}
        </p>
        <Button size="sm" variant="secondary" loading={trusting} onClick={onTrust}>
          {t("voice.trustElevenLabs")}
        </Button>
      </div>
    );
  }
  if (reason === "key-unavailable") {
    return (
      <p className={compact ? "mt-1 text-xs leading-snug text-ink-3" : "mt-1.5 max-w-sm text-xs leading-relaxed text-ink-3"}>
        {t("voice.keyUnavailableLocalFallback")}
      </p>
    );
  }
  if (reason === "unverified-reply") {
    return (
      <p className={compact ? "mt-1 text-xs leading-snug text-ink-3" : "mt-1.5 max-w-sm text-xs leading-relaxed text-ink-3"}>
        {t("voice.unverifiedLocalFallback")}
      </p>
    );
  }
  return null;
}

export function VoiceMode() {
  const voiceFor = useApp((s) => s.voiceFor);
  const [stageMode, setStageMode] = useState<StageMode>("none");
  const artifactOverlayRef = useRef(false);
  const prevVoiceForRef = useRef<string | null>(null);
  const handleArtifactOverlayChange = useCallback((open: boolean) => {
    artifactOverlayRef.current = open;
  }, []);
  const close = () => {
    setStageMode("none");
    artifactOverlayRef.current = false;
    useApp.getState().set({ voiceFor: null, voiceNewChatOptions: undefined });
  };

  useEffect(() => {
    const wasClosed = prevVoiceForRef.current === null;
    prevVoiceForRef.current = voiceFor;
    if (voiceFor === null) {
      setStageMode("none");
      artifactOverlayRef.current = false;
    } else if (wasClosed && useApp.getState().artifactId) {
      // Clear any carried-over chat artifact so entering Voice Mode opens cleanly on the voice controls.
      useApp.getState().set({ artifactId: null });
    }
  }, [voiceFor]);

  return (
    <Dialog.Root open={voiceFor !== null} onOpenChange={(o) => !o && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 animate-fade bg-scrim backdrop-blur-sm" />
        <Dialog.Content
          aria-describedby="voice-note"
          onEscapeKeyDown={(e) => {
            if (artifactOverlayRef.current && useApp.getState().artifactId) {
              e.preventDefault();
              useApp.getState().set({ artifactId: null });
            }
          }}
          // Keep focus on the sheet itself, so Space interrupts speech instead of pressing whichever button came first.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).focus();
          }}
          className={cn(
            "safe-t safe-b fixed inset-0 z-50 flex animate-fade flex-col bg-surface outline-none transition-[width,height] duration-300 ease-out sm:inset-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[2rem] sm:border sm:border-line sm:shadow-overlay",
            stageMode === "expanded"
              ? "sm:h-[min(56rem,94dvh)] sm:w-[min(70rem,96vw)]"
              : stageMode === "stage"
                ? "sm:h-[min(48rem,92dvh)] sm:w-[min(52rem,94vw)]"
                : "sm:h-[min(44rem,92dvh)] sm:w-[min(30rem,92vw)]",
          )}
        >
          {/* Mounted only while open, so the microphone and audio are released as soon as it closes. */}
          {voiceFor !== null && (
            <VoiceSession
              voiceFor={voiceFor}
              onClose={close}
              onStageChange={setStageMode}
              onArtifactOverlayChange={handleArtifactOverlayChange}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
