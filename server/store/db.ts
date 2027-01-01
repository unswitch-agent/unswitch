import { invalidatePendingSends } from "../security/permission-revision.ts";
import { liveAttachmentStorage } from "../../shared/attachment-storage.ts";
import { liveAccountReadGrants, liveStandingGrants } from "../../shared/standing-grants.ts";
import { refreshAccountLabels } from "../connectors/composio/account-labels.ts";
import { builtInToolkitApp } from "../connectors/composio/toolkits.ts";
import { parseOtherAppChatGrant } from "../connectors/composio/chat-grant.ts";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { normalizeLocale } from "../../shared/brand.ts";
import type {
  AppId,
  Artifact,
  Chat,
  ChatMessage,
  Connection,
  CustomMcpServer,
  FolderGrant,
  Memory,
  MemoryGraph,
  MemorySuggestion,
  OtherApp,
  Personality,
  Project,
  ResetWarning,
  ScheduledTask,
  ServerEvent,
  Settings,
  SetupState,
} from "../../shared/types.ts";
import { isSealedStateCopy, isStateBackup, privateDir, recoverPermissionFile, scrubLogMessage, stagePermissionFile, writePrivate } from "./private.ts";
import { defaultPersonality, defaultSettings, defaultSetup, seedConnections } from "./seed.ts";
import { RETIRED_PLUGIN_IDS } from "./retired-plugins.ts";
import type { SavedSkill } from "../../shared/saved-skills.ts";
import { skillsFromWorkflows } from "../saved-skills/transfer.ts";

import { defaultDataDir, DATA_DIR } from "./data-dir.ts";
import { retainedTranscript } from "./transcript-privacy.ts";
export { defaultDataDir, DATA_DIR };

import { loadChats, removeReplacedChats, saveChats, sweepChats, watchChats, type ChatFiles } from "./chat-logs.ts";
import { isSealed, seal, unseal } from "./sealed.ts";
const stateFile = () => join(DATA_DIR, isSealed() ? "state.enc" : "state.json");

/** Single-user local runtime, keyed by user id so the shape scales cleanly to multi-user setups. */
export const LOCAL_USER = "local";

