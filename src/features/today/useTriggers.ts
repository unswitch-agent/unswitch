import { useCallback, useState } from "react";
import type { TriggerScope, TriggerSourceKind } from "@shared/types";
import { apiRequest } from "@/lib/api";

export function useTriggers(onChanged?: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createTrigger = useCallback(
    async (name: string, sourceKind: TriggerSourceKind, scope: TriggerScope) => {
      setBusy(true);
      setError(null);
      try {
        await apiRequest("POST", "/triggers", {
          name,
          sourceKind, scope, minChangedChars: 10,
          catchUpHistorical: false,
        });
        onChanged?.();
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not create trigger.");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [onChanged],
  );

  const setPaused = useCallback(
    async (id: string, paused: boolean) => {
      setBusy(true);
      setError(null);
      try {
        await apiRequest("POST", `/triggers/${id}/control`, { action: paused ? "pause" : "resume" });
        onChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not update trigger.");
      } finally {
        setBusy(false);
      }
    },
    [onChanged],
  );

  const remove = useCallback(
    async (id: string, stopActive: boolean) => {
      setBusy(true);
      setError(null);
      try {
        await apiRequest("DELETE", `/triggers/${id}?stopActive=${stopActive ? "true" : "false"}`);
        onChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not delete trigger.");
      } finally {
        setBusy(false);
      }
    },
    [onChanged],
  );

  return { busy, error, createTrigger, setPaused, remove };
}
