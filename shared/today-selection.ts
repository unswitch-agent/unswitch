import { scheduledConnectorEnabled } from "./scheduled-connectors.ts";
import type { Connection, Settings, TodayAccount, TodaySettings } from "./types.ts";

export function sameTodayAccount(a: TodayAccount, b: TodayAccount) {
  return a.app === b.app && a.accountId === b.accountId && a.connectedAt === b.connectedAt;
}

/** A reconnect may reuse the account ID. Never transfer a selection to the new enrollment. */
export function resolveTodayAccount(conn: Connection | undefined, selected: TodayAccount) {
  if (conn?.app !== selected.app || conn.state !== "ready" || conn.userDisabled || conn.disconnected || conn.uninstalled || conn.recoveryHold) return;
  const matches = conn.accounts?.filter(a => a.id === selected.accountId && a.status === "active");
  const a = matches?.length === 1 ? matches[0] : undefined;
  if (!a || !a.connectedAt || (conn.connector !== "direct" && !a.composioId)) return;
  if (selected.connectedAt !== a.connectedAt) return;
  return a;
}

export function availableTodayAccount(conn: Connection | undefined, selected: TodayAccount, access: Settings["scheduledConnectors"]) {
  return !!resolveTodayAccount(conn, selected) && scheduledConnectorEnabled(access, selected.app) &&
    (conn?.connector === "direct" || scheduledConnectorEnabled(access, "composio"));
}

export function hasTodaySource(s: TodaySettings) {
  return s.accounts.length > 0 || s.projectIds.length > 0 || s.notes || s.memory;
}
