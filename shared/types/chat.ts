// Chat, message parts, artifacts, and run request types.

import type { SendProblem } from "../mail-send.ts";
import type { SensitiveScope } from "../sensitive-changes.ts";
import type { TileId } from "../tiles.ts";
import {
  type ChatGrantTarget,
  type DisclosureTrustTarget,
  type HealthReadTarget,
  type OneTimeOnlyReason,
  type RememberOffer,
} from "../consent-registry.ts";
import type { ActionKind, AppId, ReadAccess, SourceId } from "./connections.ts";
import type { MemoryKind, MemoryScope } from "./memory.ts";
import type { ModelInfo, ModelRef, ThinkingEffort } from "./models.ts";
import type { ScheduleApproval } from "./schedules.ts";
import type { ModelDisclosureCategory, ModelDisclosureRules, ModelDisclosureScope, WebPermission } from "./settings.ts";
import type { VisualSpec } from "./visual.ts";

export type { ChatGrantTarget, DisclosureTrustTarget, HealthReadTarget, OneTimeOnlyReason, RememberOffer };

export type ArtifactKind = "document" | "spreadsheet" | "presentation" | "audio" | "visual" | "file";

export type ArtifactSearchMatchType = "semantic" | "keyword" | "both";

export interface ArtifactSearchMatch {
  id: string;
  score: number;
  matchType: ArtifactSearchMatchType;
  snippet?: string;
}

export interface ArtifactSearchResponse {
  query: string;
  mode: "semantic" | "lexical";
  matches: ArtifactSearchMatch[];
  totalSearched: number;
}

export type ChatFileSource = "upload" | "generated" | "connector";

export type SlideLayout =
  | "title"
  | "section"
  | "content"
  | "two-column"
  | "metrics"
  | "cards"
  | "table"
  | "chart"
  | "timeline"
  | "quote"
  | "closing";

export type SlideChartType = "bar" | "horizontal-bar" | "line" | "stacked-bar";

export interface SlideColumn {
  heading: string;
  body?: string;
  bullets?: string[];
}

export interface SlideMetric {
  value: string;
  label: string;
  detail?: string;
}

export interface SlideTable {
  headers: string[];
  rows: string[][];
}

export interface SlideChartSeries {
  name: string;
  values: number[];
}

export interface SlideChart {
  type: SlideChartType;
  title?: string;
  categories: string[];
  series: SlideChartSeries[];
  unit?: string;
}

export interface SlideStep {
  label?: string;
  title: string;
  detail?: string;
}

export interface SlideQuote {
  text: string;
  author?: string;
  role?: string;
}

export interface SlideCallout {
  title?: string;
  text: string;
}

export interface PresentationThemeOverride {
  name?: string;
  primary?: string;
  accent?: string;
  secondary?: string;
  background?: string;
  surface?: string;
  text?: string;
  headingFont?: string;
  bodyFont?: string;
  dark?: boolean;
}

export interface PresentationMeta {
  theme?: string;
  customTheme?: PresentationThemeOverride;
  subtitle?: string;
  author?: string;
  date?: string;
  showSlideNumbers?: boolean;
}

export interface Slide {
  layout?: SlideLayout;
  tone?: "light" | "dark";
  kicker?: string;
  title: string;
  subtitle?: string;
  bullets?: string[];
  columns?: SlideColumn[];
  metrics?: SlideMetric[];
  table?: SlideTable;
  chart?: SlideChart;
  steps?: SlideStep[];
  quote?: SlideQuote;
  callout?: SlideCallout;
  notes?: string;
}

export interface Artifact {
  id: string;
  chatId: string;
  projectId?: string | null;
  kind: ArtifactKind;
  title: string;
  createdAt: number;
  file?: { source?: ChatFileSource; bytes: number; mime: string; sha256?: string; pdfForm?: true };
  markdown?: string;
  columns?: string[];
  rows?: string[][];
  slides?: Slide[];
  presentation?: PresentationMeta;
  /** For audio artifacts: duration, size, transcript, and recording backend. */
  audio?: {
    seconds: number;
    bytes: number;
    transcript: { speaker: string; text: string }[];
    format?: "wav" | "mp3";
    voice?: "local" | "elevenlabs";
  };
  /** For visual artifacts: strictly validated declarative visual spec rendered by trusted UI components. */
  visual?: VisualSpec;
}

export interface Attachment {
  id: string;
  name: string;
  size: number;
  mime: string;
  /** Text content for text-like files, sent to the model as context. */
  text?: string;
}

