import { browserAddress, browserToolPolicy, isBrowserOpenPermission } from "./browser-navigation.ts";
import type { SensitiveScope } from "./sensitive-changes.ts";
import type { AppId, HealthProvider, SourceId } from "./types/connections.ts";
import { BUILT_IN_CONNECTORS, isBuiltInConnector, type BuiltInConnectorId, type ModelDisclosureCategory, type WebPermission } from "./types/settings.ts";

/** Server-supplied target for an on-card "Always trust sending data to <service>" opt-in. */
export type DisclosureTrustTarget =
  | { kind: "connection"; app: AppId; label: string }
  | { kind: "other-app"; id: string; label: string }
  | { kind: "web"; connector: BuiltInConnectorId; label: string }
  | { kind: "plugin"; pluginId: string; label: string }
  | { kind: "mcp"; serverId: string; label: string }
  | { kind: "composio"; label: string; scheduled?: boolean };

/** Server-supplied target for an on-card "Always allow reading <health provider>" opt-in. */
export interface HealthReadTarget {
  provider: HealthProvider;
  label: string;
  scheduled?: boolean;
}

/** Server-supplied target for an opt-in "Allow <app> for this conversation" checkbox on an approval card. */
export interface ChatGrantTarget {
  kind: "other-app";
  id: string;
  label: string;
  account?: string;
}

/** Private read scopes owned by plugin settings. Each scope needs a matching revocation control. */
export const PLUGIN_READ_POLICIES = {
  telegram: ["readPolicy"],
  openbudget: ["readPolicy", "investmentReadPolicy"],
} as const;

export type ReadPolicyPlugin = keyof typeof PLUGIN_READ_POLICIES;
/** Verified lookup permissions authorize sending read filters only. The
 * evaluated target must still match the enrollment that received consent. */
export const LOOKUP_DISCLOSURE_PLUGINS = ["telegram", "openbudget", "garmin", "oura"] as const;
export type LookupDisclosurePlugin = (typeof LOOKUP_DISCLOSURE_PLUGINS)[number];
export function isLookupDisclosurePlugin(id: string): id is LookupDisclosurePlugin {
  return LOOKUP_DISCLOSURE_PLUGINS.some(plugin => plugin === id);
}
export const CHAT_READ_PLUGINS = ["telegram"] as const satisfies readonly ReadPolicyPlugin[];
export type ChatReadPlugin = (typeof CHAT_READ_PLUGINS)[number];
export type PluginReadPolicyKey = (typeof PLUGIN_READ_POLICIES)[ReadPolicyPlugin][number];
export function validPluginReadScope(id: ReadPolicyPlugin, key: PluginReadPolicyKey): boolean {
  return Object.hasOwn(PLUGIN_READ_POLICIES, id) && PLUGIN_READ_POLICIES[id].some(scope => scope === key);
}

export interface PluginReadTarget {
  pluginId: ReadPolicyPlugin;
  policyKey: PluginReadPolicyKey;
  label: string;
}

/**
 * Discriminated union of the at-most-one reusable permission offer presented on an `ApprovalPart`.
 * Makes competing remember mechanisms unrepresentable simultaneously across server, text, and voice UI.
 */
export type RememberOffer =
  | { kind: "standing"; app: SourceId }
  | { kind: "sensitive"; app: SourceId; scopes: SensitiveScope[] }
  | { kind: "disclosure-trust"; target: DisclosureTrustTarget }
  | { kind: "browser-site"; site: import("./browser-navigation.ts").BrowserSitePermission }
  | { kind: "web-scope"; primary: WebPermission; alternatives: WebPermission[] }
  | { kind: "folder-write"; path: string; scheduled: boolean }
  | { kind: "other-app-chat"; target: ChatGrantTarget }
  | { kind: "account-read-auto"; app: AppId }
  | { kind: "attachment-storage"; app: AppId }
  | { kind: "plugin-read-auto"; target: PluginReadTarget }
  | { kind: "health-read-auto"; target: HealthReadTarget }
  | { kind: "model-disclosure"; scope: "sensitive" | ModelDisclosureCategory[] };

