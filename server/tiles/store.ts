// Saved tiles. They live in the encrypted profile, so backups, copies and a reset include them without anything extra.
// Every change, from the person or the assistant, goes through saveTile and is checked against the package's own shapes.
import { createHash } from "node:crypto";
import { TILE_CATALOG, tileToMarkdown, validateTile, type TileContent, type TileSize, type TileType } from "@unswitch/cards/tiles";
import { answerTile, fileTile } from "../../shared/cards.ts";
import { isRecord } from "../../shared/record.ts";
import { isAppTab, isAppTile, MAX_TABS, readStart, STARTER_LAYOUT, startsAt, type StartLayout, type StartTab, type StartTile, writeStart } from "../../shared/start-layout.ts";
import { accountPageOf, BUILT_IN_TILES, isBuiltInTile, isTileId, MAX_TILE_INSTRUCTIONS, MAX_TILE_TITLE, MAX_TILES, type SavedTile, type TileId, type TileSource } from "../../shared/tiles.ts";
import type { Artifact, Chat } from "../../shared/types.ts";
import { hasActiveExtension } from "../core/plugins.ts";
import { chatDisclosureEvidence } from "../disclosure/model-transfer.ts";
import { matchingPrivateTokens } from "../disclosure/precheck.ts";
import { emit, findChat, newId, save, user, type UserState } from "../store/db.ts";
import { commitPermission } from "../store/permission-commit.ts";

type TileFailure = "invalid" | "stale" | "unavailable" | "denied";

/** `status` is for the assistant and picks the HTTP code. The message is safe to show. */
export class TileError extends Error {
  constructor(readonly status: TileFailure, message: string) { super(message); }
}

const EMPTY = {
  calendar: { type: "calendar", events: [] },
  tasks: { type: "tasks", items: [] },
  inbox: { type: "inbox", messages: [] },
} as const satisfies Record<(typeof BUILT_IN_TILES)[keyof typeof BUILT_IN_TILES], TileContent>;

function builtIn(id: keyof typeof BUILT_IN_TILES): SavedTile {
  return { id, title: "", content: structuredClone(EMPTY[BUILT_IN_TILES[id]]), createdAt: 0, updatedAt: 0, updatedBy: "person", revision: 0 };
}

/** Every tile, with the three built-in ones first even before anything was saved in them. */
export function listTiles(state: UserState): SavedTile[] {
  const saved = state.tiles ?? [];
  const ids = Object.keys(BUILT_IN_TILES).filter(isBuiltInTile);
  return [...ids.map(id => saved.find(tile => tile.id === id) ?? builtIn(id)), ...saved.filter(tile => !isBuiltInTile(tile.id))];
}

export function readTile(state: UserState, id: unknown): SavedTile {
  const tile = listTiles(state).find(item => item.id === id);
  if (!tile) throw new TileError("unavailable", "That tile no longer exists.");
  return tile;
}

export function parseContent(value: unknown): TileContent {
  try {
    return validateTile(value);
  } catch (err) {
    throw new TileError("invalid", err instanceof Error ? err.message : "That content does not fit a tile.");
  }
}

/** What private words the tile copied from a conversation. The conversation can be deleted later, so this is kept with the tile. */
function recordEvidence(state: UserState, tile: SavedTile, chat: Chat, more = "") {
  const evidence = chatDisclosureEvidence(state, chat, true);
  (state.tileEvidence ??= {})[tile.id] = {
    sources: [...chat.privateSources ?? []], metadata: [...chat.modelMetadataSources ?? []],
    tokens: matchingPrivateTokens([tile.title, tile.instructions ?? "", tile.proposed?.instructions ?? "", tileToMarkdown(tile.content), more], evidence.privateTokens ?? []),
    incomplete: !evidence.allowed(),
  };
}

/** What is known about where a tile's words came from. Something the person wrote by hand has no other source. */
export function tileEvidence(state: UserState, tile: SavedTile) {
  const saved = state.tileEvidence?.[tile.id];
  return { sources: saved?.sources ?? [], metadata: saved?.metadata ?? [], tokens: saved?.tokens ?? [], incomplete: saved?.incomplete ?? (tile.revision > 0 && tile.updatedBy === "assistant") };
}

