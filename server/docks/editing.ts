// Edits that are still in progress in a browser: a slider being dragged, or a note with unsaved text.
// The assistant waits for these. A browser that disappears lets go when its time runs out.
import { DOCK_EDIT_MS } from "../../shared/docks.ts";

const MAX_WINDOWS = 200;
const held = new Map<string, { dockId: string; panelId: string; until: number }>();

export function setEditing(dockId: string, panelId: string, windowId: string, active: boolean, now = Date.now()): void {
  const key = JSON.stringify([dockId, panelId, windowId]);
  held.delete(key);
  for (const [other, { until }] of held) if (until <= now) held.delete(other);
  if (active && held.size < MAX_WINDOWS) held.set(key, { dockId, panelId, until: now + DOCK_EDIT_MS });
}

export const isEditing = (dockId: string, panelId: string, now = Date.now()) =>
  [...held.values()].some(edit => edit.dockId === dockId && edit.panelId === panelId && edit.until > now);
