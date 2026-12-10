import { ArtifactIcon } from "@/design/icons";
import { cn } from "@/design/ui";
import { useT } from "@/lib/i18n";
import type { ArtifactInlineProps, ArtifactPanelProps, ArtifactVoiceProps } from "@/lib/pluginUi";
import { JSONUIProvider, Renderer } from "@json-render/react";
import type { VisualSpec } from "@shared/types";
import { Maximize2 } from "lucide-react";
import { useMemo } from "react";
import { resolveRenderSpec } from "../validate";
import { VisualExportMenu } from "./exportActions";
import { hueSwatch } from "./palette";
import { VisualRenderContext, visualRegistry } from "./registry";

function VisualCanvas({ spec, className }: { spec: VisualSpec; className?: string }) {
  const ui = useMemo(() => resolveRenderSpec(spec), [spec]);
  if (!ui) return null;

  return (
    <div className={cn("@container min-w-0", className)}>
      <VisualRenderContext.Provider value={{ theme: spec.theme, printMode: false }}>
        <JSONUIProvider registry={visualRegistry}>
          <Renderer spec={ui} registry={visualRegistry} />
        </JSONUIProvider>
      </VisualRenderContext.Provider>
    </div>
  );
}

export function VisualInline({ artifact, open, onExpand }: ArtifactInlineProps) {
  const t = useT();
  const spec = artifact.visual;
  if (!spec) return null;
  const accent = hueSwatch(spec.theme ?? "blue");

  return (
    <section
      aria-label={spec.title}
      className={cn(
        "my-3 w-full animate-rise overflow-hidden rounded-2xl border bg-surface shadow-soft transition-colors",
        open ? "border-accent" : "border-line-strong",
      )}
    >
      <div className="h-1 w-full" style={{ background: accent.solid }} aria-hidden />
      <header className="flex items-center gap-2.5 border-b border-line px-3.5 py-3 sm:px-4">
        <ArtifactIcon kind="visual" size="sm" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[0.9375rem] font-semibold text-ink">{spec.title}</h3>
          {spec.subtitle && <p className="truncate text-xs text-ink-3">{spec.subtitle}</p>}
        </div>
        <VisualExportMenu spec={spec} compact />
        <button
          type="button"
          onClick={onExpand}
          className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl border border-line bg-surface px-2.5 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
          aria-label={t("visual.expand")}
        >
          <Maximize2 className="size-3.5" aria-hidden />
          <span>{open ? t("common.open") : t("visual.expand")}</span>
        </button>
      </header>
      <div className="p-3.5 sm:p-4">
        <VisualCanvas spec={spec} />
      </div>
    </section>
  );
}

export function VisualPanel({ artifact }: ArtifactPanelProps) {
  const spec = artifact.visual;
  if (!spec) return null;
  const accent = hueSwatch(spec.theme ?? "blue");

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="mx-auto max-w-[46rem] space-y-5 px-4 py-5 sm:px-7 sm:py-7">
        {(spec.subtitle || spec.spokenSummary) && (
          <div className="rounded-2xl border p-3.5" style={{ background: accent.soft, borderColor: accent.border }}>
            {spec.subtitle && (
              <p className="text-xs font-semibold uppercase tracking-wide" style={{ color: accent.text }}>
                {spec.subtitle}
              </p>
            )}
            {spec.spokenSummary && <p className={cn("text-sm leading-relaxed text-ink", spec.subtitle && "mt-1")}>{spec.spokenSummary}</p>}
          </div>
        )}
        <VisualCanvas spec={spec} />
      </div>
    </div>
  );
}

export function VisualHeaderActions({ artifact }: ArtifactPanelProps) {
  if (!artifact.visual) return null;
  return <VisualExportMenu spec={artifact.visual} />;
}

export function VisualVoice({ artifact, expanded }: ArtifactVoiceProps) {
  const spec = artifact.visual;
  if (!spec) return null;

  return (
    <div className={cn("min-w-0", expanded ? "mx-auto max-w-[48rem] px-4 py-5 sm:px-7 sm:py-6" : "p-3.5 sm:p-4")}>
      {spec.subtitle && <p className="mb-3 text-xs font-medium text-ink-3">{spec.subtitle}</p>}
      <VisualCanvas spec={spec} />
    </div>
  );
}
