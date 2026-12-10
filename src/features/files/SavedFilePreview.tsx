import { useEffect, useState } from "react";
import type { Artifact } from "@shared/types";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n";

export function SavedFilePreview({ artifact }: { artifact: Artifact }) {
  const t = useT();
  const file = artifact.file;
  const canPreview = !!file && file.bytes <= 200_000 && (
    file.mime.startsWith("text/") || file.mime === "application/json" || /\.(txt|md|csv|tsv|json|log)$/i.test(artifact.title)
  );
  const [preview, setPreview] = useState<{ id: string; text?: string } | null>(null);
  useEffect(() => {
    if (!canPreview) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await apiFetch(`/api/artifacts/${encodeURIComponent(artifact.id)}/download`, { method: "POST", signal: controller.signal });
        if (!res.ok) throw new Error();
        const text = await res.text();
        if (!controller.signal.aborted) setPreview({ id: artifact.id, text });
      } catch {
        if (!controller.signal.aborted) setPreview({ id: artifact.id });
      }
    })();
    return () => controller.abort();
  }, [artifact.id, canPreview]);

  if (canPreview && preview?.id === artifact.id && preview.text !== undefined) {
    return <pre className="max-h-full overflow-auto whitespace-pre-wrap p-4 text-sm [overflow-wrap:anywhere]">{preview.text}</pre>;
  }
  const hint = !canPreview ? "files.previewDownload" : preview?.id === artifact.id ? "files.previewUnavailable" : "files.previewLoading";
  return <p role="status" className="p-4 text-sm text-ink-2">{t(hint)}</p>;
}
