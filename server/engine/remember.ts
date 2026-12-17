// Permanent permissions shared by live approvals and explicit saves after a scheduled stop.
import { isLookupDisclosurePlugin } from "../../shared/consent-registry.ts";
import { hasStandingGrant, sameStandingGrant, standingGrant } from "../../shared/standing-grants.ts";
import type { AppId, DisclosureTrustTarget, StandingGrant } from "../../shared/types.ts";
import { setOtherApp } from "../connectors/access.ts";
import { setComposioDisclosurePolicies } from "../connectors/composio/policy.ts";
import { commitConnectionPolicy } from "../connectors/connection-permissions.ts";
import { setMcpDisclosureTrust } from "../connectors/mcp.ts";
import { getPlugin, lookupDisclosureGranted, setLookupDisclosure } from "../core/plugins.ts";
import { canScheduleConnector } from "../schedules/connectors.ts";
import { emit, user } from "../store/db.ts";

export function saveStandingGrants(userId: string, offered: (StandingGrant & { app: AppId })[]): boolean {
  const { connections } = user(userId);
  const target = connections.find(c => c.app === offered[0]?.app);
  if (!target || !offered.every(g => {
    const current = standingGrant(target, g.kind, g.accountId, g.sensitive);
    return g.app === target.app && current && sameStandingGrant(current, g);
  })) return false;
  const standing = [...target.standing];
  for (const { app: _app, ...g } of offered) if (!hasStandingGrant({ ...target, standing }, g)) standing.push(g);
  commitConnectionPolicy(target, { standing });
  emit(userId, { type: "connections", connections });
  return true;
}

export async function applyDisclosureTrust(userId: string, target: DisclosureTrustTarget, reviewedTarget: string | undefined, current?: () => boolean): Promise<boolean> {
  const state = user(userId);
  if (target.kind === "connection") {
    const conn = state.connections.find(c => c.app === target.app);
    if (!conn || conn.disclosurePolicy === "trust") return false;
    commitConnectionPolicy(conn, { disclosurePolicy: "trust" });
    emit(userId, { type: "connections", connections: state.connections });
    return true;
  }
  if (target.kind === "other-app") {
    if (!state.otherApps.some(a => a.id === target.id)) return false;
    setOtherApp(userId, target.id, undefined, "trust");
    return true;
  }
  if (target.kind === "web") return state.settings.webDisclosure?.[target.connector] === "trust";
  if (target.kind === "mcp") {
    return setMcpDisclosureTrust(userId, target.serverId, current);
  }
  if (target.kind === "composio") {
    if (target.scheduled) {
      if (!canScheduleConnector(state, "composio")) return false;
      setComposioDisclosurePolicies(userId, { scheduledPolicy: "trust" });
    } else {
      setComposioDisclosurePolicies(userId, { policy: "trust" });
    }
    return true;
  }
  if (target.kind === "plugin") {
    if (isLookupDisclosurePlugin(target.pluginId)) {
      if (!reviewedTarget) throw new Error("Missing lookup identity.");
      setLookupDisclosure(userId, target.pluginId, reviewedTarget);
      return lookupDisclosureGranted(state, target.pluginId, reviewedTarget);
    }
    const hooks = getPlugin(target.pluginId)?.disclosure;
    if (!hooks) throw new Error("Missing plugin permission owner.");
    await hooks.applyTrust(userId, reviewedTarget, current);
    return hooks.isTrusted(state, reviewedTarget);
  }
  return target satisfies never;
}