export interface RememberOfferUiSpec {
  control: "checkbox" | "radios" | "secondary-button";
  voiceClickAllowed: true;
  voiceSpeechAllowed: false;
}

export const REMEMBER_OFFER_UI = {
  standing: { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  sensitive: { control: "secondary-button", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "disclosure-trust": { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "browser-site": { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "web-scope": { control: "radios", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "folder-write": { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "other-app-chat": { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "account-read-auto": { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "attachment-storage": { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "plugin-read-auto": { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "health-read-auto": { control: "checkbox", voiceClickAllowed: true, voiceSpeechAllowed: false },
  "model-disclosure": { control: "secondary-button", voiceClickAllowed: true, voiceSpeechAllowed: false },
} as const satisfies Record<RememberOffer["kind"], RememberOfferUiSpec>;

export type ReusableConsentKind =
  | RememberOffer["kind"]
  | "browser-typing-chat"
  | "account-read-chat"
  | "composio-disclosure-trust"
  | "composio-disclosure-scheduled"
  | "health-chat"
  | "health-read-scheduled"
  | "desktop-read-chat"
  | "desktop-full-control-chat"
  | "voice-elevenlabs-trust";

/**
 * Canonical allowlist of reasons an approval card may intentionally forbid "Don't ask again"
 * (`noAlways: true`). Enforced statically by `scripts/security-ast-rules.ts` so one-time-only cards
 * cannot be added accidentally or silently suppress reusable consents.
 */
export const ONE_TIME_ONLY_REASONS = {
  "unverified-tool": "Operation or parameter shape is not verified in the connector catalog.",
  "desktop-action": "Host Computer Use / Fast-Forward actions require explicit per-action or per-chat consent.",
  "desktop-commit-action": "Committing desktop actions require confirmation in Full Control.",
  "desktop-live-stream": "Experimental Live Desktop streaming requires explicit per-session consent for selected apps.",
  "destructive-delete": "Permanent local file, note, or folder deletion always requires individual confirmation.",
  "guest-host-write": "Sandbox-originated writes to host folders require per-change review.",
  "sensitive-file-write": "Destructive or policy-forced host file edits require individual review.",
  "memory-mutation": "Untrusted-chat memory and knowledge-map mutations require per-change confirmation.",
  "schedule-mutation": "Creating, editing, or deleting recurring tasks always requires individual approval.",
  "today-goal": "Starting or changing a background goal in chat always requires individual approval.",
  "custom-http-request": "Arbitrary HTTP requests always require one-time review.",
  "one-time-upload": "Folder-audience cloud uploads require per-upload review.",
  "ungrantable-action": "Action has no reusable standing or sensitive-change grant (e.g. lasting rule, alternate account, or mixed scope).",
  "read-disclosure": "The lookup has multiple destinations or no single verified owner.",
  "high-risk-disclosure": "High-risk outbound disclosure without an eligible trust target.",
  "account-read-policy": "Account read approval follows the connector's per-chat or per-request read policy.",
  "unverified-scope": "The account, enrollment or permission scope could not be verified for future use.",
  "unknown-model-source": "At least one private source could not be classified for model access.",
  "online-ocr": "Sending an image to an online model for text recognition requires approval for that image.",
  "browser-model-switch": "Changing the model for this chat requires a separate choice when Hosted Browser starts.",
  "browser-origin-navigation": "An address with a protected secret or private origin requires one-time approval.",
  "browser-upload": "Each batch of browser file uploads requires review of the files and site.",
  "browser-committing-action": "Sensitive controls and cross-origin actions cannot receive permanent approval.",
  "browser-key": "A standalone key can activate a different focused control. Only the session can be approved.",
  "browser-takeover": "Handing browser control to the user pauses the assistant until control is returned.",
} as const;

export type OneTimeOnlyReason = keyof typeof ONE_TIME_ONLY_REASONS;

/** New cards must have exactly one disposition. Legacy cards are read separately below. */
type ApprovalConsent =
  | { canAlways: true; remember: RememberOffer; oneTimeReason?: never }
  | { canAlways: false; oneTimeReason: OneTimeOnlyReason; remember?: never };

export function approvalConsent(offer: RememberOffer | undefined, reason: OneTimeOnlyReason | undefined): ApprovalConsent | undefined {
  if (offer && !reason && Object.hasOwn(REMEMBER_OFFER_UI, offer.kind)) return { canAlways: true, remember: offer };
  if (!offer && reason && Object.hasOwn(ONE_TIME_ONLY_REASONS, reason)) return { canAlways: false, oneTimeReason: reason };
  return undefined;
}

/** Validate the final decision against the operation, not just the spelling
 * of its reason. Used for live, voice and unattended approvals alike. */
export function resolveCardConsent(
  offer: RememberOffer | undefined, reason: OneTimeOnlyReason | undefined,
  card: { app: SourceId; kind: string; reason?: string; tool: string; multipleDestinations: boolean;
    verifiedRead: boolean; hasReusableTarget: boolean; unverifiedLookup?: boolean;
    destinationOnly?: "domain" | "searches"; privateOrigin?: boolean },
): ApprovalConsent | undefined {
  const consent = approvalConsent(offer, reason);
  if (!consent) return undefined;
  const lookup = card.reason === "read-disclosure";
  if (lookup && card.kind !== "read") return undefined;
  if (card.app === "web" && isBuiltInConnector(card.tool)) {
    if (offer?.kind === "disclosure-trust" && offer.target.kind === "web" && offer.target.connector === card.tool) return consent;
    if (card.privateOrigin) return card.tool === "web_fetch" && !offer && reason === "high-risk-disclosure" ? consent : undefined;
    if (offer?.kind !== "web-scope") return undefined;
    const [destination, exact] = BUILT_IN_CONNECTORS[card.tool];
    if (card.destinationOnly) {
      return card.destinationOnly === destination && offer.primary.kind === destination &&
        !offer.alternatives.length ? consent : undefined;
    }
    return offer.primary.kind === exact && offer.alternatives.length === 1 &&
      offer.alternatives[0]?.kind === destination ? consent : undefined;
  }
  if (offer) {
    if (offer.kind === "web-scope") return undefined;
    if (offer.kind === "browser-site") {
      const policy = browserToolPolicy(card.tool);
      const { permission, origin } = offer.site;
      if (card.app !== "browser" || card.kind !== "send" || browserAddress(origin)?.origin !== origin) return undefined;
      // Third-party resources are a separate opt-in on the opening card.
      if (isBrowserOpenPermission(permission) && policy === "open" && !card.multipleDestinations) return consent;
      if (permission === "typing" && policy === "typing") return consent;
      if (permission === "actions" && (policy === "action" || policy === "typing")) return consent;
      return undefined;
    }
    if (offer.kind === "plugin-read-auto" &&
        (offer.target.pluginId !== card.app || !validPluginReadScope(offer.target.pluginId, offer.target.policyKey))) return undefined;
    if (offer.kind === "health-read-auto" && offer.target.provider !== card.app) return undefined;
    if ((offer.kind === "account-read-auto" || offer.kind === "attachment-storage") && offer.app !== card.app) return undefined;
    if (offer.kind === "other-app-chat" && card.app !== "composio") return undefined;
    if (lookup && offer.kind !== "disclosure-trust" && offer.kind !== "other-app-chat") return undefined;
    if (card.kind === "read" && !lookup && !["plugin-read-auto", "account-read-auto", "attachment-storage", "health-read-auto"].includes(offer.kind)) return undefined;
    if (offer.kind === "disclosure-trust") {
      const target = offer.target;
      if (target.kind === "plugin" && (target.pluginId !== card.app ||
          (isLookupDisclosurePlugin(target.pluginId) && !lookup))) return undefined;
      if (target.kind === "connection" && card.app !== target.app && card.app !== "composio") return undefined;
      if ((target.kind === "composio" || target.kind === "other-app") && card.app !== "composio") return undefined;
      if (target.kind === "mcp" && card.app !== "mcp") return undefined;
      if (target.kind === "web") return undefined;
    }
    return consent;
  }
  if (card.hasReusableTarget || card.verifiedRead) return undefined;
  if (lookup) {
    // A combined transfer cannot be authorized using a grant for just one
    // recipient. A known single destination must have an actual save path.
    if (reason === "unverified-tool") return card.unverifiedLookup ? consent : undefined;
    if (!card.multipleDestinations) return undefined;
    return reason === "read-disclosure" || reason === "high-risk-disclosure" ||
      reason === "ungrantable-action" ? consent : undefined;
  }
  if (card.kind === "read") return reason === "unverified-scope" ? consent : undefined;
  switch (reason) {
    case "desktop-action":
    case "desktop-commit-action":
    case "desktop-live-stream": return card.app === "desktop" ? consent : undefined;
    case "destructive-delete": return card.kind === "delete" ? consent : undefined;
    case "sensitive-file-write":
    case "guest-host-write":
    case "unverified-scope": return card.app === "notes" || card.app === "local-files" ? consent : undefined;
    case "memory-mutation": return card.app === "memory" ? consent : undefined;
    case "schedule-mutation": return card.app === "schedules" ? consent : undefined;
    case "today-goal": return card.app === "today" ? consent : undefined;
    case "custom-http-request": return card.app === "web" && card.tool === "web_request" ? consent : undefined;
    case "unknown-model-source": return card.app === "model-provider" ? consent : undefined;
    case "online-ocr": return card.app === "model-provider" && card.kind === "send" && card.tool === "online_ocr" &&
      !card.multipleDestinations ? consent : undefined;
    case "browser-model-switch": return card.app === "model-provider" && card.kind === "send" && card.tool === "browser_model_switch" &&
      !card.multipleDestinations ? consent : undefined;
    case "browser-origin-navigation": return card.app === "browser" && card.tool === "browser_open" ? consent : undefined;
    case "browser-upload": return card.app === "browser" && card.tool === "browser_upload" ? consent : undefined;
    case "browser-key": return card.app === "browser" && browserToolPolicy(card.tool) === "key" ? consent : undefined;
    case "browser-committing-action": {
      const policy = browserToolPolicy(card.tool);
      return card.app === "browser" && (policy === "action" || policy === "typing") ? consent : undefined;
    }
    case "browser-takeover": return card.app === "browser" && card.tool === "browser_request_takeover" ? consent : undefined;
    case "account-read-policy":
    case "read-disclosure":
    case undefined: return undefined;
    case "unverified-tool":
    case "one-time-upload":
    case "ungrantable-action":
    case "high-risk-disclosure": return consent;
    default: return reason satisfies never;
  }
}

export type ScheduledConsentBehavior = "reuses-grant" | "dedicated-setting" | "always-stops";

/** Type-level invariant: permanent consents can NEVER be granted by spoken command alone. */
export type ConsentControlSpec =
  | {
      scope: "permanent";
      voiceSpeechCanGrant: false;
      scheduledBehavior: ScheduledConsentBehavior;
      scheduledNote?: string;
      settingsOwnerFile: string;
      settingsUiControlId: string;
      revokeEndpoint: string;
    }
  | {
      scope: "chat";
      voiceSpeechCanGrant: boolean;
      scheduledBehavior: "always-stops";
      scheduledNote: string;
      settingsOwnerFile: string;
      settingsUiControlId: string;
      revokeEndpoint: string;
    };

export const CONSENT_REGISTRY = {
  standing: {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/connectors/connection-permissions.ts",
    settingsUiControlId: "connections.details.standing",
    revokeEndpoint: "PATCH /api/connections/:app",
  },
  sensitive: {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/connectors/connection-permissions.ts",
    settingsUiControlId: "connections.details.sensitiveChanges",
    revokeEndpoint: "PATCH /api/connections/:app/sensitive-changes",
  },
  "disclosure-trust": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/connectors/connection-permissions.ts",
    settingsUiControlId: "connections.details.disclosure",
    revokeEndpoint: "PATCH /api/connections/:app",
  },
  "composio-disclosure-trust": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/connectors/composio/policy.ts",
    settingsUiControlId: "connections.composio.disclosure",
    revokeEndpoint: "DELETE /api/connections/composio/policy",
  },
  "composio-disclosure-scheduled": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "dedicated-setting",
    settingsOwnerFile: "server/connectors/composio/policy.ts",
    settingsUiControlId: "connections.scheduled.composioDisclosure",
    revokeEndpoint: "DELETE /api/connections/composio/policy",
  },
  "browser-typing-chat": {
    scope: "chat",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "always-stops",
    scheduledNote: "Browser typing requires an interactive chat and an approved page.",
    settingsOwnerFile: "server/store/browser-sites.ts",
    settingsUiControlId: "settings.browser.chatTyping",
    revokeEndpoint: "PATCH /api/settings/browser-chat-typing",
  },
  "browser-site": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "always-stops",
    scheduledNote: "Hosted Browser requires live supervision.",
    settingsOwnerFile: "server/store/browser-sites.ts",
    settingsUiControlId: "settings.browser.sites",
    revokeEndpoint: "PATCH /api/settings/browser-sites",
  },
  "web-scope": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/store/web-permissions.ts",
    settingsUiControlId: "connections.builtIn.webPermissions",
    revokeEndpoint: "DELETE /api/connections/built-in/saved",
  },
  "folder-write": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "dedicated-setting",
    settingsOwnerFile: "server/files/grants.ts",
    settingsUiControlId: "settings.privacy.folders",
    revokeEndpoint: "PATCH /api/folders/:id",
  },
  "other-app-chat": {
    scope: "chat",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "always-stops",
    scheduledNote: "Per-conversation grants for unverified Other apps never carry into unattended scheduled runs.",
    settingsOwnerFile: "server/connectors/read-policy.ts",
    settingsUiControlId: "connections.chatGrants.otherApp",
    revokeEndpoint: "DELETE /api/connections/chat-reads",
  },
  "model-disclosure": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/store/model-context.ts",
    settingsUiControlId: "connections.modelContext",
    revokeEndpoint: "PUT /api/connections/model-context",
  },
  "account-read-auto": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/connectors/connection-permissions.ts",
    settingsUiControlId: "connections.details.accountReads",
    revokeEndpoint: "PATCH /api/connections/:app",
  },
  "attachment-storage": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/connectors/connection-permissions.ts",
    settingsUiControlId: "connections.details.attachmentStorage",
    revokeEndpoint: "PATCH /api/connections/:app",
  },
  "account-read-chat": {
    scope: "chat",
    voiceSpeechCanGrant: true,
    scheduledBehavior: "always-stops",
    scheduledNote: "Per-chat account read grants apply only to the interactive chat; scheduled runs respect connection readPolicy.",
    settingsOwnerFile: "server/connectors/read-policy.ts",
    settingsUiControlId: "connections.chatGrants.accountRead",
    revokeEndpoint: "DELETE /api/connections/chat-reads",
  },
  "health-chat": {
    scope: "chat",
    voiceSpeechCanGrant: true,
    scheduledBehavior: "always-stops",
    scheduledNote: "Per-chat health read grants apply only to the interactive chat; scheduled runs use health-read-auto or health-read-scheduled.",
    settingsOwnerFile: "server/connectors/health-consent.ts",
    settingsUiControlId: "connections.health.chatPermissions",
    revokeEndpoint: "DELETE /api/connections/health/:provider/permissions/:chatId",
  },
  "plugin-read-auto": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    scheduledNote: "Telegram cannot run on a schedule. OpenBudget still requires separate scheduled access.",
    settingsOwnerFile: "server/connectors/plugin-consent.ts",
    settingsUiControlId: "plugins.readPolicy",
    revokeEndpoint: "PATCH /api/plugins/:id/permissions",
  },
  "health-read-auto": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "reuses-grant",
    settingsOwnerFile: "server/connectors/health-consent.ts",
    settingsUiControlId: "plugins.health.readPolicy",
    revokeEndpoint: "DELETE /api/connections/health/:provider/policy",
  },
  "health-read-scheduled": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "dedicated-setting",
    settingsOwnerFile: "server/connectors/health-consent.ts",
    settingsUiControlId: "connections.scheduled.healthReadPolicy",
    revokeEndpoint: "DELETE /api/connections/health/:provider/policy",
  },
  "desktop-read-chat": {
    scope: "chat",
    voiceSpeechCanGrant: true,
    scheduledBehavior: "always-stops",
    scheduledNote: "Desktop Computer Use is locked off in scheduled tasks.",
    settingsOwnerFile: "plugins/fastforward/core/agent-desktop.ts",
    settingsUiControlId: "connections.chatGrants.desktopRead",
    revokeEndpoint: "DELETE /api/connections/chat-reads",
  },
  "desktop-full-control-chat": {
    scope: "chat",
    voiceSpeechCanGrant: true,
    scheduledBehavior: "always-stops",
    scheduledNote: "Desktop Computer Use is locked off in scheduled tasks.",
    settingsOwnerFile: "plugins/fastforward/core/agent-desktop.ts",
    settingsUiControlId: "connections.chatGrants.desktopFullControl",
    revokeEndpoint: "DELETE /api/connections/chat-reads",
  },
  "voice-elevenlabs-trust": {
    scope: "permanent",
    voiceSpeechCanGrant: false,
    scheduledBehavior: "always-stops",
    scheduledNote: "Live ElevenLabs voice playback only runs during interactive Voice Mode.",
    settingsOwnerFile: "server/voice/index.ts",
    settingsUiControlId: "settings.voice.elevenLabsDisclosure",
    revokeEndpoint: "PUT /api/voice/settings",
  },
} as const satisfies Record<ReusableConsentKind, ConsentControlSpec>;

