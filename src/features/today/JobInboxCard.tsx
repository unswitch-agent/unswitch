import { useT } from "@/lib/i18n";
import { apiRequest } from "@/lib/api";
import { useJobReview } from "./useJobs";
import { useState } from "react";
import type { InboxJobEntry } from "@shared/today-inbox";
import { Button } from "@/design/ui";

export function JobInboxCard({
  entry,
  onDelivery,
  busy,
  onDecide,
  onAnswer,
  onControl,
}: {
  entry: InboxJobEntry;
  onDelivery?: (draft:{runId:string;body:string;projectId:string|null}) => void;
  busy: boolean;
  onDecide: (input: {
    runId: string;
    expectedRevision: number;
    reviewId: string;
    choice: "approve" | "edit" | "decline" | "cancel-job";
    editedContent?: string;
  }) => Promise<boolean>;
  onAnswer: (runId:string,revision:number,questionId:string,answer:string) => Promise<void>;
  onControl: (runId: string, expectedRevision: number, action: "pause" | "resume" | "cancel" | "reconcile") => Promise<boolean>;
}) {
  const t = useT();
  const { occurrence, title, reviews, effects } = entry;
  const pendingReview = reviews.find((r) => r.state === "pending");
  const uncertainEffects = effects.filter((e) => e.state === "pending" || e.state === "uncertain");
  const {editing,setEditing,draft,setDraft} = useJobReview(occurrence.runId,pendingReview?.reviewId,pendingReview?.proposedOperation.payloadPreview);
  const [delivery,setDelivery] = useState<{runId:string;body:string;projectId:string|null}>();
  const [preview,setPreview] = useState("");
  const activeSec = Math.round(occurrence.activeMs / 1000);
  const waitSec = Math.round(occurrence.waitingMs / 1000);

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium text-ink">{entry.origin === "chat" && title === "Weekly project update" ? t("job.weekly") : title}</div>
          <div className="text-xs text-muted">
            {t(occurrence.state === "uncertain" ? "job.unknown" : `job.${occurrence.state}`)} · {t("job.timing",{revision:occurrence.revision,active:activeSec,wait:waitSec})}
          </div>
        </div>
        <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-muted">{entry.origin}</span>
      </div>

      {occurrence.summary && <p className="text-xs text-ink/90">{occurrence.summary === "Private draft reviewed" ? t("job.reviewed") : occurrence.summary}</p>}

      {occurrence.state === "completed" && entry.origin !== "today-goal" && <details onToggle={async e => {
        if (!e.currentTarget.open || preview) return;
        try {
          const detail = await apiRequest<import("@shared/types/jobs").JobDetail>("GET",`/jobs/${occurrence.runId}`);
          const body = detail.checkpoint?.validatedArtifacts[0]?.preview;
          if (body && detail.checkpoint?.completedStepIds.includes("weekly-private-review")) {
            setDelivery({runId:occurrence.runId,body,projectId:detail.definition.projectId});
          }
          setPreview(detail.checkpoint?.validatedArtifacts[0]?.preview ?? occurrence.summary ?? "");
        } catch { setPreview(t("job.missing")); }
      }}>
        <summary className="cursor-pointer">{t("job.preview")}</summary>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words">{preview}</pre>
        {onDelivery && delivery && <Button size="sm" disabled={busy} onClick={() => onDelivery(delivery)}>{t("job.prepare")}</Button>}
      </details>}
      {uncertainEffects.length > 0 && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-2 text-xs text-ink">
          {t("job.uncertain",{count:uncertainEffects.length})}
        </div>
      )}

      {occurrence.state === "waiting-input" &&
        <Question key={occurrence.revision} busy={busy} runId={occurrence.runId}
          submit={(id,value) => onAnswer(occurrence.runId,occurrence.revision,id,value)} />}
      {pendingReview && (
        <div className="space-y-2 rounded-lg border border-accent/30 bg-accent/5 p-2.5 text-xs">
          <div className="font-medium text-ink">{pendingReview.stepId === "weekly-private-review" ? t("job.reviewTitle") : pendingReview.title}</div>
          <div className="text-muted">{pendingReview.stepId === "weekly-private-review" ? t("job.reviewBody") : pendingReview.summary}</div>
          <div className="text-muted">{t("job.destination")} · {pendingReview.stepId === "weekly-private-review" ? t("job.destinationLocal") : pendingReview.proposedOperation.destination}</div>
          {!editing && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{pendingReview.proposedOperation.payloadPreview}</pre>}
          {!editing && pendingReview.stepId === "weekly-private-review" &&
            <LocalReview key={pendingReview.reviewId} runId={occurrence.runId} id={pendingReview.reviewId} />}
          {editing ? (
            <div className="space-y-2">
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={3}
                className="w-full rounded-lg border border-line bg-surface p-2 text-xs text-ink"
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  disabled={busy || !draft.trim()}
                  onClick={() =>
                    void onDecide({
                      runId: occurrence.runId,
                      expectedRevision: occurrence.revision,
                      reviewId: pendingReview.reviewId,
                      choice: "edit",
                      editedContent: draft,
                    }).then((ok) => {
                      if (ok) setEditing(false);
                    })
                  }
                >
                  {t("job.save")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  {t("job.cancel")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void onDecide({
                    runId: occurrence.runId,
                    expectedRevision: occurrence.revision,
                    reviewId: pendingReview.reviewId,
                    choice: "approve",
                  })
                }
              >
                {t("job.approve")}
              </Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setEditing(true)}>
                {t("job.edit")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void onDecide({
                    runId: occurrence.runId,
                    expectedRevision: occurrence.revision,
                    reviewId: pendingReview.reviewId,
                    choice: "decline",
                  })
                }
              >
                {t("job.decline")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void onDecide({
                    runId: occurrence.runId,
                    expectedRevision: occurrence.revision,
                    reviewId: pendingReview.reviewId,
                    choice: "cancel-job",
                  })
                }
              >
                {t("job.stop")}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {uncertainEffects.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void onControl(occurrence.runId, occurrence.revision, "reconcile")}
          >
            {t("job.check")}
          </Button>
        )}
        {occurrence.state === "paused" && uncertainEffects.length === 0 && !occurrence.quarantined && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void onControl(occurrence.runId, occurrence.revision, "resume")}
          >
            {t("job.resume")}
          </Button>
        )}
        {(occurrence.state === "queued" || occurrence.state === "running") && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void onControl(occurrence.runId, occurrence.revision, "pause")}
          >
            {t("job.pause")}
          </Button>
        )}
        {occurrence.state !== "completed" && occurrence.state !== "cancelled" && occurrence.state !== "expired" && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void onControl(occurrence.runId, occurrence.revision, "cancel")}
          >
            {t("job.cancel")}
          </Button>
        )}
      </div>
    </div>
  );
}

