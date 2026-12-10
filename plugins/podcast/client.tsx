// Podcast plugin client settings panel: registers into the plugin UI slot rendered inside SkillDetails.

import { type DisclosurePolicy } from "@shared/types";
import { CircleAlert, CircleCheck, RefreshCw } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useCallback, useId, useRef, useState } from "react";
import { Button, cn, RadioCard, SecretInput, Spinner } from "@/design/ui";
import { DisclosurePolicyControl } from "@/features/connections/DisclosurePolicyControl";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import type { PodcastQuality as Quality, PodcastVoiceStatus } from "./types";

const podcastApi = {
  status: () => apiRequest<PodcastVoiceStatus>("GET", "/plugins/podcast/voice"),
  update: (quality: Quality, key?: string) => apiRequest<PodcastVoiceStatus>("POST", "/plugins/podcast/voice", { quality, key }),
  setDisclosurePolicy: (disclosurePolicy: DisclosurePolicy) =>
    disclosurePolicy === "ask"
      ? apiRequest<PodcastVoiceStatus>("DELETE", "/plugins/podcast/voice/disclosure")
      : apiRequest<PodcastVoiceStatus>("POST", "/plugins/podcast/voice", { disclosurePolicy }),
  removeKey: () => apiRequest<PodcastVoiceStatus>("DELETE", "/plugins/podcast/voice/key"),
};

