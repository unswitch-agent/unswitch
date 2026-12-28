// The Start file: Markdown with one `tabs` block, where each line is a page across the top, and one `wall` block, where
// each line is a tile, its size and, when someone chose it for that tile, `live` or `static`. Approvals are not tiles. The app draws them itself, so nothing here can add, move or hide one.

import { TILE_SIZES, type TileSize } from "@unswitch/cards/tiles";
import { isTileId, type TileId } from "./tiles.ts";

/** Tiles the app fills by itself. Each one has something to say at every size. Saved tiles are listed by their ID instead. */
export const START_TILES = ["brief", "today", "goals", "jobs", "schedules", "chat", "projects", "files", "notes", "memory", "canvas", "connections", "skills", "settings"] as const;

export type AppTileName = (typeof START_TILES)[number];
export type StartTileName = AppTileName | TileId;
/** A live tile turns over now and then to show its back. A static one always shows its front. */
export const TILE_MOTIONS = ["live", "static"] as const;
export type TileMotion = (typeof TILE_MOTIONS)[number];
/** Without a motion of its own, a tile follows Live tiles in Settings. */
export interface StartTile { name: StartTileName; size: TileSize; motion?: TileMotion }

/** Pages that can be tabs. Start is always the first one, so opening the app never shows anything else. */
export const START_TABS = ["start", "today", "projects", "files", "notes", "schedules", "memory", "canvas", "connections", "skills"] as const;
export type AppTabName = (typeof START_TABS)[number];
export type StartTab = AppTabName | TileId;

export interface StartLayout { tabs: readonly StartTab[]; tiles: readonly StartTile[] }

/**
 * What Start shows until the person changes it: few enough to know by heart, and nothing that is only a way to a page in
 * the menu. They fill whole rows on a wall of 4, 6, 8 or 12 columns, so keep that when changing one.
 */
export const STARTER_LAYOUT: StartLayout = {
  tabs: ["start", "today", "tile_calendar", "tile_tasks", "projects", "tile_inbox"],
  tiles: [
    { name: "brief", size: "wide" },
    { name: "tile_calendar", size: "wide" },
    { name: "tile_inbox", size: "medium" },
    { name: "chat", size: "medium" },
    { name: "tile_tasks", size: "wide" },
    { name: "files", size: "wide" },
    { name: "notes", size: "medium" },
    { name: "schedules", size: "medium" },
  ],
};

const MAX_START_CHARS = 8_000;
export const MAX_TABS = 12;
const START_FILE = /^\s*(?:# .*\n\s*)?(?:```tabs[ \t]*\n((?:(?!```).*\n)*)```\s*\n\s*)?```wall[ \t]*\n((?:(?!```).*\n)*)```\s*$/;

export const isAppTile = (value: string): value is AppTileName => START_TILES.some(name => name === value);
export const isAppTab = (value: string): value is AppTabName => START_TABS.some(name => name === value);
/** The size one of the app's own tiles has until someone picks another. The brief is a sentence or two. */
export const startsAt = (name: AppTileName): TileSize => name === "brief" ? "wide" : "medium";

const lines = (block: string) => block.split("\n").map(line => line.trim().toLowerCase()).filter(Boolean);

function readTabs(block: string): StartTab[] | null {
  const tabs: StartTab[] = [];
  for (const name of lines(block)) {
    if (!(isAppTab(name) || isTileId(name)) || tabs.includes(name)) return null;
    tabs.push(name);
  }
  return tabs[0] === "start" && tabs.length <= MAX_TABS ? tabs : null;
}

function readTiles(block: string): StartTile[] | null {
  const tiles: StartTile[] = [];
  for (const line of lines(block)) {
    const [name = "", wanted = "", chosen, ...rest] = line.split("|").map(part => part.trim());
    if (rest.length || !(isAppTile(name) || isTileId(name)) || tiles.some(tile => tile.name === name)) return null;
    const size = TILE_SIZES.find(option => option === wanted);
    const motion = TILE_MOTIONS.find(option => option === chosen);
    if (!size || chosen !== undefined && !motion) return null;
    tiles.push({ name, size, ...(motion ? { motion } : {}) });
  }
  return tiles;
}

/** Reads the whole file or nothing, so a file from a newer version is never half shown or saved over. */
export function readStart(text: string): StartLayout | null {
  if (text.length > MAX_START_CHARS) return null;
  const file = START_FILE.exec(text.replace(/\r\n?/g, "\n"));
  if (!file) return null;
  // A file without a tabs block was written before there were tabs.
  const tabs = file[1] === undefined ? STARTER_LAYOUT.tabs : readTabs(file[1]);
  const tiles = readTiles(file[2] ?? "");
  return tabs && tiles && { tabs, tiles };
}

export const writeStart = ({ tabs, tiles }: StartLayout): string =>
  ["# Start", "", "```tabs", ...tabs, "```", "", "```wall", ...tiles.map(({ name, size, motion }) => [name, size, ...(motion ? [motion] : [])].join(" | ")), "```", ""].join("\n");
