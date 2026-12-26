// The part of a ZIP export that is not a chat, a file, a memory or a note: tiles and Start, docks, Today, learned workflows,
// watches, the personality and preferences. An import adds what is not here yet and never replaces what the person chose on
// this computer. Nothing it brings back can run by itself, and it brings no account, permission or key.
import { isDeepStrictEqual } from "node:util";
import { TILE_TYPES, type TileContent, validateTile } from "@unswitch/cards/tiles";
import { readStart, type StartLayout, writeStart } from "../../shared/start-layout.ts";
import { accountPageOf, isBuiltInTile, isTileId, MAX_TILE_INSTRUCTIONS, MAX_TILE_TITLE, MAX_TILES, type SavedTile } from "../../shared/tiles.ts";
import { validNotePath } from "../../shared/today-source.ts";
import type { Artifact, Chat } from "../../shared/types.ts";
import type { LearnedProcedureVersion } from "../../shared/types/learning.ts";
import { emptyTriggersState, type TriggerDefinition } from "../../shared/types/triggers.ts";
import { announceDocks, type DockImport, exportDocks, planDockImport } from "../docks/store.ts";
import { exportLearnedProcedure, parseImportedLearnedProcedure } from "../learning/maintenance.ts";
import { publishLearning } from "../learning/store.ts";
import { oneOf, record } from "../routes/validation.ts";
import { listTiles } from "../tiles/store.ts";
import { exportToday, planTodayImport } from "../today/transfer.ts";
import { publishToday } from "../today/store.ts";
import { localDayKey, newWatch } from "../triggers/store.ts";
import { DataTransferError, list } from "./data-transfer-limits.ts";
import { emit, user, type UserState } from "./db.ts";
import { readPersonality, readPreferences, unsetPreferences } from "./preferences.ts";
import { defaultPersonality } from "./seed.ts";

const WORKFLOW_ID = /^lp_[a-f0-9]{16}$/;
const WATCH_ID = /^trig_[a-f0-9]{16}$/;
const MAX_WORKFLOWS = 500, MAX_WATCHES = 500;
const unreadable = (what: string) => new DataTransferError(`The archive contains a ${what} that can't be read.`, 422);
const text = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";
const time = (value: unknown, fallback: number) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;

/** Calendar and Inbox show accounts, which stay behind. A built-in tile that was never used has nothing to keep. */
const ownTiles = (state: UserState) => (state.tiles ?? []).filter(tile => !accountPageOf(tile.id) && (!isBuiltInTile(tile.id) || (tile.content.type === "tasks" && tile.content.items.length > 0)));

function latestWorkflows(state: UserState): LearnedProcedureVersion[] {
  const latest = new Map<string, LearnedProcedureVersion>();
  for (const item of state.learning?.procedures ?? []) if (item.status !== "rejected" && item.version >= (latest.get(item.id)?.version ?? 0)) latest.set(item.id, item);
  return [...latest.values()];
}

export function exportWorkspace(userId: string) {
  const state = user(userId);
  return {
    preferences: readPreferences(state.settings),
    personality: readPersonality(state.personality),
    startLayout: state.settings.startLayout ?? null,
    tasksNote: state.pages?.tasksNote ?? null,
    tiles: ownTiles(state).map(({ updateChatId: _running, ...tile }) => tile),
    docks: exportDocks(userId),
    today: exportToday(state),
    workflows: latestWorkflows(state).map(item => ({
      id: item.id, scope: item.scope, projectId: item.projectId, archived: item.status === "archived",
      createdAt: item.createdAt, updatedAt: item.updatedAt, workflow: exportLearnedProcedure(item, item.updatedAt),
    })),
    // A watch on mail or a calendar only works with the account it was made with, and accounts are never exported.
    watches: (state.triggers?.definitions ?? []).filter(item => item.sourceKind === "note-changed" && validNotePath(item.scope.notePath)).map(item => ({
      id: item.id, name: item.name, projectId: item.projectId, notePath: item.scope.notePath, minChangedChars: item.predicate.minChangedChars,
      debounceMs: item.debounceMs, cooldownMs: item.cooldownMs, maxJobsPerDay: item.maxJobsPerDay, createdAt: item.createdAt, updatedAt: item.updatedAt,
    })),
  };
}

export type ExportedWorkspace = ReturnType<typeof exportWorkspace>;
export const countWorkspace = (workspace: ExportedWorkspace) => ({
  tiles: workspace.tiles.length, docks: workspace.docks.length, goals: workspace.today?.goals.length ?? 0,
  workflows: workspace.workflows.length, watches: workspace.watches.length,
});

function readLimits(raw: unknown): { private?: boolean; untrusted?: boolean } {
  const from = record(raw);
  return { ...(from.private === true ? { private: true } : {}), ...(from.untrusted === true ? { untrusted: true } : {}) };
}