export interface UserState {
  today?: import("../today/store.ts").TodayData;
  /** The skills the person made, see server/saved-skills/store.ts. */
  savedSkills?: SavedSkill[];
  /** Phase 2: Durable job definitions, occurrences, checkpoints, reviews, and write-ahead effects. */
  jobs?: import("../../shared/types/jobs.ts").JobsState;
  /** Phase 3: Built-in change triggers, cursors, and match history. */
  triggers?: import("../../shared/types/triggers.ts").TriggersState;
  setup: SetupState;
  settings: Settings;
  disclosureVersion?: number;
  /** Local labels for explicitly saved exact web permissions, served only by their connector editor. */
  webPermissionLabels?: Record<string, string>;
  personality: Personality;
  chats: Chat[];
  messages: Record<string, ChatMessage[]>;
  /** Rotates on reset so browsers drop stale drafts and UI flags. */
  installId: string;
  resetWarnings?: ResetWarning[];
  /** Pi transcripts (without system messages), one per chat. */
  transcripts: Record<string, unknown[]>;
  /** Server-only provenance for retained chats. Never included in the browser state or export. */
  disclosureEvidence?: Record<string, {
    tokens: [string, string | string[] | null][];
    results: [string, string | string[] | null][];
    resultSelfTokens?: [string, string[]][];
    assistantMessages?: [string, string][];
    overflow: boolean;
    incomplete?: boolean;
    scheduleBound?: true;
  }>;
  /** Server-only evidence for the text copied into an assistant-authored task. */
  scheduleEvidence?: Record<string, { tokens: string[]; sources: string[]; metadata: string[]; incomplete: boolean }>;
  projects: Project[];
  memories: Memory[];
  memorySuggestions: MemorySuggestion[];
  /** People, places and things the notes are about, and how they relate. */
  graph: MemoryGraph;
  /** One-time automatic entity backfill version for existing unmapped memories. */
  graphBackfilled?: number;
  connections: Connection[];
  /** Fresh state must reconcile pre-existing broker accounts before serving requests. */
  checkRetainedAccounts?: boolean;
  /** Connectors whose policy row was missing or promoted during migration and must be reconciled against retained accounts. */
  checkRetainedConnectors?: AppId[];
  composioSignOutPending?: boolean;
  /** Apps in the person's Composio account without a dedicated page here. */
  otherApps: OtherApp[];
  knownComposioToolkits?: string[];
  /** Advanced: user-configured custom MCP servers. */
  mcpServers: CustomMcpServer[];
  /** Which skills and plugins the person has explicitly enabled or disabled, by id. */
  enabledExtensions: Record<string, boolean>;
  /** Plugin-owned settings persisted generically by plugin id (never secrets). */
  pluginSettings: Record<string, Record<string, unknown>>;
  artifacts: Artifact[];
  /** Folders on this computer the assistant may read or change. */
  folders: FolderGrant[];
  /** Recurring or one-shot scheduled assistant tasks. */
  schedules: ScheduledTask[];
  /** Canvas docks. Their panels are stored in separate files, see server/docks/store.ts. */
  docks?: import("../../shared/docks.ts").DockSummary[];
  /** Tiles the person keeps in view, see server/tiles/store.ts. */
  tiles?: import("../../shared/tiles.ts").SavedTile[];
  /** Apps the person made, by the ID of their tile (plugins/hosted-apps/store.ts, an experiment). */
  hostedApps?: Partial<Record<import("../../shared/tiles.ts").TileId, import("../../plugins/hosted-apps/store.ts").HostedApp>>;
  /** What Calendar last read, which accounts Inbox shows and how much of their mail to keep (never the mail), and the note Tasks is kept in, see server/pages. */
  pages?: { calendar?: import("../../shared/pages.ts").CalendarPage; inbox?: import("../../shared/pages.ts").PageAccount[];
    mailKept?: (import("../../shared/pages.ts").PageAccount & { amount: import("../../shared/pages.ts").KeepAmount })[]; tasksNote?: string };
  /** Server-only evidence for the words a tile copied from a conversation. */
  tileEvidence?: Record<string, { tokens: string[]; sources: string[]; metadata: string[]; incomplete: boolean }>;
}

/** Encrypted profiles keep each chat in a file of its own, see chat-logs.ts. Earlier releases stop at this number. */
const CHATS_VERSION = 3;

