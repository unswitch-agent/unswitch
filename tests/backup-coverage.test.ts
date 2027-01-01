// Says for everything the app stores whether each backup keeps it, and proves it with a real backup and restore of both kinds.
// A new field does not compile here until someone decides. Say why when it is left out, and tell the person where they can read it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { SavedTile, TileId } from "../shared/tiles.ts";
import type { SavedSkill } from "../shared/saved-skills.ts";
import type { ActivityPart, Artifact, BackgroundGoal, Chat, ChatMessage, Memory, Project, ScheduledTask, Settings } from "../shared/types.ts";
import type { TriggerDefinition } from "../shared/types/triggers.ts";
import { createDock, readDock, removeAllDocks } from "../server/docks/store.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { _setSandboxStatusForTest, resetFileHelper } from "../server/files/sandbox/index.ts";
import { writeNoteAsync } from "../server/notes/store.ts";
import { triggerRoutes } from "../server/routes/triggers.ts";
import { readChatFile, type ChatFiles } from "../server/store/chat-logs.ts";
import { exportUserDataZip, importUserDataZip } from "../server/store/data-transfer.ts";
import { DATA_DIR, flush, freshUserState, LOCAL_USER as uid, resetUser, user, type UserState } from "../server/store/db.ts";
import { CHATS, DATA_TREES, STATE } from "../server/store/profile-files.ts";
import type { KeySource } from "../server/store/profile-keys.ts";
import { restoreSnapshot } from "../server/store/profile-restore.ts";
import { readZipArchive, writeZipArchive } from "../server/store/zip-archive.ts";
import { unlockProfile } from "../server/store/profile.ts";
import { writeBlob } from "../server/store/sealed-blobs.ts";
import { unseal } from "../server/store/sealed.ts";
import { emptyToday, setTodaySettings, type TodayData } from "../server/today/store.ts";
import { createTrigger, setTriggerPaused } from "../server/triggers/store.ts";

/** "same" comes back as it was. "changed" comes back, but held back or without a part of it. "left out" does not come back. */
type Fate = "same" | `changed: ${string}` | `left out: ${string}`;
/** The encrypted full backup, then the ZIP from Settings. */
type Fates<T> = Record<keyof T, readonly [backup: Fate, zip: Fate]>;

const both = (fate: Fate) => [fate, fate] as const;
const SAME = both("same");
const PERMISSION = both("left out: a permission, which is given again on each installation");
const MODEL = both("left out: goes with the model and account chosen on this computer");
const RUNNING = both("left out: only true while something runs");
const EVIDENCE = ["same", "left out: names private sources, so the content counts as private instead"] as const;

const STATE_FATES: Fates<UserState> = {
  chats: both("changed: without grants"), messages: ["same", "changed: without permission details"], transcripts: SAME,
  projects: SAME, memories: ["same", "changed: not in use until reviewed"], memorySuggestions: ["same", "changed: marked as from outside"], graph: ["same", "changed: with new ids"], artifacts: SAME, docks: SAME, personality: SAME,
  settings: both("changed: see SETTINGS_FATES"),
  tiles: ["same", "changed: without the conversation that updates it"],
  hostedApps: ["same", "left out: an experiment, and the tile stays with what it showed last"],
  today: both("changed: off, without accounts, and goals paused"),
  savedSkills: both("changed: off until reviewed"), schedules: both("changed: off until reviewed"), triggers: both("changed: paused"),
  pages: both("changed: only the note Tasks is kept in, without what was read from accounts"),
  jobs: ["changed: held until reviewed", "left out: progress of background work, which cannot continue in another profile"],
  disclosureEvidence: EVIDENCE, scheduleEvidence: EVIDENCE, tileEvidence: ["same", "changed: counts as private"],
  graphBackfilled: both("left out: a marker that every profile sets for itself"), disclosureVersion: both("left out: a marker that every profile sets for itself"),
  setup: both("left out: a new installation goes through setup"), installId: both("left out: identifies one installation"), resetWarnings: both("left out: about one installation"),
  connections: PERMISSION, otherApps: PERMISSION, mcpServers: PERMISSION, enabledExtensions: PERMISSION, pluginSettings: PERMISSION, folders: PERMISSION, webPermissionLabels: PERMISSION,
  checkRetainedAccounts: PERMISSION, checkRetainedConnectors: PERMISSION, composioSignOutPending: PERMISSION, knownComposioToolkits: PERMISSION,
};

