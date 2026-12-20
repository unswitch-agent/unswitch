import { useCallback, useEffect, useState } from "react";
import type {
  LearnedProcedureDryRunResult,
  LearnedProcedureScope,
  LearningSettings,
  LearningSnapshot,
} from "@shared/types";
import { apiRequest } from "@/lib/api";

export function useLearning() {
  const [snapshot, setSnapshot] = useState<LearningSnapshot | null>(null);
  const [dryRun, setDryRun] = useState<LearnedProcedureDryRunResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const next = await apiRequest<LearningSnapshot>("GET", "/learning");
      setSnapshot(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load learned workflows.");
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const updateSettings = useCallback(async (patch: Partial<LearningSettings>) => {
    setBusy(true);
    setError(null);
    try {
      await apiRequest("PATCH", "/learning/settings", patch);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update learning settings.");
    } finally {
      setBusy(false);
    }
  }, [reload]);

  const activate = useCallback(
    async (input: {
      patch?: {title:string;whenToUse:string};
      candidateId?: string;
      procedureId?: string;
      restoreFromVersion?: number;
      expectedRevision?: number;
      scope: LearnedProcedureScope;
      projectId: string | null;
      confirmPersonal?: boolean;
    }) => {
      setBusy(true);
      setError(null);
      try {
        await apiRequest("POST", "/learning/procedures/decision", { ...input, via: "click" });
        await reload();
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not activate workflow.");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [reload],
  );

  const dismiss = useCallback(
    async (candidateId: string, neverSuggest = false) => {
      setBusy(true);
      try {
        await apiRequest("POST", `/learning/candidates/${candidateId}/dismiss`, { neverSuggest });
        await reload();
      } finally {
        setBusy(false);
      }
    },
    [reload],
  );

  const lifecycle = useCallback(
    async (procedureId: string, action: "disable" | "archive" | "lock" | "unlock" | "delete") => {
      setBusy(true);
      setError(null);
      try {
        await apiRequest("POST", `/learning/procedures/${procedureId}/lifecycle`, { action });
        await reload();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not update workflow.");
      } finally {
        setBusy(false);
      }
    },
    [reload],
  );

  const testDryRun = useCallback(async (input: { candidateId?: string; procedureId?: string; version?: number }) => {
    setBusy(true);
    try {
      const res = await apiRequest<LearnedProcedureDryRunResult>("POST", "/learning/dry-run", input);
      setDryRun(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Dry run failed.");
    } finally {
      setBusy(false);
    }
  }, []);

  return { snapshot, dryRun, setDryRun, busy, error, reload, updateSettings, activate, dismiss, lifecycle, testDryRun };
}
