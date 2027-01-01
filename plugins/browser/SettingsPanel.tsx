import { Button, Card, Notice, SectionTitle, StatusPill } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { Download, Globe, RefreshCw, ShieldCheck, Square, Trash2, X } from "lucide-react";
import { Link } from "react-router";
import { useBrowserStatus } from "./useBrowserSession";

/** Settings & diagnostic card for Gate 1 Hosted Browser inside Skills & Plugins -> Details. */
export function BrowserSettingsPanel() {
  const t = useT();
  const {
    status,
    loading,
    error,
    stopping,
    busyAction,
    installActive,
    reload,
    onInstall,
    onCancelInstall,
    onRemoveImage,
    onStop,
  } = useBrowserStatus();

  const img = status?.image;
  const install = status?.install;
  const active = status?.active;
  const ready = Boolean(img?.ready);
  const canInstall = Boolean(img && !img.disabled && !ready && img.hardwareAccel.available && !installActive);
  const pct = Math.min(100, Math.max(0, Math.round(install?.percent ?? 0)));

  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SectionTitle hint={t("browser.settings.vmHint")}>{t("browser.settings.vmTitle")}</SectionTitle>
          <div className="flex flex-wrap items-center gap-2">
            {installActive ? (
              <Button
                size="sm"
                variant="secondary"
                loading={busyAction === "cancel"}
                onClick={() => void onCancelInstall()}
              >
                <X className="size-3.5" aria-hidden />
                {t("common.cancel")}
              </Button>
            ) : canInstall ? (
              <Button
                size="sm"
                variant="primary"
                loading={busyAction === "install"}
                onClick={() => void onInstall()}
              >
                <Download className="size-3.5" aria-hidden />
                {install?.state === "error" ? t("browser.settings.retryInstall") : t("browser.settings.installNow")}
              </Button>
            ) : null}
            {ready && (
              <Button
                size="sm"
                variant="ghost"
                loading={busyAction === "remove"}
                onClick={() => void onRemoveImage()}
              >
                <Trash2 className="size-3.5" aria-hidden />
                {t("browser.settings.removeImage")}
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={() => void reload()} loading={loading}>
              <RefreshCw className="size-3.5" aria-hidden />
              {t("browser.settings.refresh")}
            </Button>
          </div>
        </div>

        {error && (
          <Notice tone="bad" className="mt-3">
            {error}
          </Notice>
        )}

        {img && (
          <div className="mt-3 space-y-2.5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill
                tone={
                  ready
                    ? "ok"
                    : img.disabled || install?.state === "error"
                      ? "bad"
                      : "warn"
                }
              >
                {ready
                  ? t("browser.settings.ready")
                  : img.disabled
                    ? t("browser.settings.disabled")
                    : installActive
                      ? t("browser.settings.installing")
                      : install?.state === "error"
                        ? t("browser.settings.installFailed")
                        : t("browser.settings.notReady")}
              </StatusPill>
              <StatusPill tone={!img.hardwareAccel.available ? "bad" : img.hardwareAccel.engine === "tcg" ? "warn" : "ok"}>
                {img.hardwareAccel.engine === "tcg" ? t("browser.settings.emulated") : img.hardwareAccel.available
                  ? `${t("browser.settings.accel")}: ${img.hardwareAccel.engine.toUpperCase()}`
                  : t("browser.settings.noAccel")}
              </StatusPill>
              {img.chromiumVersion && (
                <span className="font-mono text-xs text-ink-3">Chromium {img.chromiumVersion}</span>
              )}
            </div>

            {installActive && install && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between gap-2 text-xs text-ink-2">
                  <span className="min-w-0 truncate">{install.detail || t("browser.settings.installingHint")}</span>
                  <span className="shrink-0 font-mono text-ink">{pct}%</span>
                </div>
                <div
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={t("browser.settings.installing")}
                  className="h-2 w-full overflow-hidden rounded-md bg-sunken"
                >
                  <div
                    className="h-full rounded-md bg-accent transition-[width] duration-300"
                    style={{ width: `${Math.max(4, pct)}%` }}
                  />
                </div>
                <p className="text-[0.75rem] text-ink-3">{t("browser.settings.sandboxedSetupNote")}</p>
              </div>
            )}

            {!installActive && install?.state === "error" && install.error && (
              <Notice tone="bad">{install.error}</Notice>
            )}

            {!installActive && !ready && install?.state !== "error" && (
              <p className="text-xs text-ink-2 [overflow-wrap:anywhere]">
                {img.hardwareAccel.available && !img.disabled
                  ? t("browser.settings.autoSetupHint")
                  : img.reason}
              </p>
            )}
          </div>
        )}
      </Card>

      {active && (
        <Card className="p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SectionTitle hint={active.currentUrl || "about:blank"}>{t("browser.settings.activeTitle")}</SectionTitle>
            <Button size="sm" variant="danger" loading={stopping} onClick={() => void onStop()}>
              <Square className="size-3 fill-current" aria-hidden />
              {t("common.stop")}
            </Button>
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
            <div className="rounded-lg bg-sunken p-2">
              <dt className="text-ink-3">{t("browser.metrics.coldStart")}</dt>
              <dd className="mt-0.5 font-mono text-ink">{active.metrics.coldStartMs} ms</dd>
            </div>
            <div className="rounded-lg bg-sunken p-2">
              <dt className="text-ink-3">{t("browser.metrics.sandbox")}</dt>
              <dd className="mt-0.5 font-mono text-ink">{active.metrics.sandboxVerified ? "Verified" : "Off"}</dd>
            </div>
            <div className="rounded-lg bg-sunken p-2">
              <dt className="text-ink-3">{t("browser.metrics.requests")}</dt>
              <dd className="mt-0.5 font-mono text-ink">
                {active.metrics.requestsAllowed} ok / {active.metrics.requestsDenied} blocked
              </dd>
            </div>
            <div className="rounded-lg bg-sunken p-2">
              <dt className="text-ink-3">{t("browser.metrics.frames")}</dt>
              <dd className="mt-0.5 font-mono text-ink">
                {active.metrics.framesReceived} ({active.metrics.framesDropped} dropped)
              </dd>
            </div>
          </dl>
        </Card>
      )}

      <Link to="/settings?section=browser" className="block text-sm font-medium text-accent hover:underline">
        {t("browser.site.manage")}
      </Link>
      <Card className="p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1.5">
            <h3 className="text-sm font-semibold text-ink">{t("browser.settings.policyTitle")}</h3>
            <p className="text-xs leading-relaxed text-ink-2">{t("browser.settings.policyBody")}</p>
            <Link
              to="/connections"
              className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
            >
              <Globe className="size-3.5" aria-hidden />
              {t("browser.settings.openWebPolicies")}
            </Link>
          </div>
        </div>
      </Card>
    </div>
  );
}
