// Shared ClawCall constants, DTOs, and pure inbound narrowing settings validator.

export const CLAWCALL_VOICES = ["eric", "jessica", "sarah", "chris"] as const;
export type ClawCallVoice = (typeof CLAWCALL_VOICES)[number];

export const CLAWCALL_HANDOFF_MODES = ["warm", "direct", "three_way"] as const;
export type ClawCallHandoffMode = (typeof CLAWCALL_HANDOFF_MODES)[number];

export type ClawCallVoicemailMode = "leave_message" | "end";

export const CLAWCALL_SLEEVES = [
  "bill_negotiation",
  "price_quote",
  "booking",
  "status_check",
  "stock_check",
  "get_human",
  "pharmacy",
  "reschedule",
  "refund",
] as const;
export type ClawCallSleeve = (typeof CLAWCALL_SLEEVES)[number];

export const CLAWCALL_LANGUAGES = [
  "ar", "bg", "bn", "cs", "da", "de", "el", "en", "es", "fi", "fr", "gu",
  "he", "hi", "hr", "hu", "id", "it", "ja", "kn", "ko", "ml", "mr", "ms",
  "nl", "no", "pa", "pl", "pt", "ro", "ru", "sk", "sv", "ta", "te", "th",
  "tl", "tr", "uk", "ur", "vi", "zh",
] as const;
export type ClawCallLanguage = (typeof CLAWCALL_LANGUAGES)[number];

export const CLAWCALL_CALENDAR_APPS = [
  "google-calendar",
  "outlook",
  "icloud-calendar",
  "caldav-calendar",
  "mac-calendar",
] as const;
export type ClawCallCalendarApp = (typeof CLAWCALL_CALENDAR_APPS)[number];

export type ClawCallAuthMode = "oauth" | "api-key";
export type ClawCallInboundMode = "off" | "notify-only" | "live-lookups";

export interface ClawCallInboundCalendarAccount {
  app: ClawCallCalendarApp;
  accountId: string;
  connectedAt?: number;
}

export interface ClawCallOutboundSettings {
  assistantName?: string;
  onBehalfOf?: string;
  language: ClawCallLanguage;
  handoffEnabled: boolean;
  delegationEnabled: boolean;
  voicemailMode: ClawCallVoicemailMode;
}

export interface ClawCallAccountPreferences {
  voice?: ClawCallVoice | null;
  handoff_mode?: ClawCallHandoffMode | null;
  warm_greeting?: boolean;
  post_bridge_capture?: boolean;
  time_zone?: string | null;
}

export interface ClawCallInboundLimits {
  maxLookupsPerCall: number;
  maxReplyChars: number;
  maxToolCallsPerLookup: number;
}

export interface ClawCallInboundSettings {
  mode: ClawCallInboundMode;
  notifications: boolean;
  calendarAvailability: {
    enabled: boolean;
    accounts: ClawCallInboundCalendarAccount[];
    horizonDays: number;
  };
  notes: {
    enabled: boolean;
    allowedPaths: string[];
    maxBytesPerNote: number;
  };
  limits: ClawCallInboundLimits;
}

export interface ClawCallLoopIn {
  incoming_calls: boolean;
  when?: string[];
}

export interface ClawCallContactGroup {
  id: string;
  name: string;
  built_in?: boolean;
  is_passthrough?: boolean;
  is_owner?: boolean;
  assistant_name?: string | null;
  greeting?: string | null;
  task?: string | null;
  allow?: string[] | null;
  limits?: string[] | null;
  loop_in?: ClawCallLoopIn | null;
  knowledge_base?: string | null;
  voice?: ClawCallVoice | null;
  language?: ClawCallLanguage | null;
  lookups?: boolean | null;
  ring_first_seconds?: number | null;
  ring_first_contacts?: string[] | null;
  instructions?: string | null;
}

export interface ClawCallInboundCallSummary {
  id: string;
  from?: string;
  to?: string;
  caller?: string;
  outcome?: string;
  durationSeconds?: number;
  finalizedAt?: string;
  handlingMode?: string;
  summary?: string;
  groupName?: string;
}

export interface ClawCallInboundPollBatch {
  calls: ClawCallInboundCallSummary[];
  problem?: "auth" | "poll" | "entitlement";
}

export interface ClawCallInboundLookupEvent {
  event: "request" | "loop_in" | "waiting" | "superseded" | "taken_over" | "ended" | "idle";
  callId?: string;
  requestId?: string;
  prompt?: string;
  caller?: string;
  conversationState?: string;
  ticket?: string;
  activeCallIds?: string[];
}

