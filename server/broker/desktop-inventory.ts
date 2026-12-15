// Pure macOS JXA inventory scripts, desktop payload sanitization, and error/coordinate helpers.

import { brandCopy } from "../../shared/brand.ts";
import { detectHostPlatform, type HostPlatform } from "../../shared/host-platform.ts";
import { type DesktopTarget, type WindowBounds } from "../desktop/agent-desktop-parse.ts";
import { normalizeAppName, scrubCardNumbers } from "../desktop/guardrails.ts";
import { showInvisible } from "../connectors/review-card.ts";

// Window rows identify their owner by PID. Looking up bundle IDs, frontmost PID, and
// layer-0 window owners via AppKit + CoreGraphics does not need agent-desktop's global
// accessibility stabilization sweep, which times out whenever any unrelated app churns.
export const MAC_APP_INVENTORY_SCRIPT = `ObjC.import("AppKit");
ObjC.import("CoreGraphics");
const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
const frontmost_pid = front ? Number(front.processIdentifier) : -1;
const running = $.NSWorkspace.sharedWorkspace.runningApplications;
const apps = [];
for (let i = 0; i < running.count; i++) {
  const app = running.objectAtIndex(i);
  const bundle_id = ObjC.unwrap(app.bundleIdentifier);
  if (bundle_id) {
    apps.push({
      pid: Number(app.processIdentifier),
      bundle_id,
      name: ObjC.unwrap(app.localizedName),
      policy: Number(app.activationPolicy),
    });
  }
}
const layer0Set = new Set();
const onScreen = $.CGWindowListCopyWindowInfo(
  $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements,
  $.kCGNullWindowID,
);
if (onScreen) {
  const arr = ObjC.deepUnwrap(ObjC.castRefToObject(onScreen)) || [];
  for (const w of arr) {
    if (w && w.kCGWindowLayer === 0 && typeof w.kCGWindowOwnerPID === "number") layer0Set.add(w.kCGWindowOwnerPID);
  }
}
const allLayer0Set = new Set();
const window_owners = {};
const window_bounds = {};
const allWins = $.CGWindowListCopyWindowInfo(
  $.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements,
  $.kCGNullWindowID,
);
if (allWins) {
  const arr = ObjC.deepUnwrap(ObjC.castRefToObject(allWins)) || [];
  for (const w of arr) {
    if (w && typeof w.kCGWindowNumber === "number" && typeof w.kCGWindowOwnerPID === "number") {
      const wid = "w-" + w.kCGWindowNumber;
      window_owners[wid] = w.kCGWindowOwnerPID;
      if (w.kCGWindowLayer === 0) allLayer0Set.add(w.kCGWindowOwnerPID);
      const b = w.kCGWindowBounds;
      if (b && typeof b.X === "number" && typeof b.Y === "number" && typeof b.Width === "number" && typeof b.Height === "number" && b.Width > 0 && b.Height > 0) {
        window_bounds[wid] = { x: b.X, y: b.Y, width: b.Width, height: b.Height };
      }
    }
  }
}
JSON.stringify({ ok: true, command: "list-apps", data: { apps, frontmost_pid, layer0_pids: Array.from(layer0Set), all_layer0_pids: Array.from(allLayer0Set), window_owners, window_bounds } });`;

export const MAC_LOOKUP_APP_SCRIPT = `ObjC.import("AppKit");
function run(a) {
  const w = $.NSWorkspace.sharedWorkspace;
  const u1 = w.URLForApplicationWithBundleIdentifier(a[0]);
  let pathStr = u1 && !u1.isNil() ? ObjC.unwrap(u1.path) : null;
  if (!pathStr) {
    const p = w.fullPathForApplication(a[0]);
    pathStr = p && !p.isNil() ? ObjC.unwrap(p) : null;
  }
  if (!pathStr) throw Error("Unknown app");
  const dict = $.NSDictionary.dictionaryWithContentsOfFile(pathStr + "/Contents/Info.plist");
  let bid = dict && !dict.isNil() ? ObjC.unwrap(dict.objectForKey("CFBundleIdentifier")) : null;
  let name = dict && !dict.isNil() ? (ObjC.unwrap(dict.objectForKey("CFBundleDisplayName")) || ObjC.unwrap(dict.objectForKey("CFBundleName"))) : null;
  if (!bid) {
    const b = $.NSBundle.bundleWithURL($.NSURL.fileURLWithPath(pathStr));
    if (b && !b.isNil()) {
      bid = ObjC.unwrap(b.bundleIdentifier);
      name = name || ObjC.unwrap(b.objectForInfoDictionaryKey("CFBundleDisplayName")) || ObjC.unwrap(b.objectForInfoDictionaryKey("CFBundleName"));
    }
  }
  if (!bid) throw Error("Unreadable app bundle");
  if (!name) name = pathStr.split("/").pop().replace(/\\.app$/i, "");
  return JSON.stringify([bid, name]);
}`;

