// Setup, settings, personality, and startup types.

import type { Locale } from "../brand.ts";
import type { ModelRef, ThinkingEffort } from "./models.ts";
import type { NotesConfig } from "./notes.ts";
import { DISCLOSURE_POLICIES, type DisclosurePolicy, type VoiceTtsProvider, type WebRule } from "./policy-primitives.ts";

export { DISCLOSURE_POLICIES, type DisclosurePolicy };

export type SetupStep = "model" | "personality" | "start" | "memory" | "notes" | "email" | "calendar" | "cloud" | "folders" | "done";

export const SETUP_STARTER_JOB_IDS = [
  "catch-up-email",
  "prepare-meeting",
  "organize-notes",
  "work-document",
  "automate-recurring",
  "explore-privately",
] as const;
export type SetupStarterJobId = (typeof SETUP_STARTER_JOB_IDS)[number];

export interface SetupState {
  completed: boolean;
  step: SetupStep;
  /** A model has been connected and verified. */
  modelReady?: boolean;
  providerId?: string;
  /** Optional Phase 3 job-led onboarding selection preserved across sign-in/model setup. */
  starterJob?: SetupStarterJobId | null;
  /** Optional sample-data exploration mode for private onboarding. */
  sampleMode?: boolean;
}

export type RoutingPreference = "private" | "balanced" | "best-quality";

export interface RoutingSettings {
  autoRoutingEnabled: boolean;
  preference: RoutingPreference;
  localOnlyScope?: boolean;
}

export interface DailyAutomationBudget {
  maxCostMicros?: number;
  maxRunsPerDay?: number;
  resetHour: number;
  timezone: string;
  usedTodayCostMicros: number;
  usedTodayRuns: number;
  dayKey: string;
}

export type ThemeChoice = "system" | "light" | "dark";
export type TextSize = "small" | "default" | "large";

/** The colors the app can take. Each one but blue has a light and a dark block in src/design/colors.css. */
export const THEME_COLORS = ["blue", "teal", "green", "amber", "rose", "plum", "violet", "graphite"] as const;
export type ThemeColor = (typeof THEME_COLORS)[number];
/** A color that is missing, or that this version doesn't know, is blue. */
export const themeColorOf = (value: unknown): ThemeColor => THEME_COLORS.find(color => color === value) ?? "blue";

/** How Start and its tabs look. Flat is the app as it always was. The others light the same tiles in 3D (src/features/scene). */
export const START_THEMES = ["flat", "flat-3d", "daylight", "after-dark"] as const;
export type StartTheme = (typeof START_THEMES)[number];
/** A theme that is missing, or that this version doesn't know, is Flat. */
export const startThemeOf = (value: unknown): StartTheme => START_THEMES.find(theme => theme === value) ?? "flat";
/** Two of them are a time of day, so they decide between light and dark by themselves. */
export const themeChoiceFor = (start: StartTheme, theme: ThemeChoice): ThemeChoice => start === "daylight" ? "light" : start === "after-dark" ? "dark" : theme;

export const PROMPT_CACHE_RETENTIONS = ["short", "long"] as const;
export type PromptCacheRetention = (typeof PROMPT_CACHE_RETENTIONS)[number];

export const BACKGROUND_MODEL_TIERS = ["same", "fast"] as const;
export type BackgroundModelTier = (typeof BACKGROUND_MODEL_TIERS)[number];

export const MODEL_DISCLOSURE_POLICIES = ["ask", "allow"] as const;
export type ModelDisclosurePolicy = (typeof MODEL_DISCLOSURE_POLICIES)[number];

export const MODEL_DISCLOSURE_CATEGORIES = ["memory", "tools", "files"] as const;
export type ModelDisclosureCategory = (typeof MODEL_DISCLOSURE_CATEGORIES)[number];
export type ModelDisclosureRules = Record<ModelDisclosureCategory, ModelDisclosurePolicy> & {
  /** Standardized sensitive-data check for the selected chat model ("ask" | "trust", default "ask"). */
  sensitive: DisclosurePolicy;
  /** Images sent on their own for text recognition. No other choice covers them, and this one covers nothing else. */
  images: ModelDisclosurePolicy;
};
/** What one card may save for a chat model. */
export type ModelDisclosureScope = "sensitive" | "images" | ModelDisclosureCategory[];