export interface ClawCallBrokerStatus {
  signedIn: boolean;
  enrollment?: string;
  authMode?: ClawCallAuthMode;
  keyPrefix?: string;
  inboundCapable?: boolean;
  reservedNumber?: string;
  answeringNumbers?: string[];
}

export interface ClawCallAvailableCalendar {
  app: ClawCallCalendarApp;
  appName: string;
  accountId: string;
  label: string;
  connectedAt?: number;
}

export interface ClawCallStatus {
  connected: boolean;
  authMode?: ClawCallAuthMode;
  keyPrefix?: string;
  inboundCapable?: boolean;
  reservedNumber?: string;
  answeringNumbers?: string[];
  readPolicy: "allow" | "chat" | "each";
  readVersion?: string;
  disclosurePolicy: "ask" | "trust";
  signIn: "idle" | "waiting" | "failed";
  inbound: ClawCallInboundSettings;
  outbound: ClawCallOutboundSettings;
  availableCalendars: ClawCallAvailableCalendar[];
  availableNotePaths: string[];
  notesProvider: "builtin" | "obsidian" | "notion";
  problem?: "poll" | "delivery" | "auth";
}

export const DEFAULT_CLAWCALL_INBOUND_LIMITS: ClawCallInboundLimits = {
  maxLookupsPerCall: 5,
  maxReplyChars: 500,
  maxToolCallsPerLookup: 4,
};