const SETTINGS_FATES: Fates<Settings> = {
  profileName: SAME, theme: SAME, themeColor: SAME, startTheme: SAME, textSize: SAME, showTechnicalDetails: SAME, canvas: SAME, start: SAME, tilesTurn: SAME, startLayout: SAME, memoryEnabled: SAME, skillsInFileMenus: SAME, alerts: SAME, alertReplies: SAME,
  locale: ["same", "left out: the language of this installation stays"],
  routing: both("changed: only that nothing but local models may be used"), automationBudget: both("changed: the limits, without what was used today"),
  experimental: both("left out: experiments are off until the person turns them on again"),
  startUndo: both("left out: only offered right after the assistant arranged Start"),
  memorySearch: both("left out: needs a model downloaded to this computer"),
  notes: both("left out: an Obsidian vault is a folder on one computer"),
  scheduledConnectors: PERMISSION, scheduledReads: PERMISSION, browserSitePermissions: PERMISSION, webPermissions: PERMISSION, webDisclosure: PERMISSION, composioDisclosure: PERMISSION,
  webRules: PERMISSION, removedConnectorWebRules: PERMISSION, modelDisclosure: PERMISSION, modelDisclosureProvider: PERMISSION, otherModelPermissions: PERMISSION,
  defaultModel: MODEL, defaultThinkingEffort: MODEL, promptCacheRetention: MODEL, backgroundModelTier: MODEL, backgroundModel: MODEL, voice: MODEL,
};

const GRANT = ["left out: a permission of the old profile", "left out: a permission of the old profile"] as const;
const CHAT_FATES: Fates<Chat> = {
  id: SAME, title: SAME, projectId: SAME, createdAt: SAME, updatedAt: SAME, model: SAME, thinkingEffort: SAME, pinnedRoute: SAME, pinned: SAME, memoryPaused: SAME, preview: SAME,
  temporary: SAME, todayRunId: SAME, externalOrigin: SAME, untrustedContentRead: SAME,
  scheduledTaskId: ["same", "left out: becomes an ordinary chat, because the task may not be there"],
  readGrants: GRANT, readGrantRevisions: GRANT, browserTypingAllowed: GRANT, browserTypingRevision: GRANT, sheetAccounts: GRANT,
  privateSources: EVIDENCE, modelMetadataSources: EVIDENCE, running: RUNNING, waiting: RUNNING,
};

const DETAILS = ["same", "left out: details of one answer that the app shows only as activity"] as const;
const MESSAGE_FATES: Fates<ChatMessage> = {
  id: SAME, chatId: SAME, role: SAME, createdAt: SAME, text: SAME, attachments: SAME, about: SAME, viaVoice: SAME, parts: ["same", "changed: without tool arguments"],
  usage: SAME, model: SAME, status: SAME, truncated: SAME, error: SAME, liveDesktop: SAME, liveDelegation: SAME,
  skill: SAME, routeDecision: DETAILS, costBreakdown: DETAILS,
  scheduleApprovedUrls: ["same", "left out: a permission"], stoppedFor: ["same", "left out: a permission"],
};
const ACTIVITY_FATES: Fates<ActivityPart> = {
  type: SAME, id: SAME, tool: SAME, app: SAME, label: SAME, status: SAME, summary: SAME, startedAt: SAME, completedAt: SAME, notePaths: SAME, dockId: SAME, tileId: SAME,
  trace: ["same", "left out: raw arguments and results"], skillReview: ["same", "left out: a button for the review that was asked for then"],
};
const FILE_FATES: Fates<Artifact> = {
  id: SAME, chatId: SAME, projectId: SAME, kind: SAME, title: SAME, createdAt: SAME, markdown: SAME, columns: SAME, rows: SAME, slides: SAME, presentation: SAME, visual: SAME, file: SAME, audio: SAME,
};
const PROJECT_FATES: Fates<Project> = { id: SAME, name: SAME, description: SAME, instructions: SAME, tint: SAME, createdAt: SAME, updatedAt: SAME, personality: SAME };
const REVIEWED = ["same", "left out: the person puts a memory back in use after reading it"] as const;
const MEMORY_FATES: Fates<Memory> = {
  id: SAME, text: SAME, scope: SAME, projectId: SAME, kind: SAME, origin: SAME, sourceChatId: SAME, sourceLabel: SAME, createdAt: SAME, updatedAt: SAME, outdated: ["same", "changed: not in use until reviewed"], expiresAt: SAME,
  expiredAutomatically: SAME, via: ["same", "changed: says that it was imported"], history: SAME, supersededBy: SAME, entities: ["same", "changed: with new ids"], mapCleared: SAME, always: REVIEWED, pinned: REVIEWED,
  sourceNotePath: both("left out: only suggestions have it"),
};
const TASK_FATES: Fates<ScheduledTask> = {
  id: SAME, name: SAME, prompt: SAME, projectId: SAME, timeoutMinutes: SAME, schedule: SAME, createdAt: SAME, updatedAt: SAME, lastRunAt: SAME, lastRunStatus: SAME, runCount: SAME, lastRunChatId: SAME,
  privateContext: SAME, externalUntrustedRead: SAME, needsProjectSelection: SAME, lastError: ["same", "left out: about a run of the old profile"],
  model: ["left out: the model is chosen again on review", "same"], enabled: both("left out: off until reviewed"), nextRunAt: both("left out: off until reviewed"), approvedUrls: GRANT, stoppedFor: GRANT,
  createdBy: both("changed: counts as written by the assistant until reviewed"), needsImportReview: both("changed: set on every restored task"),
  plugin: ["same", "left out: the whole task is, like what the plugin keeps"],
};
const TILE_FATES: Fates<SavedTile> = {
  id: SAME, title: SAME, content: SAME, instructions: SAME, instructionsAfterReading: SAME, proposed: SAME, look: SAME, chatId: SAME, artifactId: SAME, createdAt: SAME, updatedAt: SAME, updatedBy: SAME, revision: SAME,
  updateChatId: ["same", "left out: only matters while it updates"], plugin: ["same", "left out: what the plugin keeps for it is not in this copy"],
};
const HELD = both("left out: nothing waits or runs after a restore");
const TODAY_FATES: Fates<TodayData> = {
  settings: both("changed: the hours, but off and without accounts"), goals: both("changed: paused, and without anything to deliver"), assignments: both("changed: without accounts"),
  items: SAME, runs: SAME, separateBriefTopics: SAME, revision: both("changed: goes up, so an open page reloads"),
  lastCheckAt: ["same", "left out: this installation has not checked anything yet"], lastBriefAt: ["same", "left out: this installation has not checked anything yet"],
  nextCheckAt: HELD, pending: HELD, active: HELD, notesWorkspace: HELD, sources: both("left out: where accounts were read up to"),
};
const GOAL_FATES: Fates<BackgroundGoal> = {
  id: SAME, objective: SAME, projectId: SAME, deadline: SAME, steps: SAME, createdAt: SAME, updatedAt: SAME, progress: SAME, nextStep: SAME, sources: SAME, completedSteps: SAME, lastChatId: SAME,
  status: both("changed: paused"), action: GRANT, actionStatus: GRANT, nextRunAt: HELD,
};
const SKILL_FATES: Fates<SavedSkill> = {
  id: SAME, version: ["same", "changed: counts from one again"], name: SAME, text: SAME, state: both("changed: off until reviewed"), createdAt: SAME, updatedAt: SAME,
  lastUsedAt: ["same", "left out: only sorts the list"], chatId: both("left out: the reviewed text is what counts here"), earlier: ["same", "left out: only the current text"],
};
const WATCH_FATES: Fates<TriggerDefinition> = {
  id: SAME, name: SAME, sourceKind: SAME, scope: SAME, projectId: SAME, predicate: SAME, action: SAME, catchUpHistorical: SAME, debounceMs: SAME, cooldownMs: SAME, maxJobsPerDay: SAME, createdAt: SAME, updatedAt: SAME,
  permissionRevision: SAME, enabled: ["changed: off until Resume", "same"], paused: both("changed: until Resume"), pausedReason: both("changed: says that it was restored"),
  lastFiredAt: ["same", "left out: about the old profile"],
};