export interface Chat {
  /** Set only at external conversation creation, independent of its editable title or active run. */
  externalOrigin?: "telegram" | "signal" | "slack" | "telebee" | "clawcall";
  /** Optional temporary chat flag: hard-excluded from learning and automatic memory capture. */
  temporary?: boolean;
  /** Optional explicit pinned model route overriding auto-routing for this chat. */
  pinnedRoute?: ModelRef | null;
  scheduledTaskId?: string;
  todayRunId?: string;
  id: string;
  title: string;
  projectId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Model override for this chat. Null uses the default model for new chats. */
  model: ModelRef | null;
  /** Thinking effort override for this chat. Null/undefined uses the default thinking effort. */
  thinkingEffort?: ThinkingEffort | null;
  pinned: boolean;
  memoryPaused: boolean;
  /** Where private data read in this chat came from ("gmail", "local-files", "mcp:<id>", ...). Kept so outbound requests stay reviewed for the rest of the chat. */
  privateSources?: string[];
  /** Chat-scoped digests of confirmed workbook/account pairs. Never grants access. */
  sheetAccounts?: Record<string, string>;
  /** Server-issued consent for identified connector accounts in this chat. */
  readGrants?: string[];
  /** Allows ordinary text entry only on approved pages during supervised browsing. */
  browserTypingAllowed?: boolean;
  browserTypingRevision?: number;
  /** Private prompt metadata already included in this chat (kept distinct from tool reads). */
  modelMetadataSources?: string[];
  readGrantRevisions?: Record<string, number>;
  /** True once this chat has taken in content from outside (web pages, mail, files, tools). Background memory extraction stays off from then on. */
  untrustedContentRead?: boolean;
  running: boolean;
  /** What the run is waiting on, if anything. */
  waiting: "approval" | "connection" | null;
  preview: string;
}

export interface TextPart {
  type: "text";
  id: string;
  text: string;
}

export interface ThinkingPart {
  type: "thinking";
  id: string;
  text: string;
  title?: string;
  createdAt?: number;
  durationMs?: number;
  status?: "streaming" | "done";
}

export type ModelContextPermission = ModelDisclosureRules;

export type ActivityStatus = "running" | "waiting" | "done" | "error" | "blocked";

export interface ActivityPart {
  type: "activity";
  id: string;
  tool: string;
  app?: SourceId;
  label: string;
  status: ActivityStatus;
  summary?: string;
  startedAt?: number;
  completedAt?: number;
  notePaths?: string[];
  /** The Canvas dock this step created or found, for an Open dock button. */
  dockId?: string;
  /** The tile this step saved, for an Open tile button. */
  tileId?: TileId;
  /** The person asked for a skill from this chat, for a Review button. */
  skillReview?: true;
  trace?: { args: unknown; result?: string; sharedWithModel?: boolean; durationMs?: number };
}

export interface ApprovalPreview {
  id: string;
  label: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  data: string;
}

