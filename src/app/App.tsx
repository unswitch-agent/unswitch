import { brandCopy } from "@shared/brand";
import { isLoopbackHost } from "@shared/http-target";
import { ErrorBoundary, lazyImport, OverlayErrorBoundary } from "@/design/ErrorBoundary";
import { Logo } from "@/design/icons";
import { Button, Spinner } from "@/design/ui";
import { ChatPage } from "@/features/chat/ChatPage";
import { t, useLocale, useT } from "@/lib/i18n";
import { api, ApiError } from "@/lib/api";
import { guardPendingDrafts } from "@/lib/browserData";
import { proofMarker } from "@/lib/browserProof";
import { PluginGlobalOverlays } from "@/lib/pluginUi";
import { REQUEST_KEY_STORAGE, STORAGE_KEYS, writeString } from "@/lib/storage";
import { useApp } from "@/lib/store";
import { Suspense, useEffect, useState } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router";
import { CommandPalette } from "./CommandPalette";
import { Shell } from "./Shell";
import { Toasts } from "./Toasts";

const Setup = lazyImport(() => import("@/features/setup/Setup"), (m) => m.Setup);
const ModelDialog = lazyImport(() => import("@/features/models/ModelDialog"), (m) => m.ModelDialog);
const ConnectionsPage = lazyImport(() => import("@/features/connections/ConnectionsPage"), (m) => m.ConnectionsPage);
const SkillsPage = lazyImport(() => import("@/features/skills/SkillsPage"), (m) => m.SkillsPage);
const ConnectDialog = lazyImport(() => import("@/features/connections/ConnectDialog"), (m) => m.ConnectDialog);
const OtherAppSetupDialog = lazyImport(() => import("@/features/connections/OtherAppSetupDialog"), (m) => m.OtherAppSetupDialog);
const ProjectsPage = lazyImport(() => import("@/features/projects/ProjectsPage"), (m) => m.ProjectsPage);
const FilesPage = lazyImport(() => import("@/features/files/FilesPage"), (m) => m.FilesPage);
const ProjectPage = lazyImport(() => import("@/features/projects/ProjectPage"), (m) => m.ProjectPage);
const MemoryPage = lazyImport(() => import("@/features/memory/MemoryPage"), (m) => m.MemoryPage);
const NotesPage = lazyImport(() => import("@/features/notes/NotesPage"), (m) => m.NotesPage);
const CanvasPage = lazyImport(() => import("@/features/canvas/CanvasPage"), (m) => m.CanvasPage);
const DockPage = lazyImport(() => import("@/features/canvas/DockPage"), (m) => m.DockPage);
const SchedulesPage = lazyImport(() => import("@/features/schedules/SchedulesPage"), (m) => m.SchedulesPage);
const TodayPage = lazyImport(() => import("@/features/today/TodayPage"), (m) => m.TodayPage);
const SettingsPage = lazyImport(() => import("@/features/settings/SettingsPage"), (m) => m.SettingsPage);
const VoiceMode = lazyImport(() => import("@/features/voice/VoiceMode"), (m) => m.VoiceMode);

/** Keeps theme, text size, HTML lang, and document title synchronized with settings. */
function useAppearance() {
  const theme = useApp((s) => s.settings.theme);
  const textSize = useApp((s) => s.settings.textSize);
  const locale = useLocale();
  const ready = useApp((s) => s.status !== "loading");

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = brandCopy(locale).name;
    if (!ready) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const dark = theme === "dark" || (theme === "system" && media.matches);
      document.documentElement.dataset.theme = dark ? "dark" : "light";
    };
    applyTheme();
    document.documentElement.dataset.text = textSize;
    writeString(STORAGE_KEYS.theme, theme);
    writeString(STORAGE_KEYS.text, textSize);
    writeString(STORAGE_KEYS.locale, locale);
    media.addEventListener("change", applyTheme);
    return () => media.removeEventListener("change", applyTheme);
  }, [theme, textSize, locale, ready]);
}