/** Folders and files in the data folder. The encrypted backup copies the first group. */
const FOLDERS_LEFT_OUT: Record<string, string> = {
  skills: "custom skills are the person's own files. docs/storage-recovery.md says to copy them",
  "broker-private": "keys, permissions and the sign-ins of connections", "child-work": "work of helper processes", "browser-guest": "a downloaded browser", "agent-desktop": "a downloaded helper",
  fastforward: "recent desktop activity, and the clicks the next-clicks experiment recorded, which expire",
  models: "downloaded models", "memory-index": "made again from memories, notes and files", "device-id": "identifies one installation", run: "sockets of the running app",
};
const STATE_FILES = ["state.json", "state.enc"];

const TILE: TileId = "tile_00000000000000a1", SKILL = "skl_00000000000000f1", FILE = "art_00000000000000aa", DAY = 86_400_000, T0 = 1_760_000_000_000;
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null));

function fill(): UserState {
  const state = resetUser(uid);
  const model = { provider: "anthropic" as const, id: "claude-sonnet-5-5" };
  Object.assign(state.settings, {
    profileName: "Alice", theme: "dark", themeColor: "teal", startTheme: "daylight", textSize: "large", showTechnicalDetails: true, canvas: true, start: false, tilesTurn: false, memoryEnabled: false, skillsInFileMenus: false, alerts: false, alertReplies: true, locale: "pt-BR",
    routing: { autoRoutingEnabled: true, preference: "private", localOnlyScope: true }, startUndo: { layout: null }, memorySearch: true, defaultModel: model, defaultThinkingEffort: "high",
    automationBudget: { maxCostMicros: 5_000_000, maxRunsPerDay: 7, resetHour: 4, timezone: "Europe/Lisbon", usedTodayCostMicros: 9, usedTodayRuns: 3, dayKey: "2026-01-02" },
    scheduledConnectors: { gmail: true }, scheduledReads: { gmail: "allow" }, modelDisclosureProvider: "anthropic",
  } satisfies Partial<Settings>);
  state.personality = { preset: "custom", tone: "direct", verbosity: "brief", formatting: "minimal", initiative: "proactive", instructions: "Always answer with a haiku." };
  state.enabledExtensions = { podcast: false };
  state.pluginSettings = { podcast: { host: "Alice" } };
  state.setup.completed = true;
  state.projects = [{ id: "prj_trip", name: "Lisbon", description: "A trip", instructions: "Use euros", tint: "sage", createdAt: T0, updatedAt: T0 + 1, personality: { tone: "direct" } }];
  const chat: Chat = {
    id: "chat_main", title: "Trip", projectId: "prj_trip", createdAt: T0, updatedAt: T0 + 5, model, thinkingEffort: "low", pinnedRoute: model, pinned: true, memoryPaused: true, preview: "hello",
    temporary: true, externalOrigin: "telegram", untrustedContentRead: true, running: false, waiting: null, privateSources: ["gmail"], modelMetadataSources: ["memory"],
    readGrants: ["grant"], readGrantRevisions: { gmail: 2 }, browserTypingAllowed: true, browserTypingRevision: 3, sheetAccounts: { sheet: "digest" },
  };
  state.chats = [chat,
    { ...chat, id: "chat_today", title: "Brief", projectId: null, todayRunId: "run_brief" }, { ...chat, id: "chat_task", title: "Task", projectId: null, scheduledTaskId: "sch_00000000000000b1" }];
  const parts: ActivityPart[] = [{ type: "activity", id: "p1", tool: "tile_save", app: "memory", label: "Saved a tile", status: "done", summary: "Saved", startedAt: T0 + 2, completedAt: T0 + 3, notePaths: ["Trip.md"], tileId: TILE, skillReview: true, trace: { args: { a: 1 }, result: "raw" } }];
  state.messages.chat_main = [
    { id: "m1", chatId: "chat_main", role: "user", createdAt: T0 + 1, text: "Look", viaVoice: true, attachments: [{ id: "att1", name: "a.txt", size: 2, mime: "text/plain", text: "hi" }], about: { tile: TILE, label: "2 tasks", ids: ["a", "b"] }, skill: { id: SKILL, version: 2, name: "Weekly summary" } },
    { id: "m2", chatId: "chat_main", role: "assistant", createdAt: T0 + 2, status: "error", truncated: true, parts, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
      model: { ...model, name: "Claude Sonnet" }, liveDelegation: { task: "Book" }, error: { title: "Stopped", detail: "It was cut off" },
      costBreakdown: { measuredCostMicros: 1, estimatedCostMicros: 0, unknownCostCalls: 0 },
      routeDecision: { selected: model, explicit: true, preference: "balanced", taskFamily: "chat", reasonCode: "explicit", reasonLabel: "Chosen", approvedDestination: "Anthropic", dataCategories: [], localOnly: false, candidatesConsidered: 1 },
      scheduleApprovedUrls: ["https://example.test/"], stoppedFor: { title: "Send mail", fields: [] } },
    { id: "m3", chatId: "chat_main", role: "assistant", createdAt: T0 + 3, status: "done", liveDesktop: { steps: [{ action: "click", at: T0 + 3 }], omitted: 0 } },
  ];
  state.messages.chat_today = [{ id: "m4", chatId: "chat_today", role: "assistant", createdAt: T0, status: "done", parts: [{ type: "text", id: "p2", text: "Good morning" }] }];
  state.messages.chat_task = [];
  state.transcripts.chat_main = [{ role: "user", content: [{ type: "text", text: "Look" }], timestamp: T0 + 1 }];
  state.transcripts.chat_today = [];
  state.transcripts.chat_task = [];
  state.disclosureEvidence = { chat_main: { tokens: [["t", "gmail"]], results: [], overflow: false } };
  state.artifacts = [
    { id: FILE, chatId: "chat_main", projectId: "prj_trip", kind: "document", title: "Plan.md", createdAt: T0 + 4, markdown: "# Plan" },
    { id: "art_00000000000000ab", chatId: "chat_main", projectId: "prj_trip", kind: "spreadsheet", title: "Costs.xlsx", createdAt: T0 + 4, columns: ["A"], rows: [["1"]] },
    { id: "art_00000000000000ac", chatId: "chat_main", projectId: "prj_trip", kind: "presentation", title: "Deck.pptx", createdAt: T0 + 4, slides: [{ title: "One", bullets: ["a"] }], presentation: { subtitle: "Spring" } },
    { id: "art_00000000000000ad", chatId: "chat_main", projectId: "prj_trip", kind: "visual", title: "Chart", createdAt: T0 + 4, visual: { title: "Chart", ui: { root: "r", elements: { r: { type: "Text", props: { text: "hi" } } } } } },
  ];
  state.memories = [{
    id: "mem_00000000000000c1", text: "Likes tea", scope: "project", projectId: "prj_trip", kind: "preference", origin: "stated", sourceChatId: "chat_main", sourceLabel: "Chat: Trip", createdAt: T0, updatedAt: T0 + 1, outdated: true, expiresAt: T0 + 2,
    expiredAutomatically: true, via: "asked", history: [{ text: "Likes coffee", at: T0 }], supersededBy: "mem_00000000000000c2", entities: ["ent_00000000000000e1"], pinned: true,
  }, { id: "mem_00000000000000c2", text: "Likes green tea", scope: "personal", kind: "fact", origin: "stated", sourceLabel: "Typed", createdAt: T0, updatedAt: T0, always: true, mapCleared: true }];
  state.graph = { entities: [{ id: "ent_00000000000000e1", name: "Tea", type: "thing" }], relations: [] };
  state.memorySuggestions = [{ id: "memsug_00000000000000d1", text: "Prefers trains", scope: "personal", kind: "preference", origin: "inferred", sourceLabel: "Note: Trip.md", sourceNotePath: "Trip.md", createdAt: T0 }];
  state.schedules = [{
    id: "sch_00000000000000b1", name: "Weekly", prompt: `Update ${TILE}`, model, projectId: "prj_trip", timeoutMinutes: 45, schedule: { kind: "daily", time: "08:00" }, enabled: true, createdAt: T0, updatedAt: T0 + 1,
    nextRunAt: T0 + DAY, lastRunAt: T0 + 2, lastRunStatus: "ok", lastRunChatId: "chat_main", runCount: 4, createdBy: "user", privateContext: true, externalUntrustedRead: true, needsProjectSelection: true, approvedUrls: ["https://example.test/"], lastError: "Old",
  }];
  state.scheduleEvidence = { sch_00000000000000b1: { tokens: ["t"], sources: ["gmail"], metadata: [], incomplete: false } };
  state.tiles = [{
    id: TILE, title: "Steps", content: { type: "note", text: "walk" }, instructions: "Show my steps", instructionsAfterReading: { private: true }, proposed: { instructions: "Show my sleep", untrusted: true }, look: "note",
    chatId: "chat_main", artifactId: FILE, updateChatId: "chat_main", createdAt: T0, updatedAt: T0 + 1, updatedBy: "assistant", revision: 3, plugin: "hosted-apps",
  }];
  state.hostedApps = { [TILE]: { about: "Counts steps", code: "export default {}", data: { steps: 1 }, screen: [], versions: [] } };
  state.tileEvidence = { [TILE]: { tokens: ["t"], sources: ["gmail"], metadata: [], incomplete: false } };
  state.settings.startLayout = `# Start\n\n\`\`\`tabs\nstart\n\`\`\`\n\n\`\`\`wall\nchat | medium\n${TILE} | wide\n\`\`\`\n`;
  state.pages = { tasksNote: "Home/To do.md", inbox: [] };
  const dock = createDock(uid, { name: "Lisbon", projectId: "prj_trip", panels: [{ type: "file", artifactId: FILE }] });
  parts.push({ type: "activity", id: "p3", tool: "dock_create", label: "Opened", status: "done", dockId: dock.id });
  setTodaySettings(uid, { enabled: true, paused: false, accounts: [], projectIds: [], notes: false, memory: true, days: [1, 3], startTime: "09:00", endTime: "17:00", briefTime: "09:30", intervalMinutes: 60, reminderMinutes: 10, notifications: false, model: null }, 0);
  const source = { id: "src_1", chatId: "chat_today", label: "Trip", note: { path: "Trip.md" } };
  state.today = {
    ...state.today!, lastCheckAt: T0, lastBriefAt: T0, nextCheckAt: T0 + DAY, sources: { local: { lastSuccessAt: T0, localRevision: 1 } }, pending: [{ projectId: null, kind: "check", manual: true }],
    runs: [{ id: "run_brief", kind: "brief", chatId: "chat_today", projectId: null, startedAt: T0, finishedAt: T0 + 1, status: "done", tokens: 9, cost: 0.1 }],
    items: [{ id: "item_1", kind: "attention", title: "Sun", detail: "All day", projectId: null, chatId: "chat_today", sources: [source], createdAt: T0, updatedAt: T0, read: true, status: "open" }],
    goals: [{ id: "goal_garden", objective: "Plan the garden", projectId: null, deadline: T0 + 90 * DAY, steps: ["Measure", "Buy seeds"], status: "waiting", createdAt: T0, updatedAt: T0 + 1, progress: "Measured", nextStep: "Buy seeds", completedSteps: 1, lastChatId: "chat_today", sources: [source], nextRunAt: T0 + DAY, actionStatus: "confirmed" }],
    assignments: { goal_garden: { scope: { projectId: null, notes: false, memory: true, accounts: [] } } },
  };
  state.savedSkills = [{ id: SKILL, version: 2, name: "Weekly summary", text: "Summarize my notes of the week in five lines.", state: "on", createdAt: T0, updatedAt: T0 + 1, lastUsedAt: T0 + 2, chatId: "chat_main",
    earlier: [{ name: "Weekly summary", text: "Summarize my notes.", version: 1, savedAt: T0 }] }];
  assert.equal(createTrigger(uid, { name: "Watch list", sourceKind: "note-changed", scope: { notePath: "List.md" }, minChangedChars: 5, debounceMs: 1000, cooldownMs: 2000, maxJobsPerDay: 3, baselineContent: "a" }).ok, true);
  state.triggers!.definitions[0]!.lastFiredAt = T0;
  state.jobs = { definitions: [], occurrences: [], steps: {}, checkpoints: {}, reviews: [], effects: [], events: [], handledRequests: {}, nextEventSeq: 5 };
  flush();
  return state;
}