export const SAFE_DETAIL_KINDS = new Set([
  "post_action_verification",
  "action_unsupported",
  "not_actionable",
  "element_not_found",
  "stale_ref",
  "secure_field",
  "focus_unreadable",
  "identity_unproven",
  "window_active",
  "process_focus",
  "modal_pending",
  "value_exceeds_read_limit",
]);

export function refuseDesktopTarget(): never {
  throw new Error("The desktop target or its permission changed. Review it again.");
}

export function desktopTargetKey(t: DesktopTarget): string {
  return JSON.stringify([t.app, t.bundleId, t.windowId, t.windowTitle]);
}

export function equalDesktopApp(app: string, t: DesktopTarget): boolean {
  return app === t.bundleId || normalizeAppName(app) === normalizeAppName(t.app);
}

export function clipDialogField(value: string, maxChars: number): string {
  const visible = showInvisible(value);
  return JSON.stringify(visible.length > maxChars ? visible.slice(0, maxChars) + "…" : visible);
}

/** Shared exclusive-focus invariant enforced by both runtime and broker. */
export function isExclusivelyFocused(listed: ReadonlyArray<{ focused?: boolean }>, target: { focused?: boolean }): boolean {
  return Boolean(target.focused) && listed.filter((w) => w.focused).length === 1;
}

/** Recursively scrubs secure-field contents and payment card numbers from snapshot/find payloads inside the broker. */
export function sanitizeDesktopPayload(value: unknown, depth = 0): unknown {
  if (depth > 64 || value === null || value === undefined) return value;
  if (typeof value === "string") return scrubCardNumbers(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDesktopPayload(item, depth + 1));
  if (typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const role = typeof obj.role === "string" ? obj.role : "";
  const states = Array.isArray(obj.states) ? obj.states.map((s) => String(s).toLowerCase()) : [];
  const secure = /secure|password/i.test(role) || states.includes("secure") || states.includes("protected");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (secure && (k === "value" || k === "name" || k === "title" || k === "label" || k === "description")) {
      out[k] = k === "value" ? "" : "Password";
      continue;
    }
    out[k] = sanitizeDesktopPayload(v, depth + 1);
  }
  return out;
}

/** Exported for cross-platform unit tests of inventory error wording. */
export function inventoryError(verb: string, code?: string, hostPlatform: HostPlatform = detectHostPlatform()) {
  if (code === "PERM_DENIED") {
    if (hostPlatform === "win32") {
      return `Windows denied UI Automation accessibility access to desktop windows. Check desktop permissions or elevate privileges, then try again.`;
    }
    if (hostPlatform === "linux") {
      return `Linux denied accessibility access to desktop windows. Ensure AT-SPI2 and your graphical session are active, then try again.`;
    }
    return `macOS denied access to desktop windows. Check Accessibility for the app running ${brandCopy().name} in System Settings → Privacy & Security, then try again.`;
  }
  const subject = verb === "list-apps" ? "the apps that own the windows" : "the open windows";
  return code === "TIMEOUT" ? `Timed out identifying ${subject}. Try again when the desktop is responsive.`
    : `Could not identify ${subject}.`;
}

export interface MacAppRow {
  pid: number;
  bundle_id: string;
  name: string;
  policy?: number;
}

export function parseMacAppsData(appsData: Record<string, unknown>): {
  apps: MacAppRow[];
  windowOwners: Record<string, unknown>;
  windowBounds: Record<string, unknown>;
} {
  type RawAppRow = { pid?: unknown; bundle_id?: unknown; name?: unknown; policy?: unknown };
  const rawApps = Array.isArray(appsData.apps) ? (appsData.apps as RawAppRow[]) : [];
  const apps = rawApps.filter(
    (a): a is MacAppRow =>
      typeof a?.pid === "number" && a.pid > 0 && typeof a.bundle_id === "string" && typeof a.name === "string" && a.name.trim().length > 0,
  );
  const windowOwners = appsData.window_owners && typeof appsData.window_owners === "object" && !Array.isArray(appsData.window_owners)
    ? (appsData.window_owners as Record<string, unknown>)
    : {};
  const windowBounds = appsData.window_bounds && typeof appsData.window_bounds === "object" && !Array.isArray(appsData.window_bounds)
    ? (appsData.window_bounds as Record<string, unknown>)
    : {};
  return { apps, windowOwners, windowBounds };
}

