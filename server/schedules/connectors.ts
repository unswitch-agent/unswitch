import { commitPermission } from "../store/permission-commit.ts";
import { isScheduledCapabilityLocked } from "../../shared/capabilities.ts";
import { scheduledConnectorEnabled, SCHEDULE_DEFAULTS } from "../../shared/scheduled-connectors.ts";
import type { UserState } from "../store/db.ts";
import type { ToolSpec } from "../core/tools.ts";

/** Single predicate for whether a run is governed by scheduled-task connector eligibility (`F205`). */
export function isScheduledRun(chat?: { scheduledTaskId?: string; todayRunId?: string }, unattended?: boolean): boolean {
  return Boolean(chat?.scheduledTaskId || chat?.todayRunId || unattended);
}

export function validScheduledConnector(state: UserState, id: string): boolean {
  return Object.hasOwn(SCHEDULE_DEFAULTS, id) ||
    state.otherApps.some(app => id === "other:" + app.id) ||
    state.mcpServers.some(server => id === "mcp:" + server.id);
}

export function canScheduleConnector(state: UserState, id: string): boolean {
  // Internal result submission only. Enrollment is owned by Today, not a general connector toggle.
  if (id === "today") return state.today?.settings.enabled === true && !state.today.settings.paused;
  return validScheduledConnector(state, id) && scheduledConnectorEnabled(state.settings.scheduledConnectors, id);
}

type ScheduleScope = Pick<ToolSpec, "scheduledConnector" | "app" | "pluginId" | "scheduledScopes">;
type AccessRecord = { revision: number; pending: AbortController };
const records = new WeakMap<UserState, Map<string, AccessRecord>>();

function accessRecord(state: UserState, id: string): AccessRecord {
  let byConnector = records.get(state);
  if (!byConnector) { byConnector = new Map(); records.set(state, byConnector); }
  let record = byConnector.get(id);
  if (!record) { record = { revision: 0, pending: new AbortController() }; byConnector.set(id, record); }
  return record;
}

export function setScheduledAccess(state: UserState, id: string, enabled: boolean) {
  const changed = canScheduleConnector(state, id) !== enabled;
  const choices = state.settings.scheduledConnectors ??= {};
  if (changed) {
    const record = accessRecord(state, id);
    const previous = record.pending;
    record.revision++;
    record.pending = new AbortController();
    previous.abort(new Error("Scheduled connector access changed."));
  }
  commitPermission(choices, { [id]: enabled }, enabled ? {} : { [id]: false });
}

/** Removes any saved scheduled-task eligibility for a deleted dynamic connector (Other app or custom MCP). */
export function clearScheduledAccess(state: UserState, id: string): boolean {
  const choices = state.settings.scheduledConnectors;
  if (!choices || !Object.hasOwn(choices, id)) return false;
  const record = accessRecord(state, id);
  const previous = record.pending;
  record.revision++;
  record.pending = new AbortController();
  previous.abort(new Error("Scheduled connector was removed."));
  const next = { ...choices };
  delete next[id];
  commitPermission(state.settings, { scheduledConnectors: next }, { scheduledConnectors: next });
  return true;
}

function scheduledScopes(spec: ScheduleScope, args: unknown): string[] {
  const id = spec.scheduledConnector ?? spec.app ?? spec.pluginId;
  if (
    !id ||
    isScheduledCapabilityLocked(id) ||
    (spec.app && isScheduledCapabilityLocked(spec.app)) ||
    (spec.pluginId && isScheduledCapabilityLocked(spec.pluginId))
  ) {
    return [];
  }
  return [id, ...(args === undefined ? [] : spec.scheduledScopes?.(args) ?? [])];
}

/** Cancel waiting reviews, guest operations and provider requests that captured the old grant. */
export function scheduledAccessSignal(state: UserState, spec: ScheduleScope, args: unknown, signal?: AbortSignal): AbortSignal {
  const signals = signal ? [signal] : [];
  for (const id of scheduledScopes(spec, args)) {
    if (!canScheduleConnector(state, id)) return AbortSignal.abort(new Error("This connector is turned off for scheduled tasks."));
    signals.push(accessRecord(state, id).pending.signal);
  }
  return AbortSignal.any(signals);
}

export function scheduledAccessBinding(state: UserState, spec: ScheduleScope, args: unknown) {
  return JSON.stringify(scheduledScopes(spec, args).map(id => [id, canScheduleConnector(state, id), records.get(state)?.get(id)?.revision ?? 0]));
}

export function canScheduleTool(state: UserState, spec: ToolSpec, args?: unknown): boolean {
  if (spec.app === "today" || (spec.scheduledConnector === "today" && spec.name !== "today_report")) return false;
  try {
    const scopes = scheduledScopes(spec, args);
    return scopes.length > 0 && scopes.every(id => canScheduleConnector(state, id));
  } catch { return false; }
}