/** Where a reusable setting applies when a background run stops for approval.
 * Broker-owned web permissions require a fresh, displayed request on a manual run. */
export function scheduledPermissionMode(offer: RememberOffer) {
  if (offer.kind === "web-scope" || (offer.kind === "disclosure-trust" && offer.target.kind === "web")) return "manual";
  if (offer.kind === "health-read-auto") return offer.target.scheduled ? "scheduled" : "unavailable";
  if (offer.kind === "disclosure-trust" && offer.target.kind === "composio") return offer.target.scheduled ? "scheduled" : "unavailable";
  if (offer.kind === "folder-write" && !offer.scheduled) return "unavailable";
  switch (CONSENT_REGISTRY[offer.kind].scheduledBehavior) {
    case "always-stops": return "unavailable";
    case "dedicated-setting": return "scheduled";
    case "reuses-grant": return "shared";
  }
}

type DisclosureTrustOwners = {
  [Kind in DisclosureTrustTarget["kind"]]: { settingsOwnerFile: string; settingsUiControlId: string } &
    (Kind extends "plugin" ? {
      /** Arguments to apiRequest, relative to the /api mount. */
      revokeEndpoints: {
        [Id in import("./capabilities.ts").PluginId]?: readonly ["DELETE", `/plugins/${Id}/${string}`];
      };
    } : { revokeEndpoint: string });
};