export interface TileChange {
  title?: string;
  content?: TileContent;
  instructions?: string;
  /** Instructions that wait for the person to read them. Saving any instructions replaces them. */
  proposed?: string;
  look?: TileType | null;
  /** The conversation the change comes from. Its privacy marks stay with the tile. */
  chat?: Chat;
  /** The saved file this content was read from, or null when it no longer shows one. */
  artifactId?: string | null;
  updateChatId?: string;
  /** What the writer last read. A different number means someone changed the tile since. */
  revision?: number;
  by: SavedTile["updatedBy"];
  /** The plugin that fills the tile. While it is on, nothing else does. */
  plugin?: string;
  /** More words that came from the conversation and are kept with the tile, such as what the plugin made it from. */
  alsoHolds?: string;
}

/** Calendar, Inbox and Tasks show the person's accounts and note. Only a task they typed while the note was away waits here. */
function refuseOnPage(id: SavedTile["id"], { by, title, instructions }: TileChange) {
  if (accountPageOf(id)) throw new TileError("denied", "This page shows the person's own accounts, which the app reads by itself. Nothing can be saved on it. Make a new tile instead.");
  if (id === "tile_tasks" && (by === "assistant" || title !== undefined || instructions !== undefined)) throw new TileError("denied", "The Tasks page shows the person's to-do note, which the app reads by itself. Change the note instead, or make a new tile.");
}

const clean = (value: string, max: number) => value.replace(/\s+/g, " ").trim().slice(0, max);

/** Creates a tile when `id` is missing. Otherwise changes only what is given. */
export function saveTile(userId: string, id: string | undefined, change: TileChange, now = Date.now()): SavedTile {
  const state = user(userId);
  const saved = state.tiles ??= [];
  const before = id === undefined ? undefined : readTile(state, id);
  if (before && change.revision !== undefined && change.revision !== before.revision) throw new TileError("stale", "The tile changed since it was read. Read it again first.");
  if (before) refuseOnPage(before.id, change);
  if (before?.plugin && change.plugin !== before.plugin && hasActiveExtension(userId, before.plugin) && (change.content || change.instructions !== undefined || change.look)) throw new TileError("denied", `The ${before.plugin} plugin fills this tile. Change it with that plugin's tools.`);
  const content = change.content ?? before?.content;
  const title = change.title === undefined ? before?.title ?? "" : clean(change.title, MAX_TILE_TITLE);
  if (!content) throw new TileError("invalid", "Say what the tile shows.");
  if (!title && !(before && isBuiltInTile(before.id))) throw new TileError("invalid", "Give the tile a name.");
  if (before && isBuiltInTile(before.id) && content.type !== before.content.type) throw new TileError("invalid", `This tile always holds ${before.content.type}. Make a new tile for something else.`);
  if (!before && saved.filter(tile => !isBuiltInTile(tile.id)).length >= MAX_TILES) throw new TileError("invalid", `You can keep up to ${MAX_TILES} tiles. Remove one first.`);
  const instructions = change.instructions === undefined ? before?.instructions : change.instructions.trim().slice(0, MAX_TILE_INSTRUCTIONS) || undefined;
  const rewritten = change.instructions !== undefined && instructions !== before?.instructions;
  const read = change.chat && { private: !!change.chat.privateSources?.length, untrusted: change.chat.untrustedContentRead === true };
  // What the person saves in place of a proposal may still have its words, so it keeps the proposal's limits.
  const after = rewritten ? read ?? before?.proposed : before?.instructionsAfterReading;
  const proposed = change.proposed ? { instructions: change.proposed.trim().slice(0, MAX_TILE_INSTRUCTIONS), ...read } : change.instructions === undefined ? before?.proposed : undefined;
  const look = change.look === undefined ? before?.look : change.look ?? undefined;
  const artifactId = change.artifactId === undefined ? (change.content ? undefined : before?.artifactId) : change.artifactId ?? undefined;
  const chatId = change.content && change.chat ? change.chat.id : before?.chatId;
  const updateChatId = change.updateChatId ?? before?.updateChatId;
  const fresh = id !== undefined && isTileId(id) ? id : newId("tile");
  if (!isTileId(fresh)) throw new TileError("invalid", "That tile no longer exists.");
  const shown = change.content !== undefined || !before;
  const tile: SavedTile = {
    id: fresh, title, content,
    ...(instructions ? { instructions } : {}),
    ...(instructions && after && (after.private || after.untrusted) ? { instructionsAfterReading: { private: after.private, untrusted: after.untrusted } } : {}),
    ...(proposed ? { proposed } : {}), ...(look ? { look } : {}), ...(change.plugin ?? before?.plugin ? { plugin: change.plugin ?? before?.plugin } : {}),
    ...(chatId ? { chatId } : {}), ...(artifactId ? { artifactId } : {}), ...(updateChatId ? { updateChatId } : {}),
    createdAt: before?.createdAt || now, updatedAt: shown ? now : before?.updatedAt ?? now,
    updatedBy: shown ? change.by : before?.updatedBy ?? change.by,
    revision: (before?.revision ?? 0) + 1,
  };
  if (change.chat) recordEvidence(state, tile, change.chat, change.alsoHolds);
  const at = saved.findIndex(item => item.id === tile.id);
  if (at < 0) saved.push(tile);
  else saved[at] = tile;
  save();
  emit(userId, { type: "tile", tile });
  return tile;
}

