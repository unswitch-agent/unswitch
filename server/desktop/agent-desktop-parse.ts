// Pure host/broker-safe parsers, target validators, env scrubber, and binary locator for `agent-desktop`.
// Zero runtime `store/db` or `broker/client` imports (`F157`/`F273`).
import os from "node:os";
import path from "node:path";
import { brandCopy, envName } from "../../shared/brand.ts";
import { AGENT_DESKTOP_ENV, AGENT_DESKTOP_PATH, pickEnv } from "../broker/child-env.ts";
import { resolveTrustedExecutable } from "../security/sealed-binary.ts";
import { parseBrokerTimings, type BrokerTimingBreakdown } from "./telemetry.ts";
import {
  cleanText,
  isBlockedAppName,
  isBlockedBundleId,
  isTextEntryRole,
  isUnswitchWindowTitle,
  normalizeAppName,
  scrubCardNumbers,
  SELF_TAB_WINDOW_TITLE,
} from "./guardrails.ts";

export interface ADDisposition {
  delivery?: string;
  retry?: string;
}

export interface ADNode {
  ref_id?: string;
  ref?: string;
  role?: string;
  subrole?: string;
  name?: string;
  title?: string;
  label?: string;
  value?: string;
  description?: string;
  states?: string[];
  bounds?: { x: number; y: number; width: number; height: number };
  children?: ADNode[];
  children_count?: number;
  subtree_truncated?: boolean;
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ADWindowInfo {
  id?: string | number;
  title?: string;
  app?: string;
  bundle_id?: string;
  pid?: number;
  focused?: boolean;
  bounds?: WindowBounds;
}

export interface ADResult {
  ok: boolean;
  command?: string;
  data?: Record<string, unknown>;
  error?: {
    code?: string;
    message?: string;
    suggestion?: string;
    details?: { kind?: string; retryable?: boolean; post_state?: unknown; [key: string]: unknown };
    disposition?: ADDisposition;
  };
  disposition?: ADDisposition;
  delivery?: string;
  retrySafe: boolean;
  needsFreshSnapshot: boolean;
  errorCode?: string;
  detailKind?: string;
  timings?: BrokerTimingBreakdown;
  rawStdout: string;
}

export interface AgentDesktopCheck {
  available: boolean;
  installed?: boolean;
  status?: "ready" | "needs-accessibility" | "needs-feature" | "not-installed" | "error";
  path: string | null;
  version?: string;
  accessibilityOk?: boolean;
  screenRecordingOk?: boolean;
  installCommand?: string;
  detail: string;
}

export function scrubbedAgentDesktopEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: AGENT_DESKTOP_PATH, ...pickEnv(AGENT_DESKTOP_ENV, process.env, { locale: true }), ...extra };
}

const ALLOWED_AD_BASENAMES = new Set([
  "agent-desktop",
  "agent-desktop.exe",
  "agent-desktop-darwin-arm64",
  "agent-desktop-darwin-x64",
  "agent-desktop-linux-x64",
  "agent-desktop-linux-arm64",
  "agent-desktop-win32-x64.exe",
  "agent-desktop-win32-arm64.exe",
]);

