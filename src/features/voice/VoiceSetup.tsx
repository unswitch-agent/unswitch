import { Button, cn, Spinner } from "@/design/ui";
import { useT } from "@/lib/i18n";
import type { VoiceStatus } from "@shared/voice";
import { CircleAlert, Download, Mic } from "lucide-react";
import { VoiceTerms } from "./VoiceTerms";

/** Shown before voice can start: the one-time download, loading, or a problem. */
export function VoiceSetup({
  engine,
  note,
  onDownload,
  onRetry,
}: {
  engine: VoiceStatus | null;
  note: string | null;
  onDownload: () => void;
  onRetry: () => void;
}) {
  const t = useT();

  if (note && !engine) {
    return (
      <div className="flex max-w-sm flex-col items-center text-center">
        <CircleAlert className="size-9 text-warn" aria-hidden />
        <p className="mt-4 font-display text-2xl text-ink">{t("voice.unavailableTitle")}</p>
        <p className="mt-2 text-sm text-ink-2">{note}</p>
        <Button className="mt-5" onClick={onRetry}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  if (!engine) {
    return (
      <div className="flex flex-col items-center text-ink-3" role="status">
        <Spinner className="size-6" />
        <p className="mt-3 text-sm">{t("voice.checking")}</p>
      </div>
    );
  }
  if (engine.stage === "error") {
    return (
      <div className="flex max-w-sm flex-col items-center text-center">
        <CircleAlert className="size-9 text-bad" aria-hidden />
        <p className="mt-4 font-display text-2xl text-ink">{t("voice.couldNotStart")}</p>
        <p className="mt-2 text-sm text-ink-2">{engine.error ?? t("voice.startErrorFallback")}</p>
        <Button variant="primary" className="mt-5" onClick={onDownload}>
          {t("common.tryAgain")}
        </Button>
      </div>
    );
  }
  if (engine.stage === "not-downloaded") {
    return (
      <div className="flex max-w-sm flex-col items-center text-center">
        <span className="grid size-16 place-items-center rounded-full bg-accent-soft text-accent" aria-hidden>
          <Mic className="size-7" />
        </span>
        <p className="mt-5 font-display text-2xl text-ink">{t("voice.localTitle")}</p>
        <p className="mt-2 text-[0.9375rem] leading-relaxed text-ink-2">{t(engine.voices.length && engine.provider === "kokoro" ? "voice.localBody" : "voice.transcriptionDownload", { mb: engine.downloadMb })}</p>
        <VoiceTerms href={engine.terms} className="mt-3 text-[0.8125rem] leading-relaxed text-ink-3" />
        <Button variant="primary" size="lg" className="mt-6" icon={<Download className="size-4.5" />} onClick={onDownload}>
          {t("voice.download")}
        </Button>
      </div>
    );
  }
  const downloading = engine.stage === "downloading";
  const percent = Math.round(engine.progress * 100);
  return (
    <div className="flex w-full max-w-sm flex-col items-center text-center" role="status" aria-live="polite">
      <p className="font-display text-2xl text-ink">{downloading ? t("voice.downloadingTitle") : t("voice.gettingReadyTitle")}</p>
      <p className="mt-2 text-sm text-ink-2">{downloading ? t("voice.downloadingBody", { mb: engine.downloadMb }) : t("voice.loadingBody")}</p>
      <div
        className="mt-6 h-2 w-full overflow-hidden rounded-md bg-sunken"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={downloading ? percent : undefined}
        aria-label={downloading ? t("voice.downloadProgressAria") : t("voice.gettingReadyTitle")}
      >
        <div
          className={cn("h-full rounded-md bg-accent transition-[width] duration-500 ease-out", !downloading && "animate-breathe")}
          style={{ width: downloading ? `${Math.max(3, percent)}%` : "100%" }}
        />
      </div>
      {downloading && <p className="mt-2 text-[0.875rem] text-ink-3 tabular-nums">{percent}%</p>}
    </div>
  );
}
