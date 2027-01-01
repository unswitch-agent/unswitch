// Runtime status, bootstrap payload, and server-sent event union.

import type { ApprovalPart, Artifact, Chat, ChatMessage, ConnectPart, LiveDesktopActivity, Part } from "./chat.ts";
import type { Connection, FolderGrant, OtherApp, OtherAppStatusResult } from "./connections.ts";
import type { CustomMcpServer } from "./mcp.ts";
import type { JobInboxSummary } from "./jobs.ts";
import type { ShownSkill } from "../saved-skills.ts";
import type { Memory, MemoryGraph, MemorySearchStatus, MemorySuggestion, Project } from "./memory.ts";
import type { ProviderInfo, SignInState } from "./models.ts";
import type { Plugin } from "./plugins.ts";
import type { TodaySummary } from "./today.ts";
import type { ScheduledTask } from "./schedules.ts";
import type { Personality, Settings, SetupState } from "./settings.ts";
import type { Pages } from "../pages.ts";
import type { SavedTile } from "../tiles.ts";

export type SandboxLevel = "os" | "blocked";
export type SandboxEngine = "macos-seatbelt" | "linux-bwrap" | "none";
export type KeyringBackend = "env" | "macos-keychain" | "linux-secret-service" | "windows-dpapi" | "file-fallback";

/**
 * How the assistant's own process is confined.
 *  - "enforced":   inside an OS sandbox that the broker started and saw working.
 *  - "standalone": started without the broker (tests).
 */
export interface ProcessIsolation {
  engine: SandboxEngine;
  state: "enforced" | "standalone";
  detail: string;
}

export interface RuntimeStatus {
  version: string;
  piVersion: string;
  location: string;
  runtime: "running";
  /** "os": kernel sandbox active; "blocked": fail-closed (no OS sandbox). */
  sandbox: SandboxLevel;
  sandboxEngine: SandboxEngine;
  sandboxDetail: string;
  sandboxRemediation?: string;
  /** How the assistant's own process is confined (the line above is about the file helper only). */
  isolation: ProcessIsolation;
  /** Which master-key backend protects the encrypted secret vault. */
  keyring: KeyringBackend;
  /** True when the encrypted vault could not be opened: nothing can be saved to it until a restart unlocks it. */
  vaultLocked?: boolean;
  launchSecretWarning?: boolean;
  /** True when Composio Connect sign-in is active for real app connections. */
  composioConnected: boolean;
  /** Set when the Composio sign-in expired and requires signing in again. */
  composioAttention?: string;
  dataDir: string;
  /** Set when Unswitch keeps a right-click menu in the file manager of this computer. A Mac asks for the entries instead. */
  fileMenus?: "windows" | "linux";
}

/** Confirmed cleanup failures survive reload until the next successful reset. */
export type ResetWarning = "plugins" | "notes" | "files" | "device" | "logs" | "archive" | "index" | "backups" | "sessions";

export interface Bootstrap {
  today?: TodaySummary;
  jobs?: JobInboxSummary;
  savedSkills: ShownSkill[];
  resetWarnings?: ResetWarning[];
  setup: SetupState;
  settings: Settings;
  personality: Personality;
  providers: ProviderInfo[];
  chats: Chat[];
  projects: Project[];
  connections: Connection[];
  otherApps: OtherApp[];
  otherAppStatuses?: Record<string, OtherAppStatusResult>;
  mcpServers: CustomMcpServer[];
  plugins: Plugin[];
  memories: Memory[];
  memorySuggestions?: MemorySuggestion[];
  graph: MemoryGraph;
  /** Rotates on reset so browsers discard stale drafts/UI flags from prior installs. */
  installId: string;
  memorySearch: MemorySearchStatus;
  artifacts: Artifact[];
  folders: FolderGrant[];
  schedules: ScheduledTask[];
  tiles: SavedTile[];
  pages: Pages;
  runtime: RuntimeStatus;
}

export const MAX_IMPORT_ZIP_BYTES = 512 * 1024 * 1024;

export interface DataImportSummary {
  chats: number;
  projects: number;
  schedules: number;
  memories: number;
  memorySuggestions: number;
  files: number;
  notes: number;
  tiles: number;
  docks: number;
  goals: number;
  skills: number;
  watches: number;
  /** The personality, the look or other choices this computer still had at their defaults. */
  preferences: boolean;
  skippedChats: number;
  skippedProjects: number;
  skippedSchedules: number;
  skippedMemories: number;
  skippedFiles: number;
  /** Tiles, docks, goals, skills and watches that were already here. */
  skippedOther: number;
  notesSkipped: number;
  notesSkippedProvider?: "obsidian";
}

export interface DataImportResponse {
  imported: DataImportSummary;
  bootstrap: Bootstrap;
}