/** Host-side binary discovery used exclusively by the outside Vault Broker process. */
export function locateAgentDesktopOnHost(overridePath?: string): string | null {
  const appPath = process.env[envName("APP_PATH")];
  const home = os.homedir();
  const candidates: string[] = [
    ...(overridePath?.trim() ? [overridePath.trim()] : []),
    ...(appPath ? [path.join(appPath, "Contents", "Resources", "runtime", "agent-desktop")] : []),
  ];
  if (process.platform === "darwin") {
    candidates.push(
      path.join(home, ".local", "bin", "agent-desktop"),
      "/opt/homebrew/bin/agent-desktop",
      "/usr/local/bin/agent-desktop",
      path.join(home, ".cargo", "bin", "agent-desktop"),
    );
  } else if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? "";
    const appData = process.env.APPDATA ?? "";
    const progFiles = process.env.ProgramFiles ?? "";
    if (localAppData) candidates.push(path.join(localAppData, "Unswitch", "bin", "agent-desktop.exe"));
    candidates.push(path.join(home, ".cargo", "bin", "agent-desktop.exe"));
    if (progFiles) candidates.push(path.join(progFiles, "agent-desktop", "agent-desktop.exe"));
    for (const npmBase of [appData ? path.join(appData, "npm") : "", localAppData ? path.join(localAppData, "npm") : ""]) {
      if (!npmBase) continue;
      for (const name of ["agent-desktop.exe", "agent-desktop-win32-x64.exe", "agent-desktop-win32-arm64.exe"]) {
        candidates.push(
          path.join(npmBase, "node_modules", "agent-desktop", "bin", name),
          path.join(npmBase, "node_modules", "agent-desktop", "native", name),
        );
      }
    }
  } else {
    candidates.push(
      "/usr/local/bin/agent-desktop",
      "/usr/bin/agent-desktop",
      path.join(home, ".local", "bin", "agent-desktop"),
      path.join(home, ".cargo", "bin", "agent-desktop"),
      path.join(home, ".npm-global", "bin", "agent-desktop"),
    );
    for (const root of ["/usr/local/lib", "/usr/lib", path.join(home, ".npm-global", "lib")]) {
      for (const name of ["agent-desktop", "agent-desktop-linux-x64", "agent-desktop-linux-arm64"]) {
        candidates.push(
          path.join(root, "node_modules", "agent-desktop", "bin", name),
          path.join(root, "node_modules", "agent-desktop", "native", name),
        );
      }
    }
  }
  for (const candidate of candidates) {
    const verified = resolveTrustedExecutable([candidate], { requireTrustedOwner: true, allowedBasenames: ALLOWED_AD_BASENAMES });
    if (verified) return verified;
  }
  return null;
}

/** Parses one JSON envelope returned by `agent-desktop` (ADParser). */
export function parseADResult(stdout: string, exitCode: number): ADResult {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let parsed: Record<string, unknown> | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
        break;
      }
    } catch {
      // Keep scanning upward.
    }
  }

  if (!parsed) {
    return {
      ok: exitCode === 0,
      retrySafe: false,
      needsFreshSnapshot: false,
      error: exitCode === 0 ? undefined : { code: "PARSE_ERROR", message: stdout.trim().slice(0, 300) || `agent-desktop exited with code ${exitCode}` },
      rawStdout: stdout,
    };
  }

  const ok = parsed.ok === true;
  const data = parsed.data && typeof parsed.data === "object" ? (parsed.data as Record<string, unknown>) : undefined;
  const error = parsed.error && typeof parsed.error === "object" ? (parsed.error as ADResult["error"]) : undefined;
  const disposition = (data?.disposition ?? error?.disposition) as ADDisposition | undefined;
  const errorCode = error?.code;
  const detailKind = error?.details?.kind;
  const retrySafe = disposition?.retry === "safe";
  const needsFreshSnapshot =
    errorCode === "STALE_REF" ||
    errorCode === "SNAPSHOT_NOT_FOUND" ||
    errorCode === "AMBIGUOUS_TARGET" ||
    errorCode === "ELEMENT_NOT_FOUND";

  const timings = parseBrokerTimings(parsed.timings);

  return {
    ok,
    command: typeof parsed.command === "string" ? parsed.command : undefined,
    data,
    error,
    disposition,
    delivery: disposition?.delivery,
    retrySafe,
    needsFreshSnapshot,
    errorCode,
    detailKind,
    ...(timings ? { timings } : {}),
    rawStdout: stdout,
  };
}

const OFF_SCREEN = " [off-screen]";

/** Browsers clip a scrolled-out element to a sliver at the edge of the page, so a sliver does not count as visible. */
function overlaps(bounds: WindowBounds, view: WindowBounds): boolean {
  const width = Math.min(bounds.x + bounds.width, view.x + view.width) - Math.max(bounds.x, view.x);
  const height = Math.min(bounds.y + bounds.height, view.y + view.height) - Math.max(bounds.y, view.y);
  return width > 2 && height > 2;
}

/**
 * Renders an accessibility tree snapshot into compact indented lines (max 350 lines plus any text boxes after them, depth <= 60) with card scrubbing.
 * With `view`, refs outside that window area are marked, because the tree also lists what is scrolled out of sight.
 */
