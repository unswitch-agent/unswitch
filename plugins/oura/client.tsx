import { ConnectionActions } from "@/features/connections/ConnectionActions";
import { HealthPermissionsControl } from "@/features/connections/HealthPermissionsControl";
// Oura Ring plugin client settings & guided OAuth 2.0 setup panel.
// Registers into the plugin UI slot rendered inside SkillDetails.

import { Check, ChevronRight, CircleAlert, CircleCheck, Copy, ExternalLink, KeyRound, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useId, useState } from "react";
import { Button, cn, SecretInput, Spinner, TextInput } from "@/design/ui";
import { useOAuthPolling } from "@/features/connections/useOAuthPolling";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { safeExternalUrl } from "@/lib/safeUrl";
import { attempt, useApp } from "@/lib/store";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { useFocusReload } from "@/lib/useFocusReload";
import type { OuraStatus } from "./types";

const ouraApi = {
  status: () => apiRequest<OuraStatus>("GET", "/plugins/oura/status"),
  startOAuth: (body: { clientId?: string; clientSecret?: string }) =>
    apiRequest<{ authorizeUrl: string; redirectUri: string; status: OuraStatus }>("POST", "/plugins/oura/oauth/start", body),
  saveManualToken: (token: string) => apiRequest<OuraStatus>("POST", "/plugins/oura/token", { token }),
  test: () => apiRequest<OuraStatus>("POST", "/plugins/oura/test"),
  disconnect: (clearClient = false) =>
    apiRequest<OuraStatus>("DELETE", `/plugins/oura/connection${clearClient ? "?clearClient=1" : ""}`),
};