export const DISCLOSURE_TRUST_OWNERS = {
  connection: {
    settingsOwnerFile: "server/connectors/connection-permissions.ts",
    settingsUiControlId: "connections.details.disclosure",
    revokeEndpoint: "PATCH /api/connections/:app",
  },
  "other-app": {
    settingsOwnerFile: "server/connectors/access.ts",
    settingsUiControlId: "connections.otherApps.disclosure",
    revokeEndpoint: "PUT /api/other-apps/:id",
  },
  web: {
    settingsOwnerFile: "server/store/web-permissions.ts",
    settingsUiControlId: "connections.builtIn.webDisclosure",
    revokeEndpoint: "PATCH /api/connections/built-in/:id/permissions",
  },
  plugin: {
    settingsOwnerFile: "server/voice/elevenlabs.ts",
    settingsUiControlId: "plugins.disclosure",
    revokeEndpoints: {
      podcast: ["DELETE", "/plugins/podcast/voice/disclosure"],
      standup: ["DELETE", "/plugins/standup/disclosure"],
      music: ["DELETE", "/plugins/music/disclosure"],
      telegram: ["DELETE", "/plugins/telegram/disclosure"],
      openbudget: ["DELETE", "/plugins/openbudget/disclosure"],
      garmin: ["DELETE", "/plugins/garmin/disclosure"],
      oura: ["DELETE", "/plugins/oura/disclosure"],
    },
  },
  mcp: {
    settingsOwnerFile: "server/connectors/mcp.ts",
    settingsUiControlId: "settings.mcp.disclosure",
    revokeEndpoint: "PATCH /api/mcp/servers/:id",
  },
  composio: {
    settingsOwnerFile: "server/connectors/composio/policy.ts",
    settingsUiControlId: "connections.composio.disclosure",
    revokeEndpoint: "DELETE /api/connections/composio/policy",
  },
} as const satisfies DisclosureTrustOwners;