/** A tick, or a card moved to another column. */
export function setItemStatus(userId: string, id: string, itemId: string, status: "todo" | "doing" | "done"): SavedTile {
  const { content } = readTile(user(userId), id);
  const missing = () => new TileError("unavailable", "That row is no longer on the tile.");
  if (content.type === "tasks") {
    if (!content.items.some(item => item.id === itemId)) throw missing();
    return saveTile(userId, id, { by: "person", content: { ...content, items: content.items.map(item => item.id === itemId ? { ...item, status } : item) } });
  }
  if (content.type !== "list" || !content.items.some(item => item.id === itemId && item.done !== undefined)) throw missing();
  return saveTile(userId, id, { by: "person", content: { ...content, items: content.items.map(item => item.id === itemId ? { ...item, done: status === "done" } : item) } });
}

/** Reads what a new tile shows from the app's own copy of the file or answer, never from what the browser sent. */
export function contentFrom(state: UserState, source: TileSource): { content: TileContent; chat?: Chat; artifactId?: string } {
  if ("artifactId" in source) {
    const file = state.artifacts.find(item => item.id === source.artifactId);
    if (!file) throw new TileError("unavailable", "That file no longer exists.");
    return fromFile(state, file);
  }
  const chat = findChat(state, source.chatId);
  const message = chat && state.messages[chat.id]?.find(item => item.id === source.messageId && item.role === "assistant");
  const written = message?.parts?.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n").trim();
  if (!written) throw new TileError("unavailable", "That answer no longer exists.");
  return { content: parseContent(answerTile(written)), chat };
}

export function fromFile(state: UserState, file: Artifact) {
  const chat = findChat(state, file.chatId);
  return { content: parseContent(fileTile(file).content), artifactId: file.id, ...(chat ? { chat } : {}) };
}

export const parseSource = (value: unknown): TileSource => {
  if (isRecord(value) && typeof value.artifactId === "string") return { artifactId: value.artifactId };
  if (isRecord(value) && typeof value.chatId === "string" && typeof value.messageId === "string") return { chatId: value.chatId, messageId: value.messageId };
  throw new TileError("invalid", "Choose a file or an answer to keep.");
};

/** Changes the Start file. One this version can't read is left alone, and the answer is false. */
function changeStart(userId: string, change: (layout: StartLayout) => StartLayout): boolean {
  const { settings } = user(userId);
  const layout = settings.startLayout ? readStart(settings.startLayout) : STARTER_LAYOUT;
  if (!layout) return false;
  const next = change(layout);
  if (next === layout) return true;
  commitPermission(settings, { startLayout: writeStart(next) });
  emit(userId, { type: "settings", settings });
  return true;
}

/** The layout as it is now, with a mark that tells whether it changed since. */
export function startNow(userId: string): { layout: StartLayout; mark: string } | undefined {
  const { startLayout } = user(userId).settings;
  const layout = startLayout ? readStart(startLayout) : STARTER_LAYOUT;
  return layout ? { layout, mark: createHash("sha256").update(writeStart(layout)).digest("hex").slice(0, 8) } : undefined;
}

