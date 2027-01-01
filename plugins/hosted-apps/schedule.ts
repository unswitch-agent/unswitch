// An app's own scheduled task. It shows under Scheduled tasks like every other, and runs the app's `reads` without a model.
import { isTileId, type TileId } from "../../shared/tiles.ts";
import type { ScheduledTask, ScheduleSpec } from "../../shared/types.ts";
import { createKeyedLock } from "../../server/core/async-lock.ts";
import { registerTaskWork } from "../../server/schedules/runner.ts";
import { createSchedule, deleteSchedule, updateSchedule } from "../../server/schedules/store.ts";
import { user, type UserState } from "../../server/store/db.ts";
import { readTile, tileEvidence } from "../../server/tiles/store.ts";
import { blockedFor, refreshByTask } from "./refresh.ts";
import { AppError, readApp } from "./store.ts";

const PLUGIN = "hosted-apps";
/** Each run starts a VM. */
export const MIN_MINUTES = 15;

export const taskOf = (state: UserState, id: string): ScheduledTask | undefined => state.schedules.find(({ plugin }) => plugin?.id === PLUGIN && plugin.item === id);

/** Sets when an app refreshes by itself, or that it doesn't. Answers with what it reads that is turned off for scheduled tasks. */
export async function scheduleApp(userId: string, id: string, schedule: ScheduleSpec | null): Promise<string[]> {
  const [own] = readApp(userId, id), task = taskOf(user(userId), own);
  if (!schedule) {
    if (task) deleteSchedule(userId, task.id);
    return [];
  }
  try {
    if (task && !task.needsImportReview) updateSchedule(userId, task.id, { schedule, enabled: true });
    else {
      if (task) deleteSchedule(userId, task.id);
      // The ID lets the tile find its task. Nothing follows these words.
      createSchedule(userId, { name: readTile(user(userId), own).title, prompt: `Refresh ${own}`, schedule }, undefined, { createdBy: "user", plugin: { id: PLUGIN, item: own } });
    }
  } catch (error) { throw new AppError("invalid", error instanceof Error ? error.message : "That schedule can't be saved."); }
  // It is saved either way. An app that fails says so on its page.
  return blockedFor(userId, own).catch(() => []);
}

// Apps often share a time, and only two VMs run at once.
const oneByOne = createKeyedLock();
registerTaskWork(PLUGIN, {
  ready: (userId, item) => {
    const app = isTileId(item) ? user(userId).hostedApps?.[item] : undefined;
    return !!app && !app.paused && !!user(userId).tiles?.some(({ id }) => id === item);
  },
  evidence: (userId, item) => tileEvidence(user(userId), readTile(user(userId), item)),
  run: (userId, item, chat, unattended) => {
    const work = () => refreshByTask(userId, item as TileId, chat, unattended);
    // Someone may have to answer a question first, and nobody else waits for that.
    return unattended ? oneByOne("tasks", work) : work();
  },
});
