// Brings a saved tile up to date by asking the assistant to follow the tile's own instructions, in a conversation the person can open.
import { message } from "../../shared/messages.ts";
import { scheduleForTile, type SavedTile } from "../../shared/tiles.ts";
import type { Chat, ScheduledTask, ScheduleSpec } from "../../shared/types.ts";
import { sendMessage } from "../engine/run.ts";
import { runScheduledTaskNow } from "../schedules/runner.ts";
import { createSchedule, updateSchedule } from "../schedules/store.ts";
import { emit, findChat, newId, save, user, type UserState } from "../store/db.ts";
import { deleteTile, readTile, saveTile, tileEvidence, TileError } from "./store.ts";

const nameOf = (tile: SavedTile, locale: string) => tile.title ||
  message(locale, tile.id === "tile_calendar" ? "tile.calendar" : tile.id === "tile_tasks" ? "tile.tasks" : "tile.inbox");

/** The words of the request, which the person sees in the conversation. They name the tile's ID, so a scheduled run may change it. */
function request(tile: SavedTile, locale: string): string {
  if (!tile.instructions) throw new TileError("invalid", "Say what this tile should show first.");
  return message(locale, "tile.update", { title: nameOf(tile, locale), id: tile.id, instructions: tile.instructions });
}

const running = (state: UserState, tile: SavedTile) => {
  const chat = tile.updateChatId ? findChat(state, tile.updateChatId) : undefined;
  return !!chat && (chat.running || !!chat.waiting);
};

export function updateTileNow(userId: string, id: string): SavedTile {
  const state = user(userId);
  const tile = readTile(state, id);
  if (running(state, tile)) return tile;
  const { locale } = state.settings;
  const text = request(tile, locale);
  const task = scheduleForTile(tile.id, state.schedules);
  if (task && !task.needsImportReview) return saveTile(userId, tile.id, { by: "person", updateChatId: runScheduledTaskNow(userId, task.id, { manual: true }).chat.id });
  const evidence = tileEvidence(state, tile);
  const written = tile.instructionsAfterReading;
  const now = Date.now();
  const chat: Chat = {
    id: newId("chat"), title: nameOf(tile, locale), projectId: null, model: null, pinned: false, memoryPaused: false,
    createdAt: now, updatedAt: now, preview: "", running: false, waiting: null,
    // Instructions written after reading something keep the limits of the conversation they came from.
    untrustedContentRead: written?.untrusted === true,
    privateSources: written?.private ? evidence.sources.slice() : [],
    ...(written?.private ? { modelMetadataSources: evidence.metadata.slice() } : {}),
  };
  if (written?.private) (state.disclosureEvidence ??= {})[chat.id] = { tokens: evidence.tokens.map(token => [token, null]), results: [], overflow: evidence.incomplete, incomplete: evidence.incomplete };
  state.chats.unshift(chat);
  state.messages[chat.id] = [];
  state.transcripts[chat.id] = [];
  emit(userId, { type: "chat.upsert", chat: { ...chat } });
  const next = saveTile(userId, tile.id, { by: "person", updateChatId: chat.id });
  const started = sendMessage(userId, chat.id, { text });
  if (!started.ok) throw new TileError("invalid", started.error);
  return next;
}

/** Keeps a tile up to date with a scheduled task of its own, made by the person's click. No schedule turns it off. */
export function scheduleTile(userId: string, id: string, schedule: ScheduleSpec | null): ScheduledTask | null {
  const state = user(userId);
  const tile = readTile(state, id);
  const task = scheduleForTile(tile.id, state.schedules);
  if (!schedule) return task ? updateSchedule(userId, task.id, { enabled: false }) : null;
  const { locale } = state.settings;
  const prompt = request(tile, locale);
  // A task the person or the assistant wrote may do more than this, so only its time changes.
  if (task && !task.needsImportReview) return updateSchedule(userId, task.id, { schedule, enabled: true });
  const written = tile.instructionsAfterReading;
  return createSchedule(userId, { name: nameOf(tile, locale), prompt, schedule }, undefined, {
    createdBy: "user", privateContext: written?.private === true, externalUntrustedRead: written?.untrusted === true, ...(tile.chatId ? { chatId: tile.chatId } : {}),
  });
}

/** New instructions also go to the task that repeats them, unless someone changed that task's own words. */
export function rewriteTile(userId: string, id: string, instructions: string): SavedTile {
  const state = user(userId);
  const tile = readTile(state, id);
  const { locale } = state.settings;
  const task = scheduleForTile(tile.id, state.schedules);
  const own = task && tile.instructions && task.prompt === request(tile, locale);
  const next = saveTile(userId, tile.id, { by: "person", instructions });
  if (task && own) updateSchedule(userId, task.id, next.instructions ? { prompt: request(next, locale) } : { enabled: false });
  return next;
}

/** Removes a tile and pauses the task that filled it. The task stays in Scheduled tasks, in case it also does something else. */
export function removeTile(userId: string, id: string): void {
  const state = user(userId);
  const tile = readTile(state, id);
  const task = scheduleForTile(tile.id, state.schedules);
  deleteTile(userId, tile.id);
  if (task?.enabled) updateSchedule(userId, task.id, { enabled: false });
  save();
}
