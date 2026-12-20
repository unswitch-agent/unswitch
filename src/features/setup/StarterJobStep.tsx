import type { SetupStarterJobId } from "@shared/types";
import { SETUP_STARTER_JOB_IDS } from "@shared/types";
import { useT } from "@/lib/i18n";

export function StarterJobStep({
  selected,
  sampleMode,
  onSelect,
  onToggleSample,
}: {
  selected?: SetupStarterJobId;
  sampleMode?: boolean;
  onSelect: (id: SetupStarterJobId | undefined) => void;
  onToggleSample: (enabled: boolean) => void;
}) {
  const t = useT();
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-ink">{t("starter.title")}</h2>
        <p className="text-sm text-muted">
          {t("starter.desc")}
        </p>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {SETUP_STARTER_JOB_IDS.map((id) => {
          const active = selected === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelect(active ? undefined : id)}
              className={`rounded-xl border p-3 text-left transition ${
                active ? "border-accent bg-accent/10" : "border-line bg-surface hover:bg-surface-2"
              }`}
            >
              <div className="text-sm font-medium text-ink">{t(`starter.${id}`)}</div>
              <div className="mt-0.5 text-xs text-muted">{t(`starter.${id}.desc`)}</div>
            </button>
          );
        })}
      </div>
      <label className="flex cursor-pointer items-center gap-2 text-xs text-ink">
        <input
          type="checkbox"
          checked={Boolean(sampleMode)}
          onChange={(e) => onToggleSample(e.target.checked)}
        />
        {t("starter.samples")}
      </label>
    </div>
  );
}
