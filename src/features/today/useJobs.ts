import { useCallback, useEffect, useState } from "react";
import { apiRequest } from "@/lib/api";

export function useJobs(onChanged?: () => void) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const decideReview = useCallback(
    async (input: {
      runId: string;
      expectedRevision: number;
      reviewId: string;
      choice: "approve" | "edit" | "decline" | "cancel-job";
      editedContent?: string;
    }) => {
      setBusyId(input.runId);
      setError(null);
      try {
        await apiRequest("POST", `/jobs/${input.runId}/decision`, {
          expectedRevision: input.expectedRevision,
          reviewId: input.reviewId,
          choice: input.choice,
          via: "click",
          channel: "today",
          requestId: `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          ...(input.editedContent !== undefined ? { editedContent: input.editedContent } : {}),
        });
        onChanged?.();
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not record decision.");
        onChanged?.();
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [onChanged],
  );

  const controlJob = useCallback(
    async (runId: string, expectedRevision: number, action: "pause" | "resume" | "cancel" | "reconcile") => {
      setBusyId(runId);
      setError(null);
      try {
        const result = await apiRequest<{pendingEffects?: string[]}>("POST", `/jobs/${runId}/control`, {
          expectedRevision,
          action,
          requestId: `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        });
        onChanged?.();
        if (result.pendingEffects?.length) setError("Provider verification required. Pending references: " + result.pendingEffects.join(", "));
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not update job.");
        onChanged?.();
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [onChanged],
  );

  const answer = async (runId:string, expectedRevision:number, questionId:string, value:string) => {
    setBusyId(runId);
    setError(null);
    try {
      await apiRequest("POST",`/jobs/${runId}/answer`,{expectedRevision,questionId,answer:value,requestId:crypto.randomUUID()});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save answer.");
    } finally {
      setBusyId(null);
      onChanged?.();
    }
  };
  return { busyId, error, decideReview, controlJob, answer };
}

export function useJobReview(runId: string, reviewId?: string, reviewText?: string) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(reviewText ?? "");

  useEffect(() => {
    if (!reviewId) return;
    setDraft(reviewText ?? "");
    setEditing(false);
    void apiRequest("POST",`/jobs/${runId}/reviews/${reviewId}/displayed`,{}).catch(() => {
      // Voice decisions stay disabled until display is confirmed.
    });
  }, [reviewId,reviewText,runId]);
  return {editing,setEditing,draft,setDraft};
}
