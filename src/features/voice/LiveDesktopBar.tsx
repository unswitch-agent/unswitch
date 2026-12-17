// Presentational UI for experimental Live Desktop streaming (gemini-live-1) in Voice Mode.
// Includes: persistent LIVE indicator bar and dedicated selected-app consent dialog.
// Zero useEffect calls — pure controlled components for desktop and narrow mobile widths.

import { Button, cn, Spinner, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import type { LiveDesktopStateSnapshot } from "@shared/types";
import { Pause, Play, Radio, ShieldCheck, Square } from "lucide-react";
import { useState } from "react";
import type { LiveDesktopAppOption } from "./liveDesktopApi";
import { LiveActivityLine } from "./LiveDesktopHistory";

export function LiveDesktopIndicatorBar({
  session,
  audioStalled,
  busy,
  error,
  userTranscript,
  assistantTranscript,
  onPause,
  onResume,
  onStop,
}: {
  session: LiveDesktopStateSnapshot;
  audioStalled: boolean;
  busy: boolean;
  error?: string | null;
  userTranscript: string;
  assistantTranscript: string;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}) {
  const t = useT();
  const isPaused = session.paused || session.approvalPaused || session.phase === "paused";
  const appsText = session.selectedApps.join(", ");
  const stalled = session.stalled;

  return (
    <div
      role="status"
      aria-live="polite"
      className="mx-3 mb-2 max-h-[38dvh] shrink-0 overflow-y-auto rounded-2xl border border-warn-line bg-warn-soft/50 px-3 py-2 [overflow-wrap:anywhere] sm:mx-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 grow basis-64 items-center gap-2">
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold whitespace-nowrap uppercase tracking-wide",
              isPaused ? "bg-sunken text-ink-2" : "bg-bad text-white",
            )}
          >
            <Radio className="size-3" aria-hidden />
            {isPaused ? t("voice.liveDesktop.pausedBadge") : t("voice.liveDesktop.liveBadge")}
          </span>
          <span className="shrink-0 text-xs font-medium text-ink">
            {t("voice.liveDesktop.providerModel")}
          </span>
          {appsText && (
            <span className="truncate text-xs text-ink-2" title={appsText}>· {appsText}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!session.approvalPaused && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={isPaused ? onResume : onPause}
              icon={isPaused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
            >
              {isPaused ? t("voice.liveDesktop.resume") : t("voice.liveDesktop.pause")}
            </Button>
          )}
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            onClick={onStop}
            icon={<Square className="size-3 fill-current" />}
          >
            {t("common.stop")}
          </Button>
        </div>
      </div>

      {session.inactivityPaused && (
        <p className="mt-1.5 text-xs font-medium text-ink">{t("voice.liveDesktop.idlePaused")}</p>
      )}
      {error && <p role="alert" className="mt-1.5 text-xs text-bad">{error}</p>}
      {session.lastActivity && !session.approvalPaused && (
        <div className="mt-1.5 text-xs" role={session.lastActivity.issue ? "alert" : undefined}>
          <LiveActivityLine step={session.lastActivity} />
        </div>
      )}
      {audioStalled && (
        <p role="alert" className="mt-1.5 break-words text-xs font-medium text-ink-2">
          {t("voice.liveDesktop.audioStalled")}
        </p>
      )}
      {stalled && !session.approvalPaused && (
        <p role="alert" className="mt-1.5 break-words text-xs font-medium text-ink-2">
          {!isPaused ? t("voice.liveDesktop.awaitInstruction")
            : stalled === "tabs" ? t("voice.liveDesktop.repeatedTabs")
            : stalled === "errors" ? t("voice.liveDesktop.repeatedErrors")
            : stalled === "steps" ? t("voice.liveDesktop.stepLimit")
            : t("voice.liveDesktop.repeatedSteps")}
        </p>
      )}
      {session.approvalPaused && (
        <p className="mt-1.5 text-xs font-medium text-ink-2">
          {t("voice.liveDesktop.pausedForApproval")}
        </p>
      )}
      {!isPaused && !stalled && session.videoSharingApp && !session.videoPausedReason && (
        <p className="mt-1.5 text-xs font-medium text-ok">
          {t("voice.liveDesktop.videoSharing", { app: session.videoSharingApp })}
        </p>
      )}
      {!isPaused && !stalled && session.videoPausedReason && (
        <p className="mt-1.5 text-xs text-ink-2">
          {session.videoPausedReason === "screen_recording_permission"
            ? t("voice.liveDesktop.videoPausedPermission")
            : session.videoPausedReason === "accessibility_permission"
              ? t("voice.liveDesktop.videoPausedAccessibility")
              : session.videoPausedReason === "window_off_space"
                ? t("voice.liveDesktop.videoPausedOffSpace")
                : session.videoPausedReason === "window_not_found"
                  ? t("voice.liveDesktop.videoPausedNotFound")
                  : session.videoPausedReason === "unswitch_window"
                    ? t("voice.liveDesktop.videoPausedUnswitch")
                    : session.videoPausedReason === "redaction_unverified"
                      ? t("voice.liveDesktop.videoPausedRedaction")
                      : t("voice.liveDesktop.videoPaused", { reason: session.videoPausedReason.replaceAll("_", " ") })}
        </p>
      )}
      {!stalled && (userTranscript || assistantTranscript) && (
        <div className="mt-1.5 space-y-0.5 border-t border-line/60 pt-1.5 text-xs text-ink-2">
          {userTranscript && <p className="truncate">{t("voice.liveDesktop.youSaid", { text: userTranscript })}</p>}
          {assistantTranscript && <p className="line-clamp-2 text-ink">{assistantTranscript}</p>}
        </div>
      )}
    </div>
  );
}

