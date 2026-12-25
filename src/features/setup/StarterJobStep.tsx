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
        <h2 className="font-display text-2xl text-ink">{t("starter.title")}</h2>
        <p className="text-sm text-ink-2">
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
              aria-pressed={active}
              onClick={() => onSelect(active ? undefined : id)}
              className={`rounded-xl border-2 p-3 text-left transition ${
                active ? "border-accent bg-accent-soft" : "border-transparent bg-surface hover:border-line-strong"
              }`}
            >
              <div className="ui-label text-ink">{t(`starter.${id}`)}</div>
              <div className="mt-0.5 ui-hint text-ink-2">{t(`starter.${id}.desc`)}</div>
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
