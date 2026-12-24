// App connections and local folder sharing types.

import type { SensitiveScope } from "../sensitive-changes.ts";
import {
  type ActionKind,
  APP_IDS,
  type AppId,
  COMPOSIO_APP_IDS,
  type ComposioAppId,
  DIRECT_APP_IDS,
  type DirectAppId,
  type DisclosurePolicy,
  isDirectApp,
} from "./policy-primitives.ts";

export { type ActionKind, APP_IDS, type AppId, COMPOSIO_APP_IDS, type ComposioAppId, DIRECT_APP_IDS, type DirectAppId, isDirectApp };

export const READ_POLICIES = ["allow", "chat", "each"] as const;
export type ReadPolicy = (typeof READ_POLICIES)[number];

export type ConnectorKind = "composio" | "direct";

/** A temporary picker handle, never the underlying EventKit identifier. */
export interface MacCalendarChoice {
  id: string;
  title: string;
  source: string;
  writable: boolean;
}

export interface DirectConnectInput {
  mailProvider?: import("../direct-servers.ts").MailProvider;
  calendarProvider?: import("../calendar-providers.ts").CalendarProvider;
  /** Optional Nextcloud login when the account email is only a contact address. */
  calendarUsername?: string;
  caldavUrl?: string;
  /** Email address / Apple ID / Yahoo ID / Proton address (for mail & CalDAV). */
  email?: string;
  /** App-specific password or Proton Mail Bridge password. */
  password?: string;
  /** Public IMAP hostname or local Proton Bridge address. */
  imapHost?: string;
  /** Public IMAP uses TLS on 993. Proton Bridge defaults to 1143. */
  imapPort?: number;
  /** Public PEM certificate exported by the local Proton Bridge. */
  bridgeCertificate?: string;
  /** Public SMTP hostname or local Proton Bridge address. */
  smtpHost?: string;
  /** Public SMTP uses TLS on 465 or STARTTLS on 587. Proton Bridge defaults to 1025. */
  smtpPort?: number;
  /** Local synced iCloud Drive folder path (for icloud-drive). */
  folderPath?: string;
  /** Optional short label/alias (e.g. "Work", "Personal"). */
  alias?: string;
}

export interface ICloudDriveProbe {
  found: boolean;
  defaultPath: string | null;
  platform: string;
}

/** Where a step or review comes from: a connected app, shared folders, built-in notes, scheduled tasks, desktop automation, custom MCP, or memory. */
export type SourceId = AppId | "local-files" | "notes" | "canvas" | "tiles" | "schedules" | "today" | "desktop" | "browser" | "composio" | "mcp" | "memory" | "web" | "model-provider" | "garmin" | "oura" | "openbudget" | "telegram" | "slack-channel" | "telebee" | "shop" | "podcast" | "standup" | "music";

export type ConnectionState = "needs-setup" | "ready" | "disabled" | "needs-attention";

/**
 * What the assistant may do in a connected app or MCP server:
 * - "read": look only; anything that changes state is refused.
 * - "ask": look freely and ask before anything that changes state (the default).
 * - "write": look and change without asking (lasting rules still ask).
 */
export type AccessLevel = "read" | "ask" | "write";

/** Allowed access levels for unverified connectors (Other apps and Custom MCP servers). */
export const UNVERIFIED_CONNECTOR_ACCESS = ["read", "ask"] as const;
export type UnverifiedAccessLevel = (typeof UNVERIFIED_CONNECTOR_ACCESS)[number];

/** An app in the person's Composio account without a dedicated page in the UI. */
export interface OtherApp {
  /** Composio's short name for the app, lower case. */
  id: string;
  name: string;
  /** "off" disables the app; "read" allows verified search reads only; "ask" allows clean-chat verified search reads and reviews all other calls. */
  access: "off" | UnverifiedAccessLevel;
  /** Whether sending private/sensitive data to this app requires review ("ask") or is trusted ("trust"). Defaults to "ask". */
  disclosurePolicy?: DisclosurePolicy;
  /** When the assistant first reached for it, or the person added it. */
  seenAt: number;
}

/** Result candidate returned when looking up whether an app exists in Composio (or locally in built-in connectors). */
export interface ComposioAppCandidate {
  id: string;
  name: string;
  builtInApp?: AppId;
  connected?: boolean;
  toolCount?: number;
  sampleTools?: string[];
}

export interface ComposioAppLookupResult {
  query: string;
  composioSignedIn: boolean;
  matches: ComposioAppCandidate[];
  related?: ComposioAppCandidate[];
}

export interface OtherAppConnectResult {
  id: string;
  connected: boolean;
  redirectUrl: string;
  viaDashboard?: boolean;
  accountCount?: number;
  accounts?: string[];
}

export interface OtherAppStatusResult {
  id: string;
  connected: boolean;
  status: "active" | "inactive" | "needs-attention" | "unknown";
  accountCount?: number;
  accounts?: string[];
}

export interface StandingGrant { kind: ActionKind; accountId: string; connectedAt: number; sensitive?: SensitiveScope }

export type SensitiveGrant = StandingGrant & { sensitive: SensitiveScope };

