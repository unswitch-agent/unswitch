// Saved tiles: content the person or the assistant keeps in view, and what the assistant needs to bring it up to date.
// What each type holds and shows at every size is defined once, in @unswitch/cards/tiles.

import type { TaskStatus, TileContent, TileRefresh, TileSize, TileType } from "@unswitch/cards/tiles";
import type { AccountPage } from "./pages.ts";
import type { ScheduledTask, ScheduleSpec } from "./types/schedules.ts";

export type TileId = `tile_${string}`;

/**
 * Three tiles that always exist, each with a page of its own. The app fills them from the person's accounts and to-do note.
 * What the assistant collects goes on a tile of its own, so every row on these pages is a real message, event or task.
 */
export const BUILT_IN_TILES = { tile_calendar: "calendar", tile_tasks: "tasks", tile_inbox: "inbox" } as const satisfies Record<TileId, TileType>;
export type BuiltInTileId = keyof typeof BUILT_IN_TILES;

export const isBuiltInTile = (id: string): id is BuiltInTileId => Object.hasOwn(BUILT_IN_TILES, id);
/** The two that show accounts. Nothing is ever saved on them. */
export const accountPageOf = (id: string): AccountPage | undefined => id === "tile_calendar" ? "calendar" : id === "tile_inbox" ? "inbox" : undefined;
export const isTileId = (id: string): id is TileId => isBuiltInTile(id) || /^tile_[0-9a-f]{16}$/.test(id);

export interface SavedTile {
  id: TileId;
  /** Empty for a built-in tile that still has the app's own name. */
  title: string;
  content: TileContent;
  /** What it should show and where that comes from. The assistant follows this to bring the tile up to date. */
  instructions?: string;
  /** Set when the instructions were written after reading something from outside, so an update starts with the same limits. */
  instructionsAfterReading?: { private?: boolean; untrusted?: boolean };
  /** What the assistant wrote after it read something. Nothing follows it until the person has read it and saved it. */
  proposed?: { instructions: string; private?: boolean; untrusted?: boolean };
  /** The plugin that fills this tile and draws its page while it is on. Otherwise it is a tile like any other. */
  plugin?: string;
  /** The type the person chose. The assistant keeps to it. Left out, the assistant picks what suits the content. */
  look?: TileType;
  /** Where the content came from. The file is also the full view, for as long as it exists. */
  chatId?: string;
  artifactId?: string;
  /** The conversation that is bringing it up to date, or did so last. */
  updateChatId?: string;
  createdAt: number;
  updatedAt: number;
  updatedBy: "person" | "assistant";
  revision: number;
}

export const MAX_TILES = 100;
export const MAX_TILE_TITLE = 80;
export const MAX_TILE_INSTRUCTIONS = 4_000;

/** Whether there is anything on it yet. */
export function isEmptyTile(content: TileContent): boolean {
  switch (content.type) {
    case "calendar": return !content.events.length;
    case "inbox": return !content.messages.length;
    case "list": case "tasks": case "stats": case "progress": return !content.items.length;
    default: return false;
  }
}

/** The type a tile has, or will have once it is filled for the first time. */
export const typeOfTile = ({ content, look }: Pick<SavedTile, "content" | "look">): TileType => look && isEmptyTile(content) ? look : content.type;

/** Tiles named in a scheduled task's instructions. A scheduled run may change these and no others. */
export const tilesNamedIn = (prompt: string): TileId[] => [...new Set(prompt.match(/\btile_(?:calendar|tasks|inbox|[0-9a-f]{16})\b/g) ?? [])].filter(isTileId);

/** The task that keeps a tile up to date. One that is on comes first. */
export const scheduleForTile = (id: TileId, schedules: readonly ScheduledTask[]): ScheduledTask | undefined => {
  const tasks = schedules.filter(task => tilesNamedIn(task.prompt).includes(id));
  return tasks.find(task => task.enabled) ?? tasks[0];
};

/** When a tile is brought up to date, as its scheduled task has it. The other way round, a task can say more than a tile's settings. */
export const refreshSpec = ({ every, at = "07:00", on = 1 }: TileRefresh): ScheduleSpec | null =>
  every === "manual" ? null : every === "hourly" ? { kind: "interval", intervalMinutes: 60 } : every === "weekly" ? { kind: "weekly", time: at, daysOfWeek: [on] } : { kind: every, time: at };

/** A tile's own setting, or `custom` for a schedule that only its task can show, such as twice a week. */
export function refreshOf(task: Pick<ScheduledTask, "enabled" | "schedule"> | undefined): TileRefresh | "custom" {
  if (!task?.enabled) return { every: "manual" };
  const { kind, time, daysOfWeek, intervalMinutes } = task.schedule;
  if (kind === "interval" && intervalMinutes === 60) return { every: "hourly" };
  if (kind === "daily" || kind === "weekdays") return { every: kind, at: time };
  return kind === "weekly" && daysOfWeek?.length === 1 ? { every: "weekly", at: time, on: daysOfWeek[0] } : "custom";
}

/** What a new tile is made from: a saved file, or an answer in a conversation. */
export type TileSource = { artifactId: string } | { chatId: string; messageId: string };

export type NewTileInput = {
  title: string;
  source: TileSource;
  /** Its size on Start. */
  size: TileSize;
  instructions?: string;
} | {
  /** What the person wants to see. The assistant fills the tile, and these stay its instructions. */
  ask: string;
  look?: TileType;
  refresh: TileRefresh;
};

/** One change the person makes to a tile. */
export type TilePatch =
  | { item: { id: string; status: TaskStatus } }
  | { title: string }
  | { instructions: string }
  | { look: TileType | null }
  | { content: TileContent; revision: number }
  | { tab: true };
