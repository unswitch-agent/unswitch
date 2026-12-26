// Visual-preserving export actions for VisualSpec artifacts:
// 1. Save as PDF: mounts an isolated light-theme print root with synchronous zero-animation
//    vector ECharts SVGs and triggers native browser vector Print-to-PDF.
// 2. Save as Markdown + SVG (.zip): builds `report.md` + standalone `charts/*.svg` archive.

import { IconButton, Menu, MenuItem } from "@/design/ui";
import { downloadBlob, safeFilename } from "@/lib/download";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { JSONUIProvider, Renderer } from "@json-render/react";
import type { VisualSpec } from "@shared/types";
import { AgentCardsProvider } from "@unswitch/cards";
import { brandCopy } from "../../../shared/brand";
import { Download, FileText, FolderArchive } from "lucide-react";
import { createRoot } from "react-dom/client";
import { resolveRenderSpec } from "../validate";
import { loadCharts } from "./EChartView";
import { hueSwatch } from "./palette";
import { VisualRenderContext, visualRegistry } from "./registry";

const safeName = (title: string) => safeFilename(title, "visual");

/** Downloads a portable `.zip` containing `report.md` and standalone vector `charts/*.svg` files. */
async function exportVisualAsZip(spec: VisualSpec): Promise<void> {
  const { buildVisualExportBundle } = await import("../exportBundle");
  const bundle = await buildVisualExportBundle(spec);
  const copy = new Uint8Array(bundle.zipBytes.byteLength);
  copy.set(bundle.zipBytes);
  downloadBlob(new Blob([copy], { type: "application/zip" }), `${safeName(spec.title)}.zip`);
}

function PrintSheet({ spec }: { spec: VisualSpec }) {
  const ui = resolveRenderSpec(spec);
  if (!ui) return null;
  const accent = hueSwatch(spec.theme ?? "blue");

  return (
    <div className="p-2" style={{ fontFamily: '"Inter Variable", Inter, system-ui, sans-serif' }}>
      <header className="mb-5 border-b pb-3.5" style={{ borderColor: "#d8e1ee" }}>
        <div className="mb-2 h-1.5 w-16 rounded-md" style={{ background: accent.solid }} />
        <h1 className="text-2xl font-bold tracking-tight" style={{ color: "#10213c" }}>
          {spec.title}
        </h1>
        {spec.subtitle && (
          <p className="mt-1 text-sm" style={{ color: "#5c6a82" }}>
            {spec.subtitle}
          </p>
        )}
        {spec.spokenSummary && (
          <p className="mt-2 text-sm leading-relaxed" style={{ color: "#10213c" }}>
            {spec.spokenSummary}
          </p>
        )}
      </header>
      <div className="@container min-w-0">
        <AgentCardsProvider surface="print" reducedMotion>
          <VisualRenderContext.Provider value={{ theme: spec.theme, printMode: true }}>
            <JSONUIProvider registry={visualRegistry}>
              <Renderer spec={ui} registry={visualRegistry} />
            </JSONUIProvider>
          </VisualRenderContext.Provider>
        </AgentCardsProvider>
      </div>
    </div>
  );
}

/**
 * Exports a visual artifact as a true vector PDF using the browser's native print engine.
 * Charts render synchronously in light-mode vector SVG (`animation: false`) inside an isolated
 * print container so dark mode, chat chrome, and animations never leak into the PDF.
 */
let activePrintCleanup: (() => void) | null = null;

async function exportVisualAsPdf(spec: VisualSpec): Promise<void> {
  await loadCharts();

  // Clean up any previous in-flight print session so stale timers/listeners cannot tear down this one.
  activePrintCleanup?.();
  document.querySelectorAll("[data-visual-print-root]").forEach((el) => el.remove());

  const host = document.createElement("div");
  host.setAttribute("data-visual-print-root", "true");
  document.body.appendChild(host);

  const root = createRoot(host);
  root.render(<PrintSheet spec={spec} />);

  const prevTitle = document.title;
  let cleaned = false;
  let raf1 = 0;
  let raf2 = 0;
  let fallbackTimer: number | null = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (activePrintCleanup === cleanup) activePrintCleanup = null;
    if (raf1) cancelAnimationFrame(raf1);
    if (raf2) cancelAnimationFrame(raf2);
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    delete document.documentElement.dataset.printingVisual;
    document.title = prevTitle;
    window.removeEventListener("afterprint", cleanup);
    root.unmount();
    host.remove();
  };
  activePrintCleanup = cleanup;

  window.addEventListener("afterprint", cleanup);

  // Wait two frames for React + synchronous ECharts SVGs to flush into DOM before printing.
  raf1 = requestAnimationFrame(() => {
    raf1 = 0;
    if (cleaned) return;
    raf2 = requestAnimationFrame(() => {
      raf2 = 0;
      if (cleaned) return;
      document.documentElement.dataset.printingVisual = "true";
      document.title = `${brandCopy().name} — ${safeName(spec.title)}`;
      try {
        window.print();
      } finally {
        // Fallback cleanup for browsers that do not fire `afterprint` reliably.
        if (!cleaned) fallbackTimer = window.setTimeout(cleanup, 1500);
      }
    });
  });
}

export function VisualExportMenu({ spec, compact = false }: { spec: VisualSpec; compact?: boolean }) {
  const t = useT();
  const save = (exporting: Promise<void>) => void exporting.catch(() => useApp.getState().toast(t("errors.exportFailed"), "bad"));
  return (
    <Menu
      align="end"
      trigger={
        compact ? (
          <button
            type="button"
            aria-label={t("visual.save")}
            className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl border border-line bg-surface px-2.5 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
          >
            <Download className="size-3.5" aria-hidden />
            <span className="hidden @md:inline">{t("common.save")}</span>
          </button>
        ) : (
          <IconButton label={t("visual.save")}>
            <Download className="size-4.5" />
          </IconButton>
        )
      }
    >
      <MenuItem icon={<FileText className="size-4" />} onSelect={() => save(exportVisualAsPdf(spec))}>
        {t("visual.savePdf")}
      </MenuItem>
      <MenuItem icon={<FolderArchive className="size-4" />} onSelect={() => save(exportVisualAsZip(spec))}>
        {t("visual.saveZip")}
      </MenuItem>
    </Menu>
  );
}
