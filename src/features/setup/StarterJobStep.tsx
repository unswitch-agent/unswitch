import type { SetupStarterJobId } from "@shared/types";
import { STARTER_JOBS } from "./starterJobs";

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
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-ink">What would you like to do first?</h2>
        <p className="text-sm text-muted">
          Pick an editable first request, or skip. You decide when to send it.
        </p>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {STARTER_JOBS.map((job) => {
          const active = selected === job.id;
          return (
            <button
              key={job.id}
              type="button"
              onClick={() => onSelect(active ? undefined : job.id)}
              className={`rounded-xl border p-3 text-left transition ${
                active ? "border-accent bg-accent/10" : "border-line bg-surface hover:bg-surface-2"
              }`}
            >
              <div className="text-sm font-medium text-ink">{job.label}</div>
              <div className="mt-0.5 text-xs text-muted">{job.description}</div>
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
        Use a sample request with fictional data
      </label>
    </div>
  );
}