export type LiveDesktopPhase = "idle" | "connecting" | "live" | "paused" | "reconnecting" | "closed";

export type LiveDesktopStall = "tabs" | "errors" | "repetition" | "steps";

export interface LiveDesktopStateSnapshot {
  inactivityPaused?: boolean;
  historyId?: string;
  lastActivity?: LiveDesktopActivity;
  chatId: string;
  sessionId: string | null;
  mediaGeneration: number;
  phase: LiveDesktopPhase;
  model: string;
  selectedApps: string[];
  paused: boolean;
  approvalPaused: boolean;
  videoPausedReason?: string;
  videoSharingApp?: string;
  videoFramesSent?: number;
  stalled?: LiveDesktopStall;
  thinkingLevel: "minimal" | "low" | "medium" | "high";
  error?: string;
  startedAt?: number;
}

export type LiveDesktopStreamEvent =
  | { kind: "state"; state: LiveDesktopStateSnapshot }
  | { kind: "review"; chatId: string; sessionId: string; messageId: string; card: ApprovalPart | ConnectPart }
  /** The full review behind a stand-in in `permissions.changed`. */
  | { kind: "permission"; chatId: string; sessionId: string; permission: import("../dispatch-permissions.ts").DispatchPermission }
  | { kind: "action"; chatId: string; sessionId: string }
  | { kind: "audio"; chatId: string; sessionId: string; data: string; mimeType: string }
  | { kind: "transcript"; chatId: string; sessionId: string; role: "user" | "assistant"; text: string; finished?: boolean }
  | { kind: "interrupted"; chatId: string; sessionId: string }
  | { kind: "turnComplete"; chatId: string; sessionId: string }
  | { kind: "interactionStatus"; chatId: string; sessionId: string; status: string }
  | { kind: "error"; chatId: string; sessionId: string; message: string };

export type ServerEvent =
  | { type: "today"; today: TodaySummary }
  | { type: "jobs"; summary: JobInboxSummary }
  | { type: "saved-skills"; savedSkills: ShownSkill[] }
  /** The person asked in this chat for a skill, and the answer is finished. */
  | { type: "skill.review"; chatId: string }
  | { type: "permissions.changed"; pendingPermission: import("../dispatch-permissions.ts").DispatchPermission | null }
  | { type: "hello"; liveOwner?: string; pendingPermission?: import("../dispatch-permissions.ts").DispatchPermission | null }
  | { type: "chat.upsert"; chat: Chat }
  | { type: "chat.removed"; chatId: string }
  | { type: "projects"; projects: Project[] }
  | { type: "message.upsert"; chatId: string; message: ChatMessage }
  | { type: "message.removed"; chatId: string; messageId: string }
  | { type: "part.upsert"; chatId: string; messageId: string; part: Part }
  /** `at` is how much text the part had before this piece, so a piece it already holds is not added again. */
  | { type: "part.delta"; chatId: string; messageId: string; partId: string; at: number; delta: string }
  | { type: "connections"; connections: Connection[] }
  | { type: "otherApps"; apps: OtherApp[] }
  | { type: "otherAppStatuses"; statuses: Record<string, OtherAppStatusResult> }
  | { type: "mcpServers"; servers: CustomMcpServer[] }
  | { type: "reset"; installId?: string }
  | { type: "providers"; providers: ProviderInfo[] }
  | { type: "runtime"; runtime: RuntimeStatus }
  | { type: "settings"; settings: Settings }
  | { type: "signin"; state: SignInState }
  | { type: "folders"; folders: FolderGrant[] }
  | { type: "plugins"; plugins: Plugin[] }
  | { type: "memories"; memories: Memory[]; graph: MemoryGraph; suggestions?: MemorySuggestion[] }
  | { type: "memorySearch"; status: MemorySearchStatus }
  | { type: "artifact"; artifact: Artifact }
  | { type: "artifact.removed"; id: string }
  | { type: "notes.changed"; path?: string }
  /** Every paired browser receives this, so it never says what a dock contains. */
  | { type: "dock.changed"; dockId: string; revision: number; layoutRevision: number }
  | { type: "schedules"; schedules: ScheduledTask[] }
  | { type: "tile"; tile: SavedTile }
  | { type: "page"; page: Partial<Pages> }
  | { type: "tile.removed"; id: string }
  /** Steps on Unswitch's own screens, for the window someone is talking to. */
  | { type: "screen"; id: string; chatId: string; steps: import("../screen.ts").ScreenStep[] }
  | { type: "plugin.event"; pluginId: string; event: string; payload: unknown }
  /** `native`: the Mac app shows this one, so a window on that Mac does not. */
  | { type: "alert"; alert: import("../alerts.ts").AppAlert; native: boolean }
  | { type: "alert.open"; path: string }
  | { type: "live.desktop"; event: LiveDesktopStreamEvent };