export function renderSnapshotTree(
  tree: ADNode | ADNode[] | undefined,
  opts: { maxLines?: number; maxDepth?: number; view?: WindowBounds; fullRefLabels?: boolean } = {},
): { lines: string[]; refMap: Map<string, { role: string; label: string; secure: boolean; disabled: boolean; readonly: boolean }> } {
  const maxLines = opts.maxLines ?? 350;
  const maxDepth = opts.maxDepth ?? 60;
  const lines: string[] = [];
  const refMap = new Map<string, { role: string; label: string; secure: boolean; disabled: boolean; readonly: boolean }>();
  let visible = 0;

  const visit = (node: ADNode, depth: number) => {
    if (lines.length >= maxLines + 20 || depth > maxDepth) return;
    const role = String(node.role ?? "element");
    // A chat box usually comes last, after the whole conversation.
    if (lines.length >= maxLines && !(isTextEntryRole(role) && (node.ref_id || node.ref))) {
      if (Array.isArray(node.children)) for (const child of node.children) visit(child, depth + 1);
      return;
    }
    const states = Array.isArray(node.states) ? node.states.map((s) => String(s).toLowerCase()) : [];
    const secure = /secure|password/i.test(role) || states.includes("secure") || states.includes("protected");
    const disabled = states.includes("disabled") || states.includes("unavailable");
    const readonly = states.includes("readonly") || states.includes("read-only");

    const rawLabel = secure ? "Password" : (node.name ?? node.title ?? node.label ?? node.description ?? "");
    const label = scrubCardNumbers(cleanText(String(rawLabel), 120));
    const value = !secure && node.value !== undefined && String(node.value).trim() ? scrubCardNumbers(cleanText(String(node.value), 120)) : "";

    const refId = typeof node.ref_id === "string" && node.ref_id ? node.ref_id : typeof node.ref === "string" && node.ref ? node.ref : undefined;
    if (refId) {
      // The broker needs the entire verified label for classification, token binding and local review.
      // Keep the model-facing lines compact irrespective of the broker option.
      const refLabel = opts.fullRefLabels ? scrubCardNumbers(String(rawLabel)) : label;
      refMap.set(refId, { role, label: refLabel, secure, disabled, readonly });
    }

    const indent = "  ".repeat(Math.min(depth, 24));
    const refPart = refId ? `${refId} ` : "";
    const labelPart = label ? `"${label}"` : "";
    const valPart = value && value !== label ? ` value="${value}"` : "";
    const statePart = [
      secure ? "secure" : "",
      disabled ? "disabled" : "",
      readonly ? "readonly" : "",
      ...states.filter((s) => ["focused", "checked", "selected", "expanded"].includes(s)),
    ]
      .filter(Boolean)
      .join(",");
    const cutPart =
      typeof node.children_count === "number" && !node.children?.length && node.children_count > 0
        ? ` [+${node.children_count} children]`
        : node.subtree_truncated
          ? " [truncated]"
          : "";
    const bounds = opts.view && refId ? parseWindowBounds(node.bounds) : undefined;
    const hidden = Boolean(opts.view && bounds && !overlaps(bounds, opts.view));
    if (bounds && !hidden) visible++;

    lines.push(`${indent}${refPart}${role}${labelPart ? ` ${labelPart}` : ""}${valPart}${statePart ? ` [${statePart}]` : ""}${cutPart}${hidden ? OFF_SCREEN : ""}`);

    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child, depth + 1);
    }
  };

  if (Array.isArray(tree)) {
    for (const item of tree) visit(item, 0);
  } else if (tree && typeof tree === "object") {
    visit(tree, 0);
  }

  // Nothing visible at all means the window moved or the positions are unusable, so claim nothing.
  if (opts.view && visible === 0) return { lines: lines.map((line) => line.replace(/ \[off-screen\]$/, "")), refMap };
  return { lines, refMap };
}

export interface RefMetadata {
  role: string;
  label: string;
  secure: boolean;
  disabled: boolean;
  readonly: boolean;
  app?: string;
  bundleId?: string;
  windowId?: string;
  windowTitle?: string;
  selfTabActive?: boolean;
  tabLabel?: string;
}