function Question({runId,busy,submit}:{runId:string;busy:boolean;submit:(id:string,value:string)=>Promise<void>}) {
  const t = useT();
  const [question,setQuestion] = useState<{questionId:string;prompt:string}>();
  const [answer,setAnswer] = useState("");
  const [failed,setFailed] = useState(false);
  if (!question) return <Button disabled={busy} onClick={async () => {
    try {
      const detail = await apiRequest<import("@shared/types/jobs").JobDetail>("GET",`/jobs/${runId}`);
      const pending = detail.checkpoint?.unresolvedQuestion;
      if (pending && !pending.answeredAt) setQuestion(pending);
      else setFailed(true);
    } catch { setFailed(true); }
  }}>{t(failed ? "job.reload" : "job.view")}</Button>;
  return <form onSubmit={event => {
    event.preventDefault();
    if (!busy && answer.trim()) void submit(question.questionId,answer);
  }}>
    <label>{question.prompt}<textarea className="block w-full border border-line" maxLength={4000}
      value={answer} onChange={event => setAnswer(event.target.value)} /></label>
    <Button type="submit" disabled={busy || !answer.trim()}>{t("job.answer")}</Button>
  </form>;
}

function LocalReview({runId,id}:{runId:string;id:string}) {
  const t = useT();
  const [pending,setPending] = useState(false);
  const [text,setText] = useState("");
  return <div>
    <Button size="sm" className="h-auto min-h-8 max-w-full whitespace-normal py-1" disabled={pending} onClick={async () => {
      setPending(true);
      setText("");
      try {
        const result = await apiRequest<{model:string;observations:string[]}>("POST",
          `/jobs/${runId}/reviews/${id}/local`, {});
        setText([result.model,...result.observations].join("\n"));
      } catch {
        setText(t("job.localError"));
      } finally { setPending(false); }
    }}>{t(pending ? "job.reviewing" : "job.local")}</Button>
    <p role="status" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
  </div>;
}