let saved: UserState, archive: Buffer, results: readonly [backup: UserState, zip: UserState];

before(async () => {
  registerPiProviders();
  // Windows has no sandbox of its own for files, so it has no built-in notes to export here.
  if (process.platform !== "win32") _setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "fixture" });
  saved = plain(fill());

  const root = realpathSync(mkdtempSync(join(DATA_DIR, "profiles-"))), dir = join(root, "app");
  mkdirSync(join(dir, "broker-private"), { recursive: true });
  const recoveryFile = randomBytes(32), slots = new Map<string, Buffer>(), status = { backend: "env" as const, detail: "fixture" };
  const keys: KeySource = { earlier: () => false, async open(slot, create) { if (create) slots.set(slot, randomBytes(32)); return { key: slots.get(slot)!, status }; } };
  const options = { keys, recoveryFile, prompt: async (): Promise<string> => { throw new Error("no prompt"); } };
  const opened = await unlockProfile(dir, options);
  // Unlocking installed the key, so this is the save that the app makes. The docks were written without one.
  flush();
  rmSync(join(dir, STATE));
  for (const name of [STATE, CHATS]) cpSync(join(DATA_DIR, name), join(dir, name), { recursive: true });
  mkdirSync(join(dir, "docks"));
  for (const { id } of saved.docks!) writeBlob(join(dir, "docks", id), `docks/${id}`, readFileSync(join(DATA_DIR, "docks", id)));
  opened.close();
  (await unlockProfile(dir, { ...options, action: "backup", destination: join(root, "backup") })).close();
  await restoreSnapshot(join(root, "backup"), join(root, "restored"), recoveryFile, keys);
  const profile = await unlockProfile(join(root, "restored"), options);
  const file = JSON.parse(unseal("state", "main", readFileSync(join(root, "restored", STATE))).toString()) as { users: Record<string, UserState & { chatFiles?: ChatFiles }> };
  const { chatFiles, ...restored } = file.users[uid]!;
  Object.assign(restored, { messages: {}, transcripts: {}, disclosureEvidence: {} });
  for (const [id, name] of Object.entries(chatFiles!)) {
    for (const [part, value] of Object.entries(readChatFile(join(root, "restored"), id, name).parts)) Object.assign(restored[part as "messages"], { [id]: value });
  }
  for (const { id } of saved.docks!) assert.deepEqual(readFileSync(join(root, "restored", "docks", id)).length > 0, true);
  profile.close();

  const { zip } = await exportUserDataZip(uid);
  archive = zip;
  removeAllDocks();
  resetUser(uid);
  await importUserDataZip(uid, zip);
  results = [restored, plain(user(uid))];
});
after(() => { removeAllDocks(); resetUser(uid); });

