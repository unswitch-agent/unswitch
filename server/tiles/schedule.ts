// The scheduled task that keeps a tile up to date. It follows the tile's own instructions, unless someone gave the task other words.
import type { TileRefresh } from "@unswitch/cards/tiles";
import { SUPPORTED_LOCALES } from "../../shared/brand.ts";
import { message } from "../../shared/messages.ts";
import { refreshSpec, scheduleForTile, type SavedTile } from "../../shared/tiles.ts";
import type { Chat, ScheduledTask, ScheduleSpec } from "../../shared/types.ts";
import { createSchedule, deleteSchedule, updateSchedule } from "../schedules/store.ts";
import { save, user } from "../store/db.ts";
import { deleteTile, readTile, saveTile, TileError } from "./store.ts";

export const tileName = (tile: Pick<SavedTile, "id" | "title">, locale: string) => tile.title ||
  message(locale, tile.id === "tile_calendar" ? "tile.calendar" : tile.id === "tile_tasks" ? "tile.tasks" : "tile.inbox");

/** The words of the request, which the person sees in the conversation. They name the tile's ID, so a scheduled run may change it. */
export function tileRequest(tile: SavedTile, locale: string): string {
  if (!tile.instructions) throw new TileError("invalid", "Say what this tile should show first.");
  return message(locale, "tile.update", { title: tileName(tile, locale), id: tile.id, instructions: tile.instructions });
}

/** Whether the app wrote this task's words from the tile, whatever the tile was called then. While the task is off, they may be older. */
function madeFor({ prompt, enabled }: ScheduledTask, { id, instructions }: SavedTile): boolean {
  return SUPPORTED_LOCALES.some(({ code: locale }) => {
    const [start = "", middle = "", end = ""] = message(locale, "tile.update", { title: "\0", id, instructions: "\0" }).split("\0");
    const at = prompt.indexOf(middle);
    return at > 0 && prompt.startsWith(start) && prompt.endsWith(end) && (!enabled || prompt.slice(at + middle.length, -end.length) === instructions);
  });
}

const origin = ({ chatId, instructionsAfterReading: written }: SavedTile) =>
  ({ createdBy: "user" as const, privateContext: written?.private === true, externalUntrustedRead: written?.untrusted === true, ...(chatId ? { chatId } : {}) });

/** Gives the task the tile's words as they are now. */
function follow(userId: string, tile: SavedTile, task: ScheduledTask, change: { schedule?: ScheduleSpec; enabled?: boolean } = {}): ScheduledTask {
  const prompt = tileRequest(tile, user(userId).settings.locale);
  if (prompt === task.prompt || !tile.instructionsAfterReading) return updateSchedule(userId, task.id, { ...change, prompt });
  // A task gets its limits when it is made, so words written after reading something need a new one.
  const { name, schedule, enabled, model, projectId, timeoutMinutes } = task;
  const next = createSchedule(userId, { name, schedule, enabled, model, projectId, timeoutMinutes, ...change, prompt }, undefined, origin(tile));
  deleteSchedule(userId, task.id);
  return next;
}

/** Keeps a tile up to date with a scheduled task of its own, made by the person's click. `manual` turns it off. */
export function scheduleTile(userId: string, id: string, refresh: TileRefresh): ScheduledTask | null {
  const { schedules, settings: { locale } } = user(userId);
  const tile = readTile(user(userId), id), schedule = refreshSpec(refresh);
  const task = scheduleForTile(tile.id, schedules);
  if (!schedule) return task ? updateSchedule(userId, task.id, { enabled: false }) : null;
  const prompt = tileRequest(tile, locale);
  if (!task || task.needsImportReview) return createSchedule(userId, { name: tileName(tile, locale), prompt, schedule }, undefined, origin(tile));
  // A task the person or the assistant wrote may do more than this, so only its time changes.
  return madeFor(task, tile) ? follow(userId, tile, task, { schedule, enabled: true }) : updateSchedule(userId, task.id, { schedule, enabled: true });
}

/** New instructions also go to the task that repeats them, unless someone changed that task's own words. */
export function rewriteTile(userId: string, id: string, instructions: string, chat?: Chat): SavedTile {
  const tile = readTile(user(userId), id);
  const task = scheduleForTile(tile.id, user(userId).schedules);
  const own = task && !task.needsImportReview && madeFor(task, tile);
  const next = saveTile(userId, tile.id, { by: chat ? "assistant" : "person", chat, instructions });
  if (task && own) {
    if (next.instructions) follow(userId, next, task);
    else updateSchedule(userId, task.id, { enabled: false });
  }
  return next;
}

/** Removes a tile and pauses the task that filled it. The task stays in Scheduled tasks, in case it also does something else. */
export function removeTile(userId: string, id: string): void {
  const tile = readTile(user(userId), id);
  const task = scheduleForTile(tile.id, user(userId).schedules);
  deleteTile(userId, tile.id);
  // A plugin's task does nothing but fill this tile.
  if (task?.plugin) deleteSchedule(userId, task.id);
  else if (task?.enabled) updateSchedule(userId, task.id, { enabled: false });
  save();
}
