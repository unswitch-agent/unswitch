import type { Artifact } from "@shared/types";
import { officeFormat, officeName, type OfficeFormat } from "@shared/office";
import { presentationToMarkdown } from "@shared/presentation/markdown.mjs";
import { lazyImport } from "@/design/ErrorBoundary";
import { cn, IconButton, Spinner } from "@/design/ui";
import { downloadFromApi } from "@/lib/api";
import { downloadBlob } from "@/lib/download";
import { attempt } from "@/lib/store";
import { useT } from "@/lib/i18n";
import { Download } from "lucide-react";
import { Suspense, useState } from "react";
import { DeferredMarkdown } from "./DeferredMarkdown";

const PresentationPreview = lazyImport(() => import("./PresentationPreview"), m => m.PresentationPreview);

function download(name: string, content: string, mime: string) {
  downloadBlob(new Blob([content], { type: mime }), name);
}

/**
 * One cell of a CSV file. A spreadsheet app treats a cell that starts with = + - or @ as a
 * formula, and a formula can fetch web addresses or run commands. Such cells get a leading
 * apostrophe, which spreadsheet apps read as "this is text". Plain numbers like -5 are left alone.
 */
export function csvCell(value: string): string {
  const v = String(value ?? "");
  const risky = /^\s*[=+\-@\t\r]/.test(v) && !/^[+-]?\d+([.,]\d+)*%?$/.test(v.trim());
  const safe = risky ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
type ExportFormat = OfficeFormat | "md" | "csv";

function saveOffice(artifact: Artifact, format: ExportFormat) {
  const name = officeName(artifact.title, format);
  if (format === "csv") {
    const rows = [artifact.columns ?? [], ...(artifact.rows ?? [])];
    return download(name, rows.map(row => row.map(csvCell).join(",")).join("\n"), "text/csv");
  }
  if (format === "md") {
    const text = artifact.kind === "presentation"
      ? presentationToMarkdown({ ...artifact, title: name.slice(0, -3) })
      : artifact.markdown;
    return download(name, text ?? "", "text/markdown");
  }
  return downloadFromApi(`/artifacts/${encodeURIComponent(artifact.id)}/download?format=${encodeURIComponent(format)}`, name);
}

export function OfficeDownloads({ artifact }: { artifact: Artifact }) {
  const t = useT();
  const native = officeFormat(artifact) ?? "docx";
  const [selected, setSelected] = useState<ExportFormat>(native);
  const [busy, setBusy] = useState(false);
  const formats: ExportFormat[] = artifact.kind === "document" ? [native, native === "pdf" ? "docx" : "pdf", "md"]
    : artifact.kind === "presentation" ? ["pptx", "md"] : ["xlsx", "csv"];
  return <div className="flex shrink-0 items-center gap-1">
    <select aria-label={t("artifact.downloadFormat")} value={selected} onChange={e => setSelected(e.target.value as ExportFormat)}
      className="min-h-10 max-w-24 rounded-lg border border-line-strong bg-surface px-1 text-sm text-ink">
      {formats.map(f => <option key={f} value={f}>{f.toUpperCase()}</option>)}
    </select>
    <IconButton label={t("artifact.downloadAs", { format: selected.toUpperCase() })} disabled={busy} onClick={async () => {
      setBusy(true);
      try { await attempt(async () => { await saveOffice(artifact, selected); }); } finally { setBusy(false); }
    }}><Download className="size-4.5" /></IconButton>
  </div>;
}

function Sheet({ artifact }: { artifact: Artifact }) {
  const columns = artifact.columns ?? [];
  const rowNumber = "sticky left-0 w-10 border-r border-b border-line bg-sunken px-2 text-center text-xs font-normal text-ink-3 tabular-nums";
  return (
    <div className="relative h-full overflow-auto">
      <table className="w-max min-w-full border-separate border-spacing-0 text-sm">
        <thead>
          <tr>
            <th scope="row" className={cn(rowNumber, "top-0 z-20")}>1</th>
            {columns.map((c, i) => (
              <th key={i} scope="col" className="sticky top-0 z-10 border-r border-b border-line bg-sunken px-3.5 py-2.5 text-left text-[0.875rem] font-semibold whitespace-nowrap text-ink">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(artifact.rows ?? []).map((row, r) => (
            <tr key={r} className="align-top">
              <th scope="row" className={cn(rowNumber, "pt-3")}>{r + 2}</th>
              {columns.map((_, c) => {
                const value = row[c] ?? "";
                return (
                  <td key={c} className={cn(
                    "border-r border-b border-line px-3.5 py-2.5 text-ink",
                    value.startsWith("=") ? "max-w-[min(28rem,70vw)] whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-nowrap",
                    /^[+-]?[\d.,]+%?$/.test(value) && "text-right tabular-nums",
                  )}>{value}</td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function OfficePreview({ artifact, compact = false }: { artifact: Artifact; compact?: boolean }) {
  const t = useT();
  if (artifact.kind === "spreadsheet") return <Sheet artifact={artifact} />;
  if (artifact.kind === "presentation") return (
    <Suspense fallback={<div role="status" className="flex items-center justify-center gap-2 p-4 text-sm text-ink-2">
      <Spinner />{t("files.previewLoading")}
    </div>}>
      <PresentationPreview artifact={artifact} compact={compact} />
    </Suspense>
  );
  return <div className="relative h-full overflow-y-auto">
    <div className="mx-auto max-w-[40rem] px-5 py-6 [overflow-wrap:anywhere] sm:px-10 sm:py-10">
      <DeferredMarkdown text={artifact.markdown ?? ""} className="prose-doc" />
    </div>
  </div>;
}

export function VoiceOffice({ artifact, expanded }: { artifact: Artifact; expanded?: boolean }) {
  return <div className={cn("flex flex-col", expanded ? "h-full" : "h-[min(50dvh,28rem)] min-h-40")}>
    <div className="flex justify-end border-b border-line px-2"><OfficeDownloads key={artifact.id} artifact={artifact} /></div>
    <div className="min-h-0 flex-1"><OfficePreview artifact={artifact} compact={!expanded} /></div>
  </div>;
}