interface DbFile {
  version: number;
  users: Record<string, UserState>;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

/** A new installation: default settings, the app catalog, and nothing else. */
export function freshUserState(): UserState {
  return {
    setup: defaultSetup(),
    settings: defaultSettings(),
    personality: defaultPersonality(),
    chats: [],
    messages: {},
    transcripts: {},
    projects: [],
    memories: [],
    memorySuggestions: [],
    graph: { entities: [], relations: [] },
    graphBackfilled: 1,
    connections: seedConnections(),
    otherApps: [],
    mcpServers: [],
    enabledExtensions: {},
    pluginSettings: {},
    artifacts: [],
    folders: [],
    schedules: [],
    installId: newId("inst"),
    disclosureVersion: 2,
  };
}

let db: DbFile = { version: 2, users: {} };
let loaded = false;
let dirty = false;
let scrubbedOnLoad = false;

/** The most streamed text a crash can lose. */
const STREAM_SAVE_MS = 1_000;

const IMAGE_NOT_KEPT = "[A screenshot or image was returned here. Images from tools are held in memory only and were not saved.]";

/**
 * Persist only durable history, excluding ephemeral turn context and tool images.
 * A tool result can carry a screenshot of the person's screen. Those stay in memory for the model
 * to look at while the app runs and are never written to the state file. Images the person
 * attached themselves are theirs to keep and are left alone.
 */
export function transcriptForDisk(transcript: unknown[], messages?: readonly ChatMessage[]): unknown[] {
  return retainedTranscript(transcript, messages).map((message) => {
    const m = message as { role?: unknown; content?: unknown };
    if (m?.role !== "toolResult" || !Array.isArray(m.content)) return message;
    if (!m.content.some((part) => (part as { type?: unknown })?.type === "image")) return message;
    return { ...m, content: m.content.map((part) => ((part as { type?: unknown })?.type === "image" ? { type: "text", text: IMAGE_NOT_KEPT } : part)) };
  });
}

/** A completed approval is a receipt. Previews, model payloads and note text are live-review only. */
export function clearReviewPayload(part: NonNullable<ChatMessage["parts"]>[number]): boolean {
  if (part.type !== "approval") return false;
  let changed = part.previews !== undefined;
  delete part.previews;
  if (part.app === "memory" && part.fields?.length) {
    part.fields = [];
    changed = true;
  }
  if (part.app === "model-provider" || part.app === "memory") {
    changed ||= part.details !== undefined || part.body !== undefined;
    delete part.details;
    delete part.body;
  }
  return changed;
}

const messageListForStorage = (list: ChatMessage[]): ChatMessage[] => list.map(message => ({
  ...message, parts: message.parts?.map(part => {
    if (part.type === "memory" && part.status === "removed") return { ...part, text: "" };
    if (part.type !== "approval") return part;
    const receipt = { ...part };
    clearReviewPayload(receipt);
    return receipt;
  }),
}));

export function messagesForStorage(messages: UserState["messages"]): UserState["messages"] {
  return Object.fromEntries(Object.entries(messages).map(([id, list]) => [id, messageListForStorage(list)]));
}

let saveTimer: { due: number; timer: NodeJS.Timeout } | null = null;

/** Older Telegram conversations persisted the private reply adapter as a tool step.
 * Its name is independent of the user-editable conversation title. */
export function recoverExternalOrigin(chat: Chat, messages: readonly ChatMessage[] | undefined): boolean {
  if (chat.externalOrigin || !messages?.some(message => message.parts?.some(part =>
    part.type === "activity" && part.app === "telegram" && part.tool === "telegram_owner_reply"))) return false;
  chat.externalOrigin = "telegram";
  return true;
}

function ensureLoaded(): void {
  if (loaded) return;
  recoverPermissionFile(stateFile());
  if (isSealed() || existsSync(stateFile())) {
    try {
      const bytes = readFileSync(stateFile());
      const parsed = JSON.parse((isSealed() ? unseal("state", "main", bytes) : bytes).toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as DbFile).users !== "object" || (parsed as DbFile).users === null || Array.isArray((parsed as DbFile).users)) {
        throw new SyntaxError("Unexpected state file shape");
      }
      db = parsed as DbFile;
      if (isSealed()) loadChatFiles();
    } catch (err) {
      if (!isSealed() && err instanceof SyntaxError) {
        const backup = `${stateFile()}.corrupt-${Date.now()}`;
        renameSync(stateFile(), backup);
        console.warn("[store] state file was unreadable; moved corrupt copy aside:", err.name);
        db = { version: 2, users: {} };
      } else {
        throw err;
      }
    }
  }
  loaded = true;
  // Work that was running when the runtime last stopped cannot be resumed; mark it clearly instead.
  for (const state of Object.values(db.users)) {
    migrate(state);
    // Screenshots an earlier version wrote into the state file: dropped here, and gone from the
    // file itself at the next save.
    const liveChats = new Set(state.chats.map(chat => chat.id));
    for (const [chatId, transcript] of Object.entries(state.transcripts ?? {})) {
      if (!liveChats.has(chatId)) {
        delete state.transcripts[chatId];
        scrubbedOnLoad = true;
        continue;
      }
      const scrubbed = transcriptForDisk(transcript as unknown[], state.messages[chatId] ?? []);
      if (scrubbed.some((m, i) => m !== (transcript as unknown[])[i])) {
        (state.transcripts as Record<string, unknown>)[chatId] = scrubbed;
        scrubbedOnLoad = true;
      }
    }
    for (const chat of state.chats) {
      if (recoverExternalOrigin(chat, state.messages[chat.id])) scrubbedOnLoad = true;
      if (chat.scheduledTaskId && !state.disclosureEvidence?.[chat.id]?.scheduleBound &&
          !state.schedules.some(task => task.id === chat.scheduledTaskId && task.createdBy === "user")) {
        const retained = (state.disclosureEvidence ??= {})[chat.id];
        state.disclosureEvidence[chat.id] = { tokens: retained?.tokens ?? [], results: retained?.results ?? [],
          overflow: true, incomplete: true, scheduleBound: true };
        scrubbedOnLoad = true;
      }
      chat.running = false;
      chat.waiting = null;
    }
    const memoryIds = new Set(state.memories.map(note => note.id));
    for (const list of Object.values(state.messages)) {
      for (const msg of list) {
        if (msg.status === "streaming") msg.status = "stopped";
        delete msg.stoppedFor?.permissionId;
        for (const part of msg.parts ?? []) {
          if (clearReviewPayload(part)) scrubbedOnLoad = true;
          if (part.type === "memory" && ((part.status === "removed" && part.text) ||
            ((part.status === "saved" || part.status === "updated") && !memoryIds.has(part.memoryId)))) {
            part.status = "removed";
            part.text = "";
            scrubbedOnLoad = true;
          }
          if (part.type === "thinking" && part.status === "streaming") part.status = "done";
          if (part.type === "activity" && (part.status === "running" || part.status === "waiting")) part.status = "blocked";
          if ((part.type === "approval" || part.type === "connect" || part.type === "live-review") && part.status === "pending") part.status = "expired";
        }
      }
    }
    // Only now, or what looked at every chat above would count as using it. The first save compares them all in any case.
    watchChats(state);
  }
  if (scrubbedOnLoad) save();
}

