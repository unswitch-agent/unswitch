import { apiRequest } from "@/lib/api";
import { useJobReview } from "./useJobs";
import { useState } from "react";
import type { InboxJobEntry } from "@shared/today-inbox";
import { Button } from "@/design/ui";

export function JobInboxCard({
  entry,
  busy,
  onDecide,
  onAnswer,
  onControl,
}: {
  entry: InboxJobEntry;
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
  const { occurrence, title, reviews, effects } = entry;
  const pendingReview = reviews.find((r) => r.state === "pending");
  const uncertainEffects = effects.filter((e) => e.state === "pending" || e.state === "uncertain");
  const {editing,setEditing,draft,setDraft} = useJobReview(occurrence.runId,pendingReview?.reviewId,pendingReview?.proposedOperation.payloadPreview);
  const [preview,setPreview] = useState("");
  const activeSec = Math.round(occurrence.activeMs / 1000);
  const waitSec = Math.round(occurrence.waitingMs / 1000);

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium text-ink">{title}</div>
          <div className="text-xs text-muted">
            {occurrence.state} · rev {occurrence.revision} · active {activeSec}s · waiting {waitSec}s
          </div>
        </div>
        <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-muted">{entry.origin}</span>
      </div>

      {occurrence.summary && <p className="text-xs text-ink/90">{occurrence.summary}</p>}

      {occurrence.state === "completed" && <details onToggle={async e => {
        if (!e.currentTarget.open || preview) return;
        try {
          const detail = await apiRequest<import("@shared/types/jobs").JobDetail>("GET",`/jobs/${occurrence.runId}`);
          setPreview(detail.checkpoint?.validatedArtifacts[0]?.preview ?? occurrence.summary ?? "");
        } catch { setPreview("Draft unavailable. Refresh to retry."); }
      }}>
        <summary className="cursor-pointer">View private draft</summary>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words">{preview}</pre>
      </details>}
      {uncertainEffects.length > 0 && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-2 text-xs text-ink">
          Outcome uncertain for {uncertainEffects.length} action(s). Verify the provider record before retrying.
        </div>
      )}

      {occurrence.state === "waiting-input" &&
        <Question key={occurrence.revision} busy={busy} runId={occurrence.runId}
          submit={(id,value) => onAnswer(occurrence.runId,occurrence.revision,id,value)} />}
      {pendingReview && (
        <div className="space-y-2 rounded-lg border border-accent/30 bg-accent/5 p-2.5 text-xs">
          <div className="font-medium text-ink">{pendingReview.title}</div>
          <div className="text-muted">{pendingReview.summary}</div>
          <div className="text-muted">Destination: {pendingReview.proposedOperation.destination}</div>
          {!editing && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{pendingReview.proposedOperation.payloadPreview}</pre>}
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
                  Save edited draft for re-approval
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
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
                Approve this step
              </Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setEditing(true)}>
                Edit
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
                Decline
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
                Cancel job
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
            List pending actions
          </Button>
        )}
        {occurrence.state === "paused" && uncertainEffects.length === 0 && !occurrence.quarantined && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void onControl(occurrence.runId, occurrence.revision, "resume")}
          >
            Resume
          </Button>
        )}
        {(occurrence.state === "queued" || occurrence.state === "running") && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void onControl(occurrence.runId, occurrence.revision, "pause")}
          >
            Pause
          </Button>
        )}
        {occurrence.state !== "completed" && occurrence.state !== "cancelled" && occurrence.state !== "expired" && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void onControl(occurrence.runId, occurrence.revision, "cancel")}
          >
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}

function Question({runId,busy,submit}:{runId:string;busy:boolean;submit:(id:string,value:string)=>Promise<void>}) {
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
  }}>{failed ? "Reload question" : "View question"}</Button>;
  return <form onSubmit={event => {
    event.preventDefault();
    if (!busy && answer.trim()) void submit(question.questionId,answer);
  }}>
    <label>{question.prompt}<textarea className="block w-full border border-line" maxLength={4000}
      value={answer} onChange={event => setAnswer(event.target.value)} /></label>
    <Button type="submit" disabled={busy || !answer.trim()}>Save answer</Button>
  </form>;
}