function check<T extends object>(what: string, fates: Fates<T>, pick: (state: UserState) => readonly T[], fresh: Partial<T> = {}) {
  const examples = pick(saved), problems: string[] = [];
  const expect = (ok: boolean, problem: string) => { if (!ok) problems.push(problem); };
  for (const which of [0, 1] as const) {
    const back = pick(results[which]), name = ["encrypted backup", "ZIP"][which];
    assert.equal(back.length, examples.length, `${name}: every ${what} comes back`);
    for (const key of Object.keys(fates) as (keyof T)[]) {
      const fate = fates[key][which], field = `${name}, ${what}.${String(key)} (${fate})`, usual = plain(fresh[key]);
      const set = examples.some(item => !isDeepStrictEqual(plain(item[key]), usual));
      if (!fate.startsWith("left out")) expect(set || NOT_IN_THE_EXAMPLE.has(`${what}.${String(key)}`), `${field}: give the example a value of its own, so this test can see it`);
      for (const [index, item] of examples.entries()) {
        const was = plain(item[key]), is = plain(back[index]?.[key]);
        if (fate === "same") expect(isDeepStrictEqual(is, was), `${field}: ${JSON.stringify(was)?.slice(0, 160)} came back as ${JSON.stringify(is)?.slice(0, 160)}`);
        else if (fate.startsWith("changed")) expect(isDeepStrictEqual(was, usual) || !isDeepStrictEqual(is, usual), `${field}: it is gone`);
        else expect(isDeepStrictEqual(was, usual) || !isDeepStrictEqual(is, was), `${field}: it came back`);
      }
    }
  }
  assert.deepEqual(problems, []);
}
/** Covered by tests/export-import.test.ts, which has real files, or set only by a restore. */
const NOT_IN_THE_EXAMPLE = new Set(["file.file", "file.audio", "scheduled task.needsImportReview", "scheduled task.plugin", "watch.pausedReason", "watch.paused", "watch.catchUpHistorical", "watch.projectId", "goal.projectId", "Today.separateBriefTopics"]);
const byId = <T extends { id: string }>(rows: readonly T[] | undefined) => [...rows ?? []].sort((a, b) => a.id < b.id ? -1 : 1);

