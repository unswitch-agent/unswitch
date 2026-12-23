import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import type { Artifact } from "@shared/types";
import { Button, IconButton, Spinner } from "@/design/ui";
import { apiFetch } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { MediaPreview } from "./MediaPreview";
import { mediaType } from "./media-file";

const MAX_TEXT_PREVIEW_BYTES = 200_000;
const MAX_PDF_PREVIEW_BYTES = 20 * 1024 * 1024;

function isPdfFile(artifact: Artifact): boolean {
  const file = artifact.file;
  if (!file) return false;
  const mime = file.mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "application/pdf" || mime === "application/x-pdf" || /\.pdf$/i.test(artifact.title.trim());
}

export function SavedFilePreview({ artifact }: { artifact: Artifact }) {
  const media = mediaType(artifact);
  return media ? <MediaPreview key={artifact.id} artifact={artifact} type={media} /> : <PageOrTextPreview artifact={artifact} />;
}

function PageOrTextPreview({ artifact }: { artifact: Artifact }) {
  const t = useT();
  const file = artifact.file;
  const isPdf = !!file && file.bytes <= MAX_PDF_PREVIEW_BYTES && isPdfFile(artifact);
  const canPreviewText = !isPdf && !!file && file.bytes <= MAX_TEXT_PREVIEW_BYTES && (
    file.mime.startsWith("text/") || file.mime === "application/json" || /\.(txt|md|csv|tsv|json|log)$/i.test(artifact.title)
  );
  const [nav, setNav] = useState<{ id: string; page: number }>({ id: artifact.id, page: 1 });
  const [retryNonce, setRetryNonce] = useState(0);
  const [textPreview, setTextPreview] = useState<{ id: string; text?: string } | null>(null);
  const [pdfPreview, setPdfPreview] = useState<{
    id: string;
    page: number;
    pageCount: number | null;
    imageUrl: string | null;
    status: "loading" | "ready" | "error";
    errorKind: "password" | "generic" | null;
  } | null>(null);

  const page = nav.id === artifact.id ? nav.page : 1;

  useEffect(() => {
    if (!isPdf && !canPreviewText) return;
    const controller = new AbortController();
    let createdUrl: string | null = null;
    void (async () => {
      if (isPdf) {
        setPdfPreview((prev) => ({
          id: artifact.id,
          page,
          pageCount: prev?.id === artifact.id ? prev.pageCount : null,
          imageUrl: null,
          status: "loading",
          errorKind: null,
        }));
        try {
          const res = await apiFetch(
            `/api/artifacts/${encodeURIComponent(artifact.id)}/pdf-preview?page=${page}`,
            { method: "POST", signal: controller.signal },
          );
          if (!res.ok) {
            let code: string | undefined;
            try {
              const payload = (await res.json()) as { code?: unknown };
              if (typeof payload?.code === "string") code = payload.code;
            } catch {
              // Non-JSON error response falls through to generic unavailable message.
            }
            if (!controller.signal.aborted) {
              setPdfPreview((prev) => ({
                id: artifact.id,
                page,
                pageCount: prev?.id === artifact.id ? prev.pageCount : null,
                imageUrl: null,
                status: "error",
                errorKind: code === "password-protected" ? "password" : "generic",
              }));
            }
            return;
          }
          const rawCount = Number(res.headers.get("X-Pdf-Page-Count") ?? "");
          const total = Number.isSafeInteger(rawCount) && rawCount >= 1 ? rawCount : 1;
          const blob = await res.blob();
          if (controller.signal.aborted) return;
          createdUrl = URL.createObjectURL(blob);
          setPdfPreview({
            id: artifact.id,
            page,
            pageCount: total,
            imageUrl: createdUrl,
            status: "ready",
            errorKind: null,
          });
        } catch {
          if (!controller.signal.aborted) {
            setPdfPreview((prev) => ({
              id: artifact.id,
              page,
              pageCount: prev?.id === artifact.id ? prev.pageCount : null,
              imageUrl: null,
              status: "error",
              errorKind: "generic",
            }));
          }
        }
        return;
      }
      try {
        const res = await apiFetch(`/api/artifacts/${encodeURIComponent(artifact.id)}/download`, { method: "POST", signal: controller.signal });
        if (!res.ok) throw new Error();
        const text = await res.text();
        if (!controller.signal.aborted) setTextPreview({ id: artifact.id, text });
      } catch {
        if (!controller.signal.aborted) setTextPreview({ id: artifact.id });
      }
    })();
    return () => {
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
        createdUrl = null;
      }
    };
  }, [artifact.id, isPdf, canPreviewText, page, retryNonce]);

  if (isPdf) {
    const current = pdfPreview?.id === artifact.id ? pdfPreview : null;
    const status = current?.status ?? "loading";
    const pageCount = current?.pageCount ?? null;
    const showPager = pageCount !== null && pageCount > 1;
    return (
      <div className="flex h-full min-h-0 flex-col bg-sunken/40">
        <div className="min-h-0 flex-1 overflow-auto p-3 sm:p-5">
          <div className="mx-auto flex min-h-full max-w-[52rem] items-start justify-center">
            {status === "error" ? (
              <div role="status" className="flex max-w-sm flex-col items-center gap-3 py-12 text-center">
                <p className="text-sm text-ink-2">
                  {t(current?.errorKind === "password" ? "files.pdfPasswordProtected" : "files.previewUnavailable")}
                </p>
                {current?.errorKind !== "password" && (
                  <>
                    <p className="text-xs text-ink-3">{t("files.previewDownload")}</p>
                    <Button size="sm" variant="secondary" onClick={() => setRetryNonce((n) => n + 1)}>
                      {t("common.tryAgain")}
                    </Button>
                  </>
                )}
              </div>
            ) : current?.imageUrl ? (
              <img
                src={current.imageUrl}
                alt={t("files.pdfPageAlt", { title: artifact.title, page, total: pageCount ?? page })}
                className="block h-auto w-full rounded-lg border border-line bg-white shadow-sm"
              />
            ) : (
              <div role="status" className="flex items-center gap-2 py-12 text-sm text-ink-2">
                <Spinner className="size-4" />
                <span>{t("files.previewLoading")}</span>
              </div>
            )}
          </div>
        </div>
        {showPager && (
          <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-line bg-surface px-3 py-2">
            <IconButton
              label={t("files.pdfPrevPage")}
              disabled={page <= 1 || status === "loading"}
              onClick={() => setNav({ id: artifact.id, page: Math.max(1, page - 1) })}
            >
              <ChevronLeft className="size-4.5" />
            </IconButton>
            <span className="min-w-24 text-center text-xs font-medium text-ink-2 tabular-nums">
              {t("files.pdfPageOf", { page, total: pageCount })}
            </span>
            <IconButton
              label={t("files.pdfNextPage")}
              disabled={page >= pageCount || status === "loading"}
              onClick={() => setNav({ id: artifact.id, page: Math.min(pageCount, page + 1) })}
            >
              <ChevronRight className="size-4.5" />
            </IconButton>
          </div>
        )}
      </div>
    );
  }
  if (canPreviewText && textPreview?.id === artifact.id && textPreview.text !== undefined) {
    return <pre className="max-h-full overflow-auto whitespace-pre-wrap p-4 text-sm [overflow-wrap:anywhere]">{textPreview.text}</pre>;
  }
  const hint = !canPreviewText ? "files.previewDownload" : textPreview?.id === artifact.id ? "files.previewUnavailable" : "files.previewLoading";
  return <p role="status" className="p-4 text-sm text-ink-2">{t(hint)}</p>;
}
