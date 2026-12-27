import { listDirectSecrets } from "../connectors/direct/store.ts";
import type { FolderGrant } from "../../shared/types.ts";
import type { UserState } from "../store/db.ts";
import { inside, realTarget } from "./paths.ts";

const strictlyInside = (outer: string, inner: string) => inside(outer, inner) && !inside(inner, outer);
const insideOneOf = (grants: readonly FolderGrant[], folder: string) => grants.some((g) => strictlyInside(realTarget(g.path), folder));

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

/**
 * Returns folders waiting for the host's approval inside one of the `requested` folders, which would otherwise open
 * them. One that holds another usable folder is left out, because closing it would close that folder too.
 */
export function pendingRestrictedRoots(state: UserState, requested: readonly FolderGrant[], scheduled: boolean): string[] {
  const waiting: string[] = [];
  const usable: string[] = [];
  for (const grant of state.folders) {
    const root = realTarget(grant.path);
    if (!grant.requiresReauthorization) {
      if (!scheduled || grant.scheduledPolicy !== "off") usable.push(root);
    } else if (insideOneOf(requested, root)) waiting.push(root);
  }
  const closed = waiting.filter((root) => !usable.some((folder) => strictlyInside(root, folder)));
  return closed.filter((root) => !closed.some((outer) => strictlyInside(outer, root)));
}

/**
 * Returns folder roots disabled or capped to read-only for scheduled tasks so nested grants cannot bypass them.
 * A folder waiting for the host's approval keeps its limit inside a `requested` folder and has no effect elsewhere.
 */
export function scheduledRestrictedRoots(state: UserState, requested: readonly FolderGrant[]): { disabled: string[]; readOnly: string[] } {
  const disabled: string[] = [];
  const readOnly: string[] = [];
  for (const grant of state.folders) {
    const resolved = realTarget(grant.path);
    if (grant.requiresReauthorization && !insideOneOf(requested, resolved)) continue;
    if (grant.scheduledPolicy === "off") disabled.push(resolved);
    else if (grant.scheduledPolicy === "read") readOnly.push(resolved);
  }
  return { disabled, readOnly };
}
