import { ConnectionActions } from "@/features/connections/ConnectionActions";
import { HealthPermissionsControl } from "@/features/connections/HealthPermissionsControl";
// Garmin Connect plugin client settings & guided setup panel.
// Registers into the plugin UI slot rendered inside SkillDetails.

import { CircleAlert, CircleCheck, ExternalLink, KeyRound, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useId, useState } from "react";
import { Button, cn, SecretInput, Spinner } from "@/design/ui";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import type { GarminRegion, GarminStatus } from "./types";

const PORTAL_URL: Record<GarminRegion, string> = {
  global: "https://connect.garmin.com/app/settings/personalApiToken",
  cn: "https://connect.garmin.cn/app/settings/personalApiToken",
};

const garminApi = {
  status: () => apiRequest<GarminStatus>("GET", "/plugins/garmin/status"),
  save: (body: { region?: GarminRegion; key?: string }) => apiRequest<GarminStatus>("POST", "/plugins/garmin/config", body),
  test: () => apiRequest<GarminStatus>("POST", "/plugins/garmin/test"),
  removeKey: () => apiRequest<GarminStatus>("DELETE", "/plugins/garmin/key"),
};

function GarminSettingsPanel() {
  const t = useT();
  const settings = useApp((s) => s.settings);
  const pluginRecord = useApp((s) => s.plugins.find((p) => p.id === "garmin"));
  const enabled = !pluginRecord || pluginRecord.state === "ready";
  const [status, setStatus] = useState<GarminStatus | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [region, setRegion] = useState<GarminRegion>("global");
  const [key, setKey] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | "remove" | "region" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const keyId = useId();

  const fetchStatus = useCallback(async (isActive: () => boolean) => {
    setLoadError(false);
    try {
      const s = await garminApi.status();
      if (!isActive()) return;
      setStatus(s);
      setRegion(s.region);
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
  const showForm = !connected || replacing;
  const portalUrl = PORTAL_URL[region];

  const selectRegion = async (next: GarminRegion) => {
    if (next === region) return;
    setRegion(next);
    setProblem(null);
    // While entering a replacement key, switch the portal/form region locally so the user can paste
    // a key from the new region without immediately failing verification against the old key.
    if (replacing) return;
    if (!connected) {
      await attempt(() => garminApi.save({ region: next })).then((updated) => {
        if (updated) setStatus(updated);
      });
      return;
    }
    setBusy("region");
    try {
      const updated = await garminApi.save({ region: next });
      setStatus(updated);
      useApp.getState().toast(t("garmin.toastRegion"), "ok");
    } catch (err) {
      setRegion(status.region);
      setProblem(err instanceof Error ? err.message : t("garmin.errorFallback"));
    } finally {
      setBusy(null);
    }
  };

  const saveKey = async () => {
    if (!key.trim()) return;
    setBusy("save");
    setProblem(null);
    try {
      const updated = await garminApi.save({ region, key: key.trim() });
      setStatus(updated);
      setKey("");
      setReplacing(false);
      useApp.getState().toast(t("garmin.toastConnected"), "ok");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("garmin.errorFallback"));
    } finally {
      setBusy(null);
    }
  };

  const testConnection = async () => {
    setBusy("test");
    setProblem(null);
    try {
      const updated = await garminApi.test();
      setStatus(updated);
      useApp.getState().toast(t("garmin.toastTested"), "ok");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("garmin.errorFallback"));
    } finally {
      setBusy(null);
    }
  };

  const removeKey = async () => {
    setBusy("remove");
    setProblem(null);
    const updated = await attempt(() => garminApi.removeKey());
    setBusy(null);
    if (!updated) return;
    setStatus(updated);
    setReplacing(false);
    useApp.getState().toast(t("garmin.toastRemoved"), "ok");
  };

  const steps = [t("garmin.step1"), t("garmin.step2"), t("garmin.step3"), t("garmin.step4")];

  return (
    <section className="space-y-3.5">
      <div>
        <h3 className="text-sm font-semibold text-ink">{t("garmin.sectionTitle")}</h3>
        <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("garmin.sectionHint")}</p>
      </div>

      {connected && (
        <div className="rounded-2xl border border-line bg-surface px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-sm font-medium text-ink">
                <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
                <span>
                  {status.keyHint
                    ? t("garmin.connectedHint", { hint: status.keyHint.replace(/•/g, "") })
                    : t("garmin.connected")}
                </span>
              </p>
              <p className="mt-0.5 text-xs text-ink-3">
                {status.region === "cn" ? t("garmin.regionCn") : t("garmin.regionGlobal")}
              </p>
            </div>
            <ConnectionActions
              busy={busy !== null}
              testing={busy === "test"}
              testLabel={t(busy === "test" ? "garmin.testing" : "garmin.testConnection")}
              editLabel={t(replacing ? "common.cancel" : "garmin.replaceKey")}
              removeLabel={t("garmin.removeKey")}
              onTest={() => void testConnection()}
              onRemove={() => void removeKey()}
              onEdit={() => {
                setReplacing((v) => {
                  if (v) setRegion(status.region);
                  return !v;
                });
                setProblem(null);
              }}
            />
          </div>
        </div>
      )}

      {showForm && (
        <div className="space-y-4 rounded-2xl border border-line bg-surface p-4">
          <div className="rounded-xl bg-sunken/70 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                <KeyRound className="size-3.5 text-accent" aria-hidden />
                {t("garmin.guideTitle")}
              </p>
              <a
                href={portalUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white shadow-xs transition-opacity hover:opacity-90"
              >
                {t("garmin.openPortal")}
                <ExternalLink className="size-3.5" aria-hidden />
              </a>
            </div>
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
          </div>

          <div>
            <p className="mb-1.5 text-xs font-medium text-ink-2">{t("garmin.regionLabel")}</p>
            <div className="inline-flex rounded-xl border border-line bg-sunken/60 p-0.5">
              {(["global", "cn"] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void selectRegion(r)}
                  className={cn(
                    "rounded-lg px-2.5 py-1 text-xs font-medium transition-colors",
                    region === r ? "bg-surface text-ink shadow-xs" : "text-ink-3 hover:text-ink",
                  )}
                >
                  {r === "global" ? t("garmin.regionGlobal") : t("garmin.regionCn")}
                </button>
              ))}
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void saveKey();
            }}
          >
            <label htmlFor={keyId} className="block text-sm font-medium text-ink">
              {t("garmin.keyLabel")}
            </label>
            <div className="mt-2 flex flex-wrap gap-2">
              <div className="min-w-0 flex-1 basis-56">
                <SecretInput
                  id={keyId}
                  value={key}
                  onChange={(e) => {
                    setKey(e.target.value);
                    setProblem(null);
                  }}
                  placeholder={t("garmin.keyPlaceholder")}
                />
              </div>
              <Button type="submit" variant="primary" disabled={busy !== null || key.trim().length < 12}>
                {busy === "save" ? (
                  <>
                    <Spinner className="text-white" />
                    {t("garmin.verifying")}
                  </>
                ) : (
                  t("garmin.verifyAndConnect")
                )}
              </Button>
            </div>
            <p className="mt-2.5 flex items-start gap-1.5 text-xs leading-relaxed text-ink-3">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-ok" aria-hidden />
              <span>{t("garmin.expiryNote")}</span>
            </p>
          </form>
        </div>
      )}

      <HealthPermissionsControl
        provider="garmin"
        providerName={pluginRecord?.name ?? "Garmin Connect"}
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

registerPluginSettings("garmin", GarminSettingsPanel);