export type DisclosurePlugin = keyof typeof DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints;

export interface LegacyRememberFields {
  app: SourceId;
  kind: string;
  canAlways?: boolean;
  reason?: string;
  remember?: RememberOffer;
  modelDisclosureSensitive?: true;
  modelDisclosureCategories?: ModelDisclosureCategory[];
  disclosureTrustTarget?: DisclosureTrustTarget;
  webPermission?: WebPermission;
  webPermissionAlternatives?: WebPermission[];
  chatGrantTarget?: ChatGrantTarget;
  healthReadTarget?: HealthReadTarget;
  sensitiveScopes?: SensitiveScope[];
  folderScope?: string;
  folderScopeScheduled?: boolean;
}

/** A chat grant is offered only for ordinary typing on a live, approved page. */
export function canAllowBrowserChatTyping(app: SourceId, offer: RememberOffer | undefined,
  session: import("./browser-navigation.ts").BrowserSessionOffer | undefined): boolean {
  return app === "browser" && offer?.kind === "browser-site" && offer.site.permission === "typing" &&
    !!session?.scopeId && session.actions === true && session.origin === offer.site.origin;
}

/** Only a reviewed site opening can offer to keep its third-party resource permission. */
export function canRememberBrowserResources(card: LegacyRememberFields & {
  browserSession?: import("./browser-navigation.ts").BrowserSessionOffer;
}): boolean {
  return card.app === "browser" && card.canAlways === true && card.remember?.kind === "browser-site" &&
    isBrowserOpenPermission(card.remember.site.permission) && card.browserSession?.resources === true &&
    card.remember.site.origin === card.browserSession.origin;
}