export function matchTargetApps(
  apps: MacAppRow[],
  windowOwners: Record<string, unknown>,
  targetHint?: { app?: string; windowId?: string },
): MacAppRow[] {
  if (!targetHint?.windowId && !targetHint?.app) return [];
  const pidOwner = targetHint.windowId && typeof windowOwners[targetHint.windowId] === "number"
    ? (windowOwners[targetHint.windowId] as number)
    : undefined;
  const byId = pidOwner ? apps.filter((a) => a.pid === pidOwner) : [];
  const byApp = targetHint.app
    ? apps.filter((a) => equalDesktopApp(targetHint.app!, { app: a.name, bundleId: a.bundle_id }))
    : [];
  return byId.length || byApp.length ? [...new Set([...byId, ...byApp])] : [];
}

export function verifySnapshotIdentity(data: Record<string, unknown>, expectedWindowId: string, expectedApp: string): boolean {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const cliApp = text(data.app) ?? text(data.app_name);
  const win = data.window && typeof data.window === "object" ? (data.window as { id?: unknown }) : undefined;
  const rawId = win?.id ?? data.window_id;
  const cliWindowId = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : undefined;
  const normWinId = (id: string) => id.trim().replace(/^w-/, "");
  if (!cliWindowId || normWinId(cliWindowId) !== normWinId(expectedWindowId)) return false;
  if (cliApp && normalizeAppName(cliApp) !== normalizeAppName(expectedApp)) return false;
  return true;
}

export function desktopErrorMessage(verb: string, access: string, errCode?: string): string {
  if (access === "inventory" || errCode === "PERM_DENIED") return inventoryError(verb, errCode);
  switch (errCode) {
    case "TIMEOUT":
      return "Timed out inspecting or operating the desktop window. Try again or use a narrower target.";
    case "APP_UNRESPONSIVE":
      return "The target application did not respond in time.";
    case "WINDOW_NOT_FOUND":
      return "The target desktop window could not be found on the current screen. Call desktop_switch_app to bring it forward, or desktop_list_windows to refresh open windows.";
    case "APP_NOT_FOUND":
      return "The target application is not running.";
    case "STALE_REF":
    case "SNAPSHOT_NOT_FOUND":
    case "ELEMENT_NOT_FOUND":
      return "The target desktop element changed or expired (STALE_REF). Take a fresh desktop_snapshot before retrying.";
    case "AMBIGUOUS_TARGET":
      return "Multiple desktop targets matched. Take a fresh desktop_snapshot and choose a specific target.";
    case "POLICY_DENIED":
      return "This desktop action requires physical input or was denied by desktop policy.";
    case "ACTION_NOT_SUPPORTED":
      return "This desktop control does not support that action.";
    case "INVALID_ARGS":
      return "Invalid desktop tool arguments or element ref format. Use a full qualified ref (@<snap>:eN) from a recent desktop_snapshot.";
    case "ACTION_FAILED":
      return "The desktop operation did not succeed on that target. Take a fresh desktop_snapshot or desktop_screenshot to inspect current state.";
    case "INTERNAL":
      return "The desktop helper hit an Accessibility error on that target. Try desktop_screenshot or a narrower target.";
    default:
      return "Desktop operation did not complete.";
  }
}

export function toScreenXY(bounds: WindowBounds | undefined, pt: { x: number; y: number }): { x: number; y: number } {
  if (!bounds || bounds.width < 4 || bounds.height < 4) return refuseDesktopTarget();
  const minX = bounds.x + 1;
  const maxX = bounds.x + bounds.width - 1;
  const minY = bounds.y + 1;
  const maxY = bounds.y + bounds.height - 1;
  return {
    x: Math.round(Math.max(minX, Math.min(maxX, bounds.x + pt.x * bounds.width))),
    y: Math.round(Math.max(minY, Math.min(maxY, bounds.y + pt.y * bounds.height))),
  };
}