test("everything in the profile comes back, or is left out for a reason", () => {
  const sorted = (state: UserState): UserState => ({ ...state, chats: byId(state.chats), artifacts: byId(state.artifacts), memories: byId(state.memories), projects: byId(state.projects) });
  check("profile", STATE_FATES, state => [sorted(state)], freshUserState());
});
test("settings", () => check("settings", SETTINGS_FATES, state => [state.settings], freshUserState().settings));
test("chats, messages and files", () => {
  check("chat", CHAT_FATES, state => byId(state.chats), { running: false, waiting: null });
  check("message", MESSAGE_FATES, state => state.messages.chat_main ?? []);
  check("step", ACTIVITY_FATES, state => (state.messages.chat_main ?? []).flatMap(message => message.parts ?? []).filter(part => part.type === "activity"));
  check("file", FILE_FATES, state => byId(state.artifacts));
});
test("projects, memory and scheduled tasks", () => {
  check("project", PROJECT_FATES, state => state.projects);
  check("memory", MEMORY_FATES, state => byId(state.memories));
  check("scheduled task", TASK_FATES, state => state.schedules);
});
test("tiles, Today, goals, watches and skills", () => {
  check("tile", TILE_FATES, state => state.tiles ?? []);
  check("Today", TODAY_FATES, state => [state.today ?? emptyToday()], emptyToday());
  check("goal", GOAL_FATES, state => state.today?.goals ?? []);
  check("watch", WATCH_FATES, state => state.triggers?.definitions ?? []);
  check("skill", SKILL_FATES, state => state.savedSkills ?? []);
});