/** A task whose project is gone waits until someone chooses where it runs. */
export function pauseWithoutProject(task: ScheduledTask): void {
  Object.assign(task, { projectId: null, enabled: false, nextRunAt: null, needsProjectSelection: true, updatedAt: Date.now() });
}

/** Chats of a profile saved by an earlier release are in state.enc itself, and the next save gives them their files. */
function loadChatFiles(): void {
  if (db.version !== CHATS_VERSION) {
    scrubbedOnLoad = true;
    return;
  }
  for (const [id, saved] of Object.entries(db.users) as [string, UserState & { chatFiles?: ChatFiles }][]) {
    Object.assign(saved, loadChats(id, saved.chatFiles!));
    delete saved.chatFiles;
  }
  if (!sweepChats()) console.warn("[store] could not remove files of deleted chats");
}

function sealedState(everyChat: boolean): Buffer {
  const users: Record<string, unknown> = {};
  for (const [id, state] of Object.entries(db.users)) {
    const chatFiles = saveChats(id, state, chatId => ({
      messages: state.messages[chatId] && messageListForStorage(state.messages[chatId]),
      transcripts: state.transcripts[chatId] && transcriptForDisk(state.transcripts[chatId], state.messages[chatId] ?? []),
      disclosureEvidence: state.disclosureEvidence?.[chatId],
    }), everyChat);
    users[id] = { ...state, messages: undefined, transcripts: undefined, disclosureEvidence: undefined, chatFiles };
  }
  return seal("state", "main", Buffer.from(JSON.stringify({ ...db, version: CHATS_VERSION, users })));
}

