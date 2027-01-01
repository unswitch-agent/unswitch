import { canScheduleTool, canScheduleConnector, isScheduledRun, scheduledAccessSignal } from "../schedules/connectors.ts";
// Resolves all tools available to a chat run via registered ToolProviders.

import { collectTools, type ToolSpec } from "../core/tools.ts";
import { user } from "../store/db.ts";
import { liveTodayScope } from "../today/store.ts";
import { todayConnector, todayTool, todayToolAvailable } from "../today/access.ts";
import { todayReportTool } from "../today/tools.ts";
import { withPanels } from "../docks/tools.ts";
import { withScreen } from "../screen/tools.ts";
// Ensure core built-in, web, and local-file providers are registered.
import "./index.ts";
import "./web.ts";
import "../files/tools.ts";
import "../notes/tools.ts";
import "../schedules/tools.ts";
import "../tiles/tools.ts";

/** The tools available to a run right now: connected apps, custom MCP, plugins, built-ins, web, and shared folders. */
export async function toolsFor(
  userId: string,
  chat?: { id?: string; memoryPaused?: boolean; scheduledTaskId?: string; todayRunId?: string },
  opts?: { unattended?: boolean; scheduled?: boolean },
): Promise<ToolSpec[]> {
  const state = user(userId);
  const scheduled = opts?.scheduled ?? isScheduledRun(chat, opts?.unattended);
  const runChat = chat?.todayRunId ? state.chats.find(c => c.id === chat.id && c.todayRunId === chat.todayRunId) : undefined;
  const scope = runChat && liveTodayScope(state, runChat);
  if (chat?.todayRunId && !scope) return [];
  const connectorAllowed = scheduled ? (id: string) =>
    canScheduleConnector(state, id) && (!scope || todayConnector(scope, id)) : undefined;
  const connectorSignal = scheduled ? (id: string) => scheduledAccessSignal(state, { scheduledConnector: id }, undefined) : undefined;
  const memoryOn = state.settings.memoryEnabled && !chat?.memoryPaused && connectorAllowed?.("memory") !== false;
  const specs = await collectTools({ userId, memoryOn, scheduled, connectorAllowed, connectorSignal });
  if (!scheduled) return withScreen(userId, chat?.id, withPanels(userId, chat?.id, specs));
  if (!runChat) return specs.filter(spec => canScheduleTool(state, spec));
  const active = liveTodayScope(state, runChat);
  if (!active) return [];
  specs.push(todayReportTool(userId));
  return specs.filter(spec => todayToolAvailable(state, active, spec)).map(spec => todayTool(active, spec));
}