function PodcastQualityPanel() {
  const t = useT();
  const locale = useApp((s) => s.settings.locale);
  const podcastPlugin = useApp((s) => s.plugins.find((p) => p.id === "podcast"));
  const enabled = !podcastPlugin || podcastPlugin.state === "ready";
  const [status, setStatus] = useState<PodcastVoiceStatus | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [picked, setPicked] = useState<Quality>("standard");
  const lastSavedQualityRef = useRef<Quality | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const keyId = useId();

  const fetchStatus = useCallback(async (isActive: () => boolean) => {
    setLoadError(false);
    try {
      const s = await podcastApi.status();
      if (!isActive()) return;
      setStatus(s);
      if (lastSavedQualityRef.current !== s.quality) {
        lastSavedQualityRef.current = s.quality;
        setPicked(s.quality);
      }
    } catch {
      if (isActive()) setLoadError(true);
    }
  }, []);

  useFocusReload(
    (isActive) => {
      void fetchStatus(isActive);
    },
    [podcastPlugin?.state, locale, fetchStatus],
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
  const connected = status.elevenLabs.connected;

  const choose = async (next: Quality) => {
    if (!enabled) return;
    setPicked(next);
    setProblem(null);
    if (next === "hyper" && !connected) return;
    if (next === status.quality) return;
    setBusy(true);
    try {
      const updated = await podcastApi.update(next);
      lastSavedQualityRef.current = updated.quality;
      setStatus(updated);
      useApp.getState().toast(t(next === "hyper" ? "podcast.toastHyper" : status.localVoiceAvailable ? "podcast.toastLocal" : "podcast.recordingOff"), "ok");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("podcast.saveError"));
      setPicked(status.quality);
    } finally {
      setBusy(false);
    }
  };

  const saveKey = async () => {
    if (!enabled || !key.trim()) return;
    setBusy(true);
    setProblem(null);
    try {
      const updated = await podcastApi.update("hyper", key.trim());
      lastSavedQualityRef.current = updated.quality;
      setStatus(updated);
      setPicked(updated.quality);
      setKey("");
      useApp.getState().toast(t("podcast.toastConnected"), "ok");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("podcast.checkError"));
    } finally {
      setBusy(false);
    }
  };

  const removeKey = async () => {
    setBusy(true);
    const next = await attempt(() => podcastApi.removeKey());
    setBusy(false);
    if (!next) return;
    lastSavedQualityRef.current = next.quality;
    setStatus(next);
    setPicked(next.quality);
  };

  const changeDisclosure = async (policy: DisclosurePolicy) => {
    if (busy || policy === status.disclosurePolicy) return;
    if (policy === "trust" && !enabled) return;
    setBusy(true);
    setProblem(null);
    try {
      setStatus(await podcastApi.setDisclosurePolicy(policy));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("podcast.saveError"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h3 className="mb-1 text-sm font-semibold text-ink">{t("podcast.voiceQuality")}</h3>
      <p className="mb-3 text-[0.8125rem] leading-relaxed text-ink-3">{t("podcast.voiceQualityHint")}</p>
      <RadioGroup.Root value={picked} onValueChange={(v) => void choose(v as Quality)} aria-label={t("podcast.voiceQuality")} className="grid gap-2" disabled={busy || !enabled}>
        <RadioCard
          value="standard"
          title={t(status.localVoiceAvailable ? "podcast.standardTitle" : "podcast.recordingOff")}
          badge={<span className="rounded-full bg-sunken px-2 py-0.5 text-xs font-medium text-ink-2 group-data-[state=checked]:bg-surface">{t("common.default")}</span>}
          description={status.localVoiceAvailable ? `${t("podcast.standardDesc")}${!status.localVoiceReady ? t("podcast.standardDownloadNote") : ""}` : t("podcast.installerDesc")}
        />
        <RadioCard
          value="hyper"
          title={t("podcast.hyperTitle")}
          badge={<span className="rounded-full bg-sunken px-2 py-0.5 text-xs font-medium text-ink-2 group-data-[state=checked]:bg-surface">ElevenLabs</span>}
          description={t("podcast.hyperDesc")}
        />
      </RadioGroup.Root>

      {(picked !== "hyper" || !connected) && status.disclosurePolicy === "trust" && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 py-3.5">
          <div className="min-w-0 flex-1 basis-48">
            <p className="text-sm font-medium text-ink">ElevenLabs · {t("disclosure.sensitiveCheck")}</p>
            <p className="text-xs text-ink-3">{t("disclosure.sensitiveCheckHint")}</p>
          </div>
          {enabled ? (
            <DisclosurePolicyControl
              label={`ElevenLabs · ${t("disclosure.sensitiveCheck")}`}
              value={status.disclosurePolicy}
              disabled={busy}
              onChange={(policy) => void changeDisclosure(policy)}
            />
          ) : (
            <Button size="sm" disabled={busy} onClick={() => void changeDisclosure("ask")}>
              {t("sensitive.revoke")}
            </Button>
          )}
        </div>
      )}

      {picked === "hyper" && (
        <div className="mt-2.5 rounded-2xl border border-line bg-surface px-4 py-3.5">
          {connected ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="flex items-center gap-2 text-sm font-medium text-ink">
                  <CircleCheck className="size-4 text-ok" aria-hidden />
                  {status.elevenLabs.keyHint
                    ? t("podcast.connectedHint", { hint: status.elevenLabs.keyHint.replace(/•/g, "") })
                    : t("podcast.connected")}
                </p>
                <Button size="sm" variant="ghost" onClick={() => void removeKey()} disabled={busy}>
                  {t("podcast.removeKey")}
                </Button>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
                <div className="min-w-0 flex-1 basis-48">
                  <p className="text-sm font-medium text-ink">{t("disclosure.sensitiveCheck")}</p>
                  <p className="text-xs text-ink-3">{t("disclosure.sensitiveCheckHint")}</p>
                </div>
                {!enabled && status.disclosurePolicy === "trust" ? (
                  <Button size="sm" disabled={busy} onClick={() => void changeDisclosure("ask")}>
                    {t("sensitive.revoke")}
                  </Button>
                ) : (
                  <DisclosurePolicyControl
                    label={`ElevenLabs · ${t("disclosure.sensitiveCheck")}`}
                    value={status.disclosurePolicy}
                    disabled={busy || !enabled}
                    onChange={(policy) => void changeDisclosure(policy)}
                  />
                )}
              </div>
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void saveKey();
              }}
            >
              <label htmlFor={keyId} className="block text-sm font-medium text-ink">
                {t("podcast.keyLabel")}
              </label>
              <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("podcast.keyHelp")}</p>
              <div className="mt-2.5 flex flex-wrap gap-2">
                <div className="min-w-0 flex-1 basis-56">
                  <SecretInput
                    id={keyId}
                    value={key}
                    disabled={busy || !enabled}
                    onChange={(e) => {
                      setKey(e.target.value);
                      setProblem(null);
                    }}
                    placeholder="sk_…"
                  />
                </div>
                <Button type="submit" variant="primary" disabled={busy || !enabled || key.trim().length < 16}>
                  {busy ? (
                    <>
                      <Spinner className="text-white" />
                      {t("podcast.checking")}
                    </>
                  ) : (
                    t("podcast.checkAndUse")
                  )}
                </Button>
              </div>
              {status.localVoiceAvailable && <p className="mt-2 text-[0.8125rem] text-ink-3">{t("podcast.untilKeyNote")}</p>}
            </form>
          )}
        </div>
      )}

      {problem && (
        <p className={cn("mt-2.5 flex items-start gap-2 rounded-xl bg-bad-soft px-3.5 py-2.5 text-sm text-ink")} role="alert">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad" aria-hidden />
          {problem}
        </p>
      )}
    </section>
  );
}

registerPluginSettings("podcast", PodcastQualityPanel);