function stateForDisk(): string {
  const users: Record<string, unknown> = {};
  for (const [id, state] of Object.entries(db.users)) {
    const transcripts: Record<string, unknown[]> = {};
    for (const chat of state.chats) {
      const transcript = state.transcripts?.[chat.id];
      if (transcript) transcripts[chat.id] = transcriptForDisk(transcript, state.messages[chat.id] ?? []);
    }
    users[id] = { ...state, transcripts, messages: messagesForStorage(state.messages) };
  }
  return JSON.stringify({ ...db, users });
}

const stateBytes = (everyChat = false): string | Buffer => isSealed() ? sealedState(everyChat) : stateForDisk();

function writeState(preserveCheckpoint = false, everyChat = false): void {
  if (saveTimer) clearTimeout(saveTimer.timer);
  saveTimer = null;
  ensureLoaded();
  privateDir(DATA_DIR);
  if (!preserveCheckpoint) recoverPermissionFile(stateFile());
  writePrivate(stateFile(), stateBytes(everyChat));
  // A restrictive copy that is still waiting names the chats as they were when it was made.
  if (isSealed() && !preserveCheckpoint) removeReplacedChats();
  dirty = false;
}

export function flush(): void { writeState(); }

export function flushIfDirty(): void {
  if (dirty) flush();
}

/** The last save of the runtime. It compares every chat, including any that nothing looked up for a while. */
export function flushBeforeExit(): void {
  if (dirty || (loaded && isSealed())) writeState(false, true);
}

export function stagePermissionRecovery(): (commit: boolean) => void {
  dirty = true;
  privateDir(DATA_DIR);
  recoverPermissionFile(stateFile());
  return stagePermissionFile(stateFile(), stateBytes());
}

/** Publish a permission change only after its authoritative state file has been replaced. */
export function savePermissions(preserveCheckpoint = false): void {
  dirty = true;
  writeState(preserveCheckpoint);
}

function saveWithin(ms: number): void {
  dirty = true;
  const due = Date.now() + ms;
  if (saveTimer && saveTimer.due <= due) return;
  if (saveTimer) clearTimeout(saveTimer.timer);
  const timer = setTimeout(() => {
    saveTimer = null;
    try {
      flush();
    } catch (err) {
      console.error("[store] could not save state:", scrubLogMessage(err));
    }
  }, ms);
  saveTimer = { due, timer };
}

export function save(): void {
  if (!isSealed()) return saveWithin(200);
  dirty = true;
  flush();
}

/**
 * For text that is still streaming in. A save rewrites the profile, so saving every piece would keep the
 * runtime busy with nothing else. Any other save includes the text, and a stop of the runtime flushes it.
 */
export function saveSoon(): void {
  saveWithin(STREAM_SAVE_MS);
}

export function user(userId: string = LOCAL_USER): UserState {
  ensureLoaded();
  let state = db.users[userId];
  if (!state) {
    state = freshUserState();
    state.checkRetainedAccounts = true;
    db.users[userId] = state;
    save();
  }
  return state;
}

