import { useEffect } from "react";
import { useToday } from "@/features/today/useToday";
import { useApp } from "@/lib/store";

/** Today's data, also read again when only a job changed. Jobs count their own changes, which `useToday` does not follow. */
export function useStartToday() {
  const today = useToday();
  const { reload } = today;
  const latest = useApp(s => s.jobs?.revision ?? 0);
  const shown = today.view?.jobs?.summary.revision ?? latest;
  useEffect(() => {
    if (shown < latest) void reload();
  }, [shown, latest, reload]);
  return today;
}