export interface ApprovalPart {
  readAccess?: ReadAccess;
  /** The account changes that Always allow on this card saves. */
  changeAccess?: import("../account-changes.ts").AccountChanges;
  /** Optional controls for the current Hosted Browser VM, independent of saved site permissions. */
  browserSession?: import("../browser-navigation.ts").BrowserSessionOffer;
  /** Requested by click. The broker applies this only on dispatch to the reviewed scope. */
  requestedBrowserSession?: import("../browser-navigation.ts").BrowserSessionChoice;
  browserChatTyping?: true;
  savedBrowserChatTyping?: true;
  /** Optional click-only session auto-approve offer on Computer Use approval cards. */
  desktopSession?: { app: string; scope: "commit-gate" | "actions" };
  savedDesktopSession?: true;
  sensitiveScopes?: SensitiveScope[];
  /** All verified effects on this card, including individually reviewed effects. */
  actionScopes?: SensitiveScope[];
  verifyDisplayedRequest?: boolean;
  reason?: "unverified-tool" | "read-disclosure" | "desktop-inference" | "desktop-receiver";
  /** Number of operations covered by a batch review. */
  actionCount?: number;
  type: "approval";
  id: string;
  app: SourceId;
  kind: ActionKind | "read";
  readDuration?: "chat" | "once";
  temporaryStorage?: boolean;
  /** Default grant for clients that send only the original "always" flag. */
  webPermission?: WebPermission;
  webPermissionAlternatives?: WebPermission[];
  title: string;
  account?: string;
  fields: { label: string; value: string; source?: "server" | "argument" }[];
  body?: string;
  /** Optional RAM-only image previews attached to a pending review (never persisted). */
  previews?: ApprovalPreview[];
  /** Complete payload for the "show everything" view. */
  details?: string;
  /** Target granted for the rest of this chat if the user opts in on this card. */
  chatGrantTarget?: ChatGrantTarget;
  /** Health plugin target permanently allowed for reads if the user opts in on this card. */
  healthReadTarget?: HealthReadTarget;
  /** Discriminated union holding the single reusable consent offer on this card, when `canAlways` is true. */
  remember?: RememberOffer;
  /** The approval was requested under scheduled access, including manual runs. */
  scheduled?: boolean;
  /** Receipt for the explicit on-card choice. Absent on older cards. */
  savedConsent?: boolean;
  /** False when "don't ask again" must not be offered. */
  canAlways?: boolean;
  /** Canonical justification when `canAlways` is false (registered in `ONE_TIME_ONLY_REASONS`). */
  oneTimeReason?: OneTimeOnlyReason;
  /** Provider whose controls belong on this card, including a chat pinned away from the default. */
  modelDisclosureProvider?: string;
  /** Categories covered if the user chooses "Don't ask again" on a model-provider card. */
  modelDisclosureCategories?: ModelDisclosureCategory[];
  /** This card offers changing only the chosen chat model's optional sensitive-data check. */
  modelDisclosureSensitive?: true;
  /** Service whose sensitive-data check switches to "trust" if the user explicitly opts in on this card. */
  disclosureTrustTarget?: DisclosureTrustTarget;
  folderScope?: string;
  folderScopeScheduled?: boolean;
  /** True when the summary is shortened and details contains the full request. */
  partial?: boolean;
  status: "pending" | "approved" | "denied" | "expired";
}

export interface ConnectPart {
  type: "connect";
  id: string;
  app: AppId;
  reason: string;
  status: "pending" | "connected" | "dismissed" | "expired";
}

export interface ArtifactPart {
  type: "artifact";
  id: string;
  artifactId: string;
  kind: ArtifactKind;
  title: string;
  subtitle: string;
  /** Set when this version went into a Canvas panel, which shows it in place of the one before. */
  panel?: { dockId: string; panelId: string };
}

export interface MemoryPart {
  type: "memory";
  id: string;
  memoryId: string;
  suggestionId?: string;
  text: string;
  scope: MemoryScope;
  projectId?: string;
  kind?: MemoryKind;
  always?: boolean;
  fromExternalContext?: boolean;
  sourceNotePath?: string;
  status: "saved" | "updated" | "removed" | "suggested" | "dismissed";
}

/** A page the person needs to open, such as a provider's OAuth consent page or an Other-app permission & connect card. */
export interface LinkPart {
  type: "link";
  id: string;
  app?: SourceId;
  title: string;
  note?: string;
  url: string;
  otherApp?: { id: string; name: string; connected?: boolean };
  actionLabel?: string;
}

/** An email the mail server did not clearly take. The card says why and offers what helps. */
export interface UnsentPart extends UnsentMail { type: "unsent"; id: string }
export interface UnsentMail { app: SourceId; account?: string; subject?: string; problem: SendProblem; code?: string }

/** The private request belongs to the initiating Live tab. Chat only holds this receipt. */
export interface LiveReviewPart {
  type: "live-review";
  id: string;
  status: ApprovalPart["status"] | ConnectPart["status"];
}

export type Part = TextPart | ThinkingPart | ActivityPart | ApprovalPart | ConnectPart | LiveReviewPart | ArtifactPart | MemoryPart | LinkPart | UnsentPart;

export type MessageStatus = "streaming" | "done" | "stopped" | "error";

export interface MessageUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost?: number;
}

// The chat can retain these codes. Never put screen text, tab titles, tool arguments
// or speech into the shared activity record.
export const LIVE_DESKTOP_ACTIONS = [
  "list", "inspect", "look", "find", "selectCell", "click", "tab", "type", "fill",
  "press", "scroll", "batch", "switchApp", "delegate", "unknown",
] as const;
export const LIVE_DESKTOP_ISSUES = [
  "unselected", "changed", "protected", "accessibility", "screenRecording", "pointer", "commit",
  "declined", "invalid", "unavailable", "interrupted", "failed", "unverifiedControl", "cellNotFound",
] as const;
export const LIVE_DESKTOP_HISTORY_LIMIT = 80;
export type LiveDesktopIssue = typeof LIVE_DESKTOP_ISSUES[number];
export interface LiveDesktopActivity {
  action: typeof LIVE_DESKTOP_ACTIONS[number];
  issue?: LiveDesktopIssue;
  at: number;
}
export interface LiveDesktopHistory {
  steps: LiveDesktopActivity[];
  omitted: number;
}