function readTile(raw: unknown, now: number, chat: (id: unknown) => string | undefined, file: (id: unknown) => string | undefined): SavedTile {
  const from = record(raw), { id } = from;
  if (typeof id !== "string" || !isTileId(id) || accountPageOf(id)) throw unreadable("tile");
  let content: TileContent;
  try {
    content = validateTile(from.content);
  } catch {
    throw unreadable("tile");
  }
  const title = text(from.title, MAX_TILE_TITLE).replace(/\s+/g, " ").trim();
  if (isBuiltInTile(id) ? content.type !== "tasks" : !title) throw unreadable("tile");
  const instructions = text(from.instructions, MAX_TILE_INSTRUCTIONS).trim(), after = readLimits(from.instructionsAfterReading);
  const waiting = text(record(from.proposed).instructions, MAX_TILE_INSTRUCTIONS).trim();
  const look = oneOf(from.look, TILE_TYPES), chatId = chat(from.chatId), artifactId = file(from.artifactId);
  const createdAt = time(from.createdAt, now);
  return {
    id, title, content,
    ...(instructions ? { instructions } : {}), ...(instructions && Object.keys(after).length ? { instructionsAfterReading: after } : {}),
    ...(waiting ? { proposed: { instructions: waiting, ...readLimits(from.proposed) } } : {}),
    ...(look ? { look } : {}), ...(chatId ? { chatId } : {}), ...(artifactId ? { artifactId } : {}),
    createdAt, updatedAt: time(from.updatedAt, createdAt), updatedBy: from.updatedBy === "person" ? "person" : "assistant", revision: time(from.revision, 1),
  };
}

/** On a new installation Start comes back as it was. Otherwise the restored tiles go after the ones already there. */
function planStart(state: UserState, raw: unknown, tiles: readonly SavedTile[], added: readonly SavedTile[]): string | undefined {
  const saved = typeof raw === "string" ? readStart(raw) : null;
  if (!saved) return undefined;
  const known = (name: string) => !isTileId(name) || isBuiltInTile(name) || tiles.some(tile => tile.id === name);
  const { startLayout } = state.settings;
  if (!startLayout) return writeStart({ tabs: saved.tabs.filter(known), tiles: saved.tiles.filter(tile => known(tile.name)) });
  const current = readStart(startLayout);
  const more = saved.tiles.filter(({ name }) => added.some(tile => tile.id === name) && !current?.tiles.some(tile => tile.name === name));
  const next: StartLayout | null = current && { tabs: current.tabs, tiles: [...current.tiles, ...more] };
  return next && more.length ? writeStart(next) : undefined;
}

export interface WorkspaceRefs {
  /** What each project, chat and file in the archive is called here, for the ones that will exist after the import. */
  project: (id: unknown) => string | undefined;
  chat: (id: unknown) => Chat | undefined;
  file: (id: unknown) => Artifact | undefined;
}