export interface DesktopTarget {
  app: string;
  bundleId?: string;
  windowId?: string;
  windowTitle?: string;
  selfTabActive?: boolean;
  bounds?: WindowBounds;
}

export interface ListedWindow {
  id?: string;
  app?: string;
  bundleId?: string;
  pid?: number;
  title?: string;
  focused: boolean;
  blocked: boolean;
  self: boolean;
  selfTabActive?: boolean;
  bounds?: WindowBounds;
  safeTabs?: SafeBrowserTab[];
}

export function parseWindowBounds(raw: unknown): WindowBounds | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const b = raw as Record<string, unknown>;
  const x = typeof b.x === "number" ? b.x : typeof b.X === "number" ? b.X : undefined;
  const y = typeof b.y === "number" ? b.y : typeof b.Y === "number" ? b.Y : undefined;
  const width = typeof b.width === "number" ? b.width : typeof b.Width === "number" ? b.Width : undefined;
  const height = typeof b.height === "number" ? b.height : typeof b.Height === "number" ? b.Height : undefined;
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

export type UsableWindow = ListedWindow & { app: string; title: string };

export interface TargetPolicy {
  extraBlocked: readonly string[];
  ownPorts: readonly number[];
}

export type TargetResolution = { ok: true; target: DesktopTarget; implicit: boolean } | { ok: false; reason: string; retryable?: boolean };

export const LIST_WINDOWS_FIRST = "Call desktop_list_windows first and use a window_id from its result.";
export const appBrandName = () => brandCopy().name;
export const OWN_WINDOW_REASON = `Computer Use cannot inspect or operate ${appBrandName()}'s own browser window.`;

export function blockedReason(app: string): string {
  return `Access to ${cleanText(app, 60)} is blocked for security and privacy.`;
}

export function bundleIdsByPid(data: unknown): Map<number, string> {
  const apps = (data as { apps?: unknown } | undefined)?.apps;
  const ids = new Map<number, string>();
  if (Array.isArray(apps)) for (const app of apps) {
    if (!Number.isSafeInteger(app?.pid) || app.pid <= 0) continue;
    const rawId =
      (typeof app.bundle_id === "string" && app.bundle_id.trim()) ||
      (typeof app.app_id === "string" && app.app_id.trim()) ||
      (typeof app.wm_class === "string" && app.wm_class.trim()) ||
      (typeof app.process_name === "string" && app.process_name.trim()) ||
      (typeof app.exe === "string" && app.exe.trim());
    if (rawId) ids.set(app.pid, rawId);
    else if (typeof app.name === "string" && app.name.trim()) ids.set(app.pid, `app:${normalizeAppName(app.name)}`);
  }
  return ids;
}

export function parseWindowList(
  data: unknown,
  policy: TargetPolicy,
  owners?: ReadonlyMap<number, string>,
  opts?: { allowNonMacFallback?: boolean },
): ListedWindow[] {
  const nested = (data as { windows?: unknown } | null | undefined)?.windows;
  const raw: unknown[] = Array.isArray(nested) ? nested : Array.isArray(data) ? data : [];
  const out: ListedWindow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const w = item as ADWindowInfo & {
      app_name?: unknown; bundleId?: unknown; app_id?: unknown; wm_class?: unknown;
      process_name?: unknown; exe?: unknown; is_focused?: unknown; self_tab_active?: unknown; safe_tabs?: unknown;
    };
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
    const id = typeof w.id === "string" || typeof w.id === "number" ? String(w.id).trim() : "";
    const app = text(w.app) ?? text(w.app_name);
    const explicitId = (w.pid && owners?.get(w.pid)) || text(w.bundle_id) || text(w.bundleId) ||
      text(w.app_id) || text(w.wm_class) || text(w.process_name) || text(w.exe);
    const bundleId = explicitId || (opts?.allowNonMacFallback && app ? `app:${normalizeAppName(app)}` : undefined);
    const title = typeof w.title === "string" ? w.title : undefined;
    const bounds = parseWindowBounds(w.bounds);
    const pid = typeof w.pid === "number" && Number.isSafeInteger(w.pid) && w.pid > 0 ? w.pid : undefined;
    const safeTabs = Array.isArray(w.safe_tabs)
      ? (w.safe_tabs as Array<{ ref_id?: unknown; name?: unknown }>)
          .filter((t): t is { ref_id: string; name: string } => typeof t?.ref_id === "string" && QUALIFIED_REF_RE.test(t.ref_id) && typeof t?.name === "string" && Boolean(t.name.trim()) && !isUnswitchWindowTitle(t.name, policy.ownPorts))
          .map((t) => ({ refId: t.ref_id, name: scrubCardNumbers(cleanText(t.name, 120)) }))
      : [];
    out.push({
      id: id || undefined,
      app,
      bundleId,
      ...(pid ? { pid } : {}),
      title,
      focused: w.focused === true || w.is_focused === true,
      blocked: (owners !== undefined && !bundleId) || isBlockedBundleId(bundleId, policy.extraBlocked) || isBlockedAppName(app, policy.extraBlocked),
      self: isUnswitchWindowTitle(title, policy.ownPorts),
      ...(w.self_tab_active === true ? { selfTabActive: true } : {}),
      ...(bounds ? { bounds } : {}),
      ...(safeTabs.length ? { safeTabs } : {}),
    });
  }
  return out;
}

