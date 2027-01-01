import { message } from "../../shared/messages.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { isScheduledCapabilityLocked } from "../../shared/capabilities.ts";
import { scheduledConnectorEnabled, SCHEDULE_DEFAULTS, type ScheduledReadChoice } from "../../shared/scheduled-connectors.ts";
import type { Connection } from "../../shared/types.ts";
import type { UserState } from "../store/db.ts";
import type { ToolSpec } from "../core/tools.ts";

/**
 * Single predicate for whether a run is governed by scheduled-task connector eligibility (`F205`).
 * A follow-up in a task's chat is a chat message. Where nobody says which turn it is, the whole chat counts as its task.
 */
export function isScheduledRun(chat?: { scheduledTaskId?: string; todayRunId?: string }, unattended?: boolean, followUp?: boolean): boolean {
  return Boolean((chat?.scheduledTaskId && !followUp) || chat?.todayRunId || unattended);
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

/** The choice for scheduled runs of an app or OpenBudget. Garmin and Oura keep theirs with the plugin.
 * Ask first covers an app's reads and routine edits. Always allow covers reads, and routine edits then follow chat. */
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
  const next = readsWithout(state, id);
  const scheduledReads = choice === "inherit" ? next : { ...next, [id]: choice };
  commitPermission(state.settings, { scheduledReads }, readRank[choice] < readRank[previous] ? { scheduledReads } : {});
}

/** A connection as a scheduled run may use it. Under Ask first no routine edit is allowed, and none can be saved on a card,
 * because the next run would ask again. Changes with a permission of their own, such as sending, keep it. */
function scheduledConnection(state: UserState, conn: Connection): Connection {
  const choice = scheduledReadChoice(state, conn.app);
  if (choice === "inherit") return conn;
  if (choice === "allow") return { ...conn, readPolicy: "allow", accountReadGrants: [] };
  return { ...conn, readPolicy: "each", accountReadGrants: [], access: conn.access === "read" ? "read" : "ask",
    reviewActions: [], standing: conn.standing.filter(grant => grant.sensitive) };
}

type Run = { readonly scheduled?: boolean };
/** The one place that decides whether a run follows chat's permissions or its scheduled ones. Tools only pass their context on. */
export const runConnection = (state: UserState, conn: Connection, run: Run): Connection => run.scheduled ? scheduledConnection(state, conn) : conn;
export const runConnections = (state: UserState, run: Run): Connection[] => state.connections.map(conn => runConnection(state, conn, run));

/** Says on the card why a routine edit asks here, when the same edit may not ask in chat. */
export function askFirstNote(state: UserState, app: string, locale: string, run: Run) {
  return !run.scheduled || scheduledReadChoice(state, app) !== "ask" ? []
    : [{ label: message(locale, "connector.review.why"), value: message(locale, "connector.review.askFirstTasks") }];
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
  if (canScheduleConnector(state, id) !== enabled) renewAccess(state, id, "Scheduled connector access changed.");
  const scheduledConnectors = { ...state.settings.scheduledConnectors, [id]: enabled };
  if (enabled) return commitPermission(state.settings, { scheduledConnectors });
  // Turning a connector off must not leave a wider choice waiting for the next time it is turned on.
  // Both are saved at once, so a failed save cannot keep either of them.
  const off = { scheduledConnectors, ...(scheduledReadChoice(state, id) === "allow" ? { scheduledReads: readsWithout(state, id) } : {}) };
  commitPermission(state.settings, off, off);
}

function readsWithout(state: UserState, id: string) {
  const next = { ...state.settings.scheduledReads };
  delete next[id];
  return next;
}

/** Removes any saved scheduled-task eligibility for a deleted dynamic connector (Other app or custom MCP). */
export function clearScheduledAccess(state: UserState, id: string): boolean {
  const choices = state.settings.scheduledConnectors;
  const read = scheduledReadChoice(state, id) !== "inherit";
  if (!read && !(choices && Object.hasOwn(choices, id))) return false;
  renewAccess(state, id, "Scheduled connector was removed.");
  const scheduledConnectors = { ...choices };
  delete scheduledConnectors[id];
  const removed = { scheduledConnectors, ...(read ? { scheduledReads: readsWithout(state, id) } : {}) };
  commitPermission(state.settings, removed, removed);
  return true;
}

/** Every row under Scheduled task access that a call needs. None means that schedules can never make it. */
export function scheduledScopes(spec: ScheduleScope, args: unknown): string[] {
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
