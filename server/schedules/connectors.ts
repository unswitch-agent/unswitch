import { commitPermission } from "../store/permission-commit.ts";
import { isScheduledCapabilityLocked } from "../../shared/capabilities.ts";
import { scheduledConnectorEnabled, SCHEDULE_DEFAULTS, type ScheduledReadChoice } from "../../shared/scheduled-connectors.ts";
import type { Connection } from "../../shared/types.ts";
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

/** The read choice for scheduled runs of an app or OpenBudget. Garmin and Oura keep theirs with the plugin. */
export function scheduledReadChoice(state: UserState, id: string): ScheduledReadChoice {
  const choices = state.settings.scheduledReads;
  const saved = choices && Object.hasOwn(choices, id) ? choices[id] : undefined;
  return saved === "ask" || saved === "allow" ? saved : "inherit";
}

const readRank = { ask: 0, inherit: 1, allow: 2 } as const;
/** A choice saved by the run itself must not cancel that run, so only an edit in Settings ends pending work. */
export function setScheduledReadChoice(state: UserState, id: string, choice: ScheduledReadChoice, cancel = true) {
  const previous = scheduledReadChoice(state, id);
  if (previous === choice) return;
  if (cancel) renewAccess(state, id, "Scheduled read permission changed.");
  const next = { ...state.settings.scheduledReads };
  delete next[id];
  const scheduledReads = choice === "inherit" ? next : { ...next, [id]: choice };
  commitPermission(state.settings, { scheduledReads }, readRank[choice] < readRank[previous] ? { scheduledReads } : {});
}

/** Connections as a scheduled run may read them. Only the read permission can differ from chat. */
export function scheduledConnections(state: UserState): Connection[] {
  return state.connections.map(conn => {
    const choice = scheduledReadChoice(state, conn.app);
    return choice === "inherit" ? conn : { ...conn, readPolicy: choice === "allow" ? "allow" : "each", accountReadGrants: [] };
  });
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

function renewAccess(state: UserState, id: string, reason: string) {
  const record = accessRecord(state, id);
  const previous = record.pending;
  record.revision++;
  record.pending = new AbortController();
  previous.abort(new Error(reason));
}

export function setScheduledAccess(state: UserState, id: string, enabled: boolean) {
  const changed = canScheduleConnector(state, id) !== enabled;
  const choices = state.settings.scheduledConnectors ??= {};
  if (changed) renewAccess(state, id, "Scheduled connector access changed.");
  // Turning a connector off must not leave a wider choice waiting for the next time it is turned on.
  if (!enabled && scheduledReadChoice(state, id) === "allow") setScheduledReadChoice(state, id, "inherit", false);
  commitPermission(choices, { [id]: enabled }, enabled ? {} : { [id]: false });
}

/** Removes any saved scheduled-task eligibility for a deleted dynamic connector (Other app or custom MCP). */
export function clearScheduledAccess(state: UserState, id: string): boolean {
  const choices = state.settings.scheduledConnectors;
  const read = scheduledReadChoice(state, id) !== "inherit";
  if (read) setScheduledReadChoice(state, id, "inherit");
  if (!choices || !Object.hasOwn(choices, id)) return read;
  renewAccess(state, id, "Scheduled connector was removed.");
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