export function isUsableWindow(w: ListedWindow): w is UsableWindow {
  return Boolean(w.app) && typeof w.title === "string" && !w.blocked && !w.self;
}

export function confirmResultTarget(
  data: Record<string, unknown> | undefined,
  expected: (Omit<DesktopTarget, "app"> & { app?: string }) | undefined,
  policy: TargetPolicy,
  opts: { requireWindowId?: boolean } = {},
): DesktopTarget {
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const cliApp = text(data?.app) ?? text(data?.app_name);
  const cliBundle = text(data?.bundle_id) ?? text(data?.bundleId);
  const win = data?.window && typeof data.window === "object" ? (data.window as { id?: unknown; title?: unknown }) : undefined;
  const flatId = data?.window_id;
  const rawId = win?.id ?? flatId;
  const cliWindowId = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : undefined;
  const cliTitle = typeof win?.title === "string" ? win.title : typeof data?.window === "string" ? data.window : undefined;

  const app = expected?.app ?? cliApp;
  if (!app) {
    throw new Error(`Could not determine which app this came from, so nothing was read. ${LIST_WINDOWS_FIRST}`);
  }
  const expectedLabel = expected?.app ?? expected?.windowId ?? app;
  if (opts.requireWindowId && expected?.windowId && !cliWindowId) {
    throw new Error(`Desktop helper omitted window identity for ${cleanText(expectedLabel, 60)}, so nothing was read. ${LIST_WINDOWS_FIRST}`);
  }
  if (expected) {
    const sameApp =
      expected.bundleId && cliBundle
        ? expected.bundleId.toLowerCase() === cliBundle.toLowerCase()
        : !expected.app || !cliApp || normalizeAppName(cliApp) === normalizeAppName(expected.app);
    const normWinId = (id: string) => id.trim().replace(/^w-/, "");
    const sameWindow = !expected.windowId || !cliWindowId || normWinId(cliWindowId) === normWinId(expected.windowId);
    if (!sameApp || !sameWindow) {
      throw new Error(
        `Asked for ${cleanText(expectedLabel, 60)} but agent-desktop answered for ${cleanText(cliApp ?? "another window", 60)}, so nothing was read. ${LIST_WINDOWS_FIRST}`,
      );
    }
  }
  const bundleId = cliBundle ?? expected?.bundleId;
  if (
    isBlockedBundleId(bundleId, policy.extraBlocked) ||
    isBlockedBundleId(expected?.bundleId, policy.extraBlocked) ||
    isBlockedAppName(app, policy.extraBlocked) ||
    isBlockedAppName(cliApp, policy.extraBlocked)
  ) {
    throw new Error(blockedReason(app));
  }
  const windowTitle = cliTitle ?? expected?.windowTitle;
  if (isUnswitchWindowTitle(windowTitle, policy.ownPorts)) throw new Error(OWN_WINDOW_REASON);
  const selfTabActive = windowTitle === SELF_TAB_WINDOW_TITLE || (!cliTitle && expected?.selfTabActive === true);
  return {
    app,
    bundleId,
    windowId: cliWindowId ?? expected?.windowId,
    windowTitle,
    ...(selfTabActive ? { selfTabActive: true } : {}),
    ...(expected?.bounds ? { bounds: expected.bounds } : {}),
  };
}

