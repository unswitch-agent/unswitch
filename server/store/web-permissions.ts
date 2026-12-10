import { invalidatePendingSends } from "../security/permission-revision.ts";
import { ownsWebPermission, type BuiltInConnectorId } from "../../shared/types.ts";
import { type WebPolicyCommit, exactWebPermission } from "../security/web-policy-ops.ts";
import { emit, save, user, type UserState } from "./db.ts";

export { httpTarget } from "../../shared/http-target.ts";
export { exactWebPermission };

/** Look up display text only for the requested connector's active permissions (`F338`: legacy labels backfilled once in db migrate()). */
export function webPermissionLabels(userId: string, connector: BuiltInConnectorId): Record<string, string> {
  const state = user(userId);
  const labels: Record<string, string> = {};
  for (const p of state.settings.webPermissions ?? []) {
    if ((p.kind !== "query" && p.kind !== "page") || !ownsWebPermission(connector, p.kind)) continue;
    const label = state.webPermissionLabels?.[p.kind + ":" + p.value];
    if (label) labels[p.value] = label;
  }
  return labels;
}

const revisions = new WeakMap<UserState, number>();

export function applyWebCommit(userId: string, commit: WebPolicyCommit) {
  const state = user(userId);
  const { settings } = state;
  if (commit.revision <= (revisions.get(state) ?? -1)) return;
  revisions.set(state, commit.revision);
  invalidatePendingSends(settings);
  settings.webPermissions = commit.state.webPermissions ?? [];
  settings.webDisclosure = commit.state.webDisclosure;
  settings.webRules = commit.state.webRules ?? [];
  settings.removedConnectorWebRules = commit.state.removedConnectorWebRules ?? [];
  const saved = new Set((settings.webPermissions ?? []).flatMap(p => "value" in p ? [p.kind + ":" + p.value] : []));
  if (state.webPermissionLabels) {
    for (const key of Object.keys(state.webPermissionLabels)) if (!saved.has(key)) delete state.webPermissionLabels[key];
    if (!saved.size) delete state.webPermissionLabels;
  }
  if (commit.display && saved.has(commit.display.key)) (state.webPermissionLabels ??= {})[commit.display.key] = commit.display.text;
  save();
  emit(userId, { type: "settings", settings });
}