export function defaultClawCallInboundSettings(inboundCapable = false): ClawCallInboundSettings {
  return {
    mode: inboundCapable ? "notify-only" : "off",
    notifications: inboundCapable,
    calendarAvailability: {
      enabled: false,
      accounts: [],
      horizonDays: 7,
    },
    notes: {
      enabled: false,
      allowedPaths: [],
      maxBytesPerNote: 16_384,
    },
    limits: { ...DEFAULT_CLAWCALL_INBOUND_LIMITS },
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function isCalendarApp(value: unknown): value is ClawCallCalendarApp {
  return typeof value === "string" && CLAWCALL_CALENDAR_APPS.some((app) => app === value);
}

/**
 * Normalizes untrusted/persisted ClawCall inbound narrowing settings with fail-closed defaults.
 * Calendar and Built-in Notes access always default OFF and are bounded to strict limits.
 */
export function normalizeClawCallInboundSettings(
  raw: unknown,
  inboundCapable = false,
): ClawCallInboundSettings {
  const base = defaultClawCallInboundSettings(inboundCapable);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;

  const modeRaw = obj.mode;
  const mode: ClawCallInboundMode =
    modeRaw === "off" || modeRaw === "notify-only" || modeRaw === "live-lookups"
      ? modeRaw
      : base.mode;
  const notifications = typeof obj.notifications === "boolean" ? obj.notifications : base.notifications;

  const calRaw = obj.calendarAvailability && typeof obj.calendarAvailability === "object" && !Array.isArray(obj.calendarAvailability)
    ? (obj.calendarAvailability as Record<string, unknown>)
    : {};
  const accounts: ClawCallInboundCalendarAccount[] = [];
  if (Array.isArray(calRaw.accounts)) {
    const seen = new Set<string>();
    for (const item of calRaw.accounts) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      if (!isCalendarApp(entry.app) || typeof entry.accountId !== "string") continue;
      const accountId = entry.accountId.trim();
      if (!accountId || accountId.length > 160) continue;
      const connectedAt = typeof entry.connectedAt === "number" && Number.isSafeInteger(entry.connectedAt) && entry.connectedAt > 0
        ? entry.connectedAt
        : undefined;
      const dedupeKey = `${entry.app}:${accountId}:${connectedAt ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      accounts.push({ app: entry.app, accountId, ...(connectedAt !== undefined ? { connectedAt } : {}) });
      if (accounts.length >= 20) break;
    }
  }
  const calEnabled = calRaw.enabled === true && accounts.length > 0;

  const notesRaw = obj.notes && typeof obj.notes === "object" && !Array.isArray(obj.notes)
    ? (obj.notes as Record<string, unknown>)
    : {};
  const allowedPaths: string[] = [];
  if (Array.isArray(notesRaw.allowedPaths)) {
    const seen = new Set<string>();
    for (const item of notesRaw.allowedPaths) {
      if (typeof item !== "string") continue;
      const clean = item.trim().replaceAll("\\", "/");
      if (!clean || clean.length > 260 || clean.startsWith("/") || clean.includes("\0")) continue;
      if (clean.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) continue;
      if (!clean.toLowerCase().endsWith(".md")) continue;
      if (seen.has(clean)) continue;
      seen.add(clean);
      allowedPaths.push(clean);
      if (allowedPaths.length >= 25) break;
    }
  }
  const notesEnabled = notesRaw.enabled === true && allowedPaths.length > 0;

  const limitsRaw = obj.limits && typeof obj.limits === "object" && !Array.isArray(obj.limits)
    ? (obj.limits as Record<string, unknown>)
    : {};

  return {
    mode,
    notifications,
    calendarAvailability: {
      enabled: calEnabled,
      accounts,
      horizonDays: clampInt(calRaw.horizonDays, 1, 14, 7),
    },
    notes: {
      enabled: notesEnabled,
      allowedPaths,
      maxBytesPerNote: clampInt(notesRaw.maxBytesPerNote, 1024, 32_768, 16_384),
    },
    limits: {
      maxLookupsPerCall: clampInt(limitsRaw.maxLookupsPerCall, 1, 10, DEFAULT_CLAWCALL_INBOUND_LIMITS.maxLookupsPerCall),
      maxReplyChars: clampInt(limitsRaw.maxReplyChars, 100, 1000, DEFAULT_CLAWCALL_INBOUND_LIMITS.maxReplyChars),
      maxToolCallsPerLookup: clampInt(limitsRaw.maxToolCallsPerLookup, 1, 6, DEFAULT_CLAWCALL_INBOUND_LIMITS.maxToolCallsPerLookup),
    },
  };
}

export function defaultClawCallOutboundSettings(): ClawCallOutboundSettings {
  return {
    language: "en",
    handoffEnabled: false,
    delegationEnabled: false,
    voicemailMode: "leave_message",
  };
}

function cleanSingleLine(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\r\n]+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

export function normalizeClawCallOutboundSettings(raw: unknown): ClawCallOutboundSettings {
  const base = defaultClawCallOutboundSettings();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  const assistantName = cleanSingleLine(obj.assistantName, 60);
  const onBehalfOf = cleanSingleLine(obj.onBehalfOf, 120);
  const language: ClawCallLanguage =
    typeof obj.language === "string" && CLAWCALL_LANGUAGES.some((code) => code === obj.language)
      ? (obj.language as ClawCallLanguage)
      : base.language;
  const handoffEnabled = typeof obj.handoffEnabled === "boolean" ? obj.handoffEnabled : base.handoffEnabled;
  const delegationEnabled = typeof obj.delegationEnabled === "boolean" ? obj.delegationEnabled : base.delegationEnabled;
  const voicemailMode: ClawCallVoicemailMode =
    obj.voicemailMode === "end" || obj.voicemailMode === "leave_message"
      ? obj.voicemailMode
      : base.voicemailMode;
  return {
    ...(assistantName ? { assistantName } : {}),
    ...(onBehalfOf ? { onBehalfOf } : {}),
    language,
    handoffEnabled,
    delegationEnabled,
    voicemailMode,
  };
}

/**
 * Applies saved non-commitment outbound defaults to a `place_call` argument object without
 * overriding explicit per-call values. Never injects `authority.allow` or empty voicemail messages.
 */
export function applyClawCallOutboundDefaults(
  raw: Record<string, unknown>,
  defaults: ClawCallOutboundSettings,
  authMode?: ClawCallAuthMode,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  const blank = (v: unknown) => typeof v !== "string" || !v.trim();
  if (blank(out.assistant_name) && defaults.assistantName) {
    out.assistant_name = defaults.assistantName;
  }
  if (blank(out.on_behalf_of) && defaults.onBehalfOf) {
    out.on_behalf_of = defaults.onBehalfOf;
  }
  if (blank(out.language) && defaults.language) {
    out.language = defaults.language;
  }
  if (out.handoff === undefined && out.sleeve !== "get_human") {
    out.handoff = { enabled: defaults.handoffEnabled };
  }
  if (out.delegation === undefined) {
    out.delegation = defaults.delegationEnabled && authMode === "oauth";
  }
  if (out.voicemail === undefined && defaults.voicemailMode === "end") {
    out.voicemail = { kind: "end" };
  }
  return out;
}