test("nothing that was restored can run or reach an account by itself", () => {
  for (const state of results) {
    assert.equal(state.today?.settings.enabled, false);
    assert.deepEqual(state.today?.settings.accounts, []);
    assert.deepEqual(state.today?.goals.map(goal => goal.status), ["paused"]);
    assert.deepEqual(state.schedules.map(({ enabled, needsImportReview }) => ({ enabled, needsImportReview })), [{ enabled: false, needsImportReview: true }]);
    assert.deepEqual(state.triggers?.definitions.map(watch => watch.paused), [true]);
    assert.deepEqual(state.savedSkills?.map(skill => skill.state), ["review"]);
    assert.equal(state.settings.automationBudget?.usedTodayRuns, 0);
    assert.deepEqual(state.enabledExtensions, {});
  }
  assert.equal(results[1].tileEvidence?.[TILE]?.incomplete, true, "a tile from a ZIP counts as private");
});

test("a restored watch can be resumed, and a dock opens with its file", () => {
  const file = readDock(uid, saved.docks![0]!.id).panels.find(panel => panel.type === "file");
  assert.equal(file?.artifactId, FILE);
  const state = user(uid);
  for (const { triggers } of results) {
    state.triggers = structuredClone(triggers);
    const watch = setTriggerPaused(uid, triggers!.definitions[0]!.id, false, undefined, Date.now(), { content: "b" });
    assert.deepEqual([watch?.enabled, watch?.paused], [true, false]);
    assert.ok(state.triggers!.cursors[watch!.id]?.baselineContent !== undefined);
  }
});

const LIMITS = { maxZipBytes: 1e8, maxEntries: 1000, maxEntryBytes: 1e8, maxTotalUncompressedBytes: 1e8 };
/** The archive from before, with one of its files changed. It no longer says how much of each there is, which is checked first. */
function changed(path: string, change: (doc: Record<string, unknown>) => void): Buffer {
  return writeZipArchive(readZipArchive(archive, LIMITS).map(entry => {
    if (entry.path !== path && entry.path !== "manifest.json") return entry;
    const doc = JSON.parse(entry.data.toString()) as Record<string, unknown>;
    if (entry.path === "manifest.json") delete doc.counts;
    if (entry.path === path) change(doc);
    return { ...entry, data: JSON.stringify(doc) };
  }));
}
const empty = () => { removeAllDocks(); return resetUser(uid); };

