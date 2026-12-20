import { useState } from "react";
import type { TriggerSummary } from "@shared/types";
import { Button } from "@/design/ui";
import { useTriggers } from "./useTriggers";

export function TriggersPanel({
  triggers,
  onChanged,
}: {
  triggers: readonly TriggerSummary[];
  onChanged: () => void;
}) {
  const { busy, error, createNoteTrigger, setPaused, remove } = useTriggers(onChanged);
  const [name, setName] = useState("");
  const [notePath, setNotePath] = useState("");

  return (
    <details className="rounded-2xl border border-line bg-surface p-3 text-sm">
      <summary className="cursor-pointer font-medium text-ink">
        Change triggers ({triggers.length})
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-xs text-muted">
          Watch a built-in Markdown note for edits and create a private local change summary (no external sends).
        </p>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void createNoteTrigger(name.trim() || `Watch ${notePath}`, notePath.trim()).then((ok) => {
              if (ok) {
                setName("");
                setNotePath("");
              }
            });
          }}
        >
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Trigger name"
            className="min-w-[140px] flex-1 rounded-lg border border-line bg-surface-2 px-2.5 py-1.5 text-xs text-ink"
          />
          <input
            type="text"
            value={notePath}
            onChange={(e) => setNotePath(e.target.value)}
            placeholder="Note path (e.g. Project/Status.md)"
            className="min-w-[180px] flex-1 rounded-lg border border-line bg-surface-2 px-2.5 py-1.5 text-xs text-ink"
          />
          <Button type="submit" size="sm" disabled={busy || !notePath.trim()}>
            Add note watch
          </Button>
        </form>
        {error && <div className="text-xs text-danger">{error}</div>}
        {triggers.length > 0 && (
          <div className="space-y-2">
            {triggers.map((t) => (
              <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line p-2.5 text-xs">
                <div className="min-w-0">
                  <div className="font-medium text-ink">{t.name}</div>
                  <div className="text-muted">
                    {t.targetLabel} · {t.paused ? `Paused${t.pausedReason ? ` (${t.pausedReason})` : ""}` : "Active"} · {t.dailyCount}/{t.maxJobsPerDay} today
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void setPaused(t.id, !t.paused)}>
                    {t.paused ? "Resume" : "Pause"}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void remove(t.id, true)}>
                    Delete
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}
