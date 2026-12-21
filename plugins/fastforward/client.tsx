import { lazyImport } from "@/design/ErrorBoundary";
import { Button, cn, IconButton, Spinner, StatusPill } from "@/design/ui";
import { ApprovalCardBody } from "@/features/chat/ApprovalCardBody";
import { approvalAccountLabel, isLocalComputerApproval } from "@/features/chat/approvalCopy";
import { useT } from "@/lib/i18n";
import {
  type ComposerSlotProps,
  registerComposerAction,
  registerComposerBanner,
  registerGlobalOverlay,
  registerPluginOnInstall,
  registerPluginSettings,
} from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { acceptDecisionClick } from "@/lib/decisionGuard";
import { EFFORT_LABEL_KEY } from "@/features/chat/ModelPicker";
import { AlertTriangle, ArrowRight, FastForward, Monitor, Trash2, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { ffApi, useFastForward, syncStatus, ensureStatusLoaded, mountReviewReceiver, proposalOwnsDraft } from "./client-state";

// Frontend UI for the Computer Use & Fast-Forward plugin:
//   - Headless composer/voice review receiver (Fast-Forward is triggered via keyboard shortcut)
//   - Composer review banner (verified data chips, alternative reading toggle, RAM forget)
//   - Full plugin settings panel (3 independent capability switches, privacy notices, macOS permissions, blocked apps)
//   - SSE plugin.event handler for global hotkey proposals, inferring state, and hardware Escape abort


// ---------- Review Receiver & Shortcut (headless — Alt+Shift+F in-app on Windows/Linux) ----------

function FastForwardReviewReceiver({ draftKey }: ComposerSlotProps) {
  const promptPrepEnabled = useFastForward((s) => s.promptPrepEnabled);
  const paused = useFastForward((s) => s.paused);
  const inferring = useFastForward((s) => s.inferring);
  const observing = useFastForward((s) => s.observing);
  const hotkey = useFastForward((s) => s.hotkey);
  const platform = useFastForward((s) => s.platform);

  useEffect(() => {
    ensureStatusLoaded();
    return mountReviewReceiver(draftKey);
  }, [draftKey]);

  const triggerInfer = useCallback(() => {
    if (inferring || !promptPrepEnabled || paused) return;
    const targetKey = observing && draftKey !== "new" ? "new" : draftKey;
    void attempt(() => ffApi.infer(targetKey, { toggle: true }));
  }, [draftKey, inferring, observing, paused, promptPrepEnabled]);

  useEffect(() => {
    if (!promptPrepEnabled || paused || hotkey === "off" || platform === "darwin") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
      if (e.code !== "KeyF" && e.key.toLowerCase() !== "f") return;
      e.preventDefault();
      triggerInfer();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [promptPrepEnabled, paused, hotkey, platform, triggerInfer]);

  return null;
}

// ---------- Composer Proposal Banner ----------

function FastForwardComposerBanner({ draftKey }: ComposerSlotProps) {
  const t = useT();
  const inferring = useFastForward((s) => s.inferring);
  const inferStage = useFastForward((s) => s.inferStage);
  const inferScreenCount = useFastForward((s) => s.inferScreenCount);
  const proposal = useFastForward((s) => s.activeDraftKey === draftKey ? s.proposal : null);
  const appliedModel = useFastForward((s) => s.activeDraftKey === draftKey ? s.suggestedModel : null);
  const useAlternative = useFastForward((s) => s.useAlternative);
  const droppedFields = useFastForward((s) => s.droppedFields);
  const draft = useApp((s) => s.drafts[draftKey] ?? "");
  const [forgetting, setForgetting] = useState(false);
  const active = useFastForward(s => s.activeDraftKey === draftKey);
  const review = useApp(s => s.voiceFor ? undefined : s.featureReview);

  useEffect(() => {
    useFastForward.getState().incComposerMounted();
    return () => {
      useFastForward.getState().decComposerMounted();
    };
  }, [draftKey]);

  // Once the user sends their message and clears the draft, hide the banner cleanly.
  useEffect(() => {
    if (proposal && !inferring && draft.trim() === "") {
      // Only auto-dismiss if the proposal was created at least 800ms ago (avoids race on initial fill).
      if (Date.now() - proposal.createdAt > 800) {
        useFastForward.getState().dismissProposal();
      }
    }
  }, [draft, proposal, inferring]);

  if (active && review) return <FastForwardReview key={review.card.id} review={review} />;

  if (inferring) {
    const title = inferStage === "capturing" ? t("fastforward.capturingTitle") : t("fastforward.analyzingTitle");
    const detail =
      inferScreenCount > 0
        ? t("fastforward.analyzingScreensDesc", { count: inferScreenCount })
        : t("fastforward.analyzingDesc");
    return (
      <div
        role="status"
        aria-live="polite"
        className="mb-2.5 animate-rise rounded-2xl border border-accent/35 bg-surface px-4 py-3.5 shadow-soft"
      >
        <div className="flex items-start gap-3">
          <div className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
            <Spinner className="size-4 text-accent" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent">
                <FastForward className="size-3.5" aria-hidden />
                Fast-Forward
              </span>
              <span className="text-xs text-ink-3">{t("fastforward.analyzingRamTag")}</span>
            </div>
            <p className="mt-0.5 text-sm font-semibold text-ink">{title}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-ink-3">{detail}</p>
            <div className="mt-2.5 space-y-1.5" aria-hidden>
              <div className="h-2 w-3/4 animate-pulse rounded-full bg-sunken" />
              <div className="h-2 w-1/2 animate-pulse rounded-full bg-sunken" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!proposal) return null;

  const handleForget = async () => {
    setForgetting(true);
    const res = await attempt(() => ffApi.forget(3600));
    setForgetting(false);
    if (res) {
      const current = useFastForward.getState();
      if (proposalOwnsDraft(draftKey, proposal, current.useAlternative, current.droppedFields)) useApp.getState().setDraft(draftKey, "");
      current.dismissProposal();
      useApp.getState().toast(t("fastforward.forgotToast"), "ok");
    }
  };

  return (
    <div className="mb-2.5 rounded-2xl border border-line-strong bg-surface px-3.5 py-3 shadow-soft">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent">
              <FastForward className="size-3.5" aria-hidden />
              {t("fastforward.bannerBadge")}
            </span>
            <StatusPill tone={proposal.uncertain ? "warn" : "neutral"} dot={false}>
              {proposal.keyframeCount && proposal.keyframeCount > 0
                ? t("fastforward.bannerScreensWithKeyframes", { screens: proposal.screenCount, keyframes: proposal.keyframeCount })
                : t("fastforward.bannerScreens", { count: proposal.screenCount })}
            </StatusPill>
            {proposal.uncertain && (
              <StatusPill tone="warn">{t("fastforward.bannerUncertain")}</StatusPill>
            )}
            {appliedModel && (
              <StatusPill tone="neutral" dot={false}>
                <Monitor className="size-3 shrink-0" aria-hidden />
                {t("fastforward.bannerModelBadge", {
                  model: appliedModel.thinkingEffort
                    ? `${appliedModel.modelName} · ${t(EFFORT_LABEL_KEY[appliedModel.thinkingEffort])}`
                    : appliedModel.modelName,
                })}
              </StatusPill>
            )}
          </div>
          <p className="mt-1 text-sm font-semibold text-ink">
            {useAlternative && proposal.alternative ? proposal.alternative : proposal.title}
          </p>
          {(proposal.source || proposal.destination) && (
            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-ink-3">
              {proposal.source && <span>{proposal.source}</span>}
              {proposal.source && proposal.destination && <ArrowRight className="size-3 shrink-0" aria-hidden />}
              {proposal.destination && <span>{proposal.destination}</span>}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => void handleForget()} loading={forgetting}>
            <Trash2 className="size-3.5" aria-hidden />
            {t("fastforward.forgetShort")}
          </Button>
          <IconButton
            size="sm"
            label={t("fastforward.dismissBanner")}
            onClick={() => useFastForward.getState().dismissProposal()}
          >
            <X className="size-3.5" />
          </IconButton>
        </div>
      </div>

      {proposal.unseenNames.length > 0 && (
        <p className="mt-2 flex items-start gap-1.5 rounded-xl bg-warn-soft px-2.5 py-1.5 text-xs text-ink">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden />
          <span>{t("fastforward.unseenWarning", { names: proposal.unseenNames.join(", ") })}</span>
        </p>
      )}

      {proposal.data.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-label={t("fastforward.verifiedChipsAria")}>
          {proposal.data.map((field) => {
            const removed = droppedFields.includes(field.name);
            return (
              <button
                key={field.name}
                type="button"
                onClick={() => useFastForward.getState().toggleField(field.name, draftKey)}
                title={removed ? t("fastforward.restoreChip") : t("fastforward.removeChip")}
                className={cn(
                  "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                  removed
                    ? "border-line bg-sunken/60 text-ink-3 line-through opacity-70 hover:opacity-100"
                    : "border-line-strong bg-sunken text-ink-2 hover:border-ink-3 hover:text-ink",
                )}
              >
                <span className="font-medium text-ink">{field.name}:</span>
                <span className="max-w-44 truncate">{field.value}</span>
                <X className={cn("size-3 shrink-0", removed && "rotate-45")} aria-hidden />
              </button>
            );
          })}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2 text-xs text-ink-3">
        <span>{t("fastforward.bannerEditHint")}</span>
        {proposal.alternative && (
          <button
            type="button"
            onClick={() => useFastForward.getState().toggleAlternative(draftKey)}
            className="font-medium text-accent hover:underline"
          >
            {useAlternative ? t("fastforward.usePrimary") : t("fastforward.tryAlternative")}
          </button>
        )}
      </div>
    </div>
  );
}

function FastForwardReview({ review }: { review: NonNullable<ReturnType<typeof useApp.getState>["featureReview"]> }) {
  const t = useT();
  const [answering, setAnswering] = useState(false);
  const [excluded, setExcluded] = useState<string[]>([]);
  const { card } = review;
  const answer = async (decision: "approve" | "deny") => {
    if (answering) return;
    setAnswering(true);
    try {
      await attempt(() => review.decide(decision, decision === "approve" && excluded.length ? excluded : undefined, "click"));
    } finally { setAnswering(false); }
  };
  const accountLabel = approvalAccountLabel(card, t);
  return (
    <section aria-label={card.title} data-screen-review={card.id} className="mb-2 flex max-h-[50dvh] flex-col rounded-2xl border border-line bg-surface text-sm [overflow-wrap:anywhere]">
      <div className="min-h-0 space-y-2 overflow-y-auto p-3">
        <h2 role="status" className="font-semibold">{card.title}</h2>
        {accountLabel && <p className="text-xs font-medium text-ink-2">{accountLabel}</p>}
        {isLocalComputerApproval(card) && <p className="text-xs text-ink-3">{t("parts.approval.onComputer")}</p>}
        <ApprovalCardBody part={card} alwaysExpandDetails compact excludedPreviewIds={excluded}
          onTogglePreview={id => setExcluded(cur => cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id])} />
      </div>
      <footer className="flex shrink-0 flex-wrap gap-2 border-t border-line p-2">
        <Button variant="primary" disabled={answering} onClick={e => acceptDecisionClick(e.currentTarget, card.id) && void answer("approve")}>{t("common.yes")}</Button>
        <Button disabled={answering} onClick={e => acceptDecisionClick(e.currentTarget, card.id) && void answer("deny")}>{t("common.no")}</Button>
      </footer>
    </section>
  );
}

// ---------- Global Overlay (syncs on window focus + shows analyzing status on non-chat pages) ----------

function FastForwardGlobalOverlay() {
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  const inferring = useFastForward((s) => s.inferring);
  const inferStage = useFastForward((s) => s.inferStage);
  const inferScreenCount = useFastForward((s) => s.inferScreenCount);
  const openNewChatSeq = useFastForward((s) => s.openNewChatSeq);
  const observing = useFastForward((s) => s.observing);
  const observingNativeOverlay = useFastForward((s) => s.observingNativeOverlay);
  const bufferedScreens = useFastForward((s) => s.bufferedScreens);
  const platform = useFastForward((s) => s.platform);
  const reviewPending = useFastForward((s) => s.reviewPending);
  const computerUseActive = useFastForward((s) => s.computerUseActive);
  const computerUseLabel = useFastForward((s) => s.computerUseLabel);
  const nativeOverlayActive = useFastForward((s) => s.nativeOverlayActive);
  const composerMounted = useFastForward((s) => s.composerMounted);

  useFocusReload(
    (_, isInitial) => {
      if (isInitial) ensureStatusLoaded();
      else syncStatus(true);
    },
    [],
    { onVisibility: true },
  );

  // Cross-platform Escape fallback when Computer Use is operating or non-macOS observation is active.
  useEffect(() => {
    const watchCu = computerUseActive && !nativeOverlayActive;
    const watchObs = observing && platform !== "darwin";
    if (!watchCu && !watchObs) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (watchObs) void ffApi.stopObservation().catch(() => undefined);
      if (watchCu) void ffApi.abort().catch(() => undefined);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [computerUseActive, nativeOverlayActive, observing, platform]);

  const review = useApp(s => s.featureReview);
  const voiceFor = useApp(s => s.voiceFor);
  const lastOpenNewChatSeqRef = useRef(0);
  useEffect(() => {
    if (lastOpenNewChatSeqRef.current !== openNewChatSeq) {
      lastOpenNewChatSeqRef.current = openNewChatSeq;
      if (!useApp.getState().voiceFor && (location.pathname !== "/" || location.search !== "")) {
        navigate("/");
      }
    }
  }, [openNewChatSeq, location.pathname, location.search, navigate]);
  const showWebCue = computerUseActive && !nativeOverlayActive;
  const showObservingPill = observing && platform !== "darwin" && !observingNativeOverlay && !inferring && !review && !voiceFor;
  const showFastForwardCard = composerMounted === 0 && inferring;
  const showReviewReadyCard = composerMounted === 0 && reviewPending && !inferring && !review && !voiceFor;

  if (!showWebCue && !showObservingPill && !showFastForwardCard && !showReviewReadyCard) return null;

  const stopDesktopObservation = () => {
    void attempt(() => ffApi.stopObservation()).then((res) => {
      if (res) useFastForward.getState().setObserving(false, 0);
    });
  };

  const observingPill = showObservingPill ? (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "fixed left-1/2 z-[68] flex w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 animate-rise flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-accent/35 bg-surface px-3.5 py-2.5 shadow-float",
        showWebCue ? "top-12" : "top-3.5",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <span className="relative flex size-2.5 shrink-0 items-center justify-center" aria-hidden>
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-accent/75" />
          <span className="relative inline-flex size-2 rounded-full bg-accent" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="text-xs font-semibold text-ink">{t("fastforward.observingBannerTitle")}</p>
            {bufferedScreens > 0 && (
              <StatusPill tone="ok">{t("fastforward.ramBufferCount", { count: bufferedScreens })}</StatusPill>
            )}
          </div>
          <p className="text-[0.6875rem] leading-snug text-ink-3">{t("fastforward.observingBannerHint")}</p>
        </div>
      </div>
      <Button size="sm" variant="secondary" onClick={stopDesktopObservation}>
        {t("fastforward.stopShort")}
      </Button>
    </div>
  ) : null;

  const webCuePill = showWebCue ? (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed top-2.5 left-1/2 z-[70] flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-white/15 bg-neutral-950/90 px-3 py-1 text-xs text-white shadow-float backdrop-blur-md"
    >
      <span className="relative flex size-2.5 shrink-0 items-center justify-center" aria-hidden>
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-[#4299FF]/75" />
        <span className="relative inline-flex size-2 rounded-full bg-[#4299FF]" />
      </span>
      <span className="max-w-52 truncate font-medium">
        {computerUseLabel || t("fastforward.operatingCue")}
      </span>
      <span className="h-3 w-px bg-white/20" aria-hidden />
      <span className="flex items-center gap-1.5 text-[0.6875rem] text-white/75">
        <kbd className="rounded border border-white/25 bg-white/15 px-1.5 py-0.5 font-sans text-[0.625rem] font-semibold leading-none text-white">
          Esc
        </kbd>
        <span>{t("fastforward.escToStop")}</span>
      </span>
    </div>
  ) : null;

  if (showReviewReadyCard) {
    return (
      <>
        {webCuePill}
        {observingPill}
        <div
          role="status"
          aria-live="polite"
          className="fixed top-4 left-1/2 z-[65] flex w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 animate-rise flex-wrap items-center justify-between gap-3 rounded-2xl border border-accent/35 bg-surface px-4 py-3 shadow-float"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
              <FastForward className="size-4 text-accent" aria-hidden />
            </div>
            <p className="min-w-0 text-sm font-semibold text-ink">{t("fastforward.reviewReadyTitle")}</p>
          </div>
          <Button size="sm" variant="primary" onClick={() => navigate("/")}>
            {t("fastforward.openChatToReview")}
          </Button>
        </div>
      </>
    );
  }

  if (!showFastForwardCard) {
    return (
      <>
        {webCuePill}
        {observingPill}
      </>
    );
  }

  const title = inferStage === "capturing" ? t("fastforward.capturingTitle") : t("fastforward.analyzingTitle");
  const detail =
    inferScreenCount > 0
      ? t("fastforward.analyzingScreensDesc", { count: inferScreenCount })
      : t("fastforward.analyzingDesc");
  return (
    <>
      {webCuePill}
      <div
        role="status"
        aria-live="polite"
        className="fixed top-4 left-1/2 z-[65] w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 animate-rise rounded-2xl border border-accent/35 bg-surface px-4 py-3 shadow-float"
      >
        <div className="flex items-center gap-3">
          <div className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
            <Spinner className="size-4 text-accent" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-ink">{title}</p>
            <p className="truncate text-xs text-ink-3">{detail}</p>
          </div>
        </div>
      </div>
    </>
  );
}

registerComposerAction("fastforward", FastForwardReviewReceiver);
registerComposerBanner("fastforward", FastForwardComposerBanner);
registerGlobalOverlay("fastforward", FastForwardGlobalOverlay);
const FastForwardSettingsPanel = lazyImport(() => import("./SettingsPanel"), m => m.FastForwardSettingsPanel);
registerPluginSettings("fastforward", () => (
  <Suspense fallback={<Spinner />}>
    <FastForwardSettingsPanel />
  </Suspense>
));
registerPluginOnInstall("fastforward", () => {
  useFastForward.getState().markPendingAutoEnable();
});