export interface SafeBrowserTab {
  refId: string;
  name: string;
}

const QUALIFIED_REF_RE = /^@[A-Za-z0-9:_-]{1,100}$/;
const browserRole = (role?: string) => String(role ?? "").trim().toLowerCase().replace(/^ax/, "").replace(/[_ -]/g, "");
const PAGE_CONTENT_ROLES = new Set(["webarea", "document", "tabpanel", "page"]);
const SKIP_NON_TAB_CONTAINERS = new Set([
  ...PAGE_CONTENT_ROLES, "dialog", "alertdialog", "systemdialog", "sheet", "popover", "alert",
  "form", "menu", "menubar", "main", "article", "navigation", "banner", "complementary",
  "contentinfo", "region", "search", "table", "outline", "listbox", "tree", "grid",
]);
const TAB_CONTAINER_ROLES = new Set(["tablist", "tabgroup"]);
const TAB_DIRECT_ROLES = new Set(["tab", "tabitem", "tabbutton"]);
const TAB_RADIO_ROLES = new Set(["radiobutton", "radio"]);
const CHROME_PRUNE_ROLES = new Set([...TAB_DIRECT_ROLES, ...TAB_RADIO_ROLES, "menuitem", "button"]);
const TAB_UTILITY_LABEL_RE =
  /^(new tab|close(?: tab)?|search tabs|tab search|all tabs|list all tabs|mute(?: tab| site)?|unmute(?: tab| site)?|pin(?: tab)?|unpin(?: tab)?|reload|refresh|back|forward)$/i;

export const isBrowserTabUtilityLabel = (label: string): boolean => TAB_UTILITY_LABEL_RE.test(label);

export function isBrowserTabRole(role?: string, subrole?: string): boolean {
  const r = browserRole(role);
  return TAB_DIRECT_ROLES.has(r) || TAB_RADIO_ROLES.has(r) || browserRole(subrole) === "tabbutton";
}

function nodeRefId(node: ADNode): string | undefined {
  const raw = typeof node.ref_id === "string" ? node.ref_id : typeof node.ref === "string" ? node.ref : "";
  return QUALIFIED_REF_RE.test(raw) ? raw : undefined;
}

function nodeRawLabel(node: ADNode): string {
  for (const cand of [node.name, node.title, node.label, node.description]) {
    if (typeof cand === "string" && cand.trim()) return cand.trim();
  }
  return "";
}

function nodeMentionsUnswitch(node: ADNode, policy: TargetPolicy): boolean {
  for (const field of [node.name, node.title, node.label, node.description, node.value]) {
    if (typeof field === "string" && isUnswitchWindowTitle(field, policy.ownPorts)) return true;
  }
  return false;
}

function nodeStates(node: ADNode): string[] {
  return Array.isArray(node.states) ? node.states.map((s) => String(s).toLowerCase()) : [];
}

function isTabSelected(node: ADNode, states: readonly string[]): boolean {
  return states.includes("selected") || states.includes("checked") || String(node.value ?? "").trim() === "1";
}

function isUnavailableTab(states: readonly string[]): boolean {
  return states.some((state) => ["disabled", "unavailable", "secure", "protected"].includes(state));
}

// Chrome compact snapshots can flatten a tab group. A plain radio then needs
// an explicit tab in the same uninterrupted run of sibling radios and tabs.
function browserTabNodes(tree: ADNode | ADNode[] | undefined): Set<ADNode> {
  const tabs = new Set<ADNode>();
  const visit = (siblings: ADNode[], depth: number, inTabContainer: boolean) => {
    if (depth > 24) return;
    let anchored = false;
    const pending: ADNode[] = [];
    for (const node of siblings) {
      const role = browserRole(node?.role);
      const subrole = browserRole(node?.subrole);
      const skipped = SKIP_NON_TAB_CONTAINERS.has(role) || SKIP_NON_TAB_CONTAINERS.has(subrole);
      const explicit = TAB_DIRECT_ROLES.has(role) || subrole === "tabbutton";
      if (!skipped && (explicit || TAB_RADIO_ROLES.has(role))) {
        if (explicit) {
          anchored = true;
          for (const radio of pending) tabs.add(radio);
          pending.length = 0;
        }
        if (anchored || inTabContainer) tabs.add(node);
        else pending.push(node);
        continue;
      }
      anchored = false;
      pending.length = 0;
      if (!skipped && Array.isArray(node?.children)) {
        visit(node.children, depth + 1, inTabContainer || TAB_CONTAINER_ROLES.has(role));
      }
    }
  };
  if (tree) visit(Array.isArray(tree) ? tree : [tree], 0, false);
  return tabs;
}

