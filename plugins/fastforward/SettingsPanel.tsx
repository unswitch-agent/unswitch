import { brandCopy } from "@shared/brand";
import { Button, Spinner } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { isOnHost } from "@/lib/onHost";
import { attempt, useApp } from "@/lib/store";
import { CircleAlert, Pause, Play } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFocusReload } from "@/lib/useFocusReload";
import { ffApi, useFastForward } from "./client-state";
import { type MacPrivacyPermissionKind, missingMacPermissionsForEnable } from "./core/mac-permissions";
import { type FastForwardSettings, type FastForwardStatus } from "./settings";
import {
  BlockedAppsCard,
  ComputerUseCard,
  GhostWriterCard,
  PromptPrepCard,
} from "./settings-panel/CapabilitiesCards";
import { SetupChecklistCard } from "./settings-panel/SetupChecklistCard";

// ---------- Settings Panel ----------

function patchNeedsHostConfirmation(prev: FastForwardSettings | undefined, patch: Partial<FastForwardSettings>): boolean {
  if (!prev) return false;
  if (patch.computerUseEnabled === true && !prev.computerUseEnabled) return true;
  if (patch.promptPrepEnabled === true && !prev.promptPrepEnabled) return true;
  if (patch.ghostTextEnabled === true && !prev.ghostTextEnabled) return true;
  if (patch.allowPhysicalInput === true && !prev.allowPhysicalInput) return true;
  if (
    patch.fullControlCommitGate === false &&
    prev.fullControlCommitGate &&
    prev.computerUseEnabled &&
    (patch.computerUseAccess ?? prev.computerUseAccess) === "full-control"
  ) {
    return true;
  }
  if (patch.shareTypedContext === true && !prev.shareTypedContext) return true;
  if (patch.liveStreamingEnabled === true && !prev.liveStreamingEnabled) return true;
  if (patch.localLLMEnabled === true && !prev.localLLMEnabled) return true;
  if (patch.localLLMURL !== undefined && patch.localLLMURL !== prev.localLLMURL && (patch.localLLMEnabled ?? prev.localLLMEnabled)) return true;
  if (patch.paused === false && prev.paused) return true;
  if (
    patch.computerUseAccess !== undefined &&
    prev.computerUseEnabled &&
    ((prev.computerUseAccess === "read-only" && patch.computerUseAccess !== "read-only") ||
      (prev.computerUseAccess !== "full-control" && patch.computerUseAccess === "full-control"))
  ) {
    return true;
  }
  if (patch.extraBlockedBundleIds !== undefined) {
    const nextLower = new Set(patch.extraBlockedBundleIds.map((id) => id.toLowerCase()));
    if (prev.extraBlockedBundleIds.some((id) => !nextLower.has(id.toLowerCase()))) return true;
  }
  return false;
}