/** Page/query values are digests. A domain grant covers all addresses on the displayed origin. */
export type WebPermission =
  | { kind: "searches" }
  | { kind: "domain"; value: string }
  | { kind: "page" | "query"; value: string };

/** Permission ownership for the built-in tools listed in Connections. */
export const BUILT_IN_CONNECTORS = {
  web_search: ["searches", "query"],
  web_fetch: ["domain", "page"],
} as const satisfies Record<string, readonly WebPermission["kind"][]>;
export type BuiltInConnectorId = keyof typeof BUILT_IN_CONNECTORS;
export const BUILT_IN_CONNECTOR_IDS = Object.keys(BUILT_IN_CONNECTORS) as BuiltInConnectorId[];
export const WEB_PERMISSION_KINDS = Object.values(BUILT_IN_CONNECTORS).flat();
export const isBuiltInConnector = (id: string): id is BuiltInConnectorId => Object.hasOwn(BUILT_IN_CONNECTORS, id);
export const ownsWebPermission = (id: BuiltInConnectorId, kind: string) => BUILT_IN_CONNECTORS[id].some(k => k === kind);

export const DISCLOSURE_SCHEDULE_POLICIES = ["inherit", "ask", "trust"] as const;
export type ScheduledDisclosurePolicy = (typeof DISCLOSURE_SCHEDULE_POLICIES)[number];

export interface ComposioDisclosureSettings {
  /** Chat lookup & sensitive-data trust for Composio discovery ("ask" | "trust", default "ask"). */
  policy?: DisclosurePolicy;
  /** Scheduled-task lookup & sensitive-data trust override ("inherit" | "ask" | "trust", default "inherit"). */
  scheduledPolicy?: ScheduledDisclosurePolicy;
}

export interface Settings {
  scheduledConnectors: Record<string, boolean>;
  /** Read choices that differ from chat, for the connectors listed as "reads" in SCHEDULED_PERMISSIONS. */
  scheduledReads?: Record<string, "ask" | "allow">;
  browserSitePermissions?: import("../browser-navigation.ts").BrowserSitePermission[];
  webPermissions?: WebPermission[];
  /** Per-tool sensitive-data check policy for built-in web tools ("ask" | "trust", default "ask"). Broker-authoritative. */
  webDisclosure?: Partial<Record<BuiltInConnectorId, DisclosurePolicy>>;
  /** Lookup & sensitive-data trust policy for Composio discovery tools (chat + scheduled override). */
  composioDisclosure?: ComposioDisclosureSettings;
  webRules?: WebRule[];
  removedConnectorWebRules?: string[];
  /** Rules for sending memory, tool data, and local files to the selected chat model ("allow" | "ask") plus sensitive-data check ("ask" | "trust"). */
  modelDisclosure?: Partial<ModelDisclosureRules>;
  /** Provider owning the disclosure choices. Enrollment is independently bound by the broker. */
  modelDisclosureProvider?: string;
  /** Separately scoped choices for providers other than the last one edited. */
  otherModelPermissions?: Record<string, Partial<ModelDisclosureRules>>;
  profileName: string;
  defaultModel: ModelRef | null;
  /** Default thinking effort for new chats (defaults to "medium" when unset). */
  defaultThinkingEffort?: ThinkingEffort;
  /** Prompt cache lifetime for interactive chats ("short" 5m default, or "long" 1h/24h when supported). */
  promptCacheRetention?: PromptCacheRetention;
  /** Model tier for background tasks such as Today, memory review, schedule drafting, and compaction on the same provider. */
  backgroundModelTier?: BackgroundModelTier;
  /** The user's own faster model. Absent means the one recommended for the chat's provider. */
  backgroundModel?: ModelRef | null;
  theme: ThemeChoice;
  /** Color of the buttons, tiles and pages. Absent means blue. */
  themeColor?: ThemeColor;
  textSize: TextSize;
  /** UI & assistant preference locale (e.g. "en", "pt-BR"). */
  locale: Locale;
  memoryEnabled: boolean;
  /** Find notes by meaning as well as by matching words (a local model; see MemorySearchStatus). */
  memorySearch: boolean;
  showTechnicalDetails: boolean;
  /** Canvas docks in the sidebar and in chat. Off unless the person turns it on. */
  canvas?: boolean;
  /** Settings → Experimental: plugins marked `experimental` exist only while this is on. Off unless the person turns it on. */
  experimental?: boolean;
  /** The names of the skills in the right-click menus of this computer. Some systems keep that list as plain text. On unless the person turns it off. */
  skillsInFileMenus?: boolean;
  /** Notifications when something needs the person. On unless the person turns it off. Each device still asks for its own permission. */
  alerts?: boolean;
  /** Also when a reply is finished. Off unless the person turns it on. */
  alertReplies?: boolean;
  /** Start, the page of tiles and tabs that opens first. On unless the person turns it off. */
  start?: boolean;
  /** How Start and its tabs look. Absent means Flat. */
  startTheme?: StartTheme;
  /** Tiles on Start turn over now and then to show their back. On unless the person turns it off. */
  tilesTurn?: boolean;
  /** The Start file (see shared/start-layout.ts). Absent or null shows the starter tabs and tiles. */
  startLayout?: string | null;
  /** Start as it was before the assistant arranged it, until the person takes it back, keeps it or changes Start. */
  startUndo?: { layout: string | null } | null;
  /** User's chosen notes & to-do manager (Built-in Notes or an Obsidian vault). */
  notes?: NotesConfig;
  /** Permitted model routing preferences (auto-routing defaults to false). */
  routing?: RoutingSettings;
  /** Daily automation spend/run budget across schedules, Today, and triggers. */
  automationBudget?: DailyAutomationBudget;
  /** Voice text-to-speech provider preference ("kokoro" local default, or "elevenlabs" streaming). */
  voice?: {
    ttsProvider: VoiceTtsProvider;
    elevenLabsVoiceId?: string;
    disclosurePolicy?: DisclosurePolicy;
    disclosureTrustEnrollment?: string;
  };
}

