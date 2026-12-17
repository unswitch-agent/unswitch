import { Button, Notice } from "@/design/ui";
import { downloadBlob } from "@/lib/download";
import { useT } from "@/lib/i18n";
import { Timer } from "lucide-react";
import { useState } from "react";
import { ffApi } from "../client-state";
import type { ComputerUseTimingReport } from "../types";

const ROWS = [
  ["liveToolMs", "fastforward.timingLiveAction"],
  ["liveActionToFrameMs", "fastforward.timingLivePicture"],
  ["liveActionIntervalMs", "fastforward.timingLiveGap"],
  ["liveTurnMs", "fastforward.timingLiveRequest"],
  ["dispatchMs", "fastforward.timingInput"],
  ["modelTotalMs", "fastforward.timingModel"],
] as const;

const duration = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

/** Step timings measured on this computer since it started. Durations and tool names only. */
export function ComputerUseTimings() {
  const t = useT();
  const [report, setReport] = useState<ComputerUseTimingReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = async () => {
    setLoading(true);
    setFailed(false);
    try {
      setReport(await ffApi.timings());
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  const save = () => {
    if (!report) return;
    downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }), "computer-use-timings.json");
  };
  const rows = ROWS.flatMap(([stage, label]) => {
    const stats = report?.summary[stage];
    return stats ? [{ stage, label, stats }] : [];
  });

  return (
    <div className="border-t border-line pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="flex items-center gap-2 text-sm font-medium text-ink">
            <Timer className="size-3.5 text-ink-3" aria-hidden />
            {t("fastforward.timingTitle")}
          </p>
          <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-ink-3">{t("fastforward.timingDesc")}</p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" onClick={() => void load()} disabled={loading}>
            {t(report ? "fastforward.timingRefresh" : "fastforward.timingShow")}
          </Button>
          {report && report.steps.length > 0 && (
            <Button size="sm" variant="ghost" onClick={save}>
              {t("fastforward.timingSave")}
            </Button>
          )}
        </div>
      </div>
      <div aria-live="polite">
        {failed && <Notice tone="warn" className="mt-2">{t("fastforward.timingFailed")}</Notice>}
        {!failed && report && rows.length === 0 && (
          <p className="mt-2 text-[0.8125rem] text-ink-3">{t("fastforward.timingEmpty")}</p>
        )}
        {!failed && rows.length > 0 && (
          <dl className="mt-2 space-y-1.5 text-[0.8125rem]">
            {rows.map(({ stage, label, stats }) => (
              <div key={stage} className="flex flex-wrap items-baseline justify-between gap-x-3">
                <dt className="min-w-0 text-ink-2">{t(label)}</dt>
                <dd className="tabular-nums text-ink">
                  {t("fastforward.timingValue", {
                    typical: duration(stats.medianMs), slow: duration(stats.p95Ms), count: stats.count,
                  })}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </div>
  );
}
