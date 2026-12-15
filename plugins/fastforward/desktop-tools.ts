export {
  type DesktopToolDeps,
  judgeDesktopAction,
  OWN_PORTS,
} from "./desktop-review.ts";
import { type PluginContext } from "../../server/core/plugins.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { DesktopSessionManager } from "./core/agent-desktop.ts";
import { defaultToolDeps, type DesktopToolDeps } from "./desktop-review.ts";
import { currentSettings } from "./settings.ts";
import { applyComputerUseGuard, createDesktopToolRuntime } from "./tools/common.ts";
import { buildDesktopReadTools } from "./tools/read-tools.ts";
import { buildDesktopPointerTools } from "./tools/pointer-tools.ts";
import { buildDesktopKeyboardAndAppTools } from "./tools/keyboard-and-app-tools.ts";
import { buildDesktopBatchTools } from "./tools/batch-tools.ts";

/**
 * Builds the `desktop_*` tools (returns `[]` whenever Computer Use is turned off).
 *
 * Targeting rule for every tool: the model's `app` / `window_id` / ref is only a request. The
 * session manager resolves it against what the harness itself saw in `list-windows` (review time,
 * synchronous) and re-checks it against a fresh window list immediately before the tool reads or
 * acts (run time). What the harness resolved is what gets checked, shown on cards and recorded.
 * Both engines run a chat's tool calls one at a time, so review() and run() see the same state.
 */
export function desktopTools(
  pluginCtx: PluginContext,
  sessions: DesktopSessionManager,
  deps: DesktopToolDeps = defaultToolDeps,
): ToolSpec[] {
  const settings = currentSettings(pluginCtx);
  if (!settings.computerUseEnabled || settings.paused) return [];

  const rt = createDesktopToolRuntime(pluginCtx, sessions, deps);
  return applyComputerUseGuard(rt, [
    ...buildDesktopReadTools(rt),
    ...buildDesktopPointerTools(rt),
    ...buildDesktopKeyboardAndAppTools(rt),
    ...buildDesktopBatchTools(rt),
  ]);
}
