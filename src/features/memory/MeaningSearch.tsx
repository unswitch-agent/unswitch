import type { ReactNode } from "react";
import { Button, SettingRow, Switch, cn } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

export function MeaningSearch() {
  const t = useT();
  const status = useApp((s) => s.memorySearch);
  if (!status) return null;
  const { stage } = status;
  const busy = stage === "downloading" || stage === "starting";
  const percent = Math.round(status.progress * 100);
  const about = t("memory.meaning.about");

  let detail: ReactNode;
  if (stage === "downloading") {
    detail = t("memory.meaning.downloading", { mb: status.downloadMb, percent });
  } else if (stage === "starting") {
    detail = t("memory.meaning.starting");
  } else if (stage === "error") {
    detail = status.error ?? t("memory.meaning.error");
  } else if (stage === "off" && status.enabled && !status.downloaded) {
    detail = t("memory.meaning.upgradeNeeded", { mb: status.downloadMb });
  } else if (stage === "ready") {
    const count = status.indexed;
    const covered =
      count === null
        ? ""
        : count === 1
          ? t("memory.meaning.coveredOne")
          : t("memory.meaning.coveredMany", { count });
    detail = t("memory.meaning.ready", { about, covered });
  } else {
    const modelNote = status.downloaded
      ? t("memory.meaning.modelHere")
      : t("memory.meaning.modelDownload", { mb: status.downloadMb });
    detail = t("memory.meaning.idle", { about, modelNote });
  }

  return (
    <SettingRow
      title={t("memory.meaning.title")}
      description={
        <>
          <span className={stage === "error" ? "text-bad" : undefined}>{detail}</span>
          {busy && (
            <span
              className="mt-2.5 block h-1.5 max-w-xs overflow-hidden rounded-full bg-sunken"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={stage === "downloading" ? percent : undefined}
              aria-label={stage === "downloading" ? t("memory.meaning.progressDownload") : t("memory.meaning.progressStarting")}
            >
              <span
                className={cn("block h-full rounded-full bg-accent transition-[width] duration-500 ease-out", stage === "starting" && "animate-breathe")}
                style={{ width: stage === "downloading" ? `${Math.max(3, percent)}%` : "100%" }}
              />
            </span>
          )}
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-2 sm:gap-3">
        {stage === "error" && (
          <Button size="sm" variant="secondary" onClick={() => void useApp.getState().downloadSemanticModel()}>
            {t("common.tryAgain")}
          </Button>
        )}
        {stage === "off" && status.enabled && !status.downloaded && (
          <Button size="sm" variant="secondary" onClick={() => void useApp.getState().downloadSemanticModel()}>
            {t("memory.meaning.downloadButton")}
          </Button>
        )}
        <Switch checked={status.enabled} onChange={(v) => void useApp.getState().setMemorySearch(v)} label={t("memory.meaning.title")} />
      </div>
    </SettingRow>
  );
}