/** Resolves the single authoritative `RememberOffer` from either `part.remember` or legacy `ApprovalPart` fields. */
export function deriveRememberOffer(part: LegacyRememberFields): RememberOffer | undefined {
  if (!part.canAlways) return undefined;
  // A saved receipt can outlive the plugin or the permission it used to offer.
  if (part.remember?.kind === "plugin-read-auto" &&
      !validPluginReadScope(part.remember.target.pluginId, part.remember.target.policyKey)) return undefined;
  if (part.remember) return part.remember;
  if (part.app === "model-provider") {
    if (part.modelDisclosureSensitive) return { kind: "model-disclosure", scope: "sensitive" };
    if (part.modelDisclosureCategories?.length) {
      return { kind: "model-disclosure", scope: [...part.modelDisclosureCategories] };
    }
    return undefined;
  }
  if (part.disclosureTrustTarget) return { kind: "disclosure-trust", target: part.disclosureTrustTarget };
  if (part.webPermission) {
    return {
      kind: "web-scope",
      primary: part.webPermission,
      alternatives: [...(part.webPermissionAlternatives ?? [])],
    };
  }
  if (part.chatGrantTarget) return { kind: "other-app-chat", target: part.chatGrantTarget };
  if (part.healthReadTarget) return { kind: "health-read-auto", target: part.healthReadTarget };
  if (part.sensitiveScopes?.length) return { kind: "sensitive", app: part.app, scopes: [...part.sensitiveScopes] };
  if (part.folderScope) return { kind: "folder-write", path: part.folderScope, scheduled: Boolean(part.folderScopeScheduled) };
  if (part.kind !== "read" && part.reason !== "read-disclosure" && part.reason !== "unverified-tool") {
    return { kind: "standing", app: part.app };
  }
  return undefined;
}
