import { useT } from "@/lib/i18n";
import { Lock, Play, Trash2, Unlock } from "lucide-react";
import { useState } from "react";
import { Button } from "@/design/ui";
import { useLearning } from "./useLearning";

export function LearnedWorkflowsSection() {
  const t = useT();
  const { snapshot, dryRun, setDryRun, busy, error, updateSettings, activate, dismiss, lifecycle, testDryRun } =
    useLearning();
  const [edits,setEdits] = useState<Record<string,{title:string;whenToUse:string}>>({});
  const [confirmPersonalId, setConfirmPersonalId] = useState<string | null>(null);

  if (!snapshot) return null;

  const { procedures, candidates, settings, maintenance } = snapshot;

  return (
    <details open={candidates.length > 0 || Boolean(maintenance?.length)}
      className="space-y-4 open:w-full open:rounded-2xl open:border open:border-line open:bg-surface open:p-4">
      <summary className="cursor-pointer py-1 text-sm font-medium text-ink">
        {t("learn.title")} ({procedures.length + candidates.length})
      </summary>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-xs text-ink-2">
            {t("learn.help")}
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
            {t("learn.suggest")}
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={settings.maintenanceSuggestionsEnabled}
              disabled={busy}
              onChange={(e) => void updateSettings({ maintenanceSuggestionsEnabled: e.target.checked })}
            />
            {t("learn.tips")}
          </label>
        </div>
      </div>

      {error && <div className="rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">{error}</div>}

      {candidates.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-medium uppercase tracking-wide text-ink-2">{t("learn.review")}</h3>
          {candidates.map((cand) => (
            <div key={cand.id} className="space-y-2 rounded-xl border border-line bg-sunken/50 p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  {(["title","whenToUse"] as const).map(field => (
                    <label key={field} className="block text-xs">
                      {t(field === "title" ? "learn.name" : "learn.when")}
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
                <span className="rounded-full bg-surface px-2 py-0.5 text-[0.6875rem] text-ink-2">
                  {cand.scope === "project" ? t("learn.project") : t("learn.personal")} · {cand.origin}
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
                    {t("learn.save")}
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
                    {t("learn.confirm")}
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
                    {t("learn.savePersonal")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void testDryRun({ candidateId: cand.id })}>
                  <Play className="h-3.5 w-3.5" /> {t("learn.try")}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void dismiss(cand.id, false)}>
                  {t("learn.dismiss")}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void dismiss(cand.id, true)}>
                  {t("learn.never")}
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
              {t(dryRun.ok ? "learn.pass" : "learn.issue")}
            </span>
            <button type="button" className="text-ink-2 hover:text-ink" onClick={() => setDryRun(null)}>
             {t("learn.close")}
            </button>
          </div>
          {dryRun.steps.map((s) => (
            <div key={s.id} className="rounded-lg bg-surface p-2">
              <div className="font-medium text-ink">{s.title}</div>
              <div className="text-ink-2">{s.renderedInstruction}</div>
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
                  <span className="rounded-full bg-sunken px-2 py-0.5 text-[0.6875rem] font-normal text-ink-2">
                    v{proc.version} · {proc.status}
                  </span>
                  {proc.locked && <Lock className="h-3.5 w-3.5 text-ink-2" aria-label={t("learn.locked")} />}
                </div>
                <div className="text-xs text-ink-2">
                  learned:{proc.id} · {proc.scope === "project" ? t("learn.project") : t("learn.personal")} · {t("learn.runs",{count:proc.successCount})}
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void lifecycle(proc.id, proc.locked ? "unlock" : "lock")}>
                  {proc.locked ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                  {t(proc.locked ? "learn.unlock" : "learn.lock")}
                </Button>
                {proc.status === "active" && !proc.locked && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void lifecycle(proc.id, "disable")}>
                   {t("learn.disable")}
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
                   {t("learn.restore")}
                  </Button>
                )}
                {!proc.locked && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void lifecycle(proc.id, "delete")}>
                    <Trash2 aria-label={t("watch.delete")} className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        candidates.length === 0 && (
          <p className="text-xs text-ink-2">
            {t("learn.empty")}
          </p>
        )
      )}

      {maintenance && maintenance.length > 0 && (
        <div className="space-y-1.5 rounded-xl border border-line bg-sunken/40 p-3">
          <div className="text-xs font-medium text-ink">{t("learn.maintenance")}</div>
          {maintenance.map((m) => (
            <div key={m.id} className="text-xs text-ink-2">
              {m.reason} {m.diffSummary ? `(${m.diffSummary})` : ""}
            </div>
          ))}
        </div>
      )}
    </details>
  );
}
