// Brings a saved tile up to date by asking the assistant to follow the tile's own instructions, in a conversation the person can open.
import { TILE_CATALOG, type TileRefresh, type TileType } from "@unswitch/cards/tiles";
import { message } from "../../shared/messages.ts";
import { MAX_TILE_INSTRUCTIONS, scheduleForTile, type SavedTile } from "../../shared/tiles.ts";
import type { Chat } from "../../shared/types.ts";
import { sendMessage } from "../engine/run.ts";
import { runScheduledTaskNow } from "../schedules/runner.ts";
import { deleteSchedule } from "../schedules/store.ts";
import { emit, findChat, newId, user, type UserState } from "../store/db.ts";
import { scheduleTile, tileName, tileRequest } from "./schedule.ts";
import { deleteTile, placeTile, readTile, saveTile, tileEvidence, TileError } from "./store.ts";

const running = (state: UserState, tile: SavedTile) => {
  const chat = tile.updateChatId ? findChat(state, tile.updateChatId) : undefined;
  return !!chat && (chat.running || !!chat.waiting);
};

/** A short name from what the person asked for, until the assistant gives it a better one. */
function nameFrom(ask: string): string {
  const [first = ""] = ask.split(/[\n.:;!?]/);
  const words = (first.trim() || ask.trim()).replace(/\s+/g, " ");
  const short = words.length <= 40 ? words : `${words.slice(0, 40).replace(/[\s,]+\S*$/, "")}…`;
  return short.charAt(0).toUpperCase() + short.slice(1);
}

/** Makes the tile the person asked for: it is there at once with their words and their schedule, and a conversation fills it. */
export function askForTile(userId: string, { ask, look, refresh }: { ask: string; look?: TileType; refresh: TileRefresh }): SavedTile {
  const instructions = ask.trim();
  if (!instructions) throw new TileError("invalid", "Say what the tile should show.");
  if (instructions.length > MAX_TILE_INSTRUCTIONS) throw new TileError("invalid", `Say it in up to ${MAX_TILE_INSTRUCTIONS} characters.`);
  const { id } = saveTile(userId, undefined, { by: "person", title: nameFrom(instructions), content: { type: "list", items: [] }, instructions, look });
  let task: { id: string } | null = null;
  try {
    task = scheduleTile(userId, id, refresh);
    placeTile(userId, id, TILE_CATALOG[look ?? "note"].startsAt);
    const { settings: { locale } } = user(userId), { title } = readTile(user(userId), id);
    return updateTileNow(userId, id, message(locale, "tile.first", { title, id, instructions }));
  } catch (err) {
    // Without a conversation to fill it, there would only be an empty tile.
    deleteTile(userId, id);
    if (task) deleteSchedule(userId, task.id);
    throw err;
  }
}

/** Starts a conversation that fills the tile, or its scheduled task when it has one. `first` is what to say in a new tile's own conversation. */
export function updateTileNow(userId: string, id: string, first?: string): SavedTile {
  const state = user(userId);
  const tile = readTile(state, id);
  if (running(state, tile)) return tile;
  const { locale } = state.settings;
  const text = first ?? tileRequest(tile, locale);
  const task = first ? undefined : scheduleForTile(tile.id, state.schedules);
  if (task && !task.needsImportReview) return saveTile(userId, tile.id, { by: "person", updateChatId: runScheduledTaskNow(userId, task.id, { manual: true }).chat.id });
  // Instructions written after reading something keep the limits of the conversation they came from.
  const chat = chatForTile(userId, tile, tile.instructionsAfterReading);
  const next = saveTile(userId, tile.id, { by: "person", updateChatId: chat.id });
  const started = sendMessage(userId, chat.id, { text });
  if (!started.ok) throw new TileError("invalid", started.error);
  return next;
}

/** A conversation that fills a tile. `after` says what the tile's words were written after reading, and the conversation starts with the same limits. */
export function chatForTile(userId: string, tile: SavedTile, after?: SavedTile["instructionsAfterReading"]): Chat {
  const state = user(userId), { locale } = state.settings;
  const evidence = tileEvidence(state, tile);
  const now = Date.now();
  const chat: Chat = {
    id: newId("chat"), title: tileName(tile, locale), projectId: null, model: null, pinned: false, memoryPaused: false,
    createdAt: now, updatedAt: now, preview: "", running: false, waiting: null,
    untrustedContentRead: after?.untrusted === true,
    privateSources: after?.private ? evidence.sources.slice() : [],
    ...(after?.private ? { modelMetadataSources: evidence.metadata.slice() } : {}),
  };
  if (after?.private) (state.disclosureEvidence ??= {})[chat.id] = { tokens: evidence.tokens.map(token => [token, null]), results: [], overflow: evidence.incomplete, incomplete: evidence.incomplete };
  state.chats.unshift(chat);
  state.messages[chat.id] = [];
  state.transcripts[chat.id] = [];
  emit(userId, { type: "chat.upsert", chat: { ...chat } });
  return chat;
}