export function planWorkspaceImport(userId: string, raw: unknown, refs: WorkspaceRefs, now = Date.now()) {
  const state = user(userId), from = record(raw);
  const chat = (id: unknown) => refs.chat(id)?.id, file = (id: unknown) => refs.file(id)?.id;
  const changes: Partial<Pick<UserState, "tiles" | "tileEvidence" | "docks" | "today" | "learning" | "triggers" | "pages" | "personality" | "settings">> = {};
  let skipped = 0;
  const seen = new Set<unknown>();
  const fresh = (id: unknown, here: readonly { id: string }[] | undefined) => {
    const known = seen.has(id) || here?.some(item => item.id === id);
    seen.add(id);
    if (known) skipped++;
    return !known;
  };

  const tiles = list(from.tiles, MAX_TILES + 1, "tiles").map(item => readTile(item, now, chat, file)).filter(tile => fresh(tile.id, state.tiles?.filter(item => !isBuiltInTile(item.id) || item.revision > 0)));
  const everyTile = [...(state.tiles ?? []).filter(item => !tiles.some(tile => tile.id === item.id)), ...tiles];
  if (everyTile.filter(tile => !isBuiltInTile(tile.id)).length > MAX_TILES) throw new DataTransferError(`Restoring these tiles would exceed the limit of ${MAX_TILES}.`, 413);
  if (tiles.length) {
    changes.tiles = everyTile;
    // Where their words came from is never exported, so they count as private until something new is saved on them.
    changes.tileEvidence = { ...state.tileEvidence, ...Object.fromEntries(tiles.map(tile => [tile.id, { tokens: [], sources: [], metadata: [], incomplete: true }])) };
  }

  const docks = planDockImport(userId, list(from.docks, 100, "docks"), refs);
  skipped += docks.skipped;
  if (docks.added.length) changes.docks = [...(state.docks ?? []), ...docks.added.map(({ entry }) => entry)];

  const { today, goals, skipped: skippedGoals } = planTodayImport(state, from.today, { chat, project: id => id === null ? null : refs.project(id) ?? id });
  skipped += skippedGoals;
  if (today) changes.today = today;

  const workflows = list(from.workflows, MAX_WORKFLOWS, "learned workflows").map(record).filter(item => fresh(item.id, state.learning?.procedures)).map((item): LearnedProcedureVersion => {
    const scope = item.scope === "project" ? "project" : "personal";
    const projectId = scope === "project" ? refs.project(item.projectId) ?? null : null;
    const parsed = parseImportedLearnedProcedure(item.workflow, scope, projectId);
    if (typeof item.id !== "string" || !WORKFLOW_ID.test(item.id) || !parsed.ok || (scope === "project" && !projectId)) throw unreadable("learned workflow");
    const createdAt = time(item.createdAt, now);
    return {
      ...parsed.draft, id: item.id, version: 1, revision: 1, createdAt, updatedAt: time(item.updatedAt, createdAt),
      status: item.archived === true ? "archived" : "disabled", locked: false, needsReview: true, grounding: { observedRunCount: 0 },
      successCount: 0, correctionCount: 0, consecutiveFailures: 0, recentReasonCodes: [],
    };
  });
  if (workflows.length) {
    const learning = state.learning ?? { procedures: [], candidates: [], dismissals: [], observations: [] };
    changes.learning = { ...learning, procedures: [...learning.procedures, ...workflows] };
  }

  const watches = list(from.watches, MAX_WATCHES, "watches").map(record).filter(item => fresh(item.id, state.triggers?.definitions)).map((item): TriggerDefinition => {
    const { id, name, notePath } = item;
    if (typeof id !== "string" || !WATCH_ID.test(id) || typeof name !== "string" || !name.trim() || !validNotePath(notePath)) throw unreadable("watch");
    const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
    const createdAt = time(item.createdAt, now);
    return {
      ...newWatch(id, { name, sourceKind: "note-changed", scope: { notePath }, projectId: refs.project(item.projectId) ?? null, minChangedChars: amount(item.minChangedChars),
        debounceMs: amount(item.debounceMs), cooldownMs: amount(item.cooldownMs), maxJobsPerDay: amount(item.maxJobsPerDay) }, createdAt),
      updatedAt: time(item.updatedAt, createdAt), paused: true, pausedReason: "restored-from-backup",
    };
  });
  if (watches.length) {
    const triggers = state.triggers ?? emptyTriggersState();
    changes.triggers = {
      ...triggers, definitions: [...triggers.definitions, ...watches],
      // Resume reads the note as it is then, so nothing that changed in between counts as news.
      cursors: { ...triggers.cursors, ...Object.fromEntries(watches.map(({ id, scope }) => [id, { triggerId: id, cursorToken: `cur_${now}`, baselinePath: scope.notePath,
        lastCheckedAt: now, seenEventIds: [], dailyCount: { dayKey: localDayKey(now), count: 0 }, consecutiveSelfLoops: 0 }])) },
    };
  }

  const preferences = unsetPreferences(state.settings, readPreferences(from.preferences));
  const startLayout = planStart(state, from.startLayout, everyTile, tiles);
  const settings = { ...preferences, ...(startLayout ? { startLayout } : {}) };
  if (Object.keys(settings).some(key => !isDeepStrictEqual(settings[key as keyof typeof settings], state.settings[key as keyof typeof settings]))) changes.settings = { ...state.settings, ...settings };
  if (from.personality !== undefined && isDeepStrictEqual(state.personality, defaultPersonality())) {
    const personality = readPersonality(from.personality);
    if (!isDeepStrictEqual(personality, state.personality)) changes.personality = personality;
  }
  if (validNotePath(from.tasksNote) && !state.pages?.tasksNote) changes.pages = { ...state.pages, tasksNote: from.tasksNote };

  return {
    changes, docks: docks.added satisfies readonly DockImport[],
    counts: { tiles: tiles.length, docks: docks.added.length, goals, workflows: workflows.length, watches: watches.length, preferences: !!(changes.settings || changes.personality || changes.pages), skippedOther: skipped },
    notify() {
      if (changes.settings) emit(userId, { type: "settings", settings: state.settings });
      for (const tile of listTiles(state)) if (tiles.some(item => item.id === tile.id)) emit(userId, { type: "tile", tile });
      announceDocks(userId, docks.added);
      if (changes.today) publishToday(userId);
      if (changes.learning) publishLearning(userId);
    },
  };
}