/**
 * Extracts ONLY safe non-Unswitch browser tab items from a browser window's AX tree while
 * discarding the entire web page (`webarea`/`document`), toolbar controls, and any Unswitch tab.
 */
export function extractSafeBrowserTabs(
  tree: ADNode | ADNode[] | undefined,
  policy: TargetPolicy,
  opts: { excludeSelected?: boolean } = {},
): SafeBrowserTab[] {
  const excludeSelected = opts.excludeSelected ?? true;
  const out: SafeBrowserTab[] = [];
  const seenRefs = new Set<string>();

  for (const node of browserTabNodes(tree)) {
    if (out.length >= 120) break;
    const refId = nodeRefId(node);
    const states = nodeStates(node);
    const cleanLabel = scrubCardNumbers(cleanText(nodeRawLabel(node), 120));
    if (refId && !seenRefs.has(refId) && !isUnavailableTab(states) &&
        (!excludeSelected || !isTabSelected(node, states)) && cleanLabel &&
        !nodeMentionsUnswitch(node, policy) && !TAB_UTILITY_LABEL_RE.test(cleanLabel)) {
      seenRefs.add(refId);
      out.push({ refId, name: cleanLabel });
    }
  }
  return out;
}

/** Builds a clean synthetic AX tree exposing ONLY safe non-Unswitch tabs (zero page content). */
export function buildTabStripOnlyTree(tabs: readonly SafeBrowserTab[]): ADNode {
  if (!tabs.length) {
    return {
      role: "window",
      name: "No other open tabs in this browser window (active tab is protected)",
      children: [],
    };
  }
  return {
    role: "window",
    name: "Browser window — active tab is protected; click one of the other open tabs below to switch to it",
    children: [
      {
        role: "tablist",
        name: "Other open tabs",
        children: tabs.map((tab) => ({ ref_id: tab.refId, role: "tab", name: tab.name })),
      },
    ],
  };
}

/**
 * Strips any Unswitch tab/chrome controls outside `webarea`/`document` from a normal browser
 * snapshot and collects the refs of surviving non-Unswitch tabs so tab switches remain verifiable.
 */
export function pruneUnswitchBrowserChrome(
  tree: ADNode | ADNode[] | undefined,
  policy: TargetPolicy,
): { tree: ADNode | ADNode[] | undefined; prunedUnswitchTab: boolean; safeTabRefs: Map<string, string> } {
  let prunedUnswitchTab = false;
  const safeTabRefs = new Map<string, string>();
  const tabs = browserTabNodes(tree);

  const transform = (node: ADNode, depth: number, inTabContainer: boolean): ADNode | null => {
    if (depth > 60) return node;
    const role = browserRole(node.role);
    // Inside web page content of a verified non-Unswitch tab: preserve page DOM as-is.
    if (PAGE_CONTENT_ROLES.has(role)) return node;

    const isTab = tabs.has(node);
    if ((isTab || CHROME_PRUNE_ROLES.has(role) || inTabContainer) && nodeMentionsUnswitch(node, policy)) {
      prunedUnswitchTab = true;
      return null;
    }

    if (isTab) {
      const refId = nodeRefId(node);
      const states = nodeStates(node);
      const cleanLabel = scrubCardNumbers(cleanText(nodeRawLabel(node), 120));
      if (refId && !isUnavailableTab(states) && cleanLabel && !TAB_UTILITY_LABEL_RE.test(cleanLabel)) {
        safeTabRefs.set(refId, cleanLabel);
      }
    }

    if (!Array.isArray(node.children)) return node;
    const nextInTabContainer = inTabContainer || TAB_CONTAINER_ROLES.has(role);
    const kept: ADNode[] = [];
    for (const child of node.children) {
      if (!child || typeof child !== "object") continue;
      const next = transform(child, depth + 1, nextInTabContainer);
      if (next) kept.push(next);
    }
    return { ...node, children: kept };
  };

  if (Array.isArray(tree)) {
    const kept: ADNode[] = [];
    for (const item of tree) {
      if (!item || typeof item !== "object") continue;
      const next = transform(item, 0, false);
      if (next) kept.push(next);
    }
    return { tree: kept, prunedUnswitchTab, safeTabRefs };
  }
  if (tree && typeof tree === "object") {
    return { tree: transform(tree, 0, false) ?? undefined, prunedUnswitchTab, safeTabRefs };
  }
  return { tree, prunedUnswitchTab, safeTabRefs };
}