function Splash({ offline, locked, pairingError }: { offline?: boolean; locked?: boolean; pairingError?: string | null }) {
  const t = useT();
  const [recovering, setRecovering] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const isLoopback = typeof window === "undefined" || isLoopbackHost(window.location.hostname);

  const handleRecover = async () => {
    if (recovering) return;
    setRecovering(true);
    setRecoveryError(null);
    setRecoveryCode(null);
    try {
      const started = await api.startSessionRecovery();
      setRecoveryCode(started.code);
      await api.completeSessionRecovery(started.recoveryId);
      await useApp.getState().init();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : t("splash.pairFailed");
      setRecoveryError(msg || t("splash.pairFailed"));
    } finally {
      setRecovering(false);
      setRecoveryCode(null);
    }
  };

  return (
    <div className="canvas grid min-h-dvh place-items-center overflow-y-auto px-6 py-8">
      <div className="flex animate-fade flex-col items-center text-center">
        <Logo className="size-11" />
        {locked && pairingError ? (
          <>
            <p role="alert" className="mt-6 max-w-sm text-sm text-ink">
              {pairingError}
            </p>
            <Button className="mt-6" onClick={() => window.location.reload()}>
              {t("common.tryAgain")}
            </Button>
          </>
        ) : locked ? (
          <>
            <h1 className="mt-6 font-display text-2xl text-ink">{t("splash.lockedTitle")}</h1>
            <p className="mt-2 max-w-sm text-sm text-ink-2">{t("splash.lockedBody")}</p>
            <ul className="mt-5 max-w-sm space-y-2 text-left text-sm text-ink-2">
              <li>
                <span className="font-medium text-ink">{t("splash.lockedMacLabel")}</span> {t("splash.lockedMacText")}
              </li>
              <li>
                <span className="font-medium text-ink">{t("splash.lockedCliLabel")}</span> {t("splash.lockedCliText")}
              </li>
            </ul>
            {recoveryCode && (
              <div role="status" aria-live="polite" className="mt-5 w-full max-w-sm rounded-xl border border-accent/30 bg-surface px-4 py-3 text-center">
                <div className="flex items-center justify-center gap-2 text-xs font-medium text-ink-2">
                  <Spinner /> {t("splash.pairingWaiting")}
                </div>
                <p className="mt-1.5 font-mono text-xl font-semibold tracking-wider text-ink">{recoveryCode}</p>
                <p className="mt-1.5 text-xs text-ink-2">{t("splash.pairConfirmHint", { code: recoveryCode })}</p>
              </div>
            )}
            {recoveryError && (
              <p role="alert" className="mt-4 max-w-sm rounded-xl bg-bad-soft px-3.5 py-2.5 text-sm text-ink">
                {recoveryError}
              </p>
            )}
            <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
              {isLoopback && (
                <Button onClick={() => void handleRecover()} disabled={recovering}>
                  {t("splash.pairThisBrowser")}
                </Button>
              )}
              <Button variant={isLoopback ? "secondary" : "primary"} disabled={recovering} onClick={() => window.location.reload()}>
                {t("common.tryAgain")}
              </Button>
            </div>
          </>
        ) : offline ? (
          <>
            <p className="mt-6 font-display text-2xl text-ink">{t("splash.startingTitle")}</p>
            <p className="mt-2 max-w-xs text-sm text-ink-2">{t("splash.startingBody")}</p>
            <div className="mt-5 flex items-center gap-2 text-sm text-ink-3">
              <Spinner /> {t("splash.retrying")}
            </div>
            <Button className="mt-6" onClick={() => window.location.reload()}>
              {t("common.reload")}
            </Button>
          </>
        ) : (
          <Spinner className="mt-6" />
        )}
      </div>
    </div>
  );
}

function PageFallback() {
  return (
    <div className="grid h-full place-items-center">
      <Spinner />
    </div>
  );
}

