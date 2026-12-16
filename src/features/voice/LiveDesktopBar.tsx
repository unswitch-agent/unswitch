// Presentational UI for experimental Live Desktop streaming (gemini-live-1) in Voice Mode.
// Includes: persistent LIVE indicator bar, dedicated selected-app consent dialog, and local-only approval card.
// Zero useEffect calls — pure controlled components for desktop and narrow mobile widths.

import { Button, cn, Spinner, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import type { LiveDesktopPendingApproval, LiveDesktopStateSnapshot } from "@shared/types";
import { Pause, Play, Radio, ShieldAlert, ShieldCheck, Square } from "lucide-react";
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
      className="mx-3 mb-2 max-h-[38dvh] shrink-0 overflow-y-auto rounded-2xl border border-warn-line bg-warn-soft/50 px-3 py-2.5 [overflow-wrap:anywhere] sm:mx-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold uppercase tracking-wide",
              isPaused ? "bg-sunken text-ink-2" : "bg-bad text-white",
            )}
          >
            <Radio className="size-3" aria-hidden />
            {isPaused ? t("voice.liveDesktop.pausedBadge") : t("voice.liveDesktop.liveBadge")}
          </span>
          <span className="truncate text-xs font-medium text-ink">
            {t("voice.liveDesktop.providerModel")}
          </span>
          {appsText && (
            <span className="truncate text-xs text-ink-2">· {appsText}</span>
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

export function LiveDesktopApprovalCard({
  approval,
  busy,
  error,
  onApprove,
  onDeny,
}: {
  approval: LiveDesktopPendingApproval;
  busy: boolean;
  error: string | null;
  onApprove: () => void;
  onDeny: () => void;
}) {
  const t = useT();
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto overscroll-contain px-4 py-3 sm:px-6">
      <div className="my-auto w-full max-w-md shrink-0 rounded-2xl border border-line-strong bg-surface p-4 shadow-soft [overflow-wrap:anywhere]">
        <div className="flex items-start gap-2.5">
          <ShieldAlert className="mt-0.5 size-5 shrink-0 text-warn" aria-hidden />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold whitespace-pre-wrap text-ink">{approval.title}</h3>
            <p className="mt-0.5 text-xs text-ink-3">{t("voice.liveDesktop.localApprovalNote")}</p>
          </div>
        </div>

        <dl className="mt-3 space-y-1.5 rounded-xl bg-sunken/70 p-3 text-xs">
          {approval.fields.map((field, idx) => (
            <div key={idx} className="flex flex-wrap gap-x-2 whitespace-pre-wrap">
              <dt className="font-medium text-ink-3">{field.label}:</dt>
              <dd className="min-w-0 flex-[1_1_9rem] text-ink" dir="auto">{field.value}</dd>
            </div>
          ))}
        </dl>

        {[approval.body, approval.details].map((text, index) => text && (
          <pre key={index} dir="auto" className="mt-2.5 rounded-xl border border-line bg-sunken/40 p-2.5 font-mono text-xs whitespace-pre-wrap text-ink">
            {text}
          </pre>
        ))}

        {error && (
          <p role="alert" className="mt-2.5 text-xs text-bad">
            {error}
          </p>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onDeny}>
            {t("voice.liveDesktop.deny")}
          </Button>
          <Button variant="primary" loading={busy} onClick={onApprove}>
            {t("voice.liveDesktop.allow")}
          </Button>
        </div>
      </div>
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
  onConfirm: (selectedApps: string[], allowDelegation: boolean, shareResults: boolean) => void;
}) {
  const t = useT();
  const [selected, setSelected] = useState<string[]>([]);
  const [customApp, setCustomApp] = useState("");
  const [allowDelegation, setAllowDelegation] = useState(false);
  const [shareResults, setShareResults] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const toggleApp = (appName: string) => {
    setConfirmed(false);
    setSelected((prev) => (prev.includes(appName) ? prev.filter((a) => a !== appName) : [...prev, appName]));
  };

  const effectiveApps = selected.length > 0 ? selected : customApp.trim() ? [customApp.trim()] : [];
  const canStart = confirmed && effectiveApps.length > 0 && !loadingApps && !busy;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("voice.liveDesktop.consentTitle")}
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-3 backdrop-blur-xs"
    >
      <div className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-lg sm:max-h-[90dvh] flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-overlay">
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
          </div>
          <div className="space-y-1 rounded-xl border border-warn-line bg-warn-soft/60 px-3 py-2 text-ink">
            <p>{t("voice.liveDesktop.consentLimits")}</p>
            <p>{t("voice.liveDesktop.consentRisk")}</p>
          </div>
          {permissionWarning && (
            <p role="alert" className="rounded-xl border border-warn-line bg-warn-soft/60 px-3 py-2 text-ink">
              {permissionWarning}
            </p>
          )}

          <div>
            <p className="mb-1.5 font-medium text-ink">{t("voice.liveDesktop.selectAppsLabel")}</p>
            {loadingApps ? (
              <div className="flex items-center gap-2 py-2 text-ink-3">
                <Spinner className="size-3.5" />
                <span>{t("voice.liveDesktop.loadingApps")}</span>
              </div>
            ) : apps.length > 0 ? (
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-line p-2">
                {apps.map((item) => {
                  const checked = selected.includes(item.app);
                  return (
                    <label
                      key={item.app}
                      className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-hover"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleApp(item.app)}
                        className="size-4 rounded border-line-strong accent-accent"
                      />
                      <span className="min-w-0 flex-1 font-medium text-ink [overflow-wrap:anywhere]">{item.app}</span>
                      {item.sampleTitle && (
                        <span className="max-w-36 truncate text-ink-3">{item.sampleTitle}</span>
                      )}
                    </label>
                  );
                })}
              </div>
            ) : (
              <TextInput
                value={customApp}
                onChange={(e) => { setConfirmed(false); setCustomApp(e.target.value); }}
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
            onClick={() => onConfirm(effectiveApps, allowDelegation, allowDelegation && shareResults)}
          >
            {t("voice.liveDesktop.startButton")}
          </Button>
        </footer>
      </div>
    </div>
  );
}