export function LiveDesktopConsentModal({
  apps,
  loadingApps,
  busy,
  error,
  permissionWarning,
  onCancel,
  onConfirm,
}: {
  apps: LiveDesktopAppOption[];
  loadingApps: boolean;
  busy: boolean;
  error: string | null;
  permissionWarning?: string;
  onCancel: () => void;
  onConfirm: (selectedApps: string[], allowDelegation: boolean, shareResults: boolean, allowCommits?: boolean, windowIds?: string[]) => void;
}) {
  const t = useT();
  const [allowCommits, setAllowCommits] = useState(false);
  const [byWindow, setByWindow] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [customApp, setCustomApp] = useState("");
  const [allowDelegation, setAllowDelegation] = useState(false);
  const [shareResults, setShareResults] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const choices = apps.flatMap(({ app, windows }) => (windows ?? []).map(({ id, title }) => ({ app, id, title })));
  const selectMode = (windows: boolean) => {
    setByWindow(windows);
    setSelected([]);
    setCustomApp("");
    setAllowCommits(false);
    setConfirmed(false);
  };
  const toggleTarget = (key: string) => {
    setAllowCommits(false);
    setConfirmed(false);
    setSelected((prev) => (prev.includes(key) ? prev.filter((a) => a !== key) : [...prev, key]));
  };

  const effectiveApps = byWindow
    ? [...new Set(choices.filter(item => selected.includes(item.id)).map(item => item.app))]
    : selected.length > 0 ? selected : customApp.trim() ? [customApp.trim()] : [];
  const targets = byWindow ? choices : apps.map(item => ({ id: item.app, app: item.app, title: item.sampleTitle }));
  const canStart = confirmed && effectiveApps.length > 0 && effectiveApps.length <= 10 && selected.length <= 32 && !loadingApps && !busy;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("voice.liveDesktop.consentTitle")}
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-3 backdrop-blur-xs sm:rounded-[2rem]"
    >
      <div className="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-overlay sm:max-h-[min(90dvh,100%)]">
        <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-3">
          <ShieldCheck className="size-4 text-warn" aria-hidden />
          <h3 className="text-sm font-semibold text-ink">{t("voice.liveDesktop.consentTitle")}</h3>
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3 text-xs leading-relaxed text-ink-2">
          <div className="space-y-1">
            <p className="font-semibold text-ink">{t("voice.liveDesktop.providerModel")}</p>
            <p>{t("voice.liveDesktop.consentBody")}</p>
            <p>{t("voice.liveDesktop.consentControl")}</p>
            <p>{t("voice.liveDesktop.consentHistory")}</p>
            <p>{t("voice.liveDesktop.idleLimit")}</p>
          </div>
          <div className="space-y-1 rounded-xl border border-warn-line bg-warn-soft/60 px-3 py-2 text-ink">
            <p>{t("voice.liveDesktop.consentLimits")}</p>
            <p>{t(allowCommits ? "voice.liveDesktop.consentRisk" : "voice.liveDesktop.manualCommits")}</p>
          </div>
          {permissionWarning && (
            <p role="alert" className="rounded-xl border border-warn-line bg-warn-soft/60 px-3 py-2 text-ink">
              {permissionWarning}
            </p>
          )}

          <div>
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <p className="flex-1 font-medium text-ink">
                {t(byWindow ? "voice.liveDesktop.selectWindows" : "voice.liveDesktop.selectAppsLabel")}
              </p>
              {choices.length > 0 && (
                <button type="button" disabled={busy} onClick={() => selectMode(!byWindow)}
                  className="rounded px-1 py-1 text-xs font-medium text-accent underline underline-offset-2">
                  {t(byWindow ? "voice.liveDesktop.wholeApps" : "voice.liveDesktop.pickWindows")}
                </button>
              )}
            </div>
            {byWindow && <p className="mb-2">{t("voice.liveDesktop.windowNote")}</p>}
            {loadingApps ? (
              <div className="flex items-center gap-2 py-2 text-ink-3">
                <Spinner className="size-3.5" />
                <span>{t("voice.liveDesktop.loadingApps")}</span>
              </div>
            ) : apps.length > 0 ? (
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-line p-2">
                {targets.map((item) => {
                  const checked = selected.includes(item.id);
                  return (
                    <label
                      key={item.id}
                      className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-hover"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy || (!checked && (selected.length >= 32 || (effectiveApps.length >= 10 && !effectiveApps.includes(item.app))))}
                        onChange={() => toggleTarget(item.id)}
                        className="mt-0.5 size-4 shrink-0 rounded border-line-strong accent-accent"
                      />
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <bdi className="font-medium text-ink">{item.app}</bdi>
                        {byWindow && <span className="ml-1.5 text-ink-3">#{item.id.replace(/^w-/, "")}</span>}
                        {item.title && <bdi className="block text-ink-3">{item.title}</bdi>}
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <TextInput
                value={customApp}
                disabled={busy}
                onChange={(e) => { setConfirmed(false); setAllowCommits(false); setCustomApp(e.target.value); }}
                placeholder={t("voice.liveDesktop.customAppPlaceholder")}
                aria-label={t("voice.liveDesktop.selectAppsLabel")}
                className="h-9 text-xs"
              />
            )}
          </div>

          <fieldset className="space-y-2 rounded-xl border border-line px-3 py-2" disabled={busy}>
            <legend className="px-1 font-medium text-ink">{t("voice.liveDesktop.optional")}</legend>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={allowCommits}
                onChange={(e) => { setConfirmed(false); setAllowCommits(e.target.checked); }}
                className="mt-0.5 size-4 shrink-0 accent-accent"
              />
              <span>{t("voice.liveDesktop.allowCommits")}</span>
            </label>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={allowDelegation}
                onChange={(e) => {
                  setConfirmed(false);
                  setAllowDelegation(e.target.checked);
                  setShareResults(false);
                }}
                className="mt-0.5 size-4 shrink-0 accent-accent"
              />
              <span>{t("voice.liveDesktop.delegate")}</span>
            </label>
            {allowDelegation && (
              <div className="ml-6 space-y-2 border-l border-line pl-3">
                <p>{t("voice.liveDesktop.delegateData")}</p>
                <p>{t("voice.liveDesktop.delegateScope")}</p>
                <label className="flex cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    checked={shareResults}
                    onChange={(e) => { setConfirmed(false); setShareResults(e.target.checked); }}
                    className="mt-0.5 size-4 shrink-0 accent-accent"
                  />
                  <span>{t("voice.liveDesktop.shareResults")}</span>
                </label>
                <p>{t("voice.liveDesktop.resultScope")}</p>
              </div>
            )}
          </fieldset>

          <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-line-strong bg-sunken/40 p-2.5">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 rounded border-line-strong accent-accent"
            />
            <span className="text-xs text-ink">{t("voice.liveDesktop.consentAck")}</span>
          </label>

          {error && (
            <p role="alert" className="text-xs text-bad">
              {error}
            </p>
          )}
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
          <Button size="sm" variant="secondary" disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={!canStart}
            loading={busy}
            onClick={() => onConfirm(effectiveApps, allowDelegation, allowDelegation && shareResults, allowCommits, byWindow ? selected : undefined)}
          >
            {t("voice.liveDesktop.startButton")}
          </Button>
        </footer>
      </div>
    </div>
  );
}