export function App() {
  const location = useLocation();
  const status = useApp((s) => s.status);
  const pairingError = useApp((s) => s.pairingError);
  const hasData = useApp((s) => s.runtime !== null);
  const canvas = useApp((s) => s.settings.canvas === true);
  const completed = useApp((s) => s.setup.completed);
  const plugins = useApp((s) => s.plugins);
  const connectApp = useApp((s) => s.connectApp);
  const modelDialog = useApp((s) => s.modelDialog);
  const setupOtherApp = useApp((s) => s.setupOtherApp);
  const voiceFor = useApp((s) => s.voiceFor);
  const enabledPluginIds = new Set(plugins.filter((p) => p.state === "ready").map((p) => p.id));
  useAppearance();

  useEffect(() => {
    void useApp.getState().init();
    const onHash = () => {
      if (/(?:^#|&)k=/.test(window.location.hash)) void useApp.getState().init();
    };
    const onStorageFailure = () => useApp.getState().toast(t("errors.browserStorage"), "bad");
    const onSignOut = (event: StorageEvent) => {
      if ((event.key === REQUEST_KEY_STORAGE || event.key === null) && !proofMarker()) {
        useApp.getState().clearSensitiveState({ keepPairingError: true });
      }
    };
    window.addEventListener("storage", onSignOut);
    window.addEventListener("beforeunload", guardPendingDrafts);
    window.addEventListener("hashchange", onHash);
    window.addEventListener("unswitch-storage-error", onStorageFailure);
    return () => {
      window.removeEventListener("storage", onSignOut);
      window.removeEventListener("beforeunload", guardPendingDrafts);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("unswitch-storage-error", onStorageFailure);
    };
  }, []);

  if (status === "locked") return <Splash locked pairingError={pairingError} />;
  if (!hasData) return <Splash offline={status === "offline"} />;

  const routeResetKey = `${location.pathname}${location.search}`;

  return (
    <>
      <ErrorBoundary resetKey={routeResetKey}>
        <Routes>
          <Route path="/setup" element={<Suspense fallback={<PageFallback />}><Setup /></Suspense>} />
          <Route element={completed ? <Shell /> : <Navigate to="/setup" replace />}>
            <Route index element={<ChatPage />} />
            <Route path="today" element={<Suspense fallback={<PageFallback />}><TodayPage /></Suspense>} />
            <Route path="chat/:chatId" element={<ChatPage />} />
            <Route path="files" element={<Suspense fallback={<PageFallback />}><FilesPage /></Suspense>} />
            <Route
              path="projects"
              element={
                <Suspense fallback={<PageFallback />}>
                  <ProjectsPage />
                </Suspense>
              }
            />
            <Route
              path="projects/:projectId"
              element={
                <Suspense fallback={<PageFallback />}>
                  <ProjectPage />
                </Suspense>
              }
            />
            <Route
              path="connections"
              element={
                <Suspense fallback={<PageFallback />}>
                  <ConnectionsPage />
                </Suspense>
              }
            />
            <Route
              path="skills"
              element={
                <Suspense fallback={<PageFallback />}>
                  <SkillsPage />
                </Suspense>
              }
            />
            <Route
              path="memory"
              element={
                <Suspense fallback={<PageFallback />}>
                  <MemoryPage />
                </Suspense>
              }
            />
            <Route
              path="notes"
              element={
                <Suspense fallback={<PageFallback />}>
                  <NotesPage />
                </Suspense>
              }
            />
            <Route path="canvas" element={<Suspense fallback={<PageFallback />}><CanvasPage /></Suspense>} />
            <Route path="canvas/:dockId" element={canvas ? <Suspense fallback={<PageFallback />}><DockPage /></Suspense> : <Navigate to="/canvas" replace />} />
            <Route
              path="schedules"
              element={
                <Suspense fallback={<PageFallback />}>
                  <SchedulesPage />
                </Suspense>
              }
            />
            <Route
              path="settings"
              element={
                <Suspense fallback={<PageFallback />}>
                  <SettingsPage />
                </Suspense>
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </ErrorBoundary>
      {connectApp && (
        <OverlayErrorBoundary resetKey={connectApp} onError={() => useApp.getState().set({ connectApp: null, connectAddAnother: false })}>
          <Suspense fallback={null}>
            <ConnectDialog />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {setupOtherApp && (
        <OverlayErrorBoundary resetKey={setupOtherApp.id} onError={() => useApp.getState().set({ setupOtherApp: null })}>
          <Suspense fallback={null}>
            <OtherAppSetupDialog />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {modelDialog && (
        <OverlayErrorBoundary onError={() => useApp.getState().set({ modelDialog: false, modelDialogProvider: null })}>
          <Suspense fallback={null}>
            <ModelDialog />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      <OverlayErrorBoundary onError={() => useApp.getState().set({ paletteOpen: false })}>
        <CommandPalette />
      </OverlayErrorBoundary>
      {voiceFor !== null && (
        <OverlayErrorBoundary onError={() => useApp.getState().set({ voiceFor: null })}>
          <Suspense fallback={null}>
            <VoiceMode />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      <OverlayErrorBoundary>
        <PluginGlobalOverlays enabledPluginIds={enabledPluginIds} />
      </OverlayErrorBoundary>
      <OverlayErrorBoundary>
        <Toasts />
      </OverlayErrorBoundary>
    </>
  );
}
