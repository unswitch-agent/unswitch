import { useRef, useState } from "react";
import type { DispatchPermissions } from "../../shared/dispatch-permissions.ts";
import { api } from "./api";
import { useApp } from "./store";
import { useFocusReload } from "./useFocusReload";

/** The permissions the vault holds. Reloads after each decision, when `changed` does, and when the window returns to the front. */
export function useSavedPermissions(changed?: unknown) {
  const revision = useApp(s => s.permissionRevision);
  const [permissions, setPermissions] = useState<DispatchPermissions>();
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const current = useRef(0);
  useFocusReload(async active => {
    const request = ++current.current;
    try {
      const next = await api.dispatchPermissions();
      if (!Array.isArray(next.saved)) throw new Error("Invalid permission list");
      if (active() && current.current === request) {
        setPermissions(next);
        setError(false);
      }
    } catch {
      if (active() && current.current === request) setError(true);
    }
  }, [revision, refresh, changed], { onVisibility: true });
  return { permissions, error, reload: () => setRefresh(n => n + 1) };
}