/** Take over all spellings of a newly listed toolkit without carrying over unverified grants. */
function migrateOtherApps(state: UserState, missing: Set<AppId>) {
  const schedule = (state.settings.scheduledConnectors ??= {});
  const promoted = new Map<AppId, OtherApp[]>();
  state.otherApps = state.otherApps.filter(other => {
    const app = builtInToolkitApp(other.id);
    if (!app) return true;
    promoted.set(app, [...(promoted.get(app) ?? []), other]);
    return false;
  });
  for (const key of Object.keys(schedule)) {
    const app = key.startsWith("other:") && builtInToolkitApp(key.slice(6));
    if (!app) continue;
    delete schedule[key];
    // A missing policy row may have left only its schedule switch behind.
    if (missing.has(app) && !promoted.has(app)) promoted.set(app, []);
    scrubbedOnLoad = true;
  }
  if (!promoted.size) return;
  scrubbedOnLoad = true;
  for (const conn of state.connections) {
    const prior = promoted.get(conn.app);
    if (!prior) continue;
    schedule[conn.app] = false;
    // A saved installation may coexist with an older alias. Keep the most
    // restrictive choices, including an explicit Off across recovery retries.
    if (prior.some(other => other.access === "off")) {
      missing.delete(conn.app);
      delete conn.recoveryHold;
      conn.userDisabled = true;
      if (!conn.uninstalled && !conn.disconnected) conn.state = "disabled";
    }
    conn.access = conn.access === "read" || prior.some(other => other.access === "read") ? "read" : "ask";
    conn.readPolicy = "each";
    conn.readPolicyRevision = (conn.readPolicyRevision ?? 0) + 1;
    delete conn.accountReadGrants;
    conn.standing = [];
    delete conn.disclosurePolicy;
  }
  if (state.knownComposioToolkits) state.knownComposioToolkits = state.knownComposioToolkits.filter(id => !builtInToolkitApp(id));
  for (const chat of state.chats) {
    if (chat.readGrants?.length) chat.readGrants = chat.readGrants.filter(key => {
      const grant = parseOtherAppChatGrant(key);
      return !grant || !builtInToolkitApp(grant.id);
    });
  }
}

