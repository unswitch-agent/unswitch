import { brandCopy } from "@shared/brand";
import { defaultAgentDesktopInstallCommand } from "@shared/host-platform";
import { Button, Card, Spinner, StatusPill, Switch } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { isOnHost } from "@/lib/onHost";
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, FolderOpen, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { MacPrivacyPermissionKind } from "../core/mac-permissions";
import type { FastForwardStatus } from "../settings";
import { HotkeyTestActionButton, HotkeyTestStatusBanner } from "./HotkeyTestBlock";
import type { GuidedStep, SaveFastForwardPatch } from "./types";

interface SetupChecklistCardProps {
  status: FastForwardStatus;
  hasDesktopFeature: boolean;
  setupComplete: boolean;
  hotkeyListenerReady: boolean;
  busy: boolean;
  confirmingHost?: boolean;
  autoEnabling: boolean;
  checking: boolean;
  expanded: boolean;
  requestingKind: string | null;
  revealingApp: boolean;
  testingHotkey: boolean;
  startingTest: boolean;
  hotkeyTestResult: { hotkey: string; mode: string; at: number } | null;
  onToggleExpanded: () => void;
  onRefresh: () => void;
  onSavePatch: SaveFastForwardPatch;
  onRequestPermission: (kind: MacPrivacyPermissionKind) => void;
  onRevealApp: () => void;
  onStartHotkeyTest: () => void;
  onCancelHotkeyTest: () => void;
}