export function FastForwardSettingsPanel() {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const pluginState = useApp((s) => s.plugins.find((p) => p.id === "fastforward")?.state);
  const liveObserving = useFastForward((s) => s.observing);
  const hotkeyTestHit = useFastForward((s) => s.hotkeyTestHit);
  const pendingAutoEnable = useFastForward((s) => s.pendingAutoEnableAt !== null);
  const [status, setStatus] = useState<FastForwardStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingHost, setConfirmingHost] = useState(false);
  const [autoEnabling, setAutoEnabling] = useState(false);
  const [checking, setChecking] = useState(false);
  const [requestingKind, setRequestingKind] = useState<string | null>(null);
  const [revealingApp, setRevealingApp] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [testingHotkey, setTestingHotkey] = useState(false);
  const [startingTest, setStartingTest] = useState(false);
  const [hotkeyTestResult, setHotkeyTestResult] = useState<{ hotkey: string; mode: string; at: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [localUrl, setLocalUrl] = useState("");
  const [localModel, setLocalModel] = useState("");
  const localUrlDirtyRef = useRef(false);
  const localModelDirtyRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const testingHotkeyRef = useRef(false);
  const testStartedAtRef = useRef(0);
  const permRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const problemRef = useRef<HTMLParagraphElement | null>(null);
  const mountedRef = useRef(true);
  const statusRef = useRef<FastForwardStatus | null>(null);
  statusRef.current = status;

  const refresh = useCallback(async (silent = false) => {
    if (silent && refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    if (!silent && mountedRef.current) setChecking(true);
    try {
      const next = await attempt(() => ffApi.status());
      if (!next || !mountedRef.current) return;
      setStatus(next);
      if (!localUrlDirtyRef.current) setLocalUrl(next.settings.localLLMURL);
      if (!localModelDirtyRef.current) setLocalModel(next.settings.localLLMModel);
      useFastForward.getState().applySettings(next.settings);
    } finally {
      refreshInFlightRef.current = false;
      if (!silent && mountedRef.current) setChecking(false);
    }
  }, []);

  useFocusReload(
    () => {
      void refresh(true);
    },
    [pluginState, refresh],
    { onVisibility: true },
  );

  const isMac = status?.platform === "darwin";
  const isWin = status?.platform === "win32";
  const isLinux = status?.platform === "linux";
  const sCurrent = status?.settings;
  const hasDesktopFeatureCurrent = Boolean(
    sCurrent && (sCurrent.computerUseEnabled || sCurrent.promptPrepEnabled || sCurrent.ghostTextEnabled),
  );
  const adCheckCurrent = status?.agentDesktop;
  const cliStatusCurrent =
    adCheckCurrent?.status ?? (adCheckCurrent?.available ? "ready" : adCheckCurrent?.path ? "needs-accessibility" : "not-installed");
  const cliInstalledCurrent = adCheckCurrent?.installed ?? Boolean(adCheckCurrent?.path);
  const hotkeyListenerCurrent = Boolean(
    status &&
      hasDesktopFeatureCurrent &&
      sCurrent &&
      !sCurrent.paused &&
      !status.native.secureInput &&
      (status.native.eventTapActive === true ||
        (status.native.eventTapActive === undefined && status.native.running && status.native.inputMonitoring)),
  );
  const setupCompleteCurrent = Boolean(
    status?.enabled &&
      sCurrent &&
      hasDesktopFeatureCurrent &&
      (!sCurrent.computerUseEnabled || (cliInstalledCurrent && cliStatusCurrent !== "error")) &&
      (sCurrent.paused ||
        ((!isWin || !status.hostBridge?.required || status.hostBridge.connected) &&
          (!isLinux || !status.linuxSession || status.linuxSession.available) &&
          (!isMac ||
            ((!sCurrent.computerUseEnabled || (status.native.accessibility && adCheckCurrent?.available)) &&
              (!sCurrent.promptPrepEnabled || status.native.screenRecording) &&
              (!sCurrent.ghostTextEnabled || status.native.accessibility) &&
              (status.native.inputMonitoring || status.native.eventTapActive === true) &&
              hotkeyListenerCurrent)))),
  );

  const shouldPoll = Boolean(
    status?.enabled && isMac && hasDesktopFeatureCurrent && sCurrent && !sCurrent.paused && (!setupCompleteCurrent || testingHotkey),
  );
  useEffect(() => {
    if (!shouldPoll) return;
    const id = setInterval(() => {
      void refresh(true);
    }, 2500);
    return () => clearInterval(id);
  }, [shouldPoll, refresh]);

  useEffect(() => {
    if (!testingHotkey) return;
    if (hotkeyTestHit && hotkeyTestHit.at >= testStartedAtRef.current - 1000) {
      testingHotkeyRef.current = false;
      setTestingHotkey(false);
      setHotkeyTestResult(hotkeyTestHit);
      return;
    }
    const timer = setTimeout(() => {
      testingHotkeyRef.current = false;
      setTestingHotkey(false);
    }, 20_500);
    return () => clearTimeout(timer);
  }, [testingHotkey, hotkeyTestHit]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (permRefreshTimerRef.current) {
        clearTimeout(permRefreshTimerRef.current);
        permRefreshTimerRef.current = null;
      }
      if (testingHotkeyRef.current) {
        testingHotkeyRef.current = false;
        void ffApi.testHotkey(0).catch(() => undefined);
      }
    };
  }, []);

  const handlePermissionOutcome = useCallback(
    (
      res: { granted: boolean; responsibleAppName: string } | null | undefined,
      toastKey: "fastforward.permRequestedToast" | "fastforward.permAutoRequestedToast",
      fallbackAppName?: string,
    ) => {
      if (!res) return;
      const appName =
        res.responsibleAppName || fallbackAppName || statusRef.current?.native.responsibleAppName || brandCopy().name;
      if (res.granted) {
        useApp.getState().toast(t("fastforward.permAlreadyGrantedToast"), "ok");
      } else {
        useApp.getState().toast(t(toastKey, { app: appName }), "neutral");
      }
      if (!mountedRef.current) return;
      if (permRefreshTimerRef.current) {
        clearTimeout(permRefreshTimerRef.current);
      }
      permRefreshTimerRef.current = setTimeout(() => {
        permRefreshTimerRef.current = null;
        void refresh(true);
      }, 800);
    },
    [t, refresh],
  );

  const requestMacPermission = async (kind: MacPrivacyPermissionKind) => {
    setRequestingKind(kind);
    const res = await attempt(() => ffApi.openPermission(kind));
    if (mountedRef.current) setRequestingKind(null);
    handlePermissionOutcome(res, "fastforward.permRequestedToast");
  };

  const requestMacPermissionsBatch = useCallback(
    async (kinds: MacPrivacyPermissionKind[], fallbackAppName?: string) => {
      if (kinds.length === 0) return;
      if (mountedRef.current) setRequestingKind(kinds[0]);
      const res = await attempt(() => ffApi.openPermissions(kinds));
      if (mountedRef.current) setRequestingKind(null);
      handlePermissionOutcome(res, "fastforward.permAutoRequestedToast", fallbackAppName);
    },
    [handlePermissionOutcome],
  );

  const savePatch = useCallback(
    async (patch: Partial<FastForwardSettings>, toastKey?: Parameters<typeof t>[0]) => {
      const prevSettings = statusRef.current?.settings;
      const needsConfirm = patchNeedsHostConfirmation(prevSettings, patch);
      if (mountedRef.current) {
        setBusy(true);
        setConfirmingHost(needsConfirm);
        setProblem(null);
      }
      try {
        const next = await ffApi.update(patch);
        useFastForward.getState().applySettings(next.settings);
        if (mountedRef.current) {
          setStatus(next);
          if (patch.localLLMURL !== undefined) {
            localUrlDirtyRef.current = false;
            setLocalUrl(next.settings.localLLMURL);
          } else if (!localUrlDirtyRef.current) {
            setLocalUrl(next.settings.localLLMURL);
          }
          if (patch.localLLMModel !== undefined) {
            localModelDirtyRef.current = false;
            setLocalModel(next.settings.localLLMModel);
          } else if (!localModelDirtyRef.current) {
            setLocalModel(next.settings.localLLMModel);
          }
        }
        if (toastKey) useApp.getState().toast(t(toastKey), "ok");
        const missingPerms = missingMacPermissionsForEnable(prevSettings, patch, next);
        // From a phone, never open System Settings on a Mac that nobody may be sitting at.
        if (missingPerms.length > 0 && isOnHost()) {
          void requestMacPermissionsBatch(missingPerms, next.native.responsibleAppName);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : t("fastforward.saveError");
        useApp.getState().toast(msg, "bad");
        if (mountedRef.current) {
          setProblem(msg);
          queueMicrotask(() => {
            problemRef.current?.scrollIntoView?.({ block: "nearest" });
          });
        }
      } finally {
        if (mountedRef.current) {
          setBusy(false);
          setConfirmingHost(false);
        }
      }
    },
    [t, requestMacPermissionsBatch],
  );

  useEffect(() => {
    if (!pendingAutoEnable || pluginState !== "ready" || !status?.enabled) return;
    if (!useFastForward.getState().consumePendingAutoEnable()) return;
    if (
      status.settings.computerUseEnabled ||
      status.settings.promptPrepEnabled ||
      status.settings.ghostTextEnabled ||
      status.settings.paused
    ) {
      return;
    }
    setAutoEnabling(true);
    void savePatch({ computerUseEnabled: true, promptPrepEnabled: true }).finally(() => {
      if (mountedRef.current) setAutoEnabling(false);
    });
  }, [pendingAutoEnable, pluginState, status, savePatch]);

  const handleRevealApp = async () => {
    setRevealingApp(true);
    await attempt(() => ffApi.revealApp());
    if (mountedRef.current) setRevealingApp(false);
  };

  const handleStartHotkeyTest = async () => {
    useFastForward.getState().setHotkeyTestHit(null);
    setHotkeyTestResult(null);
    testStartedAtRef.current = Date.now();
    setStartingTest(true);
    const res = await attempt(() => ffApi.testHotkey(20));
    if (!mountedRef.current) return;
    setStartingTest(false);
    if (res?.ok) {
      testingHotkeyRef.current = true;
      setTestingHotkey(true);
    }
  };

  const handleCancelHotkeyTest = () => {
    testingHotkeyRef.current = false;
    setTestingHotkey(false);
    void ffApi.testHotkey(0).catch(() => undefined);
  };

  if (!status) {
    return (
      <div className="flex items-center gap-2 py-4 text-sm text-ink-3">
        <Spinner />
        {t("fastforward.loading")}
      </div>
    );
  }

  if (!status.enabled) return <p className="text-sm text-ink-2">{t("fastforward.addForSettings")}</p>;

  const s = status.settings;
  const hasDesktopFeature = s.computerUseEnabled || s.promptPrepEnabled || s.ghostTextEnabled;
  const readyModels = providers.flatMap((p) =>
    p.status === "ready"
      ? p.models.map((m) => ({ key: `${m.provider}:${m.id}`, provider: m.provider, id: m.id, label: `${p.name} — ${m.name}`, info: m }))
      : [],
  );

  const handleStopObservation = async () => {
    setBusy(true);
    const res = await attempt(() => ffApi.stopObservation());
    if (!mountedRef.current) return;
    setBusy(false);
    if (res) {
      useFastForward.getState().setObserving(false);
      void refresh(true);
    }
  };

  const handleForget = async () => {
    setBusy(true);
    const res = await attempt(() => ffApi.forget(3600));
    if (!mountedRef.current) return;
    setBusy(false);
    if (res) {
      useFastForward.getState().dismissProposal();
      useApp.getState().toast(t("fastforward.forgotToast"), "ok");
      void refresh(true);
    }
  };

  return (
    <div className="space-y-5">
      {problem && (
        <p ref={problemRef} className="flex items-start gap-2 rounded-xl bg-bad-soft px-3.5 py-2.5 text-sm text-ink" role="alert">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad" aria-hidden />
          {problem}
        </p>
      )}

      {(s.paused || hasDesktopFeature) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-ink-2">{t("fastforward.desktopFeatures")}</span>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            icon={s.paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
            onClick={() => void savePatch({ paused: !s.paused })}
          >
            {s.paused ? t("fastforward.resume") : t("fastforward.pause")}
          </Button>
        </div>
      )}

      <SetupChecklistCard
        status={status}
        hasDesktopFeature={hasDesktopFeature}
        setupComplete={setupCompleteCurrent}
        hotkeyListenerReady={hotkeyListenerCurrent}
        busy={busy}
        confirmingHost={confirmingHost}
        autoEnabling={autoEnabling}
        checking={checking}
        expanded={expanded}
        requestingKind={requestingKind}
        revealingApp={revealingApp}
        testingHotkey={testingHotkey}
        startingTest={startingTest}
        hotkeyTestResult={hotkeyTestResult}
        onToggleExpanded={() => setExpanded((v) => !v)}
        onRefresh={() => void refresh()}
        onSavePatch={savePatch}
        onRequestPermission={(kind) => void requestMacPermission(kind)}
        onRevealApp={() => void handleRevealApp()}
        onStartHotkeyTest={() => void handleStartHotkeyTest()}
        onCancelHotkeyTest={handleCancelHotkeyTest}
      />

      <ComputerUseCard
        status={status}
        readyModels={readyModels}
        busy={busy}
        confirmingHost={confirmingHost}
        onSavePatch={savePatch}
      />

      <PromptPrepCard
        status={status}
        readyModels={readyModels}
        liveObserving={liveObserving}
        busy={busy}
        confirmingHost={confirmingHost}
        onSavePatch={savePatch}
        onStopObservation={() => void handleStopObservation()}
        onForget={() => void handleForget()}
      />

      <GhostWriterCard
        status={status}
        localUrl={localUrl}
        localModel={localModel}
        busy={busy}
        confirmingHost={confirmingHost}
        onChangeLocalUrl={(v) => {
          localUrlDirtyRef.current = true;
          setLocalUrl(v);
        }}
        onChangeLocalModel={(v) => {
          localModelDirtyRef.current = true;
          setLocalModel(v);
        }}
        onSavePatch={savePatch}
      />

      <BlockedAppsCard
        status={status}
        busy={busy}
        onSavePatch={savePatch}
      />
    </div>
  );
}