/** Ensures newly introduced required collections exist on a loaded user state. */
function migrate(state: UserState): void {
  state.folders ??= [];
  state.artifacts ??= [];
  state.memories ??= [];
  state.memorySuggestions ??= [];
  state.installId ??= newId("inst");
  state.graph ??= { entities: [], relations: [] };
  state.otherApps ??= [];
  for (const other of state.otherApps) {
    if (other.access !== "off" && other.access !== "read" && other.access !== "ask") other.access = "ask";
  }
  state.mcpServers ??= [];
  for (const mcp of state.mcpServers) {
    if (mcp.access !== "read" && mcp.access !== "ask") mcp.access = "ask";
  }
  state.enabledExtensions ??= {};
  state.pluginSettings ??= {};
  if (state.disclosureVersion !== 2) {
    // Old broad skips cannot be attributed to a provider, account or purpose.
    delete state.settings.modelDisclosure;
    delete state.settings.modelDisclosureProvider;
    delete state.settings.otherModelPermissions;
    if (state.settings.composioDisclosure?.policy === "trust") state.settings.composioDisclosure.policy = "ask";
    if (state.settings.composioDisclosure?.scheduledPolicy === "trust") state.settings.composioDisclosure.scheduledPolicy = "ask";
    for (const owner of [...state.connections, ...state.otherApps, ...state.mcpServers,
      ...Object.values(state.pluginSettings), state.settings.voice]) {
      if (owner?.disclosurePolicy === "trust") delete owner.disclosurePolicy;
    }
    state.disclosureVersion = 2;
    scrubbedOnLoad = true;
  }
  for (const id of RETIRED_PLUGIN_IDS) {
    for (const settings of [state.enabledExtensions, state.pluginSettings, state.settings.scheduledConnectors]) {
      if (settings && Object.hasOwn(settings, id)) {
        delete settings[id];
        scrubbedOnLoad = true;
      }
    }
  }
  for (const chat of state.chats) {
    if (!chat.readGrants?.length) continue;
    const grants = chat.readGrants.filter(key => !RETIRED_PLUGIN_IDS.some(id => key.startsWith(`plugin-read:${id}:`)));
    if (grants.length !== chat.readGrants.length) {
      chat.readGrants = grants;
      scrubbedOnLoad = true;
    }
  }

  // Skills had fixed steps before, and only Memory could turn them on. Now they are a name and a text.
  const old = state as UserState & { learning?: unknown }, { learning: suggestions, ...settings } = state.settings as Settings & { learning?: unknown };
  if (old.learning !== undefined || suggestions !== undefined) {
    const known = new Set(state.savedSkills?.map(skill => skill.id));
    const skills = [...state.savedSkills ?? [], ...skillsFromWorkflows(old.learning).filter(skill => !known.has(skill.id))];
    if (skills.length) state.savedSkills = skills;
    delete old.learning;
    state.settings = settings;
    scrubbedOnLoad = true;
  }

  state.settings.memorySearch ??= false;
  state.settings.locale = normalizeLocale(state.settings.locale);

  state.schedules ??= [];
  for (const task of state.schedules) {
    // Pending permission evidence is process-local, just like live approval waiters.
    delete task.stoppedFor?.permissionId;
    if (task.lastRunStatus === "running") {
      task.lastRunStatus = "error";
      task.lastError = "Interrupted when the runtime stopped.";
      task.updatedAt = Date.now();
      scrubbedOnLoad = true;
    }
  }

  // Sync primary app catalog metadata while preserving real connection state.
  const catalog = seedConnections();
  const missingConnectors = new Set<AppId>(state.checkRetainedConnectors ?? []);
  state.connections = catalog.map((app) => {
    const saved = state.connections.find((c) => c.app === app.app);
    if (!saved) {
      missingConnectors.add(app.app);
      return app;
    }
    // Keep the local activation clock across a sign-out, uninstall or catalog refresh.
    app.lastAccountActivation = (saved.accounts ?? []).reduce((last, account) =>
      Math.max(last, account.connectedAt ?? 0), saved.lastAccountActivation ?? 0);
    if (saved.userDisabled || saved.state === "disabled") app.userDisabled = true;
    if (saved.recoveryHold === true && missingConnectors.has(app.app) && app.userDisabled) app.recoveryHold = true;
    if (saved.accountReadClock) app.accountReadClock = saved.accountReadClock;
    if (saved.uninstalled) return { ...app, uninstalled: true, state: "needs-setup", standing: [], webProtectionInstalled: false,
      access: "ask", readPolicy: app.readPolicy ?? "allow", readPolicyRevision: saved.readPolicyRevision ?? 0 };
    const webProtectionInstalled = saved.webProtectionInstalled || saved.state === "ready" || saved.state === "disabled";
    if (saved.disconnected) return { ...app, disconnected: true, state: "needs-setup", standing: [], webProtectionInstalled,
      access: "ask", readPolicy: app.readPolicy ?? "allow", readPolicyRevision: saved.readPolicyRevision ?? 0 };
    const disclosurePolicy = saved.disclosurePolicy === "trust" ? "trust" as const : undefined;
    if (!saved.live) return { ...app, webProtectionInstalled,
      access: saved.access === "read" ? "read" : "ask",
      readPolicy: saved.readPolicy ?? app.readPolicy ?? "allow",
      readPolicyRevision: saved.readPolicyRevision ?? 0 };
    return {
      ...app,
      webProtectionInstalled,
      access: saved.access ?? "ask",
      readPolicy: saved.readPolicy ?? app.readPolicy ?? "allow",
      readPolicyRevision: saved.readPolicyRevision ?? 0,
      ...(disclosurePolicy ? { disclosurePolicy } : {}),
      state: saved.state,
      account: saved.account,
      accounts: saved.accounts,
      accountType: saved.accountType,
      attention: saved.attention,
      connectedAt: saved.connectedAt,
      lastUsedAt: saved.lastUsedAt,
      // A disabled account keeps its saved choices visible for revocation. Execution still checks its live state.
      ...(saved.attachmentStorage ? { attachmentStorage: liveAttachmentStorage(saved, saved.attachmentStorage) } : {}),
      ...(saved.accountReadGrants ? { accountReadGrants: liveAccountReadGrants({ ...saved, connector: app.connector }, saved.accountReadGrants) } : {}),
      standing: liveStandingGrants({ ...app, ...saved, state: saved.state === "disabled" ? "ready" : saved.state }, saved.standing),
      notes: saved.notes ?? [],
      live: true,
    };
  });
  migrateOtherApps(state, missingConnectors);
  if (missingConnectors.size) state.checkRetainedConnectors = [...missingConnectors];
  else delete state.checkRetainedConnectors;
  for (const conn of state.connections) refreshAccountLabels(conn, state.settings.locale);
  const projectIds = new Set(state.projects.map(project => project.id));
  // Up to v0.1.25 a deletion that failed halfway could leave these behind, and no list shows a chat whose project is gone.
  for (const chat of state.chats) {
    if (!chat.projectId || projectIds.has(chat.projectId)) continue;
    Object.assign(chat, { projectId: null, pinned: false });
    scrubbedOnLoad = true;
  }
  for (const task of state.schedules) {
    if (!task.projectId || projectIds.has(task.projectId)) continue;
    pauseWithoutProject(task);
    scrubbedOnLoad = true;
  }
  const chatProjects = new Map(state.chats.map(chat => [chat.id, chat.projectId]));
  for (const artifact of state.artifacts) {
    const project = chatProjects.has(artifact.chatId) ? chatProjects.get(artifact.chatId) : artifact.projectId;
    artifact.projectId = project && projectIds.has(project) ? project : null;
  }
}

