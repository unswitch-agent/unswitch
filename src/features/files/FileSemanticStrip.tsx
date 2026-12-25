import { Button, Card, Spinner, StatusPill } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { Sparkles } from "lucide-react";

/** Compact status/download strip for the shared on-device multilingual embedding model used by file search. */
export function FileSemanticStrip() {
  const t = useT();
  const status = useApp((s) => s.memorySearch);
  const downloadSemanticModel = useApp((s) => s.downloadSemanticModel);
  if (!status) return null;

  const mb = status.downloadMb || 129;
  const percent = Math.max(0, Math.min(100, Math.round((status.progress ?? 0) * 100)));
  const isReady = status.downloaded || status.stage === "ready";
  const isDownloading = status.stage === "downloading";
  const isStarting = status.stage === "starting";
  const isError = status.stage === "error";

  const body = isDownloading
    ? t("files.semantic.downloading", { mb, percent })
    : isStarting
      ? t("files.semantic.starting")
      : isError
        ? status.error || t("files.semantic.error")
        : isReady
          ? t("files.semantic.ready")
          : t("files.semantic.idle", { mb });

  return (
    <Card className="mt-6 px-4 py-3" role="region" aria-label={t("files.semantic.title")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-60 items-start gap-2.5">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-xs font-semibold text-ink">{t("files.semantic.title")}</div>
            <p className={`text-xs ${isError ? "text-bad" : "text-ink-3"}`}>{body}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isDownloading ? (
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              aria-label={t("files.semantic.title")}
              className="h-1.5 w-24 overflow-hidden rounded-md bg-sunken"
            >
              <div className="h-full bg-accent transition-[width]" style={{ width: `${percent}%` }} />
            </div>
          ) : isStarting ? (
            <Spinner className="size-4 text-accent" />
          ) : isReady && !isError ? (
            <StatusPill tone="ok">{t("files.semantic.readyBadge")}</StatusPill>
          ) : (
            <Button size="sm" onClick={() => void downloadSemanticModel()}>
              {isError ? t("common.tryAgain") : t("files.semantic.download", { mb })}
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
