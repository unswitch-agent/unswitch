import { normalizeLocale } from "@shared/brand";
import type { ChatAbout } from "@shared/chat-about";
import {
  DEFAULT_THINKING_EFFORT,
  type AppId,
  type ApprovalPart,
  type Artifact,
  type Attachment,
  type Bootstrap,
  type Chat,
  type ChatMessage,
  type Connection,
  type CustomMcpServer,
  type FolderGrant,
  type Memory,
  type MemoryGraph,
  type MemorySearchStatus,
  type MemorySuggestion,
  type ModelInfo,
  type ModelRef,
  type OtherApp,
  type OtherAppStatusResult,
  type Personality,
  type Plugin,
  type Project,
  type ProviderInfo,
  type RuntimeStatus,
  type ScheduledTask,
  type Settings,
  type SetupState,
  type SignInState,
  type ThinkingEffort,
} from "@shared/types";
import type { Pages, TasksPage } from "@shared/pages";
import type { ShownSkill } from "@shared/saved-skills";
import type { StartTab } from "@shared/start-layout";
import type { SavedTile } from "@shared/tiles";
import { readString, STORAGE_KEYS } from "./storage";

export interface ActivityFocus {
  chatId: string;
  messageId?: string;
  stepId?: string;
}

/** A new skill written from a chat, or one there is. */
export type SkillReview = { chatId: string } | { skillId: string };

/** Files that arrived from the file manager, for the new message with this ID in its place in the history. */
export interface HandedOver { id: string; attachments: Attachment[]; choose: boolean }

export interface Toast {
  id: number;
  text: string;
  tone: "neutral" | "bad" | "ok";
  undo?: Undo;
  /** Goes to what this is about. */
  open?: () => void;
}

/** `run` takes something back. `otherwise` is for what waited for that, and runs once nobody can press Undo anymore. */
interface Undo { run: () => void; otherwise?: () => void }
export type ShowToast = (text: string, tone?: Toast["tone"], undo?: Undo, open?: Toast["open"]) => number;

export interface FreshSensitiveState {
  resetWarnings: Bootstrap["resetWarnings"];
  setup: SetupState;
  settings: Settings;
  personality: Personality;
  providers: ProviderInfo[];
  providerCatalogs: Record<string, ModelInfo[]>;
  providerCatalogLoading: Record<string, boolean>;
  openrouterFreeModels: ModelInfo[];
  openrouterFreeModelsLoading: boolean;
  openrouterFreeModelsLoaded: boolean;
  chats: Chat[];
  projects: Project[];
  connections: Connection[];
  otherApps: OtherApp[];
  otherAppStatuses: Record<string, OtherAppStatusResult>;
  mcpServers: CustomMcpServer[];
  plugins: Plugin[];
  memories: Memory[];
  memorySuggestions: MemorySuggestion[];
  graph: MemoryGraph;
  memorySearch: MemorySearchStatus | null;
  artifacts: Artifact[];
  folders: FolderGrant[];
  schedules: ScheduledTask[];
  tiles: SavedTile[];
  pages: Pages;
  /** The person's own to-do note as tasks, or null until a page has read it. */
  tasksPage: TasksPage | null;
  today: Bootstrap["today"];
  jobs: Bootstrap["jobs"];
  savedSkills: ShownSkill[];
  notesVersion: number;
  dockRevisions: Record<string, number>;
  runtime: RuntimeStatus | null;
  signIns: Record<string, SignInState>;
  messages: Record<string, ChatMessage[]>;
  loaded: Record<string, boolean>;
  artifactId: string | null;
  noteDrawerPath: string | null;
  activityPanelOpen: boolean;
  activityFocus: ActivityFocus | null;
  connectApp: AppId | null;
  connectAddAnother: boolean;
  setupOtherApp: { id: string; name?: string; connected?: boolean } | null;
  modelDialog: boolean;
  modelDialogProvider: string | null;
  pinning: StartTab | null;
  skillReview: SkillReview | null;
  handedOver: HandedOver | null;
  featureReview?: { card: ApprovalPart; decide: (decision: "approve" | "deny", excludedPreviewIds?: string[], via?: "voice" | "click") => Promise<string | undefined> };
  pendingPermission?: import("../../shared/dispatch-permissions.ts").DispatchPermission | null;
  voiceFor: string | null;
  voiceBar?: boolean;
  screenQuestion?: import("./screenParts").ScreenQuestion;
  voiceNewChatOptions?: Pick<Chat, "model" | "thinkingEffort"> & { about?: ChatAbout };
  pendingModels: Record<string, ModelRef | null>;
  pendingEfforts: Record<string, ThinkingEffort | null>;
  toasts: { id: number; text: string; tone: "neutral" | "bad" | "ok" }[];
}

export function createFreshSensitiveState(): FreshSensitiveState {
  return {
    resetWarnings: undefined,
    setup: { completed: false, step: "model" },
    settings: {
      scheduledConnectors: {},
      profileName: "",
      defaultModel: null,
      defaultThinkingEffort: DEFAULT_THINKING_EFFORT,
      theme: "system",
      textSize: "default",
      locale: normalizeLocale(readString(STORAGE_KEYS.locale)),
      memoryEnabled: true,
      memorySearch: false,
      showTechnicalDetails: false,
    },
    personality: {
      preset: "balanced",
      tone: "warm",
      verbosity: "balanced",
      formatting: "balanced",
      initiative: "balanced",
      instructions: "",
    },
    providers: [],
    providerCatalogs: {},
    providerCatalogLoading: {},
    openrouterFreeModels: [],
    openrouterFreeModelsLoading: false,
    openrouterFreeModelsLoaded: false,
    chats: [],
    projects: [],
    connections: [],
    otherApps: [],
    otherAppStatuses: {},
    mcpServers: [],
    plugins: [],
    memories: [],
    memorySuggestions: [],
    graph: { entities: [], relations: [] },
    memorySearch: null,
    artifacts: [],
    folders: [],
    schedules: [],
    tiles: [],
    pages: { calendar: { sources: [] }, inbox: { sources: [] } },
    tasksPage: null,
    today: undefined,
    jobs: undefined,
    savedSkills: [],
    skillReview: null,
    handedOver: null,
    notesVersion: 0,
    dockRevisions: {},
    runtime: null,
    signIns: {},
    messages: {},
    loaded: {},
    artifactId: null,
    noteDrawerPath: null,
    activityPanelOpen: false,
    activityFocus: null,
    connectApp: null,
    connectAddAnother: false,
    setupOtherApp: null,
    modelDialog: false,
    modelDialogProvider: null,
    pinning: null,
    featureReview: undefined,
    pendingPermission: null,
    voiceFor: null,
    voiceBar: undefined,
    screenQuestion: undefined,
    voiceNewChatOptions: undefined,
    pendingModels: {},
    pendingEfforts: {},
    toasts: [],
  };
}
