import type { LiveDesktopSelectableApp } from "../../server/desktop/live-stream-tools.ts";
import { cleanText, normalizeAppName, scrubCardNumbers } from "../../server/desktop/guardrails.ts";
import type { DesktopSessionManager, TargetPolicy } from "./core/agent-desktop.ts";

/** A short-lived inventory, separate from any active chat. Never label a window with a protected tab's title. */
export async function listLiveDesktopApps(
  sessions: DesktopSessionManager, policy: TargetPolicy, signal?: AbortSignal,
): Promise<LiveDesktopSelectableApp[]> {
  const { usable, running } = await sessions
    .listWindowsQuiet({ policy, signal, includeRunning: true })
    .catch(() => ({ usable: [], running: [] }));
  const byApp = new Map<string, LiveDesktopSelectableApp>();
  for (const win of usable) {
    const app = win.app.trim();
    const key = normalizeAppName(app);
    if (!key || key.includes("unswitch")) continue;
    const item = byApp.get(key) ?? { app, windowCount: 0 };
    item.windowCount++;
    const title = win.selfTabActive ? "" : scrubCardNumbers(cleanText(win.title, 120));
    if (!item.sampleTitle && title) item.sampleTitle = title.slice(0, 80);
    if (win.id && /^(?:w-)?\d{1,10}$/.test(win.id)) {
      (item.windows ??= []).push({ id: win.id, title });
    }
    byApp.set(key, item);
  }
  for (const item of running) {
    const app = item.app.trim();
    const key = normalizeAppName(app);
    if (!key || key.includes("unswitch") || byApp.has(key)) continue;
    if (key === "finder" || item.bundleId?.toLowerCase() === "com.apple.finder") continue;
    byApp.set(key, { app, windowCount: 0 });
  }
  return [...byApp.values()].sort((a, b) => a.app.localeCompare(b.app));
}
