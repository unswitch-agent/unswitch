import { canScheduleTool, canScheduleConnector, isScheduledRun, scheduledAccessSignal } from "../schedules/connectors.ts";
// Resolves all tools available to a chat run via registered ToolProviders.

import { collectTools, type ToolSpec } from "../core/tools.ts";
import { user } from "../store/db.ts";
// Ensure core built-in, web, and local-file providers are registered.
import "./index.ts";
import "./web.ts";
import "../files/tools.ts";
import "../notes/tools.ts";
import "../schedules/tools.ts";

/** The tools available to a run right now: connected apps, custom MCP, plugins, built-ins, web, and shared folders. */
export async function toolsFor(
  userId: string,
  chat?: { memoryPaused?: boolean; scheduledTaskId?: string },
  opts?: { unattended?: boolean },
): Promise<ToolSpec[]> {
  const state = user(userId);
  const scheduled = isScheduledRun(chat, opts?.unattended);
  const connectorAllowed = scheduled ? (id: string) => canScheduleConnector(state, id) : undefined;
  const connectorSignal = scheduled ? (id: string) => scheduledAccessSignal(state, { scheduledConnector: id }, undefined) : undefined;
  const memoryOn = state.settings.memoryEnabled && !chat?.memoryPaused && connectorAllowed?.("memory") !== false;
  const specs = await collectTools({ userId, memoryOn, scheduled, connectorAllowed, connectorSignal });
  return connectorAllowed ? specs.filter(spec => canScheduleTool(state, spec)) : specs;
}
