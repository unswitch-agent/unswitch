import { Lock, Play, Trash2, Unlock } from "lucide-react";
import { useState } from "react";
import { Button } from "@/design/ui";
import { useLearning } from "./useLearning";

export function LearnedWorkflowsSection() {
  const { snapshot, dryRun, setDryRun, busy, error, updateSettings, activate, dismiss, lifecycle, testDryRun } =
    useLearning();
  const [edits,setEdits] = useState<Record<string,{title:string;whenToUse:string}>>({});
  const [confirmPersonalId, setConfirmPersonalId] = useState<string | null>(null);

  if (!snapshot) return null;

  const { procedures, candidates, settings, maintenance } = snapshot;

  return (
    <section className="space-y-4 rounded-2xl border border-line bg-surface p-4" aria-label="Learned workflows">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-ink">Learned workflows</h2>
          <p className="text-xs text-muted">
            Reviewed declarative procedures stored separately from built-in skills.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-ink">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={settings.autoSuggestEnabled}
              disabled={busy}
              onChange={(e) => void updateSettings({ autoSuggestEnabled: e.target.checked })}
            />
            Suggest from repeated work
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={settings.maintenanceSuggestionsEnabled}
              disabled={busy}
              onChange={(e) => void updateSettings({ maintenanceSuggestionsEnabled: e.target.checked })}
            />
            Maintenance tips
          </label>
        </div>
      </div>

      {error && <div className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</div>}

      {candidates.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted">Needs review</h3>
          {candidates.map((cand) => (
            <div key={cand.id} className="space-y-2 rounded-xl border border-line bg-surface-2/50 p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  {(["title","whenToUse"] as const).map(field => (
                    <label key={field} className="block text-xs">
                      {field === "title" ? "Workflow name" : "When to use"}
                      <input className="my-1 block w-full rounded border border-line p-1" disabled={busy}
                        maxLength={field === "title" ? 80 : 240} value={(edits[cand.id] ?? cand.draft)[field]}
                        onChange={event => {
                          const value = event.target.value;
                          setEdits(prev => ({...prev,[cand.id]:{
                            ...(prev[cand.id] ?? {title:cand.draft.title,whenToUse:cand.draft.whenToUse}),[field]:value}}));
                        }}/>
                    </label>
                  ))}
                  <ol className="list-decimal space-y-1 pl-4 text-xs break-words">
                    {cand.draft.steps.map(step => <li key={step.id}>{step.instruction}</li>)}
                  </ol>
                </div>
                <span className="rounded-full bg-surface px-2 py-0.5 text-[11px] text-muted">
                  {cand.scope === "project" ? "Project" : "Personal"} · {cand.origin}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {cand.scope === "project" && cand.projectId && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void activate({
                        candidateId: cand.id, patch: edits[cand.id],
                        expectedRevision: cand.revision,
                        scope: "project",
                        projectId: cand.projectId,
                      })
                    }
                  >
                    Save for this project
                  </Button>
                )}
                {confirmPersonalId === cand.id ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      setConfirmPersonalId(null);
                      void activate({
                        candidateId: cand.id, patch: edits[cand.id],
                        expectedRevision: cand.revision,
                        scope: "personal",
                        projectId: null,
                        confirmPersonal: true,
                      });
                    }}
                  >
                    Confirm personal scope
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      cand.scope === "project"
                        ? setConfirmPersonalId(cand.id)
                        : void activate({
                            candidateId: cand.id, patch: edits[cand.id],
                            expectedRevision: cand.revision,
                            scope: "personal",
                            projectId: null,
                            confirmPersonal: true,
                          })
                    }
                  >
                    Save as personal
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void testDryRun({ candidateId: cand.id })}>
                  <Play className="h-3.5 w-3.5" /> Try on sample data
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void dismiss(cand.id, false)}>
                  Dismiss
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void dismiss(cand.id, true)}>
                  Never suggest
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {dryRun && (
        <div className="space-y-2 rounded-xl border border-accent/30 bg-accent/5 p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium text-ink">
              Sample dry run ({dryRun.ok ? "Passed" : "Issues found"} · 0 side effects)
            </span>
            <button type="button" className="text-muted hover:text-ink" onClick={() => setDryRun(null)}>
              Close
            </button>
          </div>
          {dryRun.steps.map((s) => (
            <div key={s.id} className="rounded-lg bg-surface p-2">
              <div className="font-medium text-ink">{s.title}</div>
              <div className="text-muted">{s.renderedInstruction}</div>
            </div>
          ))}
        </div>
      )}

      {procedures.length > 0 ? (
        <div className="space-y-2">
          {procedures.map((proc) => (
            <div
              key={`${proc.id}_v${proc.version}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface p-3"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
                  <span className="truncate">{proc.title}</span>
                  <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-normal text-muted">
                    v{proc.version} · {proc.status}
                  </span>
                  {proc.locked && <Lock className="h-3.5 w-3.5 text-muted" aria-label="Locked" />}
                </div>
                <div className="text-xs text-muted">
                  learned:{proc.id} · {proc.scope === "project" ? "Project" : "Personal"} · {proc.successCount} verified run(s)
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void lifecycle(proc.id, proc.locked ? "unlock" : "lock")}>
                  {proc.locked ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                  {proc.locked ? "Unlock" : "Lock"}
                </Button>
                {proc.status === "active" && !proc.locked && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void lifecycle(proc.id, "disable")}>
                    Disable
                  </Button>
                )}
                {proc.status !== "active" && !proc.locked && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void activate({
                        procedureId: proc.id,
                        restoreFromVersion: proc.version,
                        expectedRevision: Math.max(...procedures.filter(p => p.id === proc.id).map(p => p.revision)),
                        scope: proc.scope,
                        projectId: proc.projectId,
                        confirmPersonal: proc.scope === "personal",
                      })
                    }
                  >
                    Restore
                  </Button>
                )}
                {!proc.locked && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void lifecycle(proc.id, "delete")}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        candidates.length === 0 && (
          <p className="text-xs text-muted">
            No learned workflows saved yet. Save one from a verified chat turn in Agent Activity.
          </p>
        )
      )}

      {maintenance && maintenance.length > 0 && (
        <div className="space-y-1.5 rounded-xl border border-line bg-surface-2/40 p-3">
          <div className="text-xs font-medium text-ink">Optional maintenance suggestions</div>
          {maintenance.map((m) => (
            <div key={m.id} className="text-xs text-muted">
              {m.reason} {m.diffSummary ? `(${m.diffSummary})` : ""}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
