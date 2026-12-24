import { isScheduledCapabilityLocked } from "@shared/capabilities";
import {
  CONSENT_REGISTRY,
  DISCLOSURE_TRUST_OWNERS,
  type DisclosureTrustTarget,
  type LookupDisclosurePlugin,
  type RememberOffer,
  type ReusableConsentKind,
} from "@shared/consent-registry";

export interface ConsentUiOwnerSpec {
  readonly controlId: string;
  readonly component: string;
}

/**
 * Exhaustive client-side registry mapping every `DisclosureTrustTarget["kind"]`
 * to its owning Settings/Connections UI control and component.
 */
export const DISCLOSURE_TRUST_UI_OWNERS = {
  connection: {
    controlId: DISCLOSURE_TRUST_OWNERS.connection.settingsUiControlId,
    component: "ConnectionDetailsModal",
  },
  "other-app": {
    controlId: DISCLOSURE_TRUST_OWNERS["other-app"].settingsUiControlId,
    component: "OtherAppSetupDialog",
  },
  web: {
    controlId: DISCLOSURE_TRUST_OWNERS.web.settingsUiControlId,
    component: "WebPermissionSettings",
  },
  plugin: {
    controlId: DISCLOSURE_TRUST_OWNERS.plugin.settingsUiControlId,
    component: "PluginSettings",
  },
  mcp: {
    controlId: DISCLOSURE_TRUST_OWNERS.mcp.settingsUiControlId,
    component: "CustomMcpSection",
  },
  composio: {
    controlId: DISCLOSURE_TRUST_OWNERS.composio.settingsUiControlId,
    component: "ComposioAccount",
  },
} as const satisfies Record<DisclosureTrustTarget["kind"], ConsentUiOwnerSpec>;

export function disclosureTrustControlId(kind: DisclosureTrustTarget["kind"]): string {
  return DISCLOSURE_TRUST_UI_OWNERS[kind].controlId;
}

/** The approved destination is a plugin account, and some plugins are chat-only. */
export function lookupTrustLabels(id: LookupDisclosurePlugin) {
  if (id === "openbudget") return { hint: "openbudget.filterHint", always: "openbudget.rememberFilters" } as const;
  return {
    hint: "disclosure.lookupHint",
    always: isScheduledCapabilityLocked(id) ? "disclosure.lookupAlways" : "disclosure.lookupAlwaysScheduled",
  } as const;
}

/**
 * Exhaustive client-side registry mapping every `ReusableConsentKind` from `CONSENT_REGISTRY`
 * to its owning UI control identifier and component.
 */
export const CONSENT_UI_OWNERS = {
  standing: {
    controlId: CONSENT_REGISTRY.standing.settingsUiControlId,
    component: "SensitiveChanges",
  },
  sensitive: {
    controlId: CONSENT_REGISTRY.sensitive.settingsUiControlId,
    component: "SensitiveChanges",
  },
  "disclosure-trust": {
    controlId: CONSENT_REGISTRY["disclosure-trust"].settingsUiControlId,
    component: "DisclosurePolicyControl",
  },
  "composio-disclosure-trust": {
    controlId: CONSENT_REGISTRY["composio-disclosure-trust"].settingsUiControlId,
    component: "ComposioAccount",
  },
  "composio-disclosure-scheduled": {
    controlId: CONSENT_REGISTRY["composio-disclosure-scheduled"].settingsUiControlId,
    component: "ScheduledAccessCard",
  },
  "browser-typing-chat": {
    controlId: CONSENT_REGISTRY["browser-typing-chat"].settingsUiControlId,
    component: "BrowserSection",
  },
  "browser-site": {
    controlId: CONSENT_REGISTRY["browser-site"].settingsUiControlId,
    component: "BrowserSection",
  },
  "web-scope": {
    controlId: CONSENT_REGISTRY["web-scope"].settingsUiControlId,
    component: "WebPermissionSettings",
  },
  "folder-write": {
    controlId: CONSENT_REGISTRY["folder-write"].settingsUiControlId,
    component: "FolderShare",
  },
  "other-app-chat": {
    controlId: CONSENT_REGISTRY["other-app-chat"].settingsUiControlId,
    component: "ConnectionsPage",
  },
  "model-disclosure": {
    controlId: CONSENT_REGISTRY["model-disclosure"].settingsUiControlId,
    component: "ModelContextPermissions",
  },
  "account-read-chat": {
    controlId: CONSENT_REGISTRY["account-read-chat"].settingsUiControlId,
    component: "ConnectionsPage",
  },
  "account-read-page": {
    controlId: CONSENT_REGISTRY["account-read-page"].settingsUiControlId,
    component: "ConnectionDetailsModal",
  },
  "account-read-auto": {
    controlId: CONSENT_REGISTRY["account-read-auto"].settingsUiControlId,
    component: "ConnectionDetailsModal",
  },
  "attachment-storage": {
    controlId: CONSENT_REGISTRY["attachment-storage"].settingsUiControlId,
    component: "ConnectionDetailsModal",
  },
  "health-chat": {
    controlId: CONSENT_REGISTRY["health-chat"].settingsUiControlId,
    component: "ConnectionsPage",
  },
  "health-read-auto": {
    controlId: CONSENT_REGISTRY["health-read-auto"].settingsUiControlId,
    component: "HealthPermissionsControl",
  },
  "plugin-read-auto": {
    controlId: CONSENT_REGISTRY["plugin-read-auto"].settingsUiControlId,
    component: "PluginReadPermissionsControl",
  },
  "health-read-scheduled": {
    controlId: CONSENT_REGISTRY["health-read-scheduled"].settingsUiControlId,
    component: "ScheduledAccessCard",
  },
  "desktop-read-chat": {
    controlId: CONSENT_REGISTRY["desktop-read-chat"].settingsUiControlId,
    component: "ConnectionsPage",
  },
  "desktop-full-control-chat": {
    controlId: CONSENT_REGISTRY["desktop-full-control-chat"].settingsUiControlId,
    component: "ConnectionsPage",
  },
  "voice-elevenlabs-trust": {
    controlId: CONSENT_REGISTRY["voice-elevenlabs-trust"].settingsUiControlId,
    component: "VoiceSection",
  },
} as const satisfies Record<ReusableConsentKind, ConsentUiOwnerSpec>;

export function consentControlId(kind: ReusableConsentKind): string {
  return CONSENT_UI_OWNERS[kind].controlId;
}

/** The same offer may have a separate policy for unattended runs. */
export function offerControlId(offer: RememberOffer): string {
  if (offer.kind === "health-read-auto" && offer.target.scheduled) return consentControlId("health-read-scheduled");
  if (offer.kind === "disclosure-trust") {
    if (offer.target.kind === "composio" && offer.target.scheduled) return consentControlId("composio-disclosure-scheduled");
    return disclosureTrustControlId(offer.target.kind);
  }
  return consentControlId(offer.kind);
}
