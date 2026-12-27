import { CircleCheck, ExternalLink, Landmark } from "lucide-react";
import { useState } from "react";
import { DISCLOSURE_TRUST_OWNERS, PLUGIN_READ_POLICIES } from "@shared/consent-registry";
import { Button, Notice, Spinner } from "@/design/ui";
import { disclosureTrustControlId } from "@/features/connections/consentControls";
import { DisclosurePolicyControl } from "@/features/connections/DisclosurePolicyControl";
import { PluginReadPermissionsControl } from "@/features/connections/PluginReadPermissionsControl";
import { SignInOnComputer } from "@/features/connections/SignInOnComputer";
import { useOAuthPolling } from "@/features/connections/useOAuthPolling";
import { usePluginSignIn } from "@/features/skills/usePluginSignIn";
import { revealPluginStatus, usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT, type MessageKey } from "@/lib/i18n";
import { isOnHost } from "@/lib/onHost";
import { registerPluginSettings } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import type { OpenBudgetStatus } from "./types";

const base = "/plugins/openbudget";
const loadStatus = () => apiRequest<OpenBudgetStatus>("GET", base + "/status");
const readPolicies = PLUGIN_READ_POLICIES.openbudget;
type Update =
  | [action: "cancel" | "disconnect"]
  | [action: (typeof readPolicies)[number], policy: OpenBudgetStatus["readPolicy"]]
  | [action: "disclosurePolicy", policy: OpenBudgetStatus["disclosurePolicy"]];