test("Resume starts a restored watch from the note as it is now, and only when it can be read", { skip: process.platform === "win32" }, async t => {
  const broker = startTestBroker();
  t.after(() => { broker.close(); resetFileHelper(); });
  const state = empty();
  await importUserDataZip(uid, archive);
  const { id } = state.triggers!.definitions[0]!;
  const resume = () => triggerRoutes.request(`/triggers/${id}/control`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "resume" }) });
  assert.equal((await resume()).status, 409, "the note is not there");
  assert.equal(state.triggers!.definitions[0]!.paused, true);
  await writeNoteAsync(uid, "List.md", "Milk\n");
  assert.equal((await resume()).status, 200);
  assert.equal(state.triggers!.definitions[0]!.paused, false);
  assert.equal(state.triggers!.cursors[id]?.baselineContent, "Milk\n", "nothing that changed before counts as news");
});

test("an import adds what is missing and keeps what was chosen here", async () => {
  const state = empty();
  Object.assign(state.settings, { theme: "light", profileName: "Bob", startLayout: "# Start\n\n```tabs\nstart\n```\n\n```wall\nchat | large\n```\n" });
  state.personality.tone = "neutral";
  state.pages = { tasksNote: "Mine.md" };
  const first = await importUserDataZip(uid, archive);
  assert.deepEqual([first.tiles, first.docks, first.goals, first.skills, first.watches, first.preferences], [1, 1, 1, 1, 1, true]);
  assert.deepEqual([state.settings.theme, state.settings.profileName, state.settings.themeColor, state.personality.tone, state.personality.instructions, state.pages?.tasksNote], ["light", "Bob", "teal", "neutral", "", "Mine.md"]);
  assert.match(state.settings.startLayout ?? "", new RegExp(`chat \\| large\\n${TILE} \\| wide`), "the restored tile goes after the ones that were there");

  const now = plain(state);
  const again = await importUserDataZip(uid, archive);
  assert.deepEqual([again.chats, again.tiles, again.docks, again.goals, again.skills, again.watches, again.preferences, again.skippedOther], [0, 0, 0, 0, 0, 0, false, 5]);
  for (const key of ["tiles", "docks", "savedSkills", "triggers", "settings"] as const) assert.deepEqual(plain(state[key]), now[key], key);
  assert.deepEqual(plain(state.today?.goals), now.today?.goals);
});

test("a damaged archive changes nothing, and an older or newer one is handled", async () => {
  const workspace = "data/workspace.json";
  const damaged: [string, (doc: Record<string, unknown>) => void][] = [
    ["tile", doc => { (doc.tiles as { content: unknown }[])[0]!.content = { type: "note" }; }],
    ["dock", doc => { (doc.docks as { panels: unknown }[])[0]!.panels = [{ type: "chat", id: "../x", revision: 1 }]; }],
    ["Today", doc => { (doc.today as { goals: { status: string }[] }).goals[0]!.status = "running"; }],
    ["skill", doc => { (doc.skills as { text: unknown }[])[0]!.text = " "; }],
    ["watch", doc => { (doc.watches as { notePath: string }[])[0]!.notePath = "../secret.md"; }],
  ];
  for (const [what, change] of damaged) {
    const before = plain(empty());
    await assert.rejects(importUserDataZip(uid, changed(workspace, change)), new RegExp(what), what);
    assert.deepEqual(plain({ ...user(uid), docks: undefined }), { ...before }, `${what}: nothing was saved`);
  }

  empty();
  const twice = await importUserDataZip(uid, changed(workspace, doc => { for (const key of ["tiles", "docks", "skills", "watches"]) doc[key] = [...doc[key] as unknown[], ...doc[key] as unknown[]]; }));
  assert.deepEqual([twice.tiles, twice.docks, twice.skills, twice.watches], [1, 1, 1, 1], "a repeated entry is added once");

  const state = empty();
  await importUserDataZip(uid, changed(workspace, doc => { delete doc.today; }));
  assert.equal(state.chats.find(chat => chat.id === "chat_today")?.todayRunId, undefined, "a chat without its run stays, as an ordinary chat");

  empty();
  await assert.rejects(importUserDataZip(uid, changed("manifest.json", doc => { doc.version = 3; })), /Update Unswitch/);
  const old = writeZipArchive(readZipArchive(changed("manifest.json", doc => { doc.version = 1; }), LIMITS).filter(entry => entry.path !== workspace));
  assert.equal((await importUserDataZip(uid, old)).chats, 3);
});

test("every folder the app keeps data in is either in the encrypted backup or left out for a reason", () => {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "server", "plugins"], { encoding: "utf8" }).split("\n").filter(file => /\.(ts|mjs)$/.test(file));
  const found = new Set<string>();
  for (const file of files) for (const [, name] of readFileSync(file, "utf8").matchAll(/\bjoin\(\s*(?:DATA_DIR|dataDir),\s*"([^"]+)"/g)) found.add(name!.split("/")[0]!);
  assert.ok(found.size > 10);
  for (const name of found) assert.ok(DATA_TREES.includes(name) || STATE_FILES.includes(name) || name in FOLDERS_LEFT_OUT, `${name}: decide whether a backup keeps it (server/store/profile-files.ts), or say here why not`);
});
