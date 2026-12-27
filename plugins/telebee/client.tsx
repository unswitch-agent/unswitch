import { ExternalLink, Phone } from "lucide-react";
import { Suspense, useId, useState } from "react";
import type { TelebeeStatus } from "@shared/telebee";
import { lazyImport } from "@/design/ErrorBoundary";
import { Button, SecretInput, Spinner } from "@/design/ui";
import { PluginReadPermissionsControl } from "@/features/connections/PluginReadPermissionsControl";
import { SignInOnComputer } from "@/features/connections/SignInOnComputer";
import { revealPluginStatus, usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { isOnHost } from "@/lib/onHost";
import { registerPluginSettings } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";

const TelebeeGroupsPanel = lazyImport(() => import("./TelebeeGroupsPanel"), (m) => m.TelebeeGroupsPanel);
const TelebeeInboundPanel = lazyImport(() => import("./TelebeeInboundPanel"), (m) => m.TelebeeInboundPanel);
const TelebeeOutboundPanel = lazyImport(() => import("./TelebeeOutboundPanel"), (m) => m.TelebeeOutboundPanel);

const BASE = "/plugins/telebee";
const load = () => apiRequest<TelebeeStatus>("GET", `${BASE}/status`);

function TelebeeSettings() {
  const t = useT();
  const plugin = useApp((s) => s.plugins.find((p) => p.id === "telebee"));
  const { status, setStatus, fallback, reload } = usePluginStatus(load, [plugin], undefined, t("connections.checkError"));
  const keyFieldId = useId();
  const [showKeyForm, setShowKeyForm] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  if (!status) return fallback;

  const startOAuth = async (again = false) => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await apiRequest<{ authorizeUrl: string }>("POST", `${BASE}/oauth/start`, { again });
      window.open(res.authorizeUrl, "_blank", "noopener,noreferrer");
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const cancelOAuth = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setStatus(await apiRequest<TelebeeStatus>("DELETE", `${BASE}/oauth/pending`));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const submitApiKey = async () => {
    const cleaned = apiKey.trim();
    if (!cleaned) return;
    setBusy(true);
    setError(undefined);
    try {
      setApiKey("");
      const next = await apiRequest<TelebeeStatus>("POST", `${BASE}/api-key`, { apiKey: cleaned });
      setStatus(next);
      setShowKeyForm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setStatus(await apiRequest<TelebeeStatus>("DELETE", `${BASE}/connection`));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const updatePolicy = async (readPolicy: TelebeeStatus["readPolicy"]) => {
    setBusy(true);
    setError(undefined);
    try {
      setStatus(await apiRequest<TelebeeStatus>("PATCH", BASE + "/permissions", { readPolicy, readVersion: status.readVersion }));
    } catch {
      setError(t("common.actionFailed"));
      reload();
    } finally {
      setBusy(false);
    }
  };

  const revokeDisclosure = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await apiRequest("DELETE", `${BASE}/disclosure`);
      reload();
    } catch {
      setError(t("common.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const ready = plugin?.state === "ready";

  return (
    <div className="space-y-3 text-sm leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
      <div className="flex items-start gap-2">
        <Phone className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
        <p>{t("telebee.intro")}</p>
      </div>

      {status.connected ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-sunken/50 px-3 py-2">
            <div className="space-y-0.5 text-xs text-ink">
              <div className="font-medium">
                {status.authMode === "oauth" ? t("telebee.connectedOAuth") : t("telebee.connectedKey", { prefix: status.keyPrefix ?? "" })}
              </div>
              <div className="text-ink-2">
                {status.inboundCapable
                  ? t("telebee.inboundReady", { number: status.reservedNumber ?? status.answeringNumbers?.[0] ?? "active" })
                  : t("telebee.outboundOnly")}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {status.authMode === "api-key" && isOnHost() && (
                <Button disabled={busy || !ready} onClick={() => void startOAuth(true)}>{t("telebee.switchOAuth")}</Button>
              )}
              <Button disabled={busy} onClick={() => void disconnect()}>{t("connections.disconnect")}</Button>
            </div>
          </div>

          {status.authMode === "api-key" && !isOnHost() && <p className="text-xs">{t("telebee.oauthOnComputer")}</p>}

          {status.problem && (
            <p role="alert" className="text-xs text-bad">
              {t(status.problem === "poll" ? "telebee.problemPoll" : status.problem === "auth" ? "telebee.problemAuth" : "telebee.problemDelivery")}
            </p>
          )}

          <PluginReadPermissionsControl
            perChat
            label={t("messaging.reads", { name: "Telebee" })}
            hint={t("messaging.readHint")}
            disabled={busy || !ready}
            value={status.readPolicy}
            onChange={(readPolicy) => void updatePolicy(readPolicy)}
          />

          {status.disclosurePolicy === "trust" && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line px-3 py-2 text-xs">
              <span>{t("telebee.disclosureTrusted")}</span>
              <Button disabled={busy} onClick={() => void revokeDisclosure()}>{t("telebee.revokeTrust")}</Button>
            </div>
          )}

          <Suspense fallback={<Spinner />}>
            <TelebeeOutboundPanel status={status} disabled={busy || !ready} onStatus={setStatus} />
            <TelebeeInboundPanel status={status} disabled={busy || !ready} onStatus={setStatus} />
            {status.inboundCapable && <TelebeeGroupsPanel disabled={busy || !ready} />}
          </Suspense>
        </>
      ) : !ready ? (
        <p>{t("telebee.enableFirst")}</p>
      ) : status.signIn === "waiting" ? (
        <div className="space-y-2">
          <p>{t("telebee.waitingOAuth")}</p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => reload()}>{t("telebee.checkStatus")}</Button>
            <Button disabled={busy} onClick={() => void cancelOAuth()}>{t("common.cancel")}</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {!isOnHost() && <SignInOnComputer name="Telebee" />}
          <div className="flex flex-wrap items-center gap-2">
            {isOnHost() && <Button variant="primary" disabled={busy} loading={busy} onClick={() => void startOAuth(false)}>
              {t("telebee.signIn")}
            </Button>}
            <a
              className="inline-flex items-center gap-1 text-xs text-accent underline underline-offset-2"
              target="_blank"
              rel="noopener noreferrer"
              href="https://telebee.ai"
            >
              telebee.ai <ExternalLink className="size-3.5 shrink-0" aria-hidden />
            </a>
          </div>
          <p className="text-xs text-ink-3">{t("telebee.oauthHint")}</p>

          <button
            type="button"
            className="text-xs font-medium text-accent underline underline-offset-2"
            onClick={() => setShowKeyForm((v) => !v)}
          >
            {showKeyForm ? t("telebee.hideApiKey") : t("telebee.useApiKey")}
          </button>

          {showKeyForm && (
            <div className="space-y-2 rounded-xl bg-sunken p-3">
              <label htmlFor={keyFieldId} className="block text-xs font-medium text-ink">{t("telebee.apiKeyLabel")}</label>
              <SecretInput
                id={keyFieldId}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                disabled={busy}
                maxLength={220}
              />
              <Button disabled={busy || !apiKey.trim()} loading={busy} onClick={() => void submitApiKey()}>
                {t("telebee.saveApiKey")}
              </Button>
            </div>
          )}
        </div>
      )}

      {error && <p ref={revealPluginStatus} role="alert" className="text-xs text-bad">{error}</p>}
    </div>
  );
}

registerPluginSettings("telebee", TelebeeSettings);
