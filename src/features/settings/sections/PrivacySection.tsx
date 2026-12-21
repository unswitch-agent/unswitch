import { ModelContextPermissions } from "@/features/connections/ModelContextPermissions";
import { SavedPermissions } from "@/features/chat/DispatchPermissions";
import { DisclosureModel } from "@/features/settings/DisclosureModel";
import type { KeyringBackend } from "@shared/types";
import { Check, Copy, ExternalLink, Link2, LogOut, RotateCcw, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { Button, buttonClass, Card, LinkButton, Notice, SectionTitle, SettingRow, StatusPill, Switch } from "@/design/ui";
import { BuiltInConnectorLinks } from "@/features/connections/BuiltInConnectors";
import { FolderShare } from "@/features/folders/FolderShare";
import { ApiError, api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { encodeQrMatrix, qrToSvgPath } from "@/lib/qr";
import { attempt, useApp } from "@/lib/store";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { Section } from "./SectionFrame";

interface PairSetupError {
  code?: string;
  message: string;
  actionUrl?: string;
  command?: string;
}

const ALLOWED_OPERATOR_COMMAND = "sudo tailscale set --operator=$USER";
const AUTO_POLL_CODES = new Set(["not_installed", "not_connected", "needs_login", "https_disabled"]);
const PAIR_POLL_INTERVAL_MS = 2500;
const PAIR_POLL_MAX_MS = 5 * 60_000;

function safeTailscaleActionUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return undefined;
    if (parsed.hostname !== "tailscale.com" && parsed.hostname !== "login.tailscale.com") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function tailscaleSetupMessageKey(code?: string, hasActionUrl = false): MessageKey | null {
  switch (code) {
    case "not_installed":
      return "settings.privacy.pairSetupNotInstalled";
    case "needs_login":
      return hasActionUrl ? "settings.privacy.pairSetupNeedsLogin" : "settings.privacy.pairSetupNeedsLoginApp";
    case "https_disabled":
      return "settings.privacy.pairSetupHttpsDisabled";
    case "operator_required":
      return "settings.privacy.pairSetupOperatorRequired";
    case "not_connected":
      return "settings.privacy.pairSetupNotConnected";
    default:
      return null;
  }
}

function tailscaleActionLabelKey(code?: string): MessageKey {
  if (code === "not_installed") return "settings.privacy.pairSetupDownload";
  if (code === "https_disabled" || code === "cert_failed") return "settings.privacy.pairSetupEnableHttps";
  return "settings.privacy.pairSetupSignIn";
}

const KEYRING_LABEL: Record<KeyringBackend, MessageKey> = {
  env: "settings.privacy.keyring.env",
  "macos-keychain": "settings.privacy.keyring.macos",
  "linux-secret-service": "settings.privacy.keyring.linux",
  "windows-dpapi": "settings.privacy.keyring.windows",
  "file-fallback": "settings.privacy.keyring.fileFallback",
};

export function PrivacySection() {
  const t = useT();
  const settings = useApp((s) => s.settings);
  const runtime = useApp((s) => s.runtime);
  const patch = useApp((s) => s.patchSettings);
  const toast = useApp((s) => s.toast);
  const [pairUrl, setPairUrl] = useState<string | null>(null);
  const [pairTtlMs, setPairTtlMs] = useState<number>(60_000);
  const [pairSetupError, setPairSetupError] = useState<PairSetupError | null>(null);
  const { copied, copy: copyPairUrl, reset: resetCopied } = useCopyFeedback(2000);
  const { copied: copiedCommand, copy: copyPairCommand, reset: resetCopiedCommand } = useCopyFeedback(2000);
  const [retryOnFocus, setRetryOnFocus] = useState(false);
  const [generatingPair, setGeneratingPair] = useState(false);
  const [busy, setBusy] = useState(false);
  const pollInFlightRef = useRef(false);
  const generatePairRef = useRef<() => Promise<void>>(async () => {});

  const qrSvg = useMemo(() => {
    if (!pairUrl) return null;
    try {
      return qrToSvgPath(encodeQrMatrix(pairUrl));
    } catch {
      return null;
    }
  }, [pairUrl]);

  useEffect(() => {
    if (!pairUrl) return;
    const timer = window.setTimeout(() => { setPairUrl(null); resetCopied(); }, pairTtlMs);
    return () => window.clearTimeout(timer);
  }, [pairUrl, pairTtlMs, resetCopied]);

  const savedWebCount = settings.webPermissions?.filter(p => "value" in p).length ?? 0;
  const forgetSavedWeb = async () => {
    setBusy(true);
    try {
      const updated = await attempt(api.forgetSavedWebPermissions);
      if (updated) useApp.getState().set({ settings: updated });
    } finally { setBusy(false); }
  };

  const handleGeneratePair = async () => {
    setGeneratingPair(true);
    setRetryOnFocus(false);
    setPairSetupError(null);
    try {
      const res = await api.createPairingLink();
      setPairUrl(res.url);
      setPairTtlMs(Math.max(10_000, (res.expiresInSeconds ?? 60) * 1000));
      resetCopied();
    } catch (error) {
      setPairUrl(null);
      if (error instanceof ApiError && error.status === 409) {
        const data = error.data ?? {};
        setPairSetupError({
          code: error.code,
          message: error.message,
          actionUrl: safeTailscaleActionUrl(data.actionUrl),
          command: data.command === ALLOWED_OPERATOR_COMMAND ? ALLOWED_OPERATOR_COMMAND : undefined,
        });
        resetCopiedCommand();
      } else {
        toast(error instanceof ApiError && error.message ? error.message : t("settings.privacy.sessionsError"), "bad");
      }
    } finally {
      setGeneratingPair(false);
    }
  };
  generatePairRef.current = handleGeneratePair;

  const pairCode = pairSetupError?.code;
  useEffect(() => {
    if (!pairCode || pairUrl) return;
    if (AUTO_POLL_CODES.has(pairCode)) {
      let cancelled = false;
      const deadline = Date.now() + PAIR_POLL_MAX_MS;
      const checkStatus = async () => {
        if (cancelled || pollInFlightRef.current || Date.now() >= deadline) return;
        pollInFlightRef.current = true;
        try {
          const status = await api.tailscaleStatus();
          if (cancelled) return;
          if (status.ready || (!status.code && Boolean(status.hostname))) {
            pollInFlightRef.current = false;
            await generatePairRef.current();
            return;
          }
          const nextActionUrl = safeTailscaleActionUrl(status.actionUrl);
          const nextCommand = status.command === ALLOWED_OPERATOR_COMMAND ? ALLOWED_OPERATOR_COMMAND : undefined;
          setPairSetupError((prev) => {
            if (!prev) return prev;
            if (
              prev.code === status.code &&
              prev.actionUrl === nextActionUrl &&
              prev.command === nextCommand &&
              (!status.error || prev.message === status.error)
            ) {
              return prev;
            }
            return {
              code: status.code,
              message: status.error || prev.message,
              actionUrl: nextActionUrl,
              command: nextCommand,
            };
          });
        } catch {
          // Transient poll errors retry quietly on next tick or focus.
        } finally {
          pollInFlightRef.current = false;
        }
      };

      const intervalId = window.setInterval(() => {
        if (Date.now() >= deadline) {
          window.clearInterval(intervalId);
          return;
        }
        void checkStatus();
      }, PAIR_POLL_INTERVAL_MS);
      const onFocus = () => {
        void checkStatus();
      };
      const onVisibility = () => {
        if (document.visibilityState === "visible") void checkStatus();
      };
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onVisibility);
      return () => {
        cancelled = true;
        window.clearInterval(intervalId);
        window.removeEventListener("focus", onFocus);
        document.removeEventListener("visibilitychange", onVisibility);
      };
    }

    if (retryOnFocus && (pairCode === "cert_failed" || pairCode === "operator_required")) {
      const triggerOnce = () => {
        setRetryOnFocus(false);
        void generatePairRef.current();
      };
      const onVisibility = () => {
        if (document.visibilityState === "visible") triggerOnce();
      };
      window.addEventListener("focus", triggerOnce);
      document.addEventListener("visibilitychange", onVisibility);
      return () => {
        window.removeEventListener("focus", triggerOnce);
        document.removeEventListener("visibilitychange", onVisibility);
      };
    }
  }, [pairCode, pairSetupError?.actionUrl, pairUrl, retryOnFocus]);

  const handleCopyPair = async () => {
    if (!pairUrl) return;
    if (await copyPairUrl(pairUrl)) toast(t("settings.privacy.pairCopied"), "ok");
    else toast(t("settings.advanced.copyFailed"), "bad");
  };

  const handleCopyCommand = async () => {
    if (!pairSetupError?.command) return;
    if (await copyPairCommand(pairSetupError.command)) {
      if (pairSetupError.code === "operator_required") setRetryOnFocus(true);
      toast(t("settings.privacy.pairCommandCopied"), "ok");
    } else {
      toast(t("settings.advanced.copyFailed"), "bad");
    }
  };

  const handleRevokeOthers = async () => {
    setBusy(true);
    try {
      const res = await api.revokeOtherSessions();
      toast(
        res.revoked > 0
          ? t("settings.privacy.revokedOthersToast", { count: res.revoked })
          : t("settings.privacy.noOtherSessionsToast"),
        "ok",
      );
    } catch {
      toast(t("settings.privacy.sessionsError"), "bad");
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    try {
      await api.logoutSession();
    } catch {
      // Clear local session state and drafts even if the server already revoked the session or is offline.
    } finally {
      useApp.getState().clearSensitiveState();
      setBusy(false);
    }
  };

  return (
    <Section title={t("settings.nav.privacy")} description={t("settings.privacy.desc")}>
      <div>
        <SectionTitle hint={t("settings.privacy.foldersHint")}>{t("settings.privacy.foldersTitle")}</SectionTitle>
        <FolderShare />
      </div>

      <ModelContextPermissions />
      <SavedPermissions />

      {runtime?.launchSecretWarning && (
        <Notice tone="warn" title={t("settings.privacy.launchEnvironmentTitle")} icon={<TriangleAlert className="size-4" />}>
          {t("settings.privacy.launchEnvironmentBody")}
        </Notice>
      )}

      {runtime?.isolation && runtime.isolation.state !== "enforced" && (
        <Notice tone="warn" title={t("settings.privacy.isolationOffTitle")} icon={<TriangleAlert className="size-4" />}>
          {t("settings.privacy.isolationOffBody")}
        </Notice>
      )}

      <Card className="divide-y divide-line">
        <DisclosureModel />
        {runtime && (
          <SettingRow
            title={t("settings.privacy.keyringTitle")}
            description={
              runtime.keyring === "file-fallback"
                ? t("settings.privacy.keyringFallbackDesc")
                : t("settings.privacy.keyringDesc")
            }
          >
            <StatusPill tone={runtime.keyring === "file-fallback" ? "warn" : "ok"}>{t(KEYRING_LABEL[runtime.keyring])}</StatusPill>
          </SettingRow>
        )}
        <SettingRow title={t("settings.privacy.reviewTitle")} description={t("settings.privacy.reviewDesc")}>
          <Link to="/connections" className={buttonClass()}>
            {t("settings.privacy.manageConnections")}
          </Link>
        </SettingRow>
        <SettingRow title={t("settings.privacy.techTitle")} description={t("settings.privacy.techDesc")}>
          <Switch checked={settings.showTechnicalDetails} onChange={(v) => void patch({ showTechnicalDetails: v })} label={t("settings.privacy.techTitle")} />
        </SettingRow>
      </Card>

      <div>
        <SectionTitle hint={settings.webPermissions?.some(p => p.kind === "searches") ? t("web.permissions.broadSearch", { tool: t("web.connectors.web_search") }) : undefined}>{t("web.permissions.title")}</SectionTitle>
        <BuiltInConnectorLinks />
        {savedWebCount > 0 && (
          <SettingRow title={t("web.permissions.saved", { count: savedWebCount })} description={t("web.permissions.forgetHint")}>
            <Button className="h-auto! min-h-10 max-w-full whitespace-normal! py-2" disabled={busy} onClick={() => void forgetSavedWeb()}>{t("web.permissions.forget")}</Button>
          </SettingRow>
        )}
      </div>

      <div>
        <SectionTitle hint={t("settings.privacy.sessionsHint")}>{t("settings.privacy.sessionsTitle")}</SectionTitle>
        <Card className="divide-y divide-line">
          <div className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1 basis-52">
                <p className="text-sm font-medium text-ink">{t("settings.privacy.pairTitle")}</p>
                <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("settings.privacy.pairDesc")}</p>
              </div>
              <Button className="h-auto! min-h-10 max-w-full whitespace-normal! py-2" variant="secondary" onClick={() => void handleGeneratePair()} disabled={busy || generatingPair}>
                <Link2 className="size-4" aria-hidden />
                {generatingPair ? t("settings.privacy.pairButtonBusy") : t("settings.privacy.pairButton")}
              </Button>
            </div>
            {pairUrl && (
              <div className="flex flex-col gap-3 rounded-xl border border-line bg-sunken/40 p-3 sm:flex-row sm:items-start">
                {qrSvg && (
                  <div className="shrink-0 self-start rounded-xl border border-line bg-white p-2.5 shadow-xs">
                    <svg
                      viewBox={qrSvg.viewBox}
                      className="size-36"
                      role="img"
                      aria-label={t("settings.privacy.pairQrAlt")}
                      shapeRendering="crispEdges"
                    >
                      <path d={qrSvg.path} fill="#000000" />
                    </svg>
                  </div>
                )}
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-2 rounded-xl bg-sunken px-3 py-2">
                    <code className="min-w-0 flex-1 break-all text-xs text-ink-2">{pairUrl}</code>
                    <Button variant="ghost" size="sm" onClick={() => void handleCopyPair()}>
                      {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                      {copied ? t("common.copied") : t("common.copy")}
                    </Button>
                  </div>
                  <p className="text-xs leading-relaxed text-ink-3">{t("settings.privacy.pairHttpsNote")}</p>
                </div>
              </div>
            )}
            {pairSetupError && (() => {
              const msgKey = tailscaleSetupMessageKey(pairSetupError.code, Boolean(pairSetupError.actionUrl));
              const description = msgKey ? t(msgKey) : pairSetupError.message;
              const showWaiting = AUTO_POLL_CODES.has(pairSetupError.code ?? "") || retryOnFocus;
              return (
                <Notice tone="warn" title={t("settings.privacy.pairSetupTitle")} icon={<TriangleAlert className="size-4" />}>
                  <div className="space-y-2.5">
                    <p>{description}</p>
                    {pairSetupError.command && (
                      <div className="flex flex-wrap items-center gap-2 rounded-lg bg-surface/80 px-2.5 py-1.5">
                        <code className="min-w-0 flex-1 overflow-x-auto text-xs text-ink">{pairSetupError.command}</code>
                        <Button variant="ghost" size="sm" onClick={() => void handleCopyCommand()}>
                          {copiedCommand ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                          {copiedCommand ? t("common.copied") : t("common.copy")}
                        </Button>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      {pairSetupError.actionUrl && (
                        <LinkButton
                          href={pairSetupError.actionUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            if (pairSetupError.code === "cert_failed") setRetryOnFocus(true);
                          }}
                        >
                          <ExternalLink className="size-3.5" aria-hidden />
                          {t(tailscaleActionLabelKey(pairSetupError.code))}
                        </LinkButton>
                      )}
                      <Button variant="secondary" size="sm" onClick={() => void handleGeneratePair()} disabled={busy || generatingPair}>
                        <RotateCcw className="size-3.5" aria-hidden />
                        {t("settings.privacy.pairSetupTryAgain")}
                      </Button>
                    </div>
                    {showWaiting && <p className="text-xs text-ink-3">{t("settings.privacy.pairSetupWaiting")}</p>}
                  </div>
                </Notice>
              );
            })()}
          </div>
          <SettingRow title={t("settings.privacy.revokeOthersTitle")} description={t("settings.privacy.revokeOthersDesc")}>
            <Button variant="secondary" onClick={() => void handleRevokeOthers()} disabled={busy}>
              {t("settings.privacy.revokeOthersButton")}
            </Button>
          </SettingRow>
          <SettingRow title={t("settings.privacy.signOutTitle")} description={t("settings.privacy.signOutDesc")}>
            <Button variant="secondary" onClick={() => void handleSignOut()} disabled={busy}>
              <LogOut className="size-4" aria-hidden />
              {t("settings.privacy.signOutButton")}
            </Button>
          </SettingRow>
        </Card>
      </div>
    </Section>
  );
}