/** Strips any Unswitch tab matches from a browser `find` result. */
export function pruneUnswitchBrowserFindMatches(
  matches: unknown,
  policy: TargetPolicy,
): { matches: unknown; prunedUnswitchTab: boolean } {
  let prunedUnswitchTab = false;
  if (!Array.isArray(matches)) return { matches, prunedUnswitchTab };
  const kept: unknown[] = [];
  for (const item of matches) {
    if (!item || typeof item !== "object") {
      kept.push(item);
      continue;
    }
    const node = item as ADNode;
    const role = browserRole(node.role);
    const isTabRole = isBrowserTabRole(role, node.subrole);
    if ((isTabRole || role === "menuitem") && nodeMentionsUnswitch(node, policy)) {
      prunedUnswitchTab = true;
      continue;
    }
    // A flat result has no browser-chrome ancestry. Keep its ref bound to the page.
    kept.push(item);
  }
  return { matches: kept, prunedUnswitchTab };
}

function normalizeBrowserTitle(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function stripBrowserWindowSuffix(windowTitle: string, appName?: string): string {
  let t = normalizeBrowserTitle(windowTitle);
  const app = appName ? normalizeBrowserTitle(appName) : "";
  if (app) {
    for (const sep of [" - ", " — ", " – "]) {
      const idx = t.lastIndexOf(sep + app);
      if (idx > 0) {
        t = t.slice(0, idx).trim();
        break;
      }
    }
  }
  return t;
}

/**
 * Matches a previously approved non-Unswitch browser tab title (or full browser window title)
 * against the live safe tab list. Fails closed (returns `null`) if zero or multiple tabs match,
 * or if either side resembles Unswitch.
 */
export function matchBrowserTab(
  tabs: readonly SafeBrowserTab[],
  expectedTitle: string,
  appName: string | undefined,
  policy: TargetPolicy,
): SafeBrowserTab | null {
  if (!expectedTitle || isUnswitchWindowTitle(expectedTitle, policy.ownPorts)) return null;
  const fullNorm = normalizeBrowserTitle(expectedTitle);
  const baseNorm = stripBrowserWindowSuffix(expectedTitle, appName);
  if (!baseNorm) return null;

  const safeTabs = tabs.filter((t) => t.name && !isUnswitchWindowTitle(t.name, policy.ownPorts));
  const exact = safeTabs.filter((t) => {
    const tn = normalizeBrowserTitle(t.name);
    const tb = stripBrowserWindowSuffix(t.name, appName);
    return tn === fullNorm || tn === baseNorm || tb === baseNorm;
  });
  if (exact.length === 1) return exact[0] ?? null;
  if (exact.length > 1) return null;

  const prefix = safeTabs.filter((t) => {
    const tn = normalizeBrowserTitle(t.name);
    if (Math.min(tn.length, baseNorm.length) < 4) return false;
    return (
      baseNorm.startsWith(tn + " - ") ||
      baseNorm.startsWith(tn + " — ") ||
      baseNorm.startsWith(tn + " – ") ||
      tn.startsWith(baseNorm + " - ") ||
      tn.startsWith(baseNorm + " — ") ||
      tn.startsWith(baseNorm + " – ")
    );
  });
  return prefix.length === 1 ? prefix[0] ?? null : null;
}
