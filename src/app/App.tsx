import { brandCopy } from "@shared/brand";
import { startThemeOf, themeChoiceFor, themeColorOf } from "@shared/types";
import { ErrorBoundary, lazyImport, OverlayErrorBoundary } from "@/design/ErrorBoundary";
import { Logo } from "@/design/icons";
import { Button, Field, Spinner, TextInput } from "@/design/ui";
import { ChatPage } from "@/features/chat/ChatPage";
import { t, useLocale, useT } from "@/lib/i18n";
import { api, ApiError } from "@/lib/api";
import { isOnHost } from "@/lib/onHost";
import { guardPendingDrafts } from "@/lib/browserData";
import { proofMarker } from "@/lib/browserProof";
import { PluginGlobalOverlays, usePluginPages } from "@/lib/pluginUi";
import { useSceneTheme } from "@/features/scene/sceneContext";
import { keepLook, REQUEST_KEY_STORAGE, STORAGE_KEYS, writeString } from "@/lib/storage";
import { useApp } from "@/lib/store";
import { type FormEvent, Suspense, useEffect, useState } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router";
import { pinHome } from "@shared/pins";
import { usePin } from "@/lib/pinned";
import { Shell } from "./Shell";
import { Toasts } from "./Toasts";

const Setup = lazyImport(() => import("@/features/setup/Setup"), (m) => m.Setup);
const ModelDialog = lazyImport(() => import("@/features/models/ModelDialog"), (m) => m.ModelDialog);
const ConnectDialog = lazyImport(() => import("@/features/connections/ConnectDialog"), (m) => m.ConnectDialog);
const OtherAppSetupDialog = lazyImport(() => import("@/features/connections/OtherAppSetupDialog"), (m) => m.OtherAppSetupDialog);
const ProjectPage = lazyImport(() => import("@/features/projects/ProjectPage"), (m) => m.ProjectPage);
const Hub = lazyImport(() => import("./Hub"), (m) => m.Hub);
const DockPage = lazyImport(() => import("@/features/canvas/DockPage"), (m) => m.DockPage);
const SettingsPage = lazyImport(() => import("@/features/settings/SettingsPage"), (m) => m.SettingsPage);
const HandedFiles = lazyImport(() => import("@/features/files/HandedFiles"), (m) => m.HandedFiles);
const SkillReview = lazyImport(() => import("@/features/skills/SkillReview"), (m) => m.SkillReview);
const CommandPalette = lazyImport(() => import("./CommandPalette"), (m) => m.CommandPalette);
const PageApp = lazyImport(() => import("@/features/pin/PageApp"), (m) => m.PageApp);
const VoiceMode = lazyImport(() => import("@/features/voice/VoiceMode"), (m) => m.VoiceMode);

/** On every screen but the one that waits for the server, where loading it would fail and reload the page. */
const pageApp = <OverlayErrorBoundary><Suspense fallback={null}><PageApp /></Suspense></OverlayErrorBoundary>;

/** Keeps theme, theme color, text size, HTML lang, and document title synchronized with settings. */
function useAppearance() {
  // Kept for the next start as it is shown, so a theme that is always dark doesn't open light.
  const theme = useApp((s) => themeChoiceFor(startThemeOf(s.settings.startTheme), s.settings.theme));
  const color = useApp((s) => themeColorOf(s.settings.themeColor));
  const textSize = useApp((s) => s.settings.textSize);
  // Daylight and After dark have a wall. Every other page lies on the deep gradient in src/design/ground.css.
  const scene = useSceneTheme(), ground = scene === null || scene === "flat-3d" ? "deep" : "wall";
  const locale = useLocale();
  // Until the settings are here, the page keeps the look public/theme.js gave it.
  const ready = useApp((s) => s.runtime !== null);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = brandCopy(locale).name;
    if (!ready) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const dark = theme === "dark" || (theme === "system" && media.matches);
      document.documentElement.dataset.theme = dark ? "dark" : "light";
      document.documentElement.dataset.color = color;
      document.documentElement.dataset.ground = ground;
      // The browser's own bar continues the page.
      const page = getComputedStyle(document.documentElement).getPropertyValue(ground === "deep" ? "--ground" : "--bg").trim();
      if (page) for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = page;
    };
    applyTheme();
    document.documentElement.dataset.text = textSize;
    keepLook({ theme, color, text: textSize, ground });
    writeString(STORAGE_KEYS.locale, locale);
    media.addEventListener("change", applyTheme);
    return () => media.removeEventListener("change", applyTheme);
  }, [theme, color, textSize, ground, locale, ready]);
}

/** Signs in with a link that can't be opened here: an app on the Home Screen has no address bar, and nothing of Safari's sign-in. */
function PasteLink() {
  const t = useT();
  const [text, setText] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const key = /(?:^|[#&])k=([a-f0-9]{64})$/.exec(text.trim())?.[1];
    if (!key) { setError(t("splash.pasteInvalid")); return; }
    setBusy(true);
    setError(undefined);
    try {
      await api.openSession(key);
      await useApp.getState().init();
    } catch (err) {
      setError(err instanceof ApiError && err.message || t("splash.pairFailed"));
    } finally { setBusy(false); }
  };
  return (
    <form className="mt-6 w-full max-w-sm text-left" onSubmit={event => void submit(event)}>
      <Field label={t("splash.pasteLabel")} htmlFor="sign-in-link" hint={t("splash.pasteHint")} error={error}>
        <div className="flex gap-2">
          <TextInput id="sign-in-link" className="min-w-0 flex-1" value={text} onChange={event => setText(event.target.value)} inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} />
          <Button type="submit" className="h-11" loading={busy} disabled={busy || !text.trim()}>{t("splash.pasteButton")}</Button>
        </div>
      </Field>
    </form>
  );
}

