import { listDirectSecrets } from "../connectors/direct/store.ts";
import type { UserState } from "../store/db.ts";
import { realTarget } from "./paths.ts";

/** Returns iCloud Drive roots currently disabled or read-only so overlapping shared folders cannot bypass them. */
export function icloudRestrictedRoots(state: UserState): { disabled: string[]; readOnly: string[] } {
  const icloudConn = state.connections.find((c) => c.app === "icloud-drive" && !c.uninstalled);
  if (!icloudConn) return { disabled: [], readOnly: [] };
  const roots = listDirectSecrets("icloud-drive")
    .map((s) => s.folderPath)
    .filter((p): p is string => Boolean(p))
    .map((p) => realTarget(p));
  if (!roots.length) return { disabled: [], readOnly: [] };
  if (icloudConn.state === "disabled") return { disabled: roots, readOnly: [] };
  if (icloudConn.access === "read") return { disabled: [], readOnly: roots };
  return { disabled: [], readOnly: [] };
}

/** Returns folder roots disabled or capped to read-only for scheduled tasks so nested grants cannot bypass them. */
export function scheduledRestrictedRoots(state: UserState): { disabled: string[]; readOnly: string[] } {
  const disabled: string[] = [];
  const readOnly: string[] = [];
  for (const grant of state.folders) {
    if (grant.requiresReauthorization) continue;
    const resolved = realTarget(grant.path);
    if (grant.scheduledPolicy === "off") disabled.push(resolved);
    else if (grant.scheduledPolicy === "read") readOnly.push(resolved);
  }
  return { disabled, readOnly };
}
