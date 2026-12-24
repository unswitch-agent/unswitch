import { useT } from "@/lib/i18n";
import { apiRequest } from "@/lib/api";
import { jobState, jobTitle } from "./jobText";
import { useJobReview } from "./useJobs";
import { ListChecks } from "lucide-react";
import { useState } from "react";
import { TodayRow } from "./TodayRow";
import type { InboxJobEntry } from "@shared/today-inbox";
import { weeklySections } from "@shared/weekly-draft";
import { Button } from "@/design/ui";

function DraftPreview({ text }: { text: string }) {
  const t = useT();
  return (
    <div className="space-y-3">
      <div className="text-[0.9375rem] leading-relaxed whitespace-pre-wrap">
        {text.split("\n").map((line, index) => {
          const heading = /^#{1,4}[ \t]+(.+)$/.exec(line)?.[1]?.trim();
          return heading && weeklySections.some(section => section.toLowerCase() === heading.toLowerCase())
            ? <h4 key={index} className="mt-3 font-semibold first:mt-0">{heading}</h4>
            : <div key={index}>{line || "\n"}</div>;
        })}
      </div>
      <details className="text-ink-2">
        <summary className="cursor-pointer py-2">{t("job.exact")}</summary>
        <pre className="text-sm whitespace-pre-wrap text-ink">{text}</pre>
      </details>
    </div>
  );
}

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
  const { occurrence, reviews, effects } = entry;
  const pendingReview = reviews.find((r) => r.state === "pending");
  const weekly = pendingReview?.stepId === "weekly-private-review" && pendingReview.proposedOperation.operationClass === "local-pure";
  const uncertainEffects = effects.filter((e) => e.state === "pending" || e.state === "uncertain");
  // Voice can only confirm a review after the person has opened this exact payload.
  const [openedReview, setOpenedReview] = useState<string>();
  const displayed = !weekly || openedReview === pendingReview.reviewId;
  const { editing, setEditing, draft, setDraft } = useJobReview(
    occurrence.runId, displayed ? pendingReview?.reviewId : undefined, pendingReview?.proposedOperation.payloadPreview,
  );
  const [delivery,setDelivery] = useState<{runId:string;body:string;projectId:string|null}>();
  const [preview,setPreview] = useState("");
  const activeSec = Math.round(occurrence.activeMs / 1000);
  const waitSec = Math.round(occurrence.waitingMs / 1000);

  const controls = (
    <>
      {uncertainEffects.length > 0 && (
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => void onControl(occurrence.runId, occurrence.revision, "reconcile")}
        >
          {t("job.check")}
        </Button>
      )}
      {occurrence.state === "paused" && uncertainEffects.length === 0 && !occurrence.quarantined && (
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => void onControl(occurrence.runId, occurrence.revision, "resume")}
        >
          {t("job.resume")}
        </Button>
      )}
      {(occurrence.state === "queued" || occurrence.state === "running") && (
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => void onControl(occurrence.runId, occurrence.revision, "pause")}
        >
          {t("job.pause")}
        </Button>
      )}
      {!pendingReview && occurrence.state !== "completed" && occurrence.state !== "cancelled" && occurrence.state !== "expired" && (
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => void onControl(occurrence.runId, occurrence.revision, "cancel")}
        >
          {t("job.cancel")}
        </Button>
      )}
    </>
  );
  return (
    <TodayRow icon={<ListChecks className="size-5.5" />} tone={pendingReview || occurrence.state === "waiting-input" || uncertainEffects.length ? "hot" : "deep"} title={jobTitle(entry, t)} meta={!weekly && jobState(entry, t)} actions={controls}>

      {!weekly && occurrence.summary && <p>{occurrence.summary === "Private draft reviewed" ? t("job.reviewed") : occurrence.summary}</p>}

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
        {delivery ? <DraftPreview text={preview} /> : <pre className="max-h-72 overflow-auto whitespace-pre-wrap">{preview}</pre>}
        {onDelivery && delivery && <Button size="sm" disabled={busy} onClick={() => onDelivery(delivery)}>{t("job.prepare")}</Button>}
      </details>}
      {uncertainEffects.length > 0 && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-ink">
          {t("job.uncertain",{count:uncertainEffects.length})}
        </div>
      )}

      {occurrence.state === "waiting-input" &&
        <Question key={occurrence.revision} busy={busy} runId={occurrence.runId}
          submit={(id,value) => onAnswer(occurrence.runId,occurrence.revision,id,value)} />}
      {pendingReview && (
        <div className="space-y-2">
          {!weekly && <div className="font-medium">{pendingReview.title}</div>}
          <p>{weekly ? t("job.reviewBody") : pendingReview.summary}</p>
          <p className="text-sm">{t("job.destination")} · {weekly ? t("job.destinationLocal") : pendingReview.proposedOperation.destination}</p>
          <details key={pendingReview.reviewId} open={!weekly} onToggle={event => {
            if (weekly && event.currentTarget.open) setOpenedReview(pendingReview.reviewId);
          }}>
            <summary className="cursor-pointer py-2.5 font-semibold text-accent">{weekly ? t("job.reviewTitle") : t("today.review")}</summary>
            <div className="space-y-3 border-t border-line pt-3">
              {!editing && (weekly
                ? <DraftPreview text={pendingReview.proposedOperation.payloadPreview} />
                : <pre className="overflow-auto whitespace-pre-wrap">{pendingReview.proposedOperation.payloadPreview}</pre>)}
              {!editing && weekly && <LocalReview runId={occurrence.runId} id={pendingReview.reviewId} />}
              {editing ? (
                <div className="space-y-2">
                  <textarea
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    aria-label={t("job.edit")}
                    rows={8}
                    className="w-full rounded-lg border border-line-strong bg-surface p-2 text-[0.9375rem] text-ink"
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      className="h-auto! min-h-11 max-w-full py-2 whitespace-normal!"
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
                    variant="primary"
                    className="h-auto! min-h-11 max-w-full py-2 whitespace-normal!"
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
                    {weekly ? t("job.keep") : t("job.approve")}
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
          </details>
        </div>
      )}

      <details>
        <summary className="text-[0.9375rem]">{t("today.history")}</summary>
        <p>{entry.origin} · {t("job.timing", { revision: occurrence.revision, active: activeSec, wait: waitSec })}</p>
      </details>
    </TodayRow>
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
    <label>{question.prompt}<textarea className="block w-full border border-line-strong" maxLength={4000}
      value={answer} onChange={event => setAnswer(event.target.value)} /></label>
    <Button type="submit" disabled={busy || !answer.trim()}>{t("job.answer")}</Button>
  </form>;
}

function LocalReview({runId,id}:{runId:string;id:string}) {
  const t = useT();
  const [pending,setPending] = useState(false);
  const [text,setText] = useState("");
  return <div>
    <Button size="sm" className="h-auto! min-h-11 max-w-full whitespace-normal! py-1" disabled={pending} onClick={async () => {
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
