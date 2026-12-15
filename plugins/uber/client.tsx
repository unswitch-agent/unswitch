import { CircleCheck, ExternalLink } from "lucide-react";
import { useState } from "react";
import { Button, Notice, Spinner } from "@/design/ui";
import { PluginReadPermissionsControl } from "@/features/connections/PluginReadPermissionsControl";
import { useOAuthPolling } from "@/features/connections/useOAuthPolling";
import { usePluginSignIn } from "@/features/skills/usePluginSignIn";
import { revealPluginStatus, usePluginStatus } from "@/features/skills/usePluginStatus";
import { ApiError, apiRequest } from "@/lib/api";
import { useT, type MessageKey } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import { UBER_SIGN_IN_ERRORS, type UberSignInError } from "@shared/uber";
import type { UberStatus } from "./types";

const base = "/plugins/uber";
const load = () => apiRequest<UberStatus>("GET", base + "/status");
type Action = "setup" | "signin" | "disconnect" | "permission";

const signInMessages = {
  auth: "uber.auth",
  launch: "uber.launch",
  "login-page": "uber.loginPage",
  timeout: "uber.timeout",
  rides: "uber.rides",
  verify: "uber.verifyFailed",
  policy: "uber.policy",
  closed: "uber.closed",
  provider: "uber.provider",
  challenge: "uber.challenge",
} satisfies Record<UberSignInError, MessageKey>;

function setupError(code?: string): MessageKey {
  const reason = UBER_SIGN_IN_ERRORS.find(value => value === code);
  if (reason) return signInMessages[reason];
  switch (code) {
    case "unsupported": return "uber.unsupported";
    case "unavailable": return "uber.unavailable";
    default: return "uber.failed";
  }
}

function UberSettings() {
  const t = useT();
  const plugin = useApp(s => s.plugins.find(p => p.id === "uber"));
  const enabled = plugin?.state === "ready";
  const [busy, setBusy] = useState<Action>();
  const [failure, setFailure] = useState<MessageKey>();
  const { status, setStatus, fallback, reload } = usePluginStatus(load, [plugin], next => {
    if (next.connected || next.setup?.phase === "error") {
      setFailure(previous => previous === "common.actionFailed" ? previous : undefined);
    }
  }, t("connections.checkError"));
  const setup = status?.connected ? undefined : status?.setup;
  const installing = setup?.phase === "installing";
  const waiting = setup?.phase === "waiting";

  // The broker opens the temporary sign-in window on the host. Keep voice
  // suspended while the user enters credentials there, including on a phone.
  usePluginSignIn(enabled, waiting || busy === "signin");
  useOAuthPolling({
    active: enabled && !busy && (installing || waiting),
    resetKey: setup?.phase,
    intervalMs: 1500,
    timeoutMs: (installing ? 15 : 6) * 60_000,
    onPoll: reload,
    // Both limits exceed the host's deadline. Restore the retry action and
    // voice if the final status cannot be fetched, then check once more.
    onTimeout: () => {
      setStatus(current => current && !current.connected && current.setup?.phase === setup?.phase
        ? { ...current, setup: { phase: "error", code: installing ? "unavailable" : "timeout" } }
        : current);
      reload();
    },
  });

  if (!status) return fallback;
  async function update(action: Action, readPolicy?: UberStatus["readPolicy"]) {
    if (busy || !status || (!enabled && action !== "disconnect")) return;
    setBusy(action);
    setFailure(undefined);
    try {
      const next = action === "setup"
        ? await apiRequest<UberStatus>("POST", base + "/setup", {})
        : action === "signin"
        ? await apiRequest<UberStatus>("POST", base + "/connection", { mode: "signin" })
        : action === "disconnect"
        ? await apiRequest<UberStatus>("DELETE", base + "/connection")
        : await apiRequest<UberStatus>("PATCH", base + "/permissions", { readPolicy, readVersion: status.readVersion });
      setStatus(next);
    } catch (error) {
      setFailure(action === "setup" || action === "signin" ? setupError(error instanceof ApiError ? error.code : undefined) : "common.actionFailed");
      reload();
    } finally {
      setBusy(undefined);
    }
  }

  const problem = failure ?? (enabled && !busy && setup?.phase === "error" ? setupError(setup.code) : undefined);
  const notice = problem && <div ref={revealPluginStatus}><Notice tone="bad">{t(problem)}</Notice></div>;
  const retrySetup = setup?.phase === "error" && !UBER_SIGN_IN_ERRORS.some(reason => reason === setup.code);
  return (
    <div className="space-y-3 text-sm leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
      {status.connected ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div ref={revealPluginStatus} className="min-w-0" role="status">
              <p className="flex items-center gap-2 font-semibold text-ink">
                <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
                {status.label || status.profile || t("uber.connected")}
              </p>
            </div>
            <Button disabled={!!busy} loading={busy === "disconnect"} onClick={() => void update("disconnect")}>
              {t("connections.disconnect")}
            </Button>
          </div>
          <p className="text-xs">{t(status.external ? "uber.externalHint" : "uber.disconnectHint")}</p>
          <PluginReadPermissionsControl
            perChat
            label={t("uber.reads")}
            hint={t("uber.readHint")}
            disabled={!enabled || !!busy || !status.readVersion}
            value={status.readPolicy}
            onChange={policy => void update("permission", policy)}
          />
          <p className="text-[0.8125rem]">{t("uber.money")}</p>
          {notice}
        </>
      ) : !enabled ? <p>{t("uber.add")}</p> : installing || waiting ? (
        <div ref={revealPluginStatus} className="space-y-3 rounded-xl bg-sunken p-3">
          <p className="flex items-start gap-2 font-medium text-ink" role="status">
            <Spinner className="mt-1 size-4 shrink-0" />
            {waiting ? t("uber.waiting") : t("uber.installing")}
            {installing && setup.percent !== undefined && <span className="ml-auto tabular-nums">{setup.percent}%</span>}
          </p>
          {installing && <progress aria-label={t("uber.installing")} className="block h-2 w-full accent-accent" max={100} value={setup.percent} />}
          {waiting && (
            <Button size="sm" disabled={!!busy} loading={busy === "disconnect"} onClick={() => void update("disconnect")}>
              {t("common.cancel")}
            </Button>
          )}
          {notice}
        </div>
      ) : retrySetup ? (
        <>
          {notice}
          <Button ref={revealPluginStatus} disabled={!!busy} loading={busy === "setup"} onClick={() => void update("setup")}>
            {t("skills.details.retry")}
          </Button>
        </>
      ) : (
        <>
          <p>{t("uber.host")}</p>
          <p className="text-[0.8125rem]">{t("uber.verify")} {t("uber.storage")}</p>
          {notice}
          <Button ref={revealPluginStatus} variant="primary" disabled={!!busy} loading={busy === "signin"} onClick={() => void update("signin")}>
            {t("uber.signIn")}
          </Button>
          <p className="text-xs">
            {t("uber.authorized")}{" "}
            <a className="inline-flex items-center gap-1 font-medium text-accent underline underline-offset-2"
              href="https://www.uber.com/legal/" target="_blank" rel="noopener noreferrer">
              {t("uber.terms")} <ExternalLink className="size-3.5" aria-hidden />
            </a>
          </p>
        </>
      )}
    </div>
  );
}

registerPluginSettings("uber", UberSettings);