export function SetupChecklistCard({
  status,
  hasDesktopFeature,
  setupComplete,
  hotkeyListenerReady,
  busy,
  confirmingHost = false,
  autoEnabling,
  checking,
  expanded,
  requestingKind,
  revealingApp,
  testingHotkey,
  startingTest,
  hotkeyTestResult,
  onToggleExpanded,
  onRefresh,
  onSavePatch,
  onRequestPermission,
  onRevealApp,
  onStartHotkeyTest,
  onCancelHotkeyTest,
}: SetupChecklistCardProps) {
  const t = useT();
  const [copiedCmd, setCopiedCmd] = useState(false);
  // Each step’s button opens a window or waits for a key on the computer itself.
  const onHost = isOnHost();

  const s = status.settings;
  const isMac = status.platform === "darwin";
  const isWin = status.platform === "win32";
  const isLinux = status.platform === "linux";
  const adStatus =
    status.agentDesktop.status ??
    (status.agentDesktop.available ? "ready" : status.agentDesktop.path ? "needs-accessibility" : "not-installed");
  const cliInstalled = status.agentDesktop.installed ?? Boolean(status.agentDesktop.path);
  const responsibleApp = status.native.responsibleAppName || brandCopy().name;
  const isMacOs27Plus = (status.native.macOSMajorVersion ?? 0) >= 27;
  const adHocReadd = Boolean(status.native.adHocSigned);

  const enabledFeatures = [
    s.computerUseEnabled ? t("fastforward.cuTitle") : null,
    s.promptPrepEnabled ? t("fastforward.prepTitle") : null,
    s.ghostTextEnabled ? t("fastforward.ghostTitle") : null,
  ].filter((x): x is string => Boolean(x));

  const installCmd = status.agentDesktop.installCommand || defaultAgentDesktopInstallCommand(status.platform);
  const setupTitle = isMac
    ? t("fastforward.setupMacTitle")
    : isWin
      ? t("fastforward.setupWinTitle")
      : isLinux
        ? t("fastforward.setupLinuxTitle")
        : t("fastforward.setupOtherTitle");

  const handleCopyCommand = async (cmd: string) => {
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const revealButton = (
    <Button
      size="sm"
      variant="ghost"
      loading={revealingApp}
      icon={<FolderOpen className="size-3.5" />}
      onClick={onRevealApp}
    >
      {t("fastforward.showAppInFinder")}
    </Button>
  );

  const setupSteps: GuidedStep[] = [
    {
      id: "features",
      title: t("fastforward.setupStep1Title"),
      done: hasDesktopFeature,
      pill: hasDesktopFeature
        ? { tone: "ok", label: t("fastforward.ready") }
        : autoEnabling || confirmingHost
          ? { tone: "accent", label: t("fastforward.confirming") }
          : { tone: "warn", label: t("fastforward.needed") },
      body: hasDesktopFeature ? (
        <p className="text-xs text-ink-2">{t("fastforward.setupStep1Summary", { list: enabledFeatures.join(" · ") })}</p>
      ) : (
        <div className="space-y-2">
          {autoEnabling || confirmingHost ? (
            <p
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 rounded-lg bg-accent-soft px-2.5 py-1.5 text-xs font-medium text-accent"
            >
              <Spinner className="size-3.5 shrink-0 text-accent" />
              <span>
                {autoEnabling
                  ? t("fastforward.autoEnablingDesc")
                  : isWin
                    ? t("fastforward.confirmingHostWin")
                    : t("fastforward.confirmingHost")}
              </span>
            </p>
          ) : (
            <p className="text-xs text-ink-3">{isMac ? t("fastforward.setupStep1Desc") : t("fastforward.setupStep1DescDesktop")}</p>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-lg bg-sunken px-2.5 py-2">
              <span className="min-w-0 truncate text-xs font-medium text-ink">{t("fastforward.cuTitle")}</span>
              <Switch
                checked={s.computerUseEnabled}
                onChange={(v) => void onSavePatch({ computerUseEnabled: v })}
                label={`${t("fastforward.cuTitle")} (${t("fastforward.setupStep1Title")})`}
                disabled={busy}
              />
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-sunken px-2.5 py-2">
              <span className="min-w-0 truncate text-xs font-medium text-ink">{t("fastforward.prepTitle")}</span>
              <Switch
                checked={s.promptPrepEnabled}
                onChange={(v) => void onSavePatch({ promptPrepEnabled: v })}
                label={`${t("fastforward.prepTitle")} (${t("fastforward.setupStep1Title")})`}
                disabled={busy}
              />
            </div>
          </div>
        </div>
      ),
    },
  ];

  if (s.computerUseEnabled || !hasDesktopFeature) {
    const cliDone = cliInstalled && adStatus !== "error" && (!hasDesktopFeature || adStatus === "ready" || adStatus === "needs-accessibility");
    const cliPill: GuidedStep["pill"] =
      adStatus === "ready"
        ? { tone: "ok", label: status.agentDesktop.version ? `v${status.agentDesktop.version}` : t("fastforward.ready") }
        : adStatus === "needs-accessibility"
          ? {
              tone: "accent",
              label: status.agentDesktop.version
                ? t("fastforward.cliInstalledWithVer", { version: status.agentDesktop.version })
                : t("fastforward.cliInstalled"),
            }
          : adStatus === "needs-feature"
            ? { tone: "neutral", label: t("fastforward.cliInstalled") }
            : adStatus === "error"
              ? { tone: "warn", label: t("fastforward.cliError") }
              : { tone: "warn", label: t("fastforward.cliNotInstalled") };

    setupSteps.push({
      id: "agent-desktop",
      title: t("fastforward.setupStep2Title"),
      done: cliDone,
      pill: cliPill,
      body:
        adStatus === "not-installed" ? (
          <div className="space-y-1.5">
            <p className="text-xs text-ink-3">
              {isMac ? t("fastforward.cliInstallHint") : isWin ? t("fastforward.cliInstallHintWin") : t("fastforward.cliInstallHintLinux")}
            </p>
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-sunken px-2.5 py-1.5">
              <code className="min-w-0 flex-1 font-mono text-xs text-ink [overflow-wrap:anywhere]">{installCmd}</code>
              <Button
                size="sm"
                variant="secondary"
                icon={copiedCmd ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                onClick={() => void handleCopyCommand(installCmd)}
              >
                {copiedCmd ? t("fastforward.copiedCommand") : t("fastforward.copyCommand")}
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-xs text-ink-3">
            {adStatus === "needs-accessibility"
              ? isMac
                ? t("fastforward.cliNeedsAccessibility")
                : t("fastforward.cliNeedsAccessOther")
              : adStatus === "needs-feature"
                ? t("fastforward.cliNeedsFeature")
                : adStatus === "ready"
                  ? t("fastforward.setupStep2Desc")
                  : status.agentDesktop.detail}
          </p>
        ),
    });
  }

  if (isWin && status.hostBridge?.required !== false) {
    const bridgeReady = hasDesktopFeature && !s.paused && status.hostBridge?.connected !== false;
    setupSteps.push({
      id: "win-bridge",
      title: t("fastforward.setupStepWinBridgeTitle"),
      done: bridgeReady,
      pill: !hasDesktopFeature
        ? { tone: "neutral", label: t("fastforward.waitingStep1") }
        : bridgeReady
          ? { tone: "ok", label: t("fastforward.winBridgeConnected") }
          : { tone: "warn", label: t("fastforward.winBridgeMissing") },
      body: (
        <p className="text-xs text-ink-3">
          {status.hostBridge?.connected === false ? t("fastforward.winBridgeMissingDesc") : t("fastforward.winBridgeConnectedDesc")}
        </p>
      ),
    });
  }

  if (isLinux) {
    const linuxReady = hasDesktopFeature && !s.paused && (status.linuxSession ? status.linuxSession.available : true);
    const backendLabel = status.linuxSession?.backend && status.linuxSession.backend !== "none" ? status.linuxSession.backend : "display";
    const linuxDesc =
      status.linuxSession && !status.linuxSession.available
        ? t("fastforward.linuxSessionMissingDesc")
        : status.linuxSession && !status.linuxSession.atSpiAvailable
          ? t("fastforward.linuxSessionWarnAtSpiDesc", { backend: backendLabel })
          : t("fastforward.linuxSessionReadyDesc", { backend: backendLabel });
    setupSteps.push({
      id: "linux-session",
      title: t("fastforward.setupStepLinuxSessionTitle"),
      done: linuxReady,
      pill: !hasDesktopFeature
        ? { tone: "neutral", label: t("fastforward.waitingStep1") }
        : linuxReady
          ? { tone: "ok", label: t("fastforward.ready") }
          : { tone: "warn", label: t("fastforward.needed") },
      body: <p className="text-xs text-ink-3">{linuxDesc}</p>,
    });
  }

  if (isMac) {
    const accGranted = hasDesktopFeature && !s.paused && status.native.accessibility;
    setupSteps.push({
      id: "accessibility",
      title: t("fastforward.permAccessibility"),
      done: accGranted,
      pill: !hasDesktopFeature
        ? { tone: "neutral", label: t("fastforward.waitingStep1") }
        : accGranted
          ? { tone: "ok", label: t("fastforward.granted") }
          : { tone: "warn", label: t("fastforward.needed") },
      body: (
        <div className="space-y-1">
          <p className="text-xs text-ink-3">
            {isMacOs27Plus ? t("fastforward.permAccessibilityDesc27") : t("fastforward.permAccessibilityDesc")}
          </p>
          {hasDesktopFeature && !s.paused && !accGranted && adHocReadd && (
            <p className="text-xs text-accent">{t("fastforward.adHocReaddTip", { app: responsibleApp })}</p>
          )}
        </div>
      ),
      action:
        hasDesktopFeature && !s.paused && !accGranted ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              loading={requestingKind === "accessibility"}
              icon={<ExternalLink className="size-3.5" />}
              onClick={() => onRequestPermission("accessibility")}
            >
              {t("fastforward.openAccessibility")}
            </Button>
            {adHocReadd && revealButton}
          </div>
        ) : undefined,
    });

    const inputGranted = hasDesktopFeature && !s.paused && status.native.inputMonitoring;
    setupSteps.push({
      id: "input-monitoring",
      title: t("fastforward.permInputMonitoring"),
      done: inputGranted,
      pill: !hasDesktopFeature
        ? { tone: "neutral", label: t("fastforward.waitingStep1") }
        : inputGranted
          ? { tone: "ok", label: t("fastforward.granted") }
          : { tone: "warn", label: t("fastforward.needed") },
      body: (
        <div className="space-y-1">
          <p className="text-xs text-ink-3">{t("fastforward.permInputMonitoringDesc")}</p>
          {hasDesktopFeature && !s.paused && !inputGranted && adHocReadd && (
            <p className="text-xs text-accent">{t("fastforward.adHocReaddTip", { app: responsibleApp })}</p>
          )}
        </div>
      ),
      action:
        hasDesktopFeature && !s.paused && !inputGranted ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              loading={requestingKind === "input-monitoring"}
              icon={<ExternalLink className="size-3.5" />}
              onClick={() => onRequestPermission("input-monitoring")}
            >
              {t("fastforward.openInputMonitoring")}
            </Button>
            {adHocReadd && revealButton}
          </div>
        ) : undefined,
    });

    if (s.promptPrepEnabled || s.computerUseEnabled || !hasDesktopFeature) {
      const screenGranted = hasDesktopFeature && !s.paused && status.native.screenRecording;
      setupSteps.push({
        id: "screen-recording",
        title: t("fastforward.permScreenRecording"),
        done: screenGranted,
        pill: !hasDesktopFeature
          ? { tone: "neutral", label: t("fastforward.waitingStep1") }
          : screenGranted
            ? { tone: "ok", label: t("fastforward.granted") }
            : { tone: "warn", label: t("fastforward.needed") },
        body: (
          <div className="space-y-1">
            <p className="text-xs text-ink-3">{t("fastforward.permScreenRecordingDesc")}</p>
            {hasDesktopFeature && !s.paused && !screenGranted && (
              <p className="text-xs text-accent">{t("fastforward.permScreenRowAppHint", { app: responsibleApp })}</p>
            )}
          </div>
        ),
        action:
          hasDesktopFeature && !s.paused && !screenGranted ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                loading={requestingKind === "screen-recording"}
                icon={<ExternalLink className="size-3.5" />}
                onClick={() => onRequestPermission("screen-recording")}
              >
                {t("fastforward.openScreenRecording")}
              </Button>
              {adHocReadd && revealButton}
            </div>
          ) : undefined,
      });
    }

    if (hasDesktopFeature && !s.paused) {
      const tapMode = status.native.eventTapMode;
      const hotkeyPill: GuidedStep["pill"] = status.native.secureInput
        ? { tone: "warn", label: t("fastforward.hotkeyStatusSecureInput") }
        : !status.native.running
          ? { tone: "warn", label: t("fastforward.hotkeyStatusStopped") }
          : !hotkeyListenerReady
            ? { tone: "warn", label: t("fastforward.hotkeyStatusBlocked") }
            : tapMode === "listen-only"
              ? { tone: "accent", label: t("fastforward.hotkeyStatusListenOnly") }
              : { tone: "ok", label: t("fastforward.hotkeyStatusActive") };

      const hotkeyDesc = status.native.secureInput
        ? t("fastforward.hotkeyDescSecureInput")
        : s.hotkey === "off"
          ? t("fastforward.hotkeyDescOff")
          : !status.native.running
            ? status.native.buildError || t("fastforward.hotkeyDescBlocked")
            : !hotkeyListenerReady
              ? t("fastforward.hotkeyDescBlocked")
              : tapMode === "listen-only"
                ? t("fastforward.hotkeyDescListenOnly")
                : t("fastforward.hotkeyDescActive");

      setupSteps.push({
        id: "hotkey",
        title: t("fastforward.setupStepHotkeyTitle"),
        done: hotkeyListenerReady,
        pill: hotkeyPill,
        body: (
          <div className="space-y-1.5">
            <p className="text-xs text-ink-3">{hotkeyDesc}</p>
            <HotkeyTestStatusBanner
              hotkey={s.hotkey}
              testingHotkey={testingHotkey}
              hotkeyTestResult={hotkeyTestResult}
            />
          </div>
        ),
        action: (
          <HotkeyTestActionButton
            hotkey={s.hotkey === "off" ? "right-option" : s.hotkey}
            testingHotkey={testingHotkey}
            startingTest={startingTest}
            disabled={!hotkeyListenerReady || s.hotkey === "off" || status.native.secureInput}
            onStart={onStartHotkeyTest}
            onCancel={onCancelHotkeyTest}
          />
        ),
      });
    }
  }

  const doneSteps = setupSteps.filter((step) => step.done).length;
  const firstPendingIndex = setupSteps.findIndex((step) => !step.done);
  const showChecklistSteps = !setupComplete || expanded;

  return (
    <Card className="p-4" role="region" aria-label={setupTitle}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-ink">{setupTitle}</h3>
          <StatusPill tone={setupComplete ? "ok" : "warn"}>
            {setupComplete
              ? t("fastforward.setupAllSet")
              : t("fastforward.setupProgress", { done: doneSteps, total: setupSteps.length })}
          </StatusPill>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {setupComplete && (
            <Button
              size="sm"
              variant="ghost"
              icon={showChecklistSteps ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              onClick={onToggleExpanded}
            >
              {showChecklistSteps ? t("fastforward.setupCollapse") : t("fastforward.setupExpand")}
            </Button>
          )}
          <Button size="sm" variant="ghost" loading={checking} icon={<RefreshCw className="size-3.5" />} onClick={onRefresh}>
            {t("fastforward.recheck")}
          </Button>
        </div>
      </div>

      {s.paused && (
        <p className="mt-2 rounded-lg bg-warn-soft px-3 py-2 text-xs text-ink">{t("fastforward.setupPausedNote")}</p>
      )}

      {!onHost && hasDesktopFeature && !setupComplete && !s.paused && (
        <p className="mt-2 rounded-lg bg-sunken px-3 py-2 text-xs text-ink">{t("fastforward.finishOnComputer")}</p>
      )}

      {setupComplete && !showChecklistSteps ? (
        <div className="mt-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-ok-soft/60 px-3 py-2 text-xs text-ink">
            <span className="min-w-0 flex-1 text-ink-2">
              {isMac
                ? t("fastforward.setupCompleteSummary")
                : isWin
                  ? t("fastforward.setupCompleteSummaryWin")
                  : t("fastforward.setupCompleteSummaryLinux")}
            </span>
            {isMac && !s.paused && onHost && (
              <HotkeyTestActionButton
                hotkey={s.hotkey}
                testingHotkey={testingHotkey}
                startingTest={startingTest}
                onStart={onStartHotkeyTest}
                onCancel={onCancelHotkeyTest}
              />
            )}
          </div>
          <HotkeyTestStatusBanner
            hotkey={s.hotkey}
            testingHotkey={testingHotkey}
            hotkeyTestResult={hotkeyTestResult}
          />
        </div>
      ) : (
        <ol className="mt-3 space-y-2">
          {setupSteps.map((step, idx) => {
            const isCurrent = idx === firstPendingIndex;
            return (
              <li
                key={step.id}
                className={
                  isCurrent
                    ? "rounded-xl border border-accent/40 bg-accent-soft/20 p-3"
                    : "rounded-xl bg-surface p-3"
                }
              >
                <div className="flex flex-wrap items-start gap-2.5">
                  <span
                    aria-hidden
                    className={
                      step.done
                        ? "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-ok-soft text-ok"
                        : isCurrent
                          ? "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-accent text-xs font-semibold text-white"
                          : "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-xs font-semibold text-ink-3"
                    }
                  >
                    {step.done ? <Check className="size-3.5" strokeWidth={2.5} /> : idx + 1}
                  </span>
                  <div className="min-w-0 flex-1 basis-48">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-medium text-ink">{step.title}</p>
                      <StatusPill tone={step.pill.tone}>{step.pill.label}</StatusPill>
                    </div>
                    {step.body && <div className="mt-1">{step.body}</div>}
                    {step.action && onHost && <div className="mt-2 flex flex-wrap gap-2">{step.action}</div>}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {status.native.buildError && (
        <p className="mt-2 rounded-xl bg-warn-soft px-3 py-2 text-xs text-ink">{status.native.buildError}</p>
      )}
    </Card>
  );
}
