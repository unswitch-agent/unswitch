import { browserAddress } from "../../shared/browser-navigation.ts";
import {
  approvalConsent,
  type ApprovalConsent,
  offerTrust,
  type OneTimeOnlyReason,
  type RememberOffer,
} from "../../shared/consent-registry.ts";
import type { SourceId } from "../../shared/types/connections.ts";
import {
  wasmResolveCardConsent,
  type WasmCardConsentProposal,
  type WasmDisclosureTrustSpec,
} from "./policy-kernel.mjs";

export type { ApprovalConsent };

function toWasmDisclosureTrust(target: Extract<RememberOffer, { kind: "disclosure-trust" }>["target"]): WasmDisclosureTrustSpec {
  switch (target.kind) {
    case "connection":
      return { kind: "connection", app: target.app };
    case "other-app":
      return { kind: "other-app" };
    case "web":
      return { kind: "web", connector: target.connector };
    case "plugin":
      return { kind: "plugin", plugin_id: target.pluginId };
    case "mcp":
      return { kind: "mcp" };
    case "composio":
      return { kind: "composio" };
    default: {
      const exhaustive: never = target;
      throw new Error(`Unsupported disclosure trust target: ${String(exhaustive)}`);
    }
  }
}

function toWasmProposal(
  offer: RememberOffer | undefined,
  reason: OneTimeOnlyReason | undefined,
  tool: string,
): WasmCardConsentProposal | undefined {
  // The image choice belongs to the card that shows the image, and that card can save nothing else.
  if (offer?.kind === "model-disclosure" && (offer.scope === "images") !== (tool === "online_ocr")) return undefined;
  if (reason && !offer) return { proposal: "one-time", one_time_reason: reason };
  if (!offer || reason) return undefined;
  switch (offer.kind) {
    case "standing":
      return { proposal: "standing" };
    case "sensitive":
      return { proposal: "sensitive" };
    case "folder-write":
      return { proposal: "folder-write" };
    case "model-disclosure":
      return { proposal: "model-disclosure" };
    case "other-app-chat":
      return { proposal: "other-app-chat" };
    case "web-scope":
      return {
        proposal: "web-scope",
        primary: offer.primary.kind,
        alternatives: offer.alternatives.map((a) => a.kind),
      };
    case "browser-site":
      return {
        proposal: "browser-site",
        permission: offer.site.permission,
        origin_valid: browserAddress(offer.site.origin)?.origin === offer.site.origin,
      };
    case "plugin-read-auto":
      return {
        proposal: "plugin-read-auto",
        plugin_id: offer.target.pluginId,
        policy_key: offer.target.policyKey,
      };
    case "health-read-auto":
      return {
        proposal: "health-read-auto",
        provider: offer.target.provider,
      };
    case "account-read-auto":
      return {
        proposal: "account-read-auto",
        app: offer.app,
      };
    case "attachment-storage":
      return {
        proposal: "attachment-storage",
        app: offer.app,
      };
    case "disclosure-trust":
      return {
        proposal: "disclosure-trust",
        target: toWasmDisclosureTrust(offer.target),
      };
    default: {
      const exhaustive: never = offer;
      throw new Error(`Unsupported remember offer: ${String(exhaustive)}`);
    }
  }
}

/** Validate the final decision against the operation, not just the spelling
 * of its reason. Used for live, voice and unattended approvals alike. */
export function resolveCardConsent(
  offer: RememberOffer | undefined,
  reason: OneTimeOnlyReason | undefined,
  card: {
    app: SourceId;
    kind: string;
    reason?: string;
    tool: string;
    multipleDestinations: boolean;
    verifiedRead: boolean;
    hasReusableTarget: boolean;
    unverifiedLookup?: boolean;
    destinationOnly?: "domain" | "searches";
    privateOrigin?: boolean;
  },
): ApprovalConsent | undefined {
  const consent = approvalConsent(offer, reason);
  if (!consent) return undefined;
  // A combined offer must be allowed for each permission on its own.
  const trust = offerTrust(offer);
  if (trust && !resolveCardConsent({ kind: "disclosure-trust", target: trust }, reason, card)) return undefined;
  const proposal = toWasmProposal(offer, reason, card.tool);
  if (!proposal) return undefined;
  const decision = wasmResolveCardConsent({
    proposal,
    app: card.app,
    kind: card.kind,
    card_reason: card.reason ?? null,
    tool: card.tool,
    multiple_destinations: card.multipleDestinations,
    verified_read: card.verifiedRead,
    has_reusable_target: card.hasReusableTarget,
    unverified_lookup: card.unverifiedLookup ?? false,
    destination_only: card.destinationOnly ?? null,
    private_origin: card.privateOrigin ?? false,
  });
  switch (decision) {
    case "allow-remember":
      return offer && !reason ? consent : undefined;
    case "allow-one-time":
      return !offer && reason ? consent : undefined;
    case "reject":
      return undefined;
    default: {
      const exhaustive: never = decision;
      throw new Error(`Unexpected card consent decision: ${String(exhaustive)}`);
    }
  }
}
