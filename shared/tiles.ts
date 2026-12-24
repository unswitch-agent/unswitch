// Saved tiles: content the person or the assistant keeps in view, and what the assistant needs to bring it up to date.
// What each type holds and shows at every size is defined once, in @unswitch/cards/tiles.

import type { TaskStatus, TileContent, TileSize, TileType } from "@unswitch/cards/tiles";
import type { ScheduledTask } from "./types/schedules.ts";

export type TileId = `tile_${string}`;

/** Three tiles that always exist, each with a page of its own. They start empty, and the assistant fills them. */
export const BUILT_IN_TILES = { tile_calendar: "calendar", tile_tasks: "tasks", tile_inbox: "inbox" } as const satisfies Record<TileId, TileType>;
export type BuiltInTileId = keyof typeof BUILT_IN_TILES;

export const isBuiltInTile = (id: string): id is BuiltInTileId => Object.hasOwn(BUILT_IN_TILES, id);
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
    case "list": case "tasks": case "progress": return !content.items.length;
    default: return false;
  }
}

/** Tiles named in a scheduled task's instructions. A scheduled run may change these and no others. */
export const tilesNamedIn = (prompt: string): TileId[] => [...new Set(prompt.match(/\btile_(?:calendar|tasks|inbox|[0-9a-f]{16})\b/g) ?? [])].filter(isTileId);

/** The task that keeps a tile up to date. One that is on comes first. */
export const scheduleForTile = (id: TileId, schedules: readonly ScheduledTask[]): ScheduledTask | undefined => {
  const tasks = schedules.filter(task => tilesNamedIn(task.prompt).includes(id));
  return tasks.find(task => task.enabled) ?? tasks[0];
};

/** What a new tile is made from: a saved file, or an answer in a conversation. */
export type TileSource = { artifactId: string } | { chatId: string; messageId: string };

export interface NewTileInput {
  title: string;
  source: TileSource;
  /** Its size on Start. */
  size: TileSize;
  instructions?: string;
}

/** One change the person makes to a tile. */
export type TilePatch =
  | { item: { id: string; status: TaskStatus } }
  | { title: string }
  | { instructions: string }
  | { content: TileContent; revision: number }
  | { tab: true };