export type AutostartReasonCode = "not-installed" | "invalid-location" | "translocated" | "managed-in-macos";

/** Whether the installed app starts by itself when the person logs in. */
export interface AutostartStatus {
  /** True where Settings can change it: the installed Windows and Linux apps. */
  available: boolean;
  enabled: boolean;
  /** Structured status code so the UI can render localized guidance. */
  code?: AutostartReasonCode;
  /** Plain explanation when unavailable or when a change could not be made. */
  reason?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  /** The Windows launcher can install it from Settings. Elsewhere, `unswitch update` does. */
  canInstall?: boolean;
  releaseUrl: string;
  checkedAt: string;
}

export type Tone = "warm" | "neutral" | "direct";
export type Verbosity = "brief" | "balanced" | "detailed";
export type Formatting = "minimal" | "balanced" | "structured";
export type Initiative = "ask-first" | "balanced" | "proactive";
export type PersonalityPreset = "balanced" | "concise" | "warm" | "formal" | "custom";

export interface Personality {
  preset: PersonalityPreset;
  tone: Tone;
  verbosity: Verbosity;
  formatting: Formatting;
  initiative: Initiative;
  instructions: string;
}

/** Use the destination on the card even when a chat is pinned to a non-default provider. */
export function providerDisclosure(settings: Settings, provider = settings.defaultModel?.provider ?? settings.modelDisclosureProvider) {
  const other = settings.otherModelPermissions;
  if (provider && other && Object.hasOwn(other, provider)) return other[provider];
  return settings.modelDisclosureProvider && settings.modelDisclosureProvider !== provider ? undefined : settings.modelDisclosure;
}

export function normalizeModelDisclosure(entry?: Partial<ModelDisclosureRules>): ModelDisclosureRules {
  return {
    memory: entry?.memory === "allow" ? "allow" : "ask",
    tools: entry?.tools === "allow" ? "allow" : "ask",
    files: entry?.files === "allow" ? "allow" : "ask",
    sensitive: entry?.sensitive === "trust" ? "trust" : "ask",
    images: entry?.images === "allow" ? "allow" : "ask",
  };
}