function OpenBudgetSettings() {
  const t = useT();
  const plugin = useApp((s) => s.plugins.find((p) => p.id === "openbudget"));
  const enabled = plugin?.state === "ready";
  const [busy, setBusy] = useState<"start" | Update[0] | null>(null);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const { status, setStatus, fallback } = usePluginStatus(loadStatus, [plugin, refresh], (next) => {
    if (next.signIn !== "waiting") setAuthUrl(null);
    if (next.connected) setProblem((current) => current === "connectDialog.timeout" ? null : current);
  }, t("connections.checkError"));
  const waiting = status?.signIn === "waiting";
  const signIn = usePluginSignIn(enabled, waiting || busy === "start");

  useOAuthPolling({
    active: enabled && waiting && !busy,
    onPoll: () => setRefresh((n) => n + 1),
    onTimeout: () => {
      setRefresh((n) => n + 1);
      setProblem("connectDialog.timeout");
    },
  });

  if (!status) return fallback;
  const connected = status.connected;
  const canRead = enabled && connected && !!status.readVersion;
  const canTrust = canRead && !!status.disclosurePolicy;
  // An unavailable account cannot authorize new filters, but its saved grant can still be removed.
  const savedTrust = status.disclosurePolicy === "trust" || (!canTrust && !!plugin?.lookupDisclosureTrusted);

  const start = async () => {
    if (!enabled || waiting || busy) return;
    setBusy("start");
    setProblem(null);
    try {
      const result = await signIn("https://api.openbudget.sh", () => apiRequest("POST", base + "/oauth/start", connected ? { again: true } : {}));
      if (!result) return;
      if (result.invalid) {
        setProblem("connectDialog.badUrl");
        setStatus(await apiRequest<OpenBudgetStatus>("DELETE", base + "/oauth/pending"));
        return;
      }
      setAuthUrl(result.url);
      setStatus((current) => current && { ...current, signIn: "waiting" });
    } catch {
      setProblem("connections.signInIncomplete");
      setRefresh((n) => n + 1);
    } finally {
      setBusy(null);
    }
  };

  const update = async (...[action, policy]: Update) => {
    const revoke = action === "disclosurePolicy" && policy === "ask";
    if (busy) return;
    if (action === "disclosurePolicy") {
      if (revoke ? !savedTrust : savedTrust || !canTrust) return;
    } else if (action !== "cancel" && action !== "disconnect" && (!canRead || policy === status[action])) return;
    setBusy(action);
    setProblem(null);
    try {
      if (revoke) await apiRequest(...DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints.openbudget);
      const next = revoke
        ? await loadStatus()
        : policy
          ? await apiRequest<OpenBudgetStatus>("PATCH", base + "/permissions", { [action]: policy, readVersion: status.readVersion })
          : await apiRequest<OpenBudgetStatus>("DELETE", base + (action === "cancel" ? "/oauth/pending" : "/connection"));
      setAuthUrl(null);
      setStatus(next);
    } catch {
      setProblem("common.actionFailed");
      setRefresh((n) => n + 1);
    } finally {
      setBusy(null);
    }
  };

  const error = problem ?? (status.signIn === "failed" && !busy ? "connections.signInIncomplete" : null);
  const external = "inline-flex min-h-9 items-center gap-1.5 text-[0.875rem] font-medium text-accent underline underline-offset-2";
  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      <section className="space-y-3 rounded-2xl bg-surface px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            {connected
              ? <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
              : <Landmark className="size-4 shrink-0 text-accent" aria-hidden />}
            {t(connected ? "openbudget.connected" : "openbudget.bankAccounts")}
          </h3>
          {connected && (
            <div className="flex flex-wrap gap-1">
              {isOnHost() && <Button size="sm" disabled={!!busy || !enabled || waiting} loading={busy === "start"} onClick={() => void start()}>
                {t("models.signInAgain")}
              </Button>}
              <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === "disconnect"} onClick={() => void update("disconnect")}>
                {t("connections.disconnect")}
              </Button>
            </div>
          )}
        </div>
        <div className="space-y-1 text-[0.875rem] leading-relaxed text-ink-2">
          <p>{t(connected ? "openbudget.manageHint" : "openbudget.setup")}</p>
          <p>{t("openbudget.limits")}</p>
          <p>{t("openbudget.investor")}</p>
          {connected && <p>{t(isOnHost() ? "openbudget.againHint" : "openbudget.againOnComputer")}</p>}
          <p>{t(connected ? "openbudget.disconnectHint" : "openbudget.trial")}</p>
          <div className="flex flex-wrap gap-x-4">
            <a className={external} href="https://www.openbudget.sh/accounts" target="_blank" rel="noopener noreferrer">
              {t("openbudget.manage")} <ExternalLink className="size-3.5 shrink-0" aria-hidden />
            </a>
            <a className={external} href="https://www.openbudget.sh/pricing" target="_blank" rel="noopener noreferrer">
              {t("openbudget.pricing")} <ExternalLink className="size-3.5 shrink-0" aria-hidden />
            </a>
          </div>
        </div>
        {(!connected || waiting) && (
          <div className="space-y-2 border-t border-line pt-3">
            {!enabled ? <p className="text-sm text-ink-2">{t("openbudget.addFirst")}</p> : waiting ? (
              <>
                <p role="status" className="flex items-start gap-2 text-sm text-ink">
                  <Spinner className="mt-0.5 shrink-0" />
                  {t("openbudget.waiting")}
                </p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {authUrl && (
                    <a className={external} href={authUrl} target="_blank" rel="noopener noreferrer">
                      {t("connectDialog.openAgain")} <ExternalLink className="size-3.5 shrink-0" aria-hidden />
                    </a>
                  )}
                  <Button size="sm" disabled={!!busy} loading={busy === "cancel"} onClick={() => void update("cancel")}>
                    {t("common.cancel")}
                  </Button>
                </div>
              </>
            ) : isOnHost() ? (
              <Button variant="primary" disabled={!!busy} loading={busy === "start"} onClick={() => void start()}>
                {t("openbudget.signIn")}
              </Button>
            ) : <SignInOnComputer name="OpenBudget" />}
          </div>
        )}
      </section>
      {error && <div ref={revealPluginStatus}><Notice tone="bad">{t(error)}</Notice></div>}
      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-ink">{t("openbudget.reads")}</h3>
        <p className="text-[0.875rem] leading-relaxed text-ink-2">{t("openbudget.readHint")}</p>
        <p className="text-[0.875rem] leading-relaxed text-ink-2">{t("openbudget.scheduleHint")}</p>
        {readPolicies.map((key) => (
          <PluginReadPermissionsControl
            key={key}
            label={t(key === "readPolicy" ? "openbudget.bankReads" : "openbudget.investmentReads")}
            disabled={!!busy || !canRead}
            value={status[key]}
            onChange={(next) => void update(key, next)}
          />
        ))}
      </section>
      {(connected || savedTrust) && (
        <section className="space-y-2 border-t border-line pt-3" data-consent-control={disclosureTrustControlId("plugin")}>
          <h3 className="text-sm font-semibold text-ink">{t("disclosure.sensitiveCheck")}</h3>
          <p className="text-[0.875rem] leading-relaxed text-ink-2">{t("openbudget.filterHint")}</p>
          <p className="text-[0.875rem] leading-relaxed text-ink-2">{t("openbudget.filterScope")}</p>
          {!canTrust && savedTrust ? (
            <Button size="sm" disabled={!!busy} loading={busy === "disclosurePolicy"} onClick={() => void update("disclosurePolicy", "ask")}>
              {t("sensitive.revoke")}
            </Button>
          ) : (
            <DisclosurePolicyControl
              label={t("disclosure.sensitiveCheck")}
              value={status.disclosurePolicy ?? "ask"}
              disabled={!!busy || !canTrust}
              onChange={(next) => void update("disclosurePolicy", next)}
            />
          )}
        </section>
      )}
    </div>
  );
}

registerPluginSettings("openbudget", OpenBudgetSettings);