function OuraSettingsPanel() {
  const t = useT();
  const settings = useApp((s) => s.settings);
  const pluginRecord = useApp((s) => s.plugins.find((p) => p.id === "oura"));
  const enabled = !pluginRecord || pluginRecord.state === "ready";
  const [status, setStatus] = useState<OuraStatus | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [manualToken, setManualToken] = useState("");
  const [reconfiguring, setReconfiguring] = useState(false);
  const [pendingAuthUrl, setPendingAuthUrl] = useState<string | null>(null);
  const { copied: copiedUri, copy: copyUri } = useCopyFeedback(1800);
  const [busy, setBusy] = useState<"oauth" | "token" | "test" | "disconnect" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const clientIdInputId = useId();
  const clientSecretInputId = useId();
  const manualTokenInputId = useId();

  const fetchStatus = useCallback(async (isActive: () => boolean) => {
    setLoadError(false);
    try {
      const s = await ouraApi.status();
      if (!isActive()) return;
      setStatus(s);
      if (s.clientId) setClientId((prev) => prev || s.clientId || "");
      if (s.connected) {
        setPendingAuthUrl(null);
        setReconfiguring(false);
      }
    } catch {
      if (isActive()) setLoadError(true);
    }
  }, []);

  useFocusReload(
    (isActive) => {
      void fetchStatus(isActive);
    },
    [pluginRecord, settings, fetchStatus],
  );

  // Reuse bounded OAuth polling (with 6-min timeout) while waiting for Oura consent in the browser tab.
  useOAuthPolling({
    active: Boolean(pendingAuthUrl),
    intervalMs: 2500,
    pollOnFocus: true,
    onPoll: async () => {
      const s = await ouraApi.status().catch(() => null);
      if (!s) return;
      setStatus(s);
      if (s.connected) {
        setPendingAuthUrl(null);
        setReconfiguring(false);
        setClientSecret("");
        useApp.getState().toast(t("oura.toastConnected"), "ok");
      }
    },
    onTimeout: () => {
      setPendingAuthUrl(null);
    },
  });

  if (!status) {
    if (loadError) {
      return (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-sunken/50 px-3.5 py-2.5 text-xs text-ink-2">
          <span>{t("skills.details.loadFailed")}</span>
          <Button size="sm" icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={() => void fetchStatus(() => true)}>
            {t("skills.details.retry")}
          </Button>
        </div>
      );
    }
    return (
      <div className="flex items-center gap-2 py-2 text-xs text-ink-3" role="status" aria-live="polite">
        <Spinner className="size-4" />
        <span>{t("common.loading")}</span>
      </div>
    );
  }

  const connected = status.connected;
  const showSetup = !connected || reconfiguring;
  const canStartWithSaved = status.hasClientCredentials && !clientSecret.trim() && (!clientId.trim() || clientId.trim() === status.clientId);
  const canSubmitOAuth = canStartWithSaved || (clientId.trim().length >= 6 && clientSecret.trim().length >= 8);

  const copyRedirectUri = async () => {
    await copyUri(status.redirectUri);
  };

  const startOAuth = async () => {
    setBusy("oauth");
    setProblem(null);
    try {
      const payload = canStartWithSaved
        ? {}
        : { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
      const res = await ouraApi.startOAuth(payload);
      setStatus(res.status);
      const safeAuthUrl = safeExternalUrl(res.authorizeUrl);
      if (!safeAuthUrl) throw new Error(t("oura.errorFallback"));
      setPendingAuthUrl(safeAuthUrl);
      window.open(safeAuthUrl, "_blank", "noopener,noreferrer");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("oura.errorFallback"));
    } finally {
      setBusy(null);
    }
  };

  const saveManualToken = async () => {
    if (!manualToken.trim()) return;
    setBusy("token");
    setProblem(null);
    try {
      const updated = await ouraApi.saveManualToken(manualToken.trim());
      setStatus(updated);
      setManualToken("");
      setPendingAuthUrl(null);
      setReconfiguring(false);
      useApp.getState().toast(t("oura.toastConnected"), "ok");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("oura.errorFallback"));
    } finally {
      setBusy(null);
    }
  };

  const testConnection = async () => {
    setBusy("test");
    setProblem(null);
    try {
      const updated = await ouraApi.test();
      setStatus(updated);
      useApp.getState().toast(t("oura.toastTested"), "ok");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("oura.errorFallback"));
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (clearClient = false) => {
    setBusy("disconnect");
    setProblem(null);
    const updated = await attempt(() => ouraApi.disconnect(clearClient));
    setBusy(null);
    if (!updated) return;
    setStatus(updated);
    if (clearClient) {
      setClientId("");
      setClientSecret("");
    }
    setPendingAuthUrl(null);
    setReconfiguring(false);
    useApp.getState().toast(t("oura.toastDisconnected"), "ok");
  };

  const steps = [t("oura.step1"), t("oura.step2"), t("oura.step3"), t("oura.step4")];

  return (
    <section className="space-y-3.5">
      <div>
        <h3 className="text-sm font-semibold text-ink">{t("oura.sectionTitle")}</h3>
        <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("oura.sectionHint")}</p>
      </div>

      {connected && (
        <div className="rounded-2xl border border-line bg-surface px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-sm font-medium text-ink">
                <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
                <span className="truncate">
                  {status.email
                    ? t("oura.connectedEmail", { email: status.email })
                    : status.tokenHint
                      ? t("oura.connectedHint", { hint: status.tokenHint.replace(/•/g, "") })
                      : t("oura.connected")}
                </span>
              </p>
              <p className="mt-0.5 text-xs text-ink-3">
                {status.hasRefreshToken ? t("oura.modeOAuthAutoRefresh") : t("oura.modeManualToken")}
              </p>
            </div>
            <ConnectionActions
              busy={busy !== null}
              testing={busy === "test"}
              testLabel={t(busy === "test" ? "oura.testing" : "oura.testConnection")}
              editLabel={t(reconfiguring ? "common.cancel" : "oura.reconnect")}
              removeLabel={t("oura.disconnect")}
              onTest={() => void testConnection()}
              onRemove={() => void disconnect()}
              onEdit={() => {
                setReconfiguring((v) => !v);
                setProblem(null);
              }}
            />
          </div>
        </div>
      )}

      {showSetup && (
        <div className="space-y-4 rounded-2xl border border-line bg-surface p-4">
          <div className="rounded-xl bg-sunken/70 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                <KeyRound className="size-3.5 text-accent" aria-hidden />
                {t("oura.guideTitle")}
              </p>
              {safeExternalUrl(status.developerPortalUrl) && (
                <a
                  href={safeExternalUrl(status.developerPortalUrl)!}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white shadow-xs transition-opacity hover:opacity-90"
                >
                  {t("oura.openPortal")}
                  <ExternalLink className="size-3.5" aria-hidden />
                </a>
              )}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-ink-3">{t("oura.patRetiredNote")}</p>
            <ol className="mt-2.5 space-y-1.5 text-[0.8125rem] leading-relaxed text-ink-2">
              {steps.map((step, i) => (
                <li key={step} className="flex items-start gap-2">
                  <span className="mt-0.5 grid size-4.5 shrink-0 place-items-center rounded-full bg-surface text-[0.6875rem] font-semibold text-ink-2 ring-1 ring-line">
                    {i + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>

            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-2">
              <span className="text-[0.6875rem] font-medium text-ink-3">{t("oura.redirectUriLabel")}</span>
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink">{status.redirectUri}</code>
              <button
                type="button"
                onClick={() => void copyRedirectUri()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-accent transition-colors hover:bg-hover"
              >
                {copiedUri ? <Check className="size-3.5 text-ok" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                {copiedUri ? t("common.copied") : t("common.copy")}
              </button>
            </div>
          </div>

          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void startOAuth();
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor={clientIdInputId} className="mb-1.5 block text-xs font-medium text-ink-2">
                  {t("oura.clientIdLabel")}
                </label>
                <TextInput
                  id={clientIdInputId}
                  value={clientId}
                  onChange={(e) => {
                    setClientId(e.target.value);
                    setProblem(null);
                  }}
                  placeholder={t("oura.clientIdPlaceholder")}
                  autoComplete="off"
                />
              </div>
              <div>
                <label htmlFor={clientSecretInputId} className="mb-1.5 block text-xs font-medium text-ink-2">
                  {t("oura.clientSecretLabel")}
                </label>
                <SecretInput
                  id={clientSecretInputId}
                  value={clientSecret}
                  onChange={(e) => {
                    setClientSecret(e.target.value);
                    setProblem(null);
                  }}
                  placeholder={status.hasClientCredentials ? t("oura.clientSecretSavedPlaceholder") : t("oura.clientSecretPlaceholder")}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="primary" disabled={busy !== null || !canSubmitOAuth}>
                {busy === "oauth" ? (
                  <>
                    <Spinner className="text-white" />
                    {t("oura.startingSignIn")}
                  </>
                ) : canStartWithSaved ? (
                  t("oura.signInWithSaved")
                ) : (
                  t("oura.saveAndSignIn")
                )}
              </Button>
              {status.hasClientCredentials && (
                <Button type="button" variant="ghost" size="sm" onClick={() => void disconnect(true)} disabled={busy !== null}>
                  {t("oura.clearCredentials")}
                </Button>
              )}
            </div>

            {pendingAuthUrl && safeExternalUrl(pendingAuthUrl) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent-soft/40 px-3.5 py-2.5 text-xs text-ink">
                <span className="inline-flex items-center gap-2">
                  <Spinner />
                  <span>{t("oura.waitingForBrowser")}</span>
                </span>
                <a
                  href={safeExternalUrl(pendingAuthUrl)!}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                >
                  {t("oura.reopenConsent")}
                  <ExternalLink className="size-3" aria-hidden />
                </a>
              </div>
            )}

            <p className="flex items-start gap-1.5 text-xs leading-relaxed text-ink-3">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-ok" aria-hidden />
              <span>{t("oura.securityNote")}</span>
            </p>
          </form>

          <details className="group border-t border-line pt-3">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-ink-3 transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 transition-transform duration-150 group-open:rotate-90" aria-hidden />
              {t("oura.manualTokenToggle")}
            </summary>
            <form
              className="mt-2.5 flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void saveManualToken();
              }}
            >
              <div className="min-w-0 flex-1 basis-56">
                <label htmlFor={manualTokenInputId} className="sr-only">
                  {t("oura.manualTokenLabel")}
                </label>
                <SecretInput
                  id={manualTokenInputId}
                  value={manualToken}
                  onChange={(e) => {
                    setManualToken(e.target.value);
                    setProblem(null);
                  }}
                  placeholder={t("oura.manualTokenPlaceholder")}
                />
              </div>
              <Button type="submit" size="sm" variant="secondary" disabled={busy !== null || manualToken.trim().length < 16}>
                {busy === "token" ? t("oura.verifying") : t("oura.saveToken")}
              </Button>
            </form>
          </details>
        </div>
      )}

      <HealthPermissionsControl
        provider="oura"
        providerName={pluginRecord?.name ?? "Oura Ring"}
        connected={connected}
        enabled={enabled}
        readPolicy={status.readPolicy}
        scheduledReadPolicy={status.scheduledReadPolicy}
        disabled={busy !== null}
        onPolicyChange={(next) => setStatus((cur) => (cur ? { ...cur, ...next } : cur))}
        onError={setProblem}
      />

      {problem && (
        <p className={cn("flex items-start gap-2 rounded-xl bg-bad-soft px-3.5 py-2.5 text-sm text-ink")} role="alert">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad" aria-hidden />
          <span>{problem}</span>
        </p>
      )}
    </section>
  );
}

registerPluginSettings("oura", OuraSettingsPanel);