export interface ConnectedAccount {
  /** Local grant generation for this enrollment. Absent on legacy and uninterrupted accounts. */
  readRevision?: number;
  /** Stable identifier (Composio connected_account_id when known, otherwise derived from label/alias). */
  id: string;
  /** Exact Composio connected account id (e.g. "ca_...") when provided by Composio. */
  composioId?: string;
  /** Human-readable account identifier such as an email address, username, or workspace name. */
  label: string;
  /** Stable display number while the provider supplies no account name or address. */
  fallbackNumber?: number;
  /** Optional short label/alias (e.g. "Work", "Personal") for distinguishing multiple accounts. */
  alias?: string;
  /** Provider-issued alternate account handles (e.g. MCP account handles from COMPOSIO_SEARCH_TOOLS) strictly bound to this enrollment. */
  providerAliases?: string[];
  status: "active" | "inactive" | "needs-attention";
  /** Locally assigned activation time used to bind permissions. */
  connectedAt?: number;
  /** The last creation time reported by the hosted provider, when available. */
  providerConnectedAt?: number;
  /** Digest of the provider-confirmed identity. Only used to recognize superseded enrollments within this app. */
  providerIdentity?: string;
}

export interface AccountReadGrant {
  accountId: string;
  connectedAt: number;
  providerScope?: string;
}

export interface Connection {
  app: AppId;
  name: string;
  vendor: string;
  description: string;
  /** How this app connects: through Composio Connect OAuth, or directly from this computer. */
  connector?: ConnectorKind;
  state: ConnectionState;
  /** User preference independent of provider availability and account discovery. */
  userDisabled?: boolean;
  /** This Off state was set only while reconciling a missing enrollment record. */
  recoveryHold?: true;
  /** Summary display string for connected account(s), kept in sync with `accounts`. */
  account?: string;
  /** All connected accounts for this app (e.g. work and personal Gmail, Outlook, Calendar, or Drive). */
  accounts?: ConnectedAccount[];
  /** Monotonic local activation clock, retained even when every account disconnects. */
  lastAccountActivation?: number;
  accountType?: string;
  attention?: string;
  connectedAt?: number;
  lastUsedAt?: number;
  /** Sensitive action kinds this app can perform. */
  reviewActions: ActionKind[];
  /** What the assistant may do here. Absent in older data means "ask". */
  access?: AccessLevel;
  /** Saved ordinary action and sensitive-effect permissions, bound to the connected account. */
  standing: StandingGrant[];
  /** Ordinary account reads are automatic in installations created before this setting existed. */
  readPolicy?: ReadPolicy;
  /** Exceptions to the connection read policy, limited to the reviewed enrollment and mailbox. */
  accountReadGrants?: AccountReadGrant[];
  /** Per-enrollment consent for temporary copies made by hosted attachment reads. Absent means ask. */
  attachmentStorage?: { accountId: string; connectedAt: number; policy: "block" | "allow" }[];
  readPolicyRevision?: number;
  accountReadClock?: number;
  /** Whether sending private/sensitive data to this service requires review ("ask") or is trusted ("trust"). Defaults to "ask". */
  disclosurePolicy?: DisclosurePolicy;
  webProtectionInstalled?: boolean;
  /** An explicit local uninstall takes precedence over background account discovery. */
  uninstalled?: boolean;
  /** An explicit local disconnect takes precedence over background Composio sync until reconnected. */
  disconnected?: boolean;
  notes: string[];
  /** True once this app is backed by a live Composio sign-in. */
  live?: boolean;
}

export const SCHEDULED_FOLDER_POLICIES = ["inherit", "off", "read", "ask", "never"] as const;
export type ScheduledFolderPolicy = (typeof SCHEDULED_FOLDER_POLICIES)[number];

export const HEALTH_PROVIDERS = ["garmin", "oura"] as const;
export type HealthProvider = (typeof HEALTH_PROVIDERS)[number];

export const HEALTH_READ_POLICIES = ["chat", "allow"] as const;
export type HealthReadPolicy = (typeof HEALTH_READ_POLICIES)[number];

export const SCHEDULED_HEALTH_POLICIES = ["inherit", "chat", "allow"] as const;
export type ScheduledHealthPolicy = (typeof SCHEDULED_HEALTH_POLICIES)[number];

export interface HealthPermissionPolicy {
  readPolicy: HealthReadPolicy;
  scheduledReadPolicy: ScheduledHealthPolicy;
}

export interface FolderGrant {
  requiresReauthorization?: boolean;
  id: string;
  /** Absolute path, resolved by the runtime. */
  path: string;
  name: string;
  mode: "read" | "write";
  /** The folder consent for permitted mutations. Read-only mode always wins. */
  writePolicy: "ask" | "never";
  /** Independent scheduled-task permission; defaults to `"inherit"` (same as chat). */
  scheduledPolicy?: ScheduledFolderPolicy;
  addedAt: number;
}

export interface FolderListing {
  path: string;
  parent: string | null;
  home: string;
  folders: { name: string; path: string }[];
  /** True when the folder's contents could not be read (the system refused, for example), so `folders` is empty without the folder being empty. */
  unreadable?: boolean;
  /** Common starting points such as Documents and Desktop. */
  shortcuts: { name: string; path: string }[];
  /** False when this folder itself may not be shared (the home folder, a system folder). */
  shareable?: boolean;
  /** Why not, in plain words. */
  reason?: string;
}

/** Opaque reference to the exact account on a read card. No credentials or provider handles. */
export type ReadAccess = {
  app: AppId;
  fingerprint: string;
  connectedAt: number;
  providerScope?: string;
  duration: "once" | "chat";
} | { app: "garmin" | "oura"; duration: "chat"; /** Always allow for scheduled tasks only. */ scheduled?: true };