export interface ChatMessage {
  /** Display-only activity, never a prompt or replayable assistant turn. */
  liveDesktop?: LiveDesktopHistory;
  /** A model-authored proposal on the assistant reply. Never a user utterance. */
  liveDelegation?: { task: string };
  /** Addresses explicitly approved on the assistant-created task card, preserved for retry. */
  scheduleApprovedUrls?: string[];
  /** The skill a message of the person was started with. */
  skill?: import("../saved-skills.ts").SkillRun;
  /** Compact record of which permitted route answered this turn. */
  routeDecision?: {
    selected: ModelRef;
    explicit: boolean;
    preference: "private" | "balanced" | "best-quality";
    taskFamily: string;
    reasonCode: string;
    reasonLabel: string;
    approvedDestination: string;
    dataCategories: string[];
    localOnly: boolean;
    candidatesConsidered: number;
    pinned?: boolean;
  };
  /** Optional integer-microdollar telemetry separated by precision. */
  costBreakdown?: {
    measuredCostMicros: number;
    estimatedCostMicros: number;
    unknownCostCalls: number;
  };
  id: string;
  chatId: string;
  role: "user" | "assistant";
  createdAt: number;
  text?: string;
  attachments?: Attachment[];
  /** What was open on the page this was written on. Only its place is kept, so trying again looks it up again. */
  about?: import("../chat-about.ts").ChatAbout;
  viaVoice?: boolean;
  parts?: Part[];
  model?: ModelInfo;
  usage?: MessageUsage;
  status?: MessageStatus;
  truncated?: boolean;
  stoppedFor?: ScheduleApproval;
  error?: {
    title: string;
    detail: string;
    stage?: string;
    hint?: string;
    /** Allowlisted diagnostics for display only. Never include raw provider errors. */
    technicalDetails?: string;
    /** `new-chat`: this chat can't continue. With `schedules`, the new run starts from Scheduled tasks. */
    action?: "model-settings" | "retry" | "run-manual" | "new-chat";
    secondaryAction?: "schedules" | "connections" | "folders" | "memory";
  };
}

export interface SendMessageBody {
  /** The paired browser signs the destination displayed for this send. */
  destination?: ModelRef;
  text: string;
  attachments?: Attachment[];
  viaVoice?: boolean;
  /** The Canvas panel in front when this was sent. */
  dock?: import("../docks.ts").DockFocus;
  /** The controls on the page someone was talking to, by the app's own names. */
  screen?: import("../screen.ts").ScreenSight;
  /** The saved chart whose card wrote this text, when the person pressed its button instead of typing. */
  card?: string;
  /** What the page it was written on showed. */
  about?: import("../chat-about.ts").ChatAbout;
  /** The person's own skill it starts with, in the version they saw. */
  skill?: import("../saved-skills.ts").SkillStart;
}

export interface DecisionBody {
  modelConsent?: { provider: string; scope: ModelDisclosureScope };
  readAccess?: ReadAccess;
  openBudgetRead?: { operation: string; arguments: Record<string, unknown>; policyKey: string };
  browserSession?: import("../browser-navigation.ts").BrowserSessionChoice;
  browserConsent?: import("../browser-navigation.ts").BrowserConsent;
  /** Sent with Always allow, so the broker saves exactly the changes this card listed. */
  changeAccess?: import("../account-changes.ts").AccountChanges;
  browserChatTyping?: true;
  /** Click-only opt-in to auto-approve subsequent Computer Use prompts for the reviewed app in this session. */
  desktopSession?: true;
  /** Save only the parent resource grant, independently of remembering site access. */
  rememberBrowserResources?: true;
  displayedHash?: string;
  partId: string;
  decision: "approve" | "deny" | "connected" | "dismiss";
  /** Selects a server-offered scope on this card. The server supplies the target. */
  webPermissionKind?: WebPermission["kind"];
  always?: boolean;
  /** How the user answered. Spoken decisions (`"voice"`) can never create a permanent grant. */
  via?: "voice" | "click";
}
