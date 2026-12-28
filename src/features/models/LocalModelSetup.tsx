import { labelsForLocale } from "@shared/messages";
import {
  assessLocalHardwareRecommendation,
  type LocalHardwareTier,
  type LocalLlmModelStatus,
  type LocalLlmStatus,
  orderLocalModelsForHardware,
  type UnusedGpuReason,
} from "@shared/local-llm";
import type { ModelInfo } from "@shared/types";
import { CircleAlert, CircleCheck, Cpu, Download, HardDrive, Loader2, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes } from "@shared/format";
import { Button, cn, Notice, Spinner, StatusPill } from "@/design/ui";
import { api } from "@/lib/api";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

function acceleratorName(hw: LocalLlmStatus["hardware"], t: ReturnType<typeof useT>): string {
  if (hw.accelerator === "metal") return hw.gpuName ? `Metal · ${hw.gpuName}` : "Apple Metal";
  if (hw.accelerator === "cuda") return hw.gpuName ? `CUDA · ${hw.gpuName}` : "NVIDIA CUDA";
  if (hw.accelerator === "vulkan") return hw.gpuName ? `Vulkan · ${hw.gpuName}` : "Vulkan GPU";
  return hw.unusedGpu ? t("models.local.gpuUnused", { name: hw.unusedGpu.name }) : t("models.local.cpuOnly");
}

const unusedGpuMessage: Record<UnusedGpuReason, "models.local.gpuSetup" | "models.local.gpuOld" | "models.local.gpuFailed" | "models.local.gpuUnsupported"> = {
  setup: "models.local.gpuSetup",
  old: "models.local.gpuOld",
  failed: "models.local.gpuFailed",
  unsupported: "models.local.gpuUnsupported",
};

function fitBadge(fit: LocalLlmModelStatus["fit"], t: ReturnType<typeof useT>) {
  switch (fit.compatibility) {
    case "recommended":
      return <StatusPill tone="ok">{t("models.local.fitRecommended")}</StatusPill>;
    case "tight":
      return <StatusPill tone="warn">{t("models.local.fitTight")}</StatusPill>;
    case "too-large":
      return <StatusPill tone="bad">{t("models.local.fitTooLarge")}</StatusPill>;
    case "insufficient-disk":
      return <StatusPill tone="bad">{t("models.local.fitNoDisk")}</StatusPill>;
  }
}

