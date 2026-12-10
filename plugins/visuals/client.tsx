// Frontend registration for the built-in Visuals plugin (Vercel json-render + Apache ECharts SVG).
// Lazy-loads the renderer/ECharts chunk on first visual so initial app startup stays lightweight.

import { lazyImport } from "@/design/ErrorBoundary";
import { Button, RadioCard, Spinner } from "@/design/ui";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import {
  registerArtifactRenderer,
  registerPluginSettings,
  type ArtifactInlineProps,
  type ArtifactPanelProps,
  type ArtifactVoiceProps,
} from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { CircleAlert, RefreshCw } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { Suspense, useCallback, useState } from "react";
import type { VisualMode, VisualSettingsStatus } from "./settings";

const loadRenderer = () => import("./components/VisualRenderer");

const visualsApi = {
  status: () => apiRequest<VisualSettingsStatus>("GET", "/plugins/visuals/settings"),
  update: (mode: VisualMode) => apiRequest<VisualSettingsStatus>("POST", "/plugins/visuals/settings", { mode }),
};

function VisualsSettingsPanel() {
  const t = useT();
  const pluginRecord = useApp((s) => s.plugins.find((p) => p.id === "visuals"));
  const enabled = !pluginRecord || pluginRecord.state === "ready";
  const [status, setStatus] = useState<VisualSettingsStatus | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const fetchStatus = useCallback(async (isActive: () => boolean) => {
    setLoadError(false);
    try {
      const s = await visualsApi.status();
      if (isActive()) setStatus(s);
    } catch {
      if (isActive()) setLoadError(true);
    }
  }, []);

  useFocusReload(
    (isActive) => {
      void fetchStatus(isActive);
    },
    [pluginRecord?.state, fetchStatus],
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

  const choose = async (next: VisualMode) => {
    if (!enabled || next === status.mode) return;
    const prev = status;
    setStatus({ mode: next });
    setBusy(true);
    setProblem(null);
    try {
      setStatus(await visualsApi.update(next));
      useApp.getState().toast(t(next === "on-demand" ? "visuals.toastOnDemand" : "visuals.toastSmart"), "ok");
    } catch (err) {
      setStatus(prev);
      setProblem(err instanceof Error ? err.message : t("visuals.saveError"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h3 className="mb-1 text-sm font-semibold text-ink">{t("visuals.modeTitle")}</h3>
      <p className="mb-3 text-[0.8125rem] leading-relaxed text-ink-3">{t("visuals.modeHint")}</p>
      <RadioGroup.Root value={status.mode} onValueChange={(v) => void choose(v as VisualMode)} aria-label={t("visuals.modeTitle")} className="grid gap-2" disabled={busy || !enabled}>
        <RadioCard
          value="smart"
          title={t("visuals.smartTitle")}
          badge={<span className="rounded-full bg-sunken px-2 py-0.5 text-xs font-medium text-ink-2 group-data-[state=checked]:bg-surface">{t("common.default")}</span>}
          description={t("visuals.smartDesc")}
        />
        <RadioCard value="on-demand" title={t("visuals.onDemandTitle")} description={t("visuals.onDemandDesc")} />
      </RadioGroup.Root>
      {problem && (
        <p className="mt-2.5 flex items-start gap-2 rounded-xl bg-bad-soft px-3.5 py-2.5 text-sm text-ink" role="alert">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-bad" aria-hidden />
          {problem}
        </p>
      )}
    </section>
  );
}

const LazyInline = lazyImport(loadRenderer, (m) => m.VisualInline);
const LazyPanel = lazyImport(loadRenderer, (m) => m.VisualPanel);
const LazyVoice = lazyImport(loadRenderer, (m) => m.VisualVoice);
const LazyHeaderActions = lazyImport(loadRenderer, (m) => m.VisualHeaderActions);

const Fallback = () => (
  <div className="grid min-h-24 place-items-center p-4">
    <Spinner className="size-5 text-accent" />
  </div>
);

function VisualInlineSlot(props: ArtifactInlineProps) {
  return (
    <Suspense fallback={<Fallback />}>
      <LazyInline {...props} />
    </Suspense>
  );
}

function VisualPanelSlot(props: ArtifactPanelProps) {
  return (
    <Suspense fallback={<Fallback />}>
      <LazyPanel {...props} />
    </Suspense>
  );
}

function VisualVoiceSlot(props: ArtifactVoiceProps) {
  return (
    <Suspense fallback={<Fallback />}>
      <LazyVoice {...props} />
    </Suspense>
  );
}

function VisualHeaderActionsSlot(props: ArtifactPanelProps) {
  return (
    <Suspense fallback={null}>
      <LazyHeaderActions {...props} />
    </Suspense>
  );
}

registerArtifactRenderer("visual", {
  Inline: VisualInlineSlot,
  Panel: VisualPanelSlot,
  Voice: VisualVoiceSlot,
  HeaderActions: VisualHeaderActionsSlot,
});

registerPluginSettings("visuals", VisualsSettingsPanel);
