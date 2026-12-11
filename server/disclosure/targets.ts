import { displayOtherAppName } from "../../shared/format.ts";
import type { Connection, DisclosureTrustTarget, OtherApp } from "../../shared/types.ts";
import { otherAppIdFromSource } from "../connectors/access.ts";
import type { Review } from "../core/tools.ts";

interface Services {
  connections: readonly Pick<Connection, "app" | "name" | "disclosurePolicy">[];
  otherApps: readonly Pick<OtherApp, "id" | "name" | "disclosurePolicy">[];
}

function coversDestination(target: DisclosureTrustTarget, destination: string): boolean {
  switch (target.kind) {
    case "other-app":
      return otherAppIdFromSource(destination) === target.id;
    case "connection":
      return destination.split(/[:/]/)[0] === target.app;
    case "mcp":
      return destination === `mcp:${target.serverId}`;
    case "composio":
      return destination === "composio";
    case "web":
      return destination === "web" || destination.startsWith("web:");
    case "plugin":
      return destination === target.pluginId || destination.startsWith(`${target.pluginId}:`);
    default:
      target satisfies never;
      return false;
  }
}

/** Only offer trust for a known, untrusted service that owns the entire batch. */
export function resolveSingleUntrustedTarget(services: Services, destinations: readonly string[]): DisclosureTrustTarget | undefined {
  const first = destinations[0];
  if (!first) return undefined;
  const otherId = otherAppIdFromSource(first);
  let target: DisclosureTrustTarget;
  if (otherId) {
    const entry = services.otherApps.find(app => app.id === otherId);
    if (!entry || entry.disclosurePolicy === "trust") return undefined;
    target = { kind: "other-app", id: entry.id, label: displayOtherAppName(entry) };
  } else {
    const prefix = first.split(/[:/]/)[0];
    const conn = services.connections.find(connection => connection.app === prefix);
    if (!conn || conn.disclosurePolicy === "trust") return undefined;
    target = { kind: "connection", app: conn.app, label: conn.name };
  }
  return destinations.every(dest => coversDestination(target, dest)) ? target : undefined;
}

/** A single-service offer cannot authorize a disclosure flagged for another destination. */
export function restrictDisclosureTrust(review: Review, flagged: ReadonlySet<string>): Review {
  if (review.outcome !== "ask" || !review.request.disclosureTrustTarget) return review;
  const { disclosureTrustTarget, ...request } = review.request;
  for (const destination of flagged) {
    if (!coversDestination(disclosureTrustTarget, destination)) {
      return { ...review, request: { ...request, noAlways: true, oneTimeReason: "high-risk-disclosure" } };
    }
  }
  return review;
}