export function LocalModelSetup({ onDone }: { onDone: (model: ModelInfo) => void }) {
  const t = useT();
  const locale = useLocale();
  const defaultModel = useApp((s) => s.settings.defaultModel);
  const [status, setStatus] = useState<LocalLlmStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyModel, setBusyModel] = useState<string | null>(null);
  const [verifyingModel, setVerifyingModel] = useState<string | null>(null);
  const [verifyError, setVerifyError] = useState<{ modelId: string; problem: string; hint?: string } | null>(null);
  const [readyModel, setReadyModel] = useState<ModelInfo | null>(null);
  const wasDownloadingRef = useRef(false);
  /** Status requests sent so far, and the newest one whose answer counts. */
  const asked = useRef(0);
  const answered = useRef(0);
  const gone = useRef(false);

  const refresh = useCallback(async (refreshProviders = false) => {
    const mine = ++asked.current;
    const next = await attempt(() => api.localLlmStatus());
    if (next && mine > answered.current) {
      answered.current = mine;
      setStatus(next);
    }
    setLoading(false);
    if (refreshProviders) {
      const providers = await attempt(() => api.providers());
      if (providers) useApp.getState().setProviders(providers);
    }
  }, []);

  /** Shows the status a change answered with. Anything asked before that is older news. */
  const showChange = (next: LocalLlmStatus) => {
    answered.current = asked.current;
    setStatus(next);
  };

  useEffect(() => {
    gone.current = false;
    void refresh(false);
    return () => { gone.current = true; };
  }, [refresh]);

  const anyDownloading = Boolean(status?.models.some((m) => m.downloading));

  useEffect(() => {
    if (wasDownloadingRef.current && !anyDownloading) {
      void refresh(true);
    }
    wasDownloadingRef.current = anyDownloading;
    if (!anyDownloading) return;
    const timer = setInterval(() => {
      void refresh(false);
    }, 1200);
    return () => clearInterval(timer);
  }, [anyDownloading, refresh]);

  const startDownload = async (modelId: string) => {
    setBusyModel(modelId);
    setVerifyError(null);
    const next = await attempt(() => api.localLlmDownload(modelId));
    setBusyModel(null);
    if (next) showChange(next);
  };

  const cancelDownload = async (modelId: string) => {
    setBusyModel(modelId);
    const next = await attempt(() => api.localLlmCancel(modelId));
    setBusyModel(null);
    if (next) showChange(next);
  };

  const removeModel = async (modelId: string) => {
    setBusyModel(modelId);
    setVerifyError(null);
    const res = await attempt(() => api.localLlmDelete(modelId));
    setBusyModel(null);
    if (res) {
      showChange(res.status);
      useApp.getState().setProviders(res.providers);
      useApp.getState().set({ settings: res.settings });
      if (readyModel?.id === modelId) setReadyModel(null);
    }
  };

  const activateModel = async (modelId: string) => {
    setVerifyingModel(modelId);
    setVerifyError(null);
    const res = await attempt(() => api.verify("local", { modelId }));
    setVerifyingModel(null);
    if (!res) return;
    useApp.getState().setProviders(res.providers);
    if (gone.current) return;
    if (res.result.ok && res.result.model) {
      setReadyModel(res.result.model);
      onDone(res.result.model);
      return;
    }
    setVerifyError({
      modelId,
      problem: res.result.problem ?? t("common.actionFailed"),
      hint: res.result.hint,
    });
  };

  if (loading && !status) {
    return (
      <div className="mt-5 flex items-center justify-center gap-2 rounded-2xl bg-sunken p-6 text-sm text-ink-3">
        <Spinner />
        <span>{t("models.local.inspecting")}</span>
      </div>
    );
  }

  if (!status) return null;

  const hw = status.hardware;
  const downloadedIds = new Set(status.models.filter((m) => m.downloaded).map((m) => m.spec.id));
  const guidance = assessLocalHardwareRecommendation(hw, { downloadedIds });
  const orderedModels = orderLocalModelsForHardware(status.models, hw);
  const recommendedEntry = orderedModels.find((m) => m.spec.id === guidance.recommendedId);

  const tierMessageKey: Record<Exclude<LocalHardwareTier, "unsupported">, "models.local.recStrong" | "models.local.recBalanced" | "models.local.recLight" | "models.local.recCpuOnly"> = {
    strong: "models.local.recStrong",
    balanced: "models.local.recBalanced",
    light: "models.local.recLight",
    "cpu-only": "models.local.recCpuOnly",
  };

  return (
    <div className="mt-5 space-y-4">
      <div className="rounded-2xl bg-sunken p-3.5 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <Cpu className="size-4 text-accent" aria-hidden />
            {t("models.local.hardwareTitle")}
          </p>
          <Button size="sm" variant="ghost" onClick={() => void refresh(false)}>
            <RefreshCw className="size-3.5" aria-hidden />
            {t("models.local.recheck")}
          </Button>
        </div>
        <dl className="mt-2.5 grid gap-2 text-xs text-ink-2 sm:grid-cols-2">
          <div className="rounded-xl bg-surface px-3 py-2">
            <dt className="text-[0.75rem] text-ink-3">{t("models.local.hwCpu")}</dt>
            <dd className="mt-0.5 truncate font-medium text-ink">{hw.cpuModel} ({t("models.local.cpuCores", { count: hw.cpuCores })})</dd>
          </div>
          <div className="rounded-xl bg-surface px-3 py-2">
            <dt className="text-[0.75rem] text-ink-3">{t("models.local.hwRam")}</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {formatBytes(hw.totalRamBytes)}
              {hw.unifiedMemory ? ` · ${t("models.local.hwUnified")}` : ""}
            </dd>
          </div>
          <div className="rounded-xl bg-surface px-3 py-2">
            <dt className="text-[0.75rem] text-ink-3">{t("models.local.hwGpu")}</dt>
            <dd className="mt-0.5 font-medium text-ink [overflow-wrap:anywhere]">
              {acceleratorName(hw, t)}
              {hw.vramBytes && !hw.unifiedMemory ? ` (${formatBytes(hw.vramBytes)} VRAM)` : ""}
            </dd>
          </div>
          <div className="rounded-xl bg-surface px-3 py-2">
            <dt className="text-[0.75rem] text-ink-3">{t("models.local.hwDisk")}</dt>
            <dd className="mt-0.5 flex items-center gap-1 font-medium text-ink">
              <HardDrive className="size-3.5 text-ink-3" aria-hidden />
              {formatBytes(hw.freeDiskBytes)}
            </dd>
          </div>
        </dl>
        {hw.unusedGpu && <p className="mt-2.5 text-xs leading-relaxed text-ink-2">{t(unusedGpuMessage[hw.unusedGpu.reason])}</p>}
        {guidance.tier !== "unsupported" && recommendedEntry && (
          <p className="mt-2.5 flex items-start gap-2 rounded-xl bg-accent-soft/60 px-3 py-2 text-xs leading-relaxed text-ink">
            <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
            <span className="min-w-0 flex-1">{t(tierMessageKey[guidance.tier], { name: recommendedEntry.spec.name })}</span>
          </p>
        )}
      </div>

      {guidance.tier === "unsupported" && (
        <Notice tone="warn" icon={<CircleAlert className="size-4" />} title={t("models.local.recUnsupported")} />
      )}

      {!status.binaryAvailable && (
        <Notice tone="warn" icon={<CircleAlert className="size-4" />} title={t("models.local.binaryMissingTitle")}>
          {status.binaryHint ?? t("models.local.binaryMissingBody")}
        </Notice>
      )}

      {readyModel && (
        <div className="flex items-center gap-2 rounded-xl bg-ok-soft px-3.5 py-2.5 text-sm font-medium text-ok">
          <CircleCheck className="size-4 shrink-0" aria-hidden />
          <span>{t("models.readyAnswered", { name: readyModel.name })}</span>
        </div>
      )}

      <ul className="space-y-3">
        {orderedModels.map((entry) => {
          const { spec, fit, downloaded, downloading, downloadedBytes } = entry;
          const pct = spec.size > 0 ? Math.min(100, Math.round((downloadedBytes / spec.size) * 100)) : 0;
          const isDefault = defaultModel?.provider === "local" && defaultModel.id === spec.id;
          const isRecommended = spec.id === guidance.recommendedId;
          const blockedByHardware = !downloaded && (fit.compatibility === "too-large" || fit.compatibility === "insufficient-disk");
          const isBusy = busyModel === spec.id;
          const isVerifying = verifyingModel === spec.id;
          const summary = labelsForLocale(locale)[spec.summaryKey];
          const modelError = (verifyError?.modelId === spec.id ? verifyError.problem : undefined) ?? entry.error;

          return (
            <li
              key={spec.id}
              data-model-id={spec.id}
              className={cn(
                "rounded-2xl border p-3.5 sm:p-4",
                isRecommended ? "border-accent/45 bg-accent-soft/20" : "border-line bg-surface",
                blockedByHardware && "opacity-75",
              )}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 basis-52">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-ink">{spec.name}</p>
                    {isRecommended && (
                      <span className="rounded-md bg-accent-soft px-2 py-0.5 text-[0.75rem] font-semibold text-accent">
                        {t("models.local.bestMatch")}
                      </span>
                    )}
                    {(!isRecommended || fit.compatibility !== "recommended") && fitBadge(fit, t)}
                    {isDefault && downloaded && (
                      <StatusPill tone="ok">{t("models.local.activeDefault")}</StatusPill>
                    )}
                  </div>
                  <p className="mt-1 text-[0.875rem] leading-relaxed text-ink-2">{summary}</p>
                  <p className="mt-1 text-xs text-ink-3">
                    {formatBytes(spec.size)} · {t("models.local.minRam", { ram: formatBytes(spec.recommendedMinRamBytes) })}
                  </p>
                  {fit.reason && (
                    <p className="mt-1 text-xs text-ink-3">{fit.reason}</p>
                  )}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {downloading ? (
                    <Button size="sm" variant="secondary" disabled={isBusy} onClick={() => void cancelDownload(spec.id)}>
                      <X className="size-3.5" aria-hidden />
                      {t("common.cancel")}
                    </Button>
                  ) : downloaded ? (
                    <>
                      <Button
                        size="sm"
                        variant={isDefault ? "secondary" : "primary"}
                        disabled={!status.binaryAvailable || isVerifying || isBusy}
                        onClick={() => void activateModel(spec.id)}
                      >
                        {isVerifying ? (
                          <>
                            <Loader2 className="size-3.5 animate-spin" aria-hidden />
                            {t("models.local.starting")}
                          </>
                        ) : (
                          t("models.local.useModel")
                        )}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isBusy || isVerifying}
                        aria-label={`${t("common.delete")} ${spec.name}`}
                        onClick={() => void removeModel(spec.id)}
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant={isRecommended ? "primary" : "secondary"}
                      disabled={blockedByHardware || isBusy}
                      onClick={() => void startDownload(spec.id)}
                    >
                      <Download className="size-3.5" aria-hidden />
                      {t("models.local.download")}
                    </Button>
                  )}
                </div>
              </div>

              {downloading && (
                <div className="mt-3 space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-ink-3">
                    <span>{t("models.local.downloading")}</span>
                    <span>{formatBytes(downloadedBytes)} / {formatBytes(spec.size)} ({pct}%)</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-md bg-sunken">
                    <div className="h-full rounded-md bg-accent transition-all" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              )}

              {modelError && (
                <Notice tone="bad" icon={<CircleAlert className="size-4" />} className="mt-3" title={modelError}>
                  {verifyError?.modelId === spec.id && verifyError.hint ? verifyError.hint : undefined}
                </Notice>
              )}
            </li>
          );
        })}
      </ul>

      <p className="flex items-center gap-1.5 text-center text-xs text-ink-3 sm:justify-center">
        <ShieldCheck className="size-3.5 shrink-0 text-accent" aria-hidden />
        <span>{t("models.local.offlineFooter")}</span>
      </p>
    </div>
  );
}