function Splash({ offline, locked, pairingError }: { offline?: boolean; locked?: boolean; pairingError?: string | null }) {
  const t = useT();
  const [recovering, setRecovering] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const onHost = isOnHost();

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
            <h1 className="mt-6 font-display text-2xl text-ink">{t(onHost ? "splash.lockedTitle" : "splash.pairTitle")}</h1>
            <p className="mt-2 max-w-sm text-sm text-ink-2">{t(onHost ? "splash.lockedBody" : "splash.pairBody")}</p>
            {onHost && <ul className="mt-5 max-w-sm space-y-2 text-left text-sm text-ink-2">
              <li>
                <span className="font-medium text-ink">{t("splash.lockedMacLabel")}</span> {t("splash.lockedMacText")}
              </li>
              <li>
                <span className="font-medium text-ink">{t("splash.lockedCliLabel")}</span> {t("splash.lockedCliText")}
              </li>
            </ul>}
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
            {!onHost && <PasteLink />}
            <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
              {onHost && (
                <Button onClick={() => void handleRecover()} disabled={recovering}>
                  {t("splash.pairThisBrowser")}
                </Button>
              )}
              <Button variant={onHost ? "secondary" : "primary"} disabled={recovering} onClick={() => window.location.reload()}>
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

/** The address with no page. Opening the app goes to Start, unless the person turned it off, and a pinned window goes to its view. New chat, pressed later, stays a new chat. */
function Home() {
  const start = useApp((s) => s.settings.start !== false);
  const pin = usePin();
  const { key, search } = useLocation();
  const first = pin && pin !== "start" ? pinHome(pin) : start ? "/start" : null;
  return first && key === "default" && !search ? <Navigate to={first} replace /> : <ChatPage />;
}

export function App() {
  const location = useLocation();
  const status = useApp((s) => s.status);
  const pairingError = useApp((s) => s.pairingError);
  const hasData = useApp((s) => s.runtime !== null);
  const canvas = useApp((s) => s.settings.canvas === true);
  const pluginPages = usePluginPages();
  const completed = useApp((s) => s.setup.completed);
  const plugins = useApp((s) => s.plugins);
  const connectApp = useApp((s) => s.connectApp);
  const modelDialog = useApp((s) => s.modelDialog);
  const setupOtherApp = useApp((s) => s.setupOtherApp);
  const voiceFor = useApp((s) => s.voiceFor);
  const reviewing = useApp((s) => s.skillReview !== null);
  const handedId = useApp((s) => s.handedId);
  const enabledPluginIds = new Set(plugins.filter((p) => p.state === "ready").map((p) => p.id));
  useAppearance();

  useEffect(() => {
    void useApp.getState().init();
    const onHash = () => {
      if (/(?:^#|&)[kf]=/.test(window.location.hash)) void useApp.getState().init();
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

  if (status === "locked") return <><Splash locked pairingError={pairingError} />{pageApp}</>;
  if (!hasData) return <Splash offline={status === "offline"} />;

  const routeResetKey = `${location.pathname}${location.search}`;

  return (
    <>
      {pageApp}
      <ErrorBoundary resetKey={routeResetKey}>
        <Routes>
          <Route path="/setup" element={<Suspense fallback={<PageFallback />}><Setup /></Suspense>} />
          <Route element={completed ? <Shell /> : <Navigate to="/setup" replace />}>
            <Route index element={<Home />} />
            <Route path="chat/:chatId" element={<ChatPage />} />
            <Route path="projects/:projectId" element={<Suspense fallback={<PageFallback />}><ProjectPage /></Suspense>} />
            <Route path="canvas/:dockId" element={canvas ? <Suspense fallback={<PageFallback />}><DockPage /></Suspense> : <Navigate to="/canvas" replace />} />
            {pluginPages.map(({ id, path, Page }) => <Route key={id} path={path} element={<Suspense fallback={<PageFallback />}><Page /></Suspense>} />)}
            <Route path="settings" element={<Suspense fallback={<PageFallback />}><SettingsPage /></Suspense>} />
            {/* Start and every page that can be a tab beside it. An address that is none of them goes to a new chat. */}
            <Route path="*" element={<Suspense fallback={<PageFallback />}><Hub /></Suspense>} />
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
      {reviewing && (
        <OverlayErrorBoundary onError={() => useApp.getState().set({ skillReview: null })}>
          <Suspense fallback={null}>
            <SkillReview />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {handedId && completed && (
        <OverlayErrorBoundary onError={() => useApp.getState().set({ handedId: null })}>
          <Suspense fallback={null}>
            <HandedFiles key={handedId} id={handedId} />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {/* Loads right after startup, open or not, so the first letters typed after the shortcut are never lost. */}
      <OverlayErrorBoundary onError={() => useApp.getState().set({ paletteOpen: false })}>
        <Suspense fallback={null}>
          <CommandPalette />
        </Suspense>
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