export interface Arrangement { mark: string; tiles: readonly { name: string; size?: TileSize }[]; tabs?: readonly string[] }
/** Arranges the whole page at once, as the person asked. How it was before stays until they keep the new one or change it. */
export function arrangeStart(userId: string, { mark, tiles, tabs }: Arrangement): StartLayout {
  const state = user(userId), now = startNow(userId);
  if (!now) throw new TileError("unavailable", "Start's layout could not be read. The person can reset it on Start with Edit tiles.");
  if (mark !== now.mark) throw new TileError("stale", "Start changed since you looked. Call tile_read again without a tile_id.");
  const own = new Set(listTiles(state).map(tile => tile.id));
  const there = (name: string): name is TileId => isTileId(name) && own.has(name);
  const once = (names: readonly string[]) => { if (new Set(names).size < names.length) throw new TileError("invalid", "Name each one only once."); };
  once(tiles.map(tile => tile.name));
  const wall = tiles.map(({ name, size }): StartTile => {
    if (!isAppTile(name) && !there(name)) throw new TileError("invalid", `There is no tile called ${name.slice(0, 40)}. tile_read lists them all.`);
    const kept = now.layout.tiles.find(tile => tile.name === name);
    return { ...kept, name, size: size ?? kept?.size ?? (isAppTile(name) ? startsAt(name) : TILE_CATALOG[readTile(state, name).content.type].startsAt) };
  });
  if (!wall.length) throw new TileError("invalid", "Leave at least one tile.");
  if (state.settings.canvas !== true && [...tiles.map(tile => tile.name), ...tabs ?? []].includes("canvas")) throw new TileError("invalid", "canvas is turned off in Settings.");
  const across = (tabs ?? now.layout.tabs).filter(name => name !== "start").map((name): StartTab => {
    if (!isAppTab(name) && !there(name)) throw new TileError("invalid", `There is no page called ${name.slice(0, 40)}. tile_read lists them all.`);
    return name;
  });
  once(across);
  if (across.length >= MAX_TABS) throw new TileError("invalid", `There is room for ${MAX_TABS} tabs, Start included.`);
  const next: StartLayout = { tabs: ["start", ...across], tiles: wall };
  const { settings } = state, before = settings.startUndo ?? { layout: settings.startLayout ?? null };
  if (writeStart(next) !== writeStart(now.layout)) {
    commitPermission(settings, { startLayout: writeStart(next), startUndo: before });
    emit(userId, { type: "settings", settings });
  }
  return next;
}

/** Puts a tile on the wall, or changes its size there. */
export const placeTile = (userId: string, id: TileId, size: TileSize) => changeStart(userId, ({ tabs, tiles }) => ({
  tabs, tiles: tiles.some(tile => tile.name === id) ? tiles.map(tile => tile.name === id ? { ...tile, size } : tile) : [...tiles, { name: id, size }],
}));

/** Gives a tile a tab of its own across the top. */
export function addTab(userId: string, id: TileId): boolean {
  let added = true;
  const read = changeStart(userId, layout => {
    if (layout.tabs.includes(id)) return layout;
    added = layout.tabs.length < MAX_TABS;
    return added ? { ...layout, tabs: [...layout.tabs, id] } : layout;
  });
  return read && added;
}

/** Takes a tile out of the profile. Its privacy marks go too, or stay with the tile that takes its place. */
export function takeOut(state: UserState, id: TileId, next?: SavedTile) {
  const marks = state.tileEvidence?.[id];
  state.tiles = [...(state.tiles ?? []).filter(item => item.id !== id), ...(next ? [next] : [])];
  if (!marks || !state.tileEvidence) return;
  delete state.tileEvidence[id];
  if (next) state.tileEvidence[next.id] = marks;
}

/** Removes a tile everywhere. */
export function deleteTile(userId: string, id: string): void {
  const state = user(userId);
  const tile = readTile(state, id);
  if (isBuiltInTile(tile.id)) throw new TileError("denied", "That page is part of the app.");
  takeOut(state, tile.id);
  delete state.hostedApps?.[tile.id];
  save();
  emit(userId, { type: "tile.removed", id: tile.id });
  changeStart(userId, layout => ({ tabs: layout.tabs.filter(tab => tab !== tile.id), tiles: layout.tiles.filter(item => item.name !== tile.id) }));
}