const generations = new Map<string, number>();
let resettingDepth = 0;

/** True while a full app reset is executing, blocking concurrent scheduled runs, sends, and hotkeys. */
export const isResetting = (): boolean => resettingDepth > 0;
export const setResetting = (value: boolean): void => {
  resettingDepth = value ? resettingDepth + 1 : Math.max(0, resettingDepth - 1);
};

/** Increments on reset so in-flight background work never writes into the fresh state. */
export const generation = (userId: string): number => generations.get(userId) ?? 0;

/** Reloads the in-memory database from disk (test helper for verifying disk migrations). @internal */
export function _reloadFromDiskForTest(): void {
  loaded = false;
  ensureLoaded();
}

export function resetUser(userId: string): UserState {
  ensureLoaded();
  generations.set(userId, generation(userId) + 1);
  db.users[userId] = freshUserState();
  save();
  return db.users[userId];
}

/** Removes backup/temp state files during a full reset. */
export function removeStateBackups(): void {
  if (!existsSync(DATA_DIR)) return;
  for (const name of readdirSync(DATA_DIR)) {
    if (isStateBackup(name) || isSealedStateCopy(name)) {
      rmSync(join(DATA_DIR, name), { force: true });
    }
  }
}

// ---------- Event bus (one stream per connected browser tab) ----------

type Listener = (event: ServerEvent) => void;
const listeners = new Map<string, Set<Listener>>();

export function subscribe(userId: string, fn: Listener): () => void {
  let set = listeners.get(userId);
  if (!set) {
    set = new Set();
    listeners.set(userId, set);
  }
  set.add(fn);
  return () => set.delete(fn);
}

export function emit(userId: string, event: ServerEvent): void {
  for (const fn of listeners.get(userId) ?? []) {
    try {
      fn(event);
    } catch {
      // A broken listener must not interrupt the run that produced the event.
    }
  }
}

// ---------- Small helpers used across routes and the engine ----------

export function findChat(state: UserState, chatId: string): Chat | undefined {
  return state.chats.find((c) => c.id === chatId);
}

export function touchChat(
  userId: string,
  chat: Chat,
  patch: Partial<Chat> = {},
  opts?: { deferSave?: boolean },
): void {
  if (patch.projectId !== undefined && chat.projectId !== patch.projectId) {
    invalidatePendingSends(chat);
    for (const artifact of user(userId).artifacts) {
      if (artifact.chatId !== chat.id) continue;
      artifact.projectId = patch.projectId;
      emit(userId, { type: "artifact", artifact });
    }
  }
  Object.assign(chat, patch);
  emit(userId, { type: "chat.upsert", chat: { ...chat } });
  if (!opts?.deferSave) save();
}

process.on("beforeExit", () => {
  try {
    flushBeforeExit();
  } catch {
    // Best-effort flush on normal exit.
  }
});
