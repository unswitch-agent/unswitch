import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { brandCopy, ownPorts } from "../../shared/brand.ts";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import { buildLinuxLaunchCommand, resolveInstalledLinuxApp } from "./linux-desktop.ts";
import type { WinHostBridge, WinHostExecResult } from "./win-host-bridge.ts";
import {
  buildTabStripOnlyTree,
  bundleIdsByPid,
  confirmResultTarget,
  extractSafeBrowserTabs,
  isUsableWindow,
  matchBrowserTab,
  parseADResult,
  parseWindowBounds,
  parseWindowList,
  pruneUnswitchBrowserChrome,
  pruneUnswitchBrowserFindMatches,
  renderSnapshotTree,
  type ADNode,
  type DesktopTarget,
  type SafeBrowserTab,
  type WindowBounds,
} from "../desktop/agent-desktop-parse.ts";
import {
  isBlockedAppName,
  isBlockedBundleId,
  isBrowserApp,
  isUnswitchWindowTitle,
  normalizeAppName,
  SELF_TAB_WINDOW_TITLE,
} from "../desktop/guardrails.ts";
import { MAX_STANDARD_BODY_BYTES } from "../security/http-gateway.ts";
import { spawnWrapped, wrapComputerUseCommand, type WrappedSpawn } from "../security/process-sandbox.ts";
import { brokerDirectory } from "../store/private.ts";
import { desktopScope } from "./desktop-state.ts";
import { desktopCommand } from "./desktop-command.ts";
import type { HostPermissions } from "./host-permissions.ts";
import type { ApprovedSpawn } from "./spawn-policy.ts";
import {
  clipDialogField,
  desktopErrorMessage,
  desktopTargetKey,
  equalDesktopApp,
  inventoryError,
  isExclusivelyFocused,
  MAC_APP_INVENTORY_SCRIPT,
  MAC_LOOKUP_APP_SCRIPT,
  matchTargetApps,
  parseMacAppsData,
  refuseDesktopTarget,
  SAFE_DETAIL_KINDS,
  sanitizeDesktopPayload,
  toScreenXY,
  verifySnapshotIdentity,
} from "./desktop-inventory.ts";

export { inventoryError, isExclusivelyFocused };

type Profile = Extract<ApprovedSpawn, { kind: "computer-use" }>;
type ScopeRef = { target: DesktopTarget; readonly: boolean; tabLabel?: string; tabSwitchOnly?: boolean };
type Scope = {
  observation: boolean;
  abort: AbortController;
  fullControl: boolean;
  revision: number;
  expires: number;
  grants: Map<string, number>;
  refs: Map<string, ScopeRef>;
  selfTabWindows: Set<string>;
  selfTabApps: Set<string>;
  session?: string;
};
const lifetime = 10 * 60_000;
const inputGrantLifetime = 2 * 60_000;
const refuse = refuseDesktopTarget;
const key = desktopTargetKey;
const equalApp = equalDesktopApp;
const exec = promisify(execFile);

/** Splits `operate` verbs into distinct grant classes so benign focus/clicks never silently authorize typing, key chords, or launching. */
export const DESKTOP_GRANT_CLASSES = ["screenshot", "read", "launch", "focus", "input", "interact"] as const;
function grantClass(verb: string, access: string): { kind: (typeof DESKTOP_GRANT_CLASSES)[number]; ttl: number; actionText: string } {
  if (verb === "screenshot") return { kind: "screenshot", ttl: lifetime, actionText: "capture unredacted images of" };
  if (access === "read") return { kind: "read", ttl: lifetime, actionText: "read" };
  if (verb === "launch") return { kind: "launch", ttl: inputGrantLifetime, actionText: "launch" };
  if (verb === "focus-window") return { kind: "focus", ttl: lifetime, actionText: "focus" };
  if (["type", "set-value", "clear", "press"].includes(verb)) return { kind: "input", ttl: inputGrantLifetime, actionText: "type or press keys in" };
  return { kind: "interact", ttl: lifetime, actionText: "click and interact with" };
}

/** Only the broker's native observer stream supplies these events. */
export class DesktopEscapeMonitor {
  private listeners = new Set<object>();
  constructor(private readonly stop: () => void) {}
  get ready() { return this.listeners.size > 0; }

  observe(source: object, event: { event?: unknown; ready?: unknown } | null) {
    if (event?.event === "hardware_escape_state") {
      if (event.ready === true) this.listeners.add(source);
      else this.disconnected(source);
    } else if (this.listeners.has(source) && (event?.event === "hardware_escape" || event?.event === "desktop_escape")) {
      this.stop();
    }
  }

  disconnected(source: object) {
    if (this.listeners.delete(source)) this.stop();
  }
}

export class DesktopAuthority {
  private scopes = new Map<string, Scope>();
  private running = new Set<string>();
  private preparations = new Map<ChildProcess, string>();
  private escapeWatched = false;
  /** Timestamp until which macOS skips global `list-windows` after `global_window_inventory_unstable` / `TIMEOUT`. */
  private globalWindowsUnstableUntil = 0;
  constructor(
    private host: HostPermissions,
    private dataDir: string,
    private readonly readInventory?: (verb: "list-apps" | "list-windows") => Promise<Record<string, unknown>>,
    private readonly lookupApp?: (input: string) => Promise<DesktopTarget>,
    private readonly launchApp?: (bundleId: string) => Promise<void>,
    private readonly checkEscape?: (fullControl: boolean) => void,
    private readonly winBridge?: WinHostBridge,
    private readonly isEscapeReady?: () => boolean,
  ) {}
  hasActiveObservationScope(): boolean {
    const now = Date.now();
    this.pruneScopes(now, this.host.revision);
    for (const scope of this.scopes.values()) {
      if (scope.observation && scope.expires > now && scope.revision === this.host.revision) {
        return true;
      }
    }
    return false;
  }
  eraseObservationScopes(): void {
    for (const [id, scope] of this.scopes) {
      if (!scope.observation) continue;
      this.scopes.delete(id);
      scope.abort.abort();
    }
    this.syncWinEscapeWatch();
  }
  private syncWinEscapeWatch(): void {
    if (!this.winBridge?.connected) return;
    const active = this.scopes.size > 0;
    if (active === this.escapeWatched) return;
    this.escapeWatched = active;
    void this.winBridge.setEscapeWatch(active).catch(() => undefined);
  }
  private pruneScopes(now: number, revision: number) {
    for (const [id, scope] of this.scopes) {
      if (scope.expires <= now || scope.revision !== revision) {
        this.scopes.delete(id);
        scope.abort.abort();
      }
    }
    this.syncWinEscapeWatch();
  }
  async begin(chatId: unknown, signal: AbortSignal, observation = false) {
    if (typeof chatId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(chatId)) return refuse();
    const now = Date.now();
    const revision = this.host.revision;
    this.pruneScopes(now, revision);
    if (this.scopes.size >= 64) throw new Error("Too many active desktop sessions.");
    const isNativeLinux = detectHostPlatform() === "linux" && !this.winBridge;
    const linuxFullControlBlocked = isNativeLinux && this.isEscapeReady !== undefined && !this.isEscapeReady();
    const fullControl =
      !observation &&
      !linuxFullControlBlocked &&
      this.host.desktopEnabled &&
      this.host.desktopPolicy.fullControl &&
      !this.host.desktopPolicy.readOnly;
    if (!fullControl) {
      const prompt = observation
        ? `Allow ${brandCopy().name} to observe open non-blocked windows in memory until you stop Fast-Forward?\n\nYou will review all captured text before anything is sent.`
        : `Allow ${brandCopy().name} to list app and window names for this desktop session?\n\nConversation: ` + chatId;
      await this.host.confirmDesktop(prompt, observation);
    }
    signal.throwIfAborted();
    if (!(observation ? this.host.observerPolicy.prompt : this.host.desktopEnabled) || revision !== this.host.revision) return refuse();
    if (!observation) {
      if (this.winBridge) {
        if (!this.winBridge.connected) {
          throw new Error("Windows desktop launcher is not connected.");
        }
        const escapeReady = await this.winBridge.setEscapeWatch(true).catch(() => false);
        if (!escapeReady) {
          this.escapeWatched = false;
          throw new Error("Computer Use needs a working global Escape key on Windows. Check that Unswitch is running from the tray and try again.");
        }
        this.escapeWatched = true;
      }
      this.checkEscape?.(fullControl);
    }
    const id = desktopScope(chatId);
    this.scopes.set(id, {
      observation,
      abort: new AbortController(),
      fullControl,
      revision,
      expires: Date.now() + lifetime,
      grants: new Map(),
      refs: new Map(),
      selfTabWindows: new Set(),
      selfTabApps: new Set(),
    });
    this.syncWinEscapeWatch();
    return id;
  }
  erase(matches: (name: string) => boolean) {
    for (const [id, scope] of this.scopes) {
      if (!matches("ad-" + id)) continue;
      this.scopes.delete(id);
      scope.abort.abort();
    }
    this.syncWinEscapeWatch();
  }
  preparationChildren(matches: (name: string) => boolean = () => true) {
    return [...this.preparations].filter(([, name]) => matches(name)).map(([child]) => child);
  }
  async prepare(p: Profile, requestSignal: AbortSignal) {
    const hostPlatform = detectHostPlatform();
    const cmd = desktopCommand(p.args, hostPlatform);
    const id = p.desktopScope ?? "";
    const revision = this.host.revision;
    if (cmd.access !== "status" && !id) return refuse();
    if (this.running.has(id)) throw new Error("Another desktop operation is active for this conversation.");
    this.running.add(id);
    try {
      const useWinBridge = Boolean(this.winBridge?.connected);
      const options = useWinBridge
        ? { agentDesktopHome: p.agentDesktopHome!, tmpDir: p.tmpDir!, dataDir: this.dataDir }
        : { agentDesktopHome: brokerDirectory(p.agentDesktopHome!), tmpDir: brokerDirectory(p.tmpDir!), dataDir: this.dataDir };
      const wrap = (args: string[]) => {
        if (process.platform === "darwin" && args.length === 1 && args[0] === "list-apps") {
          return wrapComputerUseCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_APP_INVENTORY_SCRIPT], p.env, options);
        }
        const allowScreencapture = args[0] === "screenshot" || (args[0] === "--headed" && args[1] === "screenshot");
        return wrapComputerUseCommand(p.binaryPath, args, p.env, allowScreencapture ? { ...options, allowScreencapture: true } : options);
      };
      const finish = () => { this.running.delete(id); };
      type RemoteDesktopRunner = (stdinBuf: Buffer, remoteSignal: AbortSignal) => Promise<WinHostExecResult>;
      const remoteWrapped = (cmdArgs: string[]): WrappedSpawn => ({ command: p.binaryPath, args: cmdArgs, env: p.env, engine: "none" });
      if (cmd.access === "status") {
        // Require at least one host-approved desktop/observer feature before executing helper status verbs.
        if (!this.host.desktopEnabled && !this.host.observerPolicy.prompt && !this.host.observerPolicy.ghost) {
          throw new Error("Enable Computer Use or Fast-Forward in trusted Settings first.");
        }
        const statusFilter = (output: string, code: number) => {
          const result = parseADResult(output, code);
          if (!result.ok || !result.data) {
            return JSON.stringify({ ok: false, error: { code: result.errorCode ?? "FAILED", message: "Desktop status check did not complete." } }) + "\n";
          }
          const safeData: Record<string, unknown> = {};
          for (const field of ["version", "accessibility", "screen_recording", "screenRecording", "granted", "permissions"]) {
            if (Object.hasOwn(result.data, field)) safeData[field] = result.data[field];
          }
          return JSON.stringify({ ok: true, command: result.command ?? cmd.verb, data: safeData }) + "\n";
        };
        if (useWinBridge) {
          const runRemote: RemoteDesktopRunner = (_stdinBuf, remoteSignal) =>
            this.winBridge!.execAgentDesktop({
              args: p.args,
              timeoutMs: 8_000,
              maxBytes: MAX_STANDARD_BODY_BYTES,
              signal: AbortSignal.any([requestSignal, remoteSignal]),
            });
          return {
            wrapped: remoteWrapped(p.args),
            runRemote,
            finish,
            validate: () => requestSignal.throwIfAborted(),
            filter: statusFilter,
            immediateResult: undefined as string | undefined,
          };
        }
        return {
          wrapped: wrap(p.args),
          runRemote: undefined as RemoteDesktopRunner | undefined,
          finish,
          validate: () => requestSignal.throwIfAborted(),
          filter: statusFilter,
          immediateResult: undefined as string | undefined,
        };
      }
      const now = Date.now();
      this.pruneScopes(now, revision);
      const scope = this.scopes.get(id);
      if (!scope) return refuse();
      const signal = AbortSignal.any([requestSignal, scope.abort.signal]);
      if (scope.observation && !["list-apps", "list-windows", "snapshot"].includes(cmd.verb)) return refuse();
      const valid = () => {
        signal.throwIfAborted();
        if (!scope.observation) this.checkEscape?.(scope.fullControl);
        if (this.host.revision !== revision || !(scope.observation ? this.host.observerPolicy.prompt : this.host.desktopEnabled) || this.scopes.get(id) !== scope || scope.expires <= Date.now()) refuse();
      };
      valid();
      if (p.env.AGENT_DESKTOP_SESSION && p.env.AGENT_DESKTOP_SESSION !== scope.session) refuse();
      if (cmd.verb === "session" && p.args[1] === "end" && p.args[2] !== scope.session) refuse();
      const settings = this.host.desktopPolicy;
      const policy = { extraBlocked: settings.blocked, ownPorts: ownPorts() };
      if ((cmd.headed && !settings.physical) || (cmd.access === "operate" && settings.readOnly)) refuse();
      const track = (child: ChildProcess) => {
        this.preparations.set(child, "ad-" + id);
        const stop = () => { child.kill("SIGKILL"); };
        signal.addEventListener("abort", stop, { once: true });
        child.once("close", () => {
          this.preparations.delete(child);
          signal.removeEventListener("abort", stop);
        });
        return child;
      };
      const runPreparation = async (wrapped: ReturnType<typeof wrap>, timeoutMs: number, maxBytes: number) => {
        valid();
        const child = track(spawnWrapped(wrapped, { cwd: options.tmpDir, stdio: ["ignore", "pipe", "ignore"] }));
        const chunks: Buffer[] = [];
        let bytes = 0;
        child.stdout!.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBytes) child.kill("SIGKILL");
          else chunks.push(chunk);
        });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
        try {
          const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
          valid();
          return { code, timedOut, output: Buffer.concat(chunks).toString("utf8") };
        } finally { clearTimeout(timer); }
      };
      const runHelper = async (helperArgs: string[], timeoutMs: number) => {
        if (useWinBridge) {
          valid();
          const res = await this.winBridge!.execAgentDesktop({
            args: helperArgs,
            scope: id || undefined,
            session: scope?.session,
            timeoutMs,
            maxBytes: MAX_STANDARD_BODY_BYTES,
            signal,
          });
          valid();
          return { code: res.code, timedOut: res.timedOut, res: parseADResult(res.stdout, res.code) };
        }
        const { code, timedOut, output } = await runPreparation(wrap(helperArgs), timeoutMs, MAX_STANDARD_BODY_BYTES);
        return { code, timedOut, res: parseADResult(output, code ?? 1) };
      };
      const hasTargetedAppMatch = (appsData: Record<string, unknown>, targetHint?: { app?: string; windowId?: string }) => {
        const { apps, windowOwners } = parseMacAppsData(appsData);
        return matchTargetApps(apps, windowOwners, targetHint).length > 0;
      };
      const listWindowsPerApp = async (
        appsData: Record<string, unknown>,
        targetHint?: { app?: string; windowId?: string },
      ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; errorCode?: string }> => {
        const { apps, windowOwners, windowBounds } = parseMacAppsData(appsData);
        const frontmostPid = typeof appsData.frontmost_pid === "number" ? appsData.frontmost_pid : -1;
        const layer0Pids = new Set<number>(
          Array.isArray(appsData.layer0_pids) ? appsData.layer0_pids.filter((x): x is number => typeof x === "number") : [],
        );
        const allLayer0Pids = new Set<number>(
          Array.isArray(appsData.all_layer0_pids) ? appsData.all_layer0_pids.filter((x): x is number => typeof x === "number") : [],
        );

        const safeName = (name: string) => name.length > 0 && !name.startsWith("-") && !/[\0\r\n]/.test(name);
        const isAllowedApp = (a: { bundle_id: string; name: string }) =>
          safeName(a.name) && !isBlockedBundleId(a.bundle_id, settings.blocked) && !isBlockedAppName(a.name, settings.blocked);

        const matched = matchTargetApps(apps, windowOwners, targetHint);
        let selected: typeof apps = [];
        if (matched.length) {
          selected = matched.filter(isAllowedApp);
          if (!selected.length) return { ok: true, data: { windows: [] } };
        }
        if (!selected.length) {
          const onScreen = layer0Pids.size > 0
            ? apps.filter((a) => layer0Pids.has(a.pid))
            : apps.filter((a) => a.policy === 0);
          const offScreen = allLayer0Pids.size > 0
            ? apps.filter((a) => !layer0Pids.has(a.pid) && a.policy === 0 && allLayer0Pids.has(a.pid))
            : [];
          selected = [...onScreen, ...offScreen].filter(isAllowedApp);
        }
        const entries: { name: string; onScreen: boolean }[] = [];
        const seenNames = new Set<string>();
        for (const a of selected) {
          if (seenNames.has(a.name)) continue;
          seenNames.add(a.name);
          entries.push({ name: a.name, onScreen: layer0Pids.size === 0 || layer0Pids.has(a.pid) || Boolean(targetHint) });
        }
        if (!entries.length) return { ok: true, data: { windows: [] } };

        const merged: Record<string, unknown>[] = [];
        const seenIds = new Set<string>();
        let succeededApps = 0;
        let sawPermDenied = false;
        let sawTimeout = false;

        const CONCURRENCY = 4;
        for (let i = 0; i < entries.length; i += CONCURRENCY) {
          valid();
          const batch = entries.slice(i, i + CONCURRENCY);
          const outcomes = await Promise.all(
            batch.map(({ name, onScreen }) =>
              runHelper(
                ["list-windows", "--app", name, "--timeout-ms", onScreen ? "3000" : "1200"],
                onScreen ? 4500 : 2000,
              ),
            ),
          );
          for (const { code, timedOut, res } of outcomes) {
            if (code === 0 && res.ok && res.data) {
              succeededApps++;
              const rows = Array.isArray(res.data)
                ? res.data
                : Array.isArray((res.data as { windows?: unknown }).windows)
                  ? ((res.data as { windows: unknown[] }).windows)
                  : [];
              for (const item of rows) {
                if (!item || typeof item !== "object") continue;
                const w = item as Record<string, unknown>;
                const wid = typeof w.id === "string" || typeof w.id === "number" ? String(w.id) : "";
                if (wid && seenIds.has(wid)) continue;
                if (wid) seenIds.add(wid);
                const wPid = typeof w.pid === "number" ? w.pid : -1;
                const rawFocused = w.is_focused === true || w.focused === true;
                const focused = rawFocused && (frontmostPid <= 0 || wPid === frontmostPid);
                const resolvedBounds = parseWindowBounds(w.bounds) ?? (wid ? parseWindowBounds(windowBounds[wid]) : undefined);
                merged.push({ ...w, is_focused: focused, focused, ...(resolvedBounds ? { bounds: resolvedBounds } : {}) });
              }
            } else if (res.errorCode === "PERM_DENIED") {
              sawPermDenied = true;
            } else if (timedOut || res.errorCode === "TIMEOUT" || res.errorCode === "APP_UNRESPONSIVE") {
              sawTimeout = true;
            }
          }
        }
        if (succeededApps > 0) return { ok: true, data: { windows: merged } };
        return { ok: false, errorCode: sawPermDenied ? "PERM_DENIED" : sawTimeout ? "TIMEOUT" : "FAILED" };
      };
      const inventory = async (verb: "list-apps" | "list-windows", appsData?: Record<string, unknown>, targetHint?: { app?: string; windowId?: string }) => {
        if (this.readInventory) {
          const data = await this.readInventory(verb);
          valid();
          return data;
        }
        if (verb === "list-apps") {
          const { code, timedOut, res } = await runHelper(["list-apps"], 8000);
          if (code !== 0 || !res.ok || !res.data) {
            throw new Error(inventoryError(verb, timedOut ? "TIMEOUT" : res.errorCode));
          }
          return res.data;
        }
        // On macOS, agent-desktop's global `list-windows` can fail with `TIMEOUT`
        // (`global_window_inventory_unstable` / `global_window_owner_churn`) whenever any
        // unrelated background process churns. Fast-path targeted lookups directly to the target app
        // and fast-fail global sweeps to per-app `list-windows --app <name>`.
        if (process.platform === "darwin" && appsData) {
          if (hasTargetedAppMatch(appsData, targetHint)) {
            const targeted = await listWindowsPerApp(appsData, targetHint);
            if (targeted.ok) return targeted.data;
            throw new Error(inventoryError("list-windows", targeted.errorCode));
          }
          if (this.globalWindowsUnstableUntil <= Date.now()) {
            const probe = await runHelper(["list-windows", "--timeout-ms", "1500"], 3500);
            if (probe.code === 0 && probe.res.ok && probe.res.data) return probe.res.data;
            if (probe.res.errorCode === "PERM_DENIED") {
              throw new Error(inventoryError("list-windows", "PERM_DENIED"));
            }
            if (!probe.timedOut && probe.res.errorCode !== "TIMEOUT" && probe.res.errorCode !== "APP_UNRESPONSIVE") {
              throw new Error(inventoryError("list-windows", probe.res.errorCode));
            }
            this.globalWindowsUnstableUntil = Date.now() + 60_000;
          }
          const fallback = await listWindowsPerApp(appsData, targetHint);
          if (fallback.ok) return fallback.data;
          throw new Error(inventoryError("list-windows", fallback.errorCode));
        }
        const { code, timedOut, res } = await runHelper(["list-windows"], 8000);
        if (code !== 0 || !res.ok || !res.data) {
          throw new Error(inventoryError(verb, timedOut ? "TIMEOUT" : res.errorCode));
        }
        return res.data;
      };
      const windows = async (targetHint?: { app?: string; windowId?: string }) => {
        const apps = await inventory("list-apps");
        return parseWindowList(await inventory("list-windows", apps, targetHint), policy, bundleIdsByPid(apps), {
          allowNonMacFallback: hostPlatform !== "darwin",
        });
      };
      const ref = cmd.ref ? scope.refs.get(cmd.ref) : undefined;
      const toRefEntry = cmd.toRef ? scope.refs.get(cmd.toRef) : undefined;
      const prior = ref?.target;
      const toPrior = toRefEntry?.target;
      if (ref?.readonly && ["set-value", "type", "clear"].includes(cmd.verb)) refuse();
      if (ref?.tabSwitchOnly && cmd.verb !== "click") refuse();
      if (toRefEntry?.tabSwitchOnly) refuse();
      if (cmd.ref && !prior) refuse();
      if (cmd.toRef && !toPrior) refuse();
      if (prior && toPrior && key(prior) !== key(toPrior)) refuse();

      const buildWindowListPayload = (parsed: ReturnType<typeof parseWindowList>) => {
        const usable: Record<string, unknown>[] = [];
        const selfAppSet = new Set<string>();
        for (const w of parsed) {
          if (w.blocked || !w.app || !w.bundleId) continue;
          if (w.self) {
            selfAppSet.add(w.app);
            // Multi-tab browsers may host Unswitch in one tab alongside other user tabs:
            // keep the window addressable by window_id with a sanitized placeholder title so
            // Computer Use can list/switch to its non-Unswitch tabs without touching the Unswitch tab.
            if (w.id && isBrowserApp(w.app, w.bundleId)) {
              scope.selfTabWindows.add(w.id);
              scope.selfTabApps.add(normalizeAppName(w.app));
              usable.push({
                id: w.id,
                app: w.app,
                bundle_id: w.bundleId,
                title: SELF_TAB_WINDOW_TITLE,
                focused: w.focused,
                self_tab_active: true,
              });
            }
            continue;
          }
          if (isUsableWindow(w)) {
            usable.push({ id: w.id, app: w.app, bundle_id: w.bundleId, title: w.title, focused: w.focused, ...(w.bounds ? { bounds: w.bounds } : {}) });
          }
        }
        const selfApps = [...selfAppSet];
        return { windows: usable, ...(selfApps.length ? { self_apps: selfApps } : {}) };
      };

      const sleepMs = (ms: number) =>
        new Promise<void>((resolveWait, rejectWait) => {
          if (signal.aborted) return rejectWait(new Error("Desktop operation aborted."));
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolveWait();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            rejectWait(new Error("Desktop operation aborted."));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });

      const findLiveBrowserTab = async (
        windowId: string,
        expectedTitle: string,
        appName: string,
        excludeSelected: boolean,
      ): Promise<SafeBrowserTab | null> => {
        const snap = await runHelper(["snapshot", "-i", "--compact", "--timeout-ms", "8000", "--app", appName, "--window-id", windowId], 12000);
        if (snap.code !== 0 || !snap.res.ok || !snap.res.data) return null;
        if (!verifySnapshotIdentity(snap.res.data, windowId, appName)) return null;
        const rawTree = (snap.res.data.tree ?? snap.res.data.nodes ?? snap.res.data.root) as ADNode | ADNode[] | undefined;
        const tabs = extractSafeBrowserTabs(rawTree, policy, { excludeSelected });
        return matchBrowserTab(tabs, expectedTitle, appName, policy);
      };

      const restoreApprovedBrowserTab = async (
        windowId: string,
        expectedTitle: string,
        appName: string,
        bundleId: string,
      ) => {
        if (!isBrowserApp(appName, bundleId) || !expectedTitle || expectedTitle === SELF_TAB_WINDOW_TITLE || isUnswitchWindowTitle(expectedTitle, policy.ownPorts)) {
          return null;
        }
        const matchedTab = await findLiveBrowserTab(windowId, expectedTitle, appName, true);
        if (!matchedTab) return null;
        const clicked = await runHelper(["click", matchedTab.refId], 8000);
        if (clicked.code !== 0 || !clicked.res.ok) return null;
        for (let attempt = 0; attempt < 8; attempt++) {
          valid();
          const refreshed = await windows({ app: appName, windowId });
          const live = refreshed.find(
            (item) => isUsableWindow(item) && item.id === windowId && item.bundleId === bundleId && item.title === expectedTitle,
          );
          if (live && isUsableWindow(live)) return { listed: refreshed, window: live };
          if (attempt < 7) await sleepMs(150);
        }
        return null;
      };

      const resolveInstalledApp = async (input: string): Promise<DesktopTarget> => {
        if (this.lookupApp) return this.lookupApp(input);
        if (useWinBridge) {
          const found = await this.winBridge!.lookupApp(input);
          if (!found) return refuse();
          return found;
        }
        if (process.platform === "linux") {
          const found = resolveInstalledLinuxApp(input, settings.blocked);
          if (!found) return refuse();
          return found;
        }
        if (process.platform !== "darwin") return refuse();
        // Run model-influenced app lookup inside the confined Computer Use sandbox with read-only access
        // restricted strictly to `Contents/Info.plist` files inside macOS Applications directories.
        const wrappedLookup = wrapComputerUseCommand(
          "/usr/bin/osascript",
          ["-l", "JavaScript", "-e", MAC_LOOKUP_APP_SCRIPT, "--", input],
          { PATH: "/usr/bin:/bin" },
          { ...options, allowAppInfoPlistRead: true },
        );
        const { code, output } = await runPreparation(wrappedLookup, 4_000, 8192);
        if (code !== 0) return refuse();
        const [bundleId, app] = JSON.parse(output);
        if (typeof app !== "string" || typeof bundleId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/.test(bundleId)) return refuse();
        return { app, bundleId };
      };

      let tabStripOnly = false;
      let rewrittenRef: string | undefined;
      const resolve = async (): Promise<DesktopTarget> => {
        tabStripOnly = false;
        rewrittenRef = undefined;
        if (cmd.verb === "launch") {
          const t = await resolveInstalledApp(cmd.app!);
          if (isBlockedAppName(t.app, settings.blocked) || isBlockedBundleId(t.bundleId, settings.blocked)) return refuse();
          return t;
        }
        const listed = await windows({ app: cmd.app ?? prior?.app ?? toPrior?.app, windowId: cmd.window ?? prior?.windowId ?? toPrior?.windowId });
        if (cmd.verb === "wait" && cmd.app && listed.some(w => !isUsableWindow(w)
          && (!w.app || normalizeAppName(w.app) === normalizeAppName(cmd.app!) || w.bundleId === cmd.app))) refuse();
        const matches = listed.filter(isUsableWindow).filter(w => w.id && w.bundleId && (!cmd.window || cmd.window === w.id)
          && (!cmd.app || equalApp(cmd.app, w))
          && (!prior || (w.id === prior.windowId && w.bundleId === prior.bundleId && w.title === prior.windowTitle))
          && (!toPrior || (w.id === toPrior.windowId && w.bundleId === toPrior.bundleId && w.title === toPrior.windowTitle)));
        const w = matches[0];
        if (matches.length === 1 && w) {
          if ((cmd.headed || cmd.requiresFocus) && cmd.verb !== "focus-window" && !isExclusivelyFocused(listed, w)) return refuse();
          const hasSelfSibling =
            listed.some(other => other.self && (
              (!other.app && !other.bundleId) ||
              (other.app ? normalizeAppName(other.app) === normalizeAppName(w.app) : false) ||
              (Boolean(w.bundleId) && Boolean(other.bundleId) && other.bundleId!.toLowerCase() === w.bundleId!.toLowerCase())
            )) ||
            (Boolean(w.id) && scope.selfTabWindows.has(w.id!)) ||
            scope.selfTabApps.has(normalizeAppName(w.app));
          if ((cmd.verb === "press" || (cmd.headed && ["type", "set-value", "clear"].includes(cmd.verb))) && hasSelfSibling) {
            return refuse();
          }
          return { app: w.app, bundleId: w.bundleId, windowId: w.id, windowTitle: w.title, ...(w.bounds ? { bounds: w.bounds } : {}) };
        }

        // Tab-level Unswitch protection for multi-tab browser windows:
        // Only the Unswitch tab itself is blocked — never the user's other tabs in the same browser window.
        const browserSelfMatches = listed.filter(
          (w) =>
            !w.blocked &&
            w.self &&
            w.id &&
            w.app &&
            w.bundleId &&
            isBrowserApp(w.app, w.bundleId) &&
            (!cmd.window || cmd.window === w.id) &&
            (!cmd.app || equalApp(cmd.app, { app: w.app, bundleId: w.bundleId })) &&
            (!prior || (w.id === prior.windowId && w.bundleId === prior.bundleId)),
        );

        // 1) Snapshot on a browser window whose active tab is Unswitch: return ONLY non-Unswitch tab refs.
        const selfBrowserWin = browserSelfMatches[0];
        if (
          cmd.verb === "snapshot" &&
          !scope.observation &&
          !cmd.headed &&
          !cmd.ref &&
          !cmd.app &&
          Boolean(cmd.window) &&
          (!cmd.surface || cmd.surface === "window") &&
          browserSelfMatches.length === 1 &&
          selfBrowserWin
        ) {
          scope.selfTabWindows.add(selfBrowserWin.id!);
          scope.selfTabApps.add(normalizeAppName(selfBrowserWin.app!));
          tabStripOnly = true;
          return { app: selfBrowserWin.app!, bundleId: selfBrowserWin.bundleId, windowId: selfBrowserWin.id, windowTitle: SELF_TAB_WINDOW_TITLE };
        }

        // 2) Clicking a verified non-Unswitch browser tab ref (leaves the Unswitch tab or switches tabs cleanly).
        if (
          cmd.verb === "click" &&
          !cmd.headed &&
          ref?.tabLabel &&
          !isUnswitchWindowTitle(ref.tabLabel, policy.ownPorts) &&
          prior?.windowId &&
          prior.bundleId &&
          isBrowserApp(prior.app, prior.bundleId)
        ) {
          const liveWin = listed.find((w) => !w.blocked && w.id === prior.windowId && w.bundleId === prior.bundleId && w.app);
          if (!liveWin || !liveWin.app || !liveWin.id || !liveWin.bundleId) return refuse();
          if (liveWin.self) {
            scope.selfTabWindows.add(liveWin.id);
            scope.selfTabApps.add(normalizeAppName(liveWin.app));
          }
          if (liveWin.self && prior.windowTitle === SELF_TAB_WINDOW_TITLE) {
            return { app: liveWin.app, bundleId: liveWin.bundleId, windowId: liveWin.id, windowTitle: SELF_TAB_WINDOW_TITLE };
          }
          const matchedTab = await findLiveBrowserTab(liveWin.id, ref.tabLabel, liveWin.app, liveWin.self);
          if (!matchedTab) return refuse();
          rewrittenRef = matchedTab.refId;
          return {
            app: liveWin.app,
            bundleId: liveWin.bundleId,
            windowId: liveWin.id,
            windowTitle: liveWin.self ? SELF_TAB_WINDOW_TITLE : liveWin.title,
          };
        }

        // 3) Approved page action on a non-Unswitch tab when the user switched back to the Unswitch tab to click Approve:
        //    automatically switch the browser window back to the verified approved tab and confirm before dispatch.
        const approvedSelfWin = browserSelfMatches[0];
        if (
          (cmd.access === "operate" || scope.fullControl) &&
          browserSelfMatches.length === 1 &&
          approvedSelfWin &&
          ref &&
          !ref.tabSwitchOnly &&
          prior?.windowTitle &&
          prior.windowTitle !== SELF_TAB_WINDOW_TITLE &&
          !isUnswitchWindowTitle(prior.windowTitle, policy.ownPorts) &&
          !["press", "mouse-click", "drag", "hover", "mouse-wheel"].includes(cmd.verb) &&
          !(cmd.headed && ["type", "set-value", "clear"].includes(cmd.verb))
        ) {
          scope.selfTabWindows.add(approvedSelfWin.id!);
          scope.selfTabApps.add(normalizeAppName(approvedSelfWin.app!));
          const restored = await restoreApprovedBrowserTab(approvedSelfWin.id!, prior.windowTitle, approvedSelfWin.app!, approvedSelfWin.bundleId!);
          if (!restored) return refuse();
          if ((cmd.headed || cmd.requiresFocus) && cmd.verb !== "focus-window" && !isExclusivelyFocused(restored.listed, restored.window)) {
            return refuse();
          }
          return {
            app: restored.window.app,
            bundleId: restored.window.bundleId,
            windowId: restored.window.id,
            windowTitle: restored.window.title,
          };
        }

        return refuse();
      };
      let target: DesktopTarget | undefined;
      let targetBounds: WindowBounds | undefined;
      let args = [...p.args];
      if (cmd.verb === "press" && cmd.normalizedKey) {
        const pressAt = args.indexOf("press");
        if (pressAt < 0 || pressAt + 1 >= args.length) return refuse();
        args[pressAt + 1] = cmd.normalizedKey;
      }
      if (cmd.access === "read" || cmd.access === "operate") {
        target = await resolve();
        targetBounds = target.bounds;
        const cls = grantClass(cmd.verb, cmd.access);
        const permission = JSON.stringify([cls.kind, key({ ...target, bounds: undefined }), !!cmd.headed]);
        const grantExp = scope.grants.get(permission) ?? 0;
        if (!scope.fullControl && !scope.observation && grantExp <= Date.now()) {
          if (scope.grants.size >= 128) refuse();
          const lines: string[] = [];
          if (target.app !== undefined) lines.push(`App: ${clipDialogField(target.app, 80)}`);
          if (target.bundleId !== undefined) lines.push(`Bundle ID: ${clipDialogField(target.bundleId, 80)}`);
          if (target.windowTitle !== undefined) lines.push(`Window title: ${clipDialogField(target.windowTitle, 120)}`);
          const label = lines.join("\n");
          const minutes = Math.round(cls.ttl / 60_000);
          await this.host.confirmDesktop(`Allow this ${brandCopy().name} conversation to ${cls.actionText} the following target for up to ${minutes} minutes?\n\n` + label, scope.observation);
          valid();
          const recheck = await resolve();
          if (key({ ...recheck, bounds: undefined }) !== key({ ...target, bounds: undefined })) refuse();
          targetBounds = recheck.bounds ?? targetBounds;
          scope.grants.set(permission, Date.now() + cls.ttl);
        }
        const pointerCoordVerb = ["mouse-click", "hover", "drag", "mouse-wheel"].includes(cmd.verb);
        if (!pointerCoordVerb) {
          if (!cmd.ref && target.windowId && target.app && ["snapshot", "find", "screenshot", "focus-window", "press"].includes(cmd.verb)) {
            // Always pass BOTH `--app <target.app>` and `--window-id <target.windowId>` so agent-desktop
            // resolves the target directly inside that app's process instead of running a global window
            // inventory sweep (which times out on macOS when any unrelated app churns).
            const appAt = args.indexOf("--app");
            if (appAt >= 0) args.splice(appAt, 2, "--app", target.app);
            else args.push("--app", target.app);
            const winAt = args.indexOf("--window-id");
            if (winAt >= 0) args.splice(winAt, 2, "--window-id", target.windowId);
            else args.push("--window-id", target.windowId);
          } else {
            const appAt = args.indexOf("--app");
            if (appAt >= 0 && target.windowId && cmd.verb !== "wait") args.splice(appAt, 2, "--window-id", target.windowId);
          }
        }
        if (tabStripOnly) {
          const skelAt = args.indexOf("--skeleton");
          if (skelAt >= 0) args.splice(skelAt, 1);
        }
        if (rewrittenRef && cmd.ref) {
          const refAt = args.indexOf(cmd.ref);
          if (refAt >= 0) args[refAt] = rewrittenRef;
        }
        if (cmd.verb === "mouse-click") {
          let pt: { x: number; y: number };
          if (cmd.ref) {
            const boundsRes = await runHelper(["get", cmd.ref, "--property", "bounds"], 5_000);
            valid();
            if (boundsRes.code !== 0 || !boundsRes.res.ok || boundsRes.res.data?.live === false) return refuse();
            const elemBounds = parseWindowBounds(boundsRes.res.data?.bounds ?? boundsRes.res.data?.value);
            if (!elemBounds) return refuse();
            const cx = Math.round(elemBounds.x + elemBounds.width / 2);
            const cy = Math.round(elemBounds.y + elemBounds.height / 2);
            if (targetBounds && (cx < targetBounds.x || cx > targetBounds.x + targetBounds.width || cy < targetBounds.y || cy > targetBounds.y + targetBounds.height)) {
              return refuse();
            }
            pt = { x: cx, y: cy };
          } else if (cmd.relPoint) {
            pt = toScreenXY(targetBounds, cmd.relPoint);
          } else {
            return refuse();
          }
          args = [
            "--headed",
            "mouse-click",
            `--xy=${pt.x},${pt.y}`,
            ...(cmd.button ? ["--button", cmd.button] : []),
            ...(cmd.count ? ["--count", String(cmd.count)] : []),
            ...(cmd.modifiers ?? []).flatMap((m) => ["--modifiers", m]),
          ];
        } else if (cmd.verb === "hover" && cmd.relPoint) {
          const pt = toScreenXY(targetBounds, cmd.relPoint);
          args = ["--headed", "hover", `--xy=${pt.x},${pt.y}`];
        } else if (cmd.verb === "drag") {
          const fromPt = cmd.fromRelPoint ? toScreenXY(targetBounds, cmd.fromRelPoint) : undefined;
          const toPt = cmd.toRelPoint ? toScreenXY(targetBounds, cmd.toRelPoint) : undefined;
          args = [
            "--headed",
            "drag",
            ...(cmd.ref ? ["--from", cmd.ref] : [`--from-xy=${fromPt!.x},${fromPt!.y}`]),
            ...(cmd.toRef ? ["--to", cmd.toRef] : [`--to-xy=${toPt!.x},${toPt!.y}`]),
            ...(cmd.dragOptions?.duration !== undefined ? ["--duration", String(cmd.dragOptions.duration)] : []),
            ...(cmd.dragOptions?.dropDelay !== undefined ? ["--drop-delay", String(cmd.dragOptions.dropDelay)] : []),
            ...(cmd.dragOptions?.timeoutMs !== undefined ? ["--timeout-ms", String(cmd.dragOptions.timeoutMs)] : []),
          ];
        } else if (cmd.verb === "mouse-wheel" && cmd.relPoint && cmd.wheel) {
          const pt = toScreenXY(targetBounds, cmd.relPoint);
          args = [
            "--headed",
            "mouse-wheel",
            `--x=${pt.x}`,
            `--y=${pt.y}`,
            `--dx=${cmd.wheel.dx}`,
            `--dy=${cmd.wheel.dy}`,
          ];
        }
        if (cmd.verb === "launch") {
          args[args.length - 1] = target.bundleId!;
          // The Computer Use Seatbelt profile denies lsopen, so the broker executes `/usr/bin/open -b <bundleId>`
          // directly only after host confirmation and bundle-ID re-verification.
          valid();
          if (this.launchApp) {
            await this.launchApp(target.bundleId!);
          } else if (useWinBridge) {
            await this.winBridge!.launchApp(target.bundleId!);
          } else if (process.platform === "darwin") {
            const opening = exec("/usr/bin/open", ["-b", target.bundleId!], { timeout: 8_000, env: { PATH: "/usr/bin:/bin" } });
            track(opening.child);
            await opening;
          } else if (process.platform === "linux") {
            const launchSpec = buildLinuxLaunchCommand(target.bundleId!);
            const opening = exec(launchSpec.command, launchSpec.args, { timeout: 8_000, env: launchSpec.env });
            track(opening.child);
            await opening;
          } else {
            return refuse();
          }
          valid();
          const immediateResult = JSON.stringify({ ok: true, command: "launch", data: { app: target.app, bundle_id: target.bundleId } }) + "\n";
          return {
            wrapped: remoteWrapped(args),
            runRemote: undefined as RemoteDesktopRunner | undefined,
            finish,
            validate: valid,
            filter: undefined,
            immediateResult,
          };
        }
      }
      if (cmd.verb === "list-windows" && process.platform === "darwin" && !this.readInventory) {
        const appsData = await inventory("list-apps");
        const owners = bundleIdsByPid(appsData);
        try {
          const raw = await inventory("list-windows", appsData);
          valid();
          const parsed = parseWindowList(raw, policy, owners);
          const immediateResult = JSON.stringify({
            ok: true,
            command: "list-windows",
            data: buildWindowListPayload(parsed),
          }) + "\n";
          return {
            wrapped: remoteWrapped(args),
            runRemote: undefined as RemoteDesktopRunner | undefined,
            finish,
            validate: valid,
            filter: undefined,
            immediateResult,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : inventoryError("list-windows");
          const code = /Accessibility/i.test(message) ? "PERM_DENIED" : /Timed out/i.test(message) ? "TIMEOUT" : "FAILED";
          const immediateResult = JSON.stringify({ ok: false, error: { code, message } }) + "\n";
          return {
            wrapped: remoteWrapped(args),
            runRemote: undefined as RemoteDesktopRunner | undefined,
            finish,
            validate: valid,
            filter: undefined,
            immediateResult,
          };
        }
      }
      const owners = cmd.verb === "list-windows" ? bundleIdsByPid(await inventory("list-apps")) : undefined;
      valid();
      const filter = (output: string, code: number) => {
        valid();
        const result = parseADResult(output, code);
        if (!result.ok || !result.data) {
          if (result.errorCode === "INTERNAL") {
            console.warn("[computer-use]", cmd.verb, "INTERNAL (exit", code, ")");
          }
          const message = desktopErrorMessage(cmd.verb, cmd.access, result.errorCode);
          const errorObj: Record<string, unknown> = { code: result.errorCode ?? "FAILED", message };
          // Forward only allowlisted enum retry metadata so --headed fallback works without leaking raw helper text.
          if (result.retrySafe) errorObj.disposition = { retry: "safe" };
          if (typeof result.detailKind === "string" && SAFE_DETAIL_KINDS.has(result.detailKind)) {
            errorObj.details = { kind: result.detailKind };
          }
          return JSON.stringify({ ok: false, error: errorObj }) + "\n";
        }
        let data = result.data;
        if (cmd.verb === "list-windows") {
          const parsed = parseWindowList(data, policy, owners, { allowNonMacFallback: hostPlatform !== "darwin" });
          data = buildWindowListPayload(parsed);
        } else if (cmd.verb === "list-apps") {
          data = {
            apps: Array.isArray(data.apps)
              ? data.apps.filter(
                  (a) =>
                    typeof a?.name === "string" &&
                    a.name.trim() &&
                    !isBlockedBundleId(a?.bundle_id, settings.blocked) &&
                    !isBlockedAppName(a.name, settings.blocked),
                )
              : [],
          };
        } else if (cmd.verb === "session") {
          if (p.args[1] === "end") {
            this.scopes.delete(id);
            this.syncWinEscapeWatch();
          } else if (typeof data.session_id === "string") scope.session = data.session_id;
          else if (typeof data.id === "string") scope.session = data.id;
        } else if (target && tabStripOnly && cmd.verb === "snapshot") {
          if (!target.windowId || !verifySnapshotIdentity(data, target.windowId, target.app)) refuse();
          const rawTree = (data.tree ?? data.nodes ?? data.root) as ADNode | ADNode[] | undefined;
          const safeTabs = extractSafeBrowserTabs(rawTree, policy, { excludeSelected: true });
          for (const [existingRef, entry] of scope.refs) {
            if (entry.target.windowId === target.windowId) scope.refs.delete(existingRef);
          }
          for (const tab of safeTabs) {
            if (scope.refs.size < 4096) {
              scope.refs.set(tab.refId, { target, readonly: true, tabSwitchOnly: true, tabLabel: tab.name });
            }
          }
          data = {
            app: target.app,
            window: { id: target.windowId, title: SELF_TAB_WINDOW_TITLE },
            ...(typeof data.snapshot_id === "string" ? { snapshot_id: data.snapshot_id } : {}),
            complete: true,
            ref_count: safeTabs.length,
            tree: buildTabStripOnlyTree(safeTabs),
          };
        } else if (target && ["screenshot", "snapshot", "find"].includes(cmd.verb)) {
          // `snapshot` always emits `window.id`, so require explicit window identity on snapshot; `find` and
          // `screenshot` in agent-desktop 1.2 omit `window` while still pinning execution to `--window-id`,
          // so confirm any returned target fields against `target` without rejecting their documented schema.
          const confirmed = confirmResultTarget(data, target, policy, { requireWindowId: cmd.verb === "snapshot" && Boolean(target.windowId) });
          if (key(confirmed) !== key(target)) refuse();
          const isBrowser = isBrowserApp(confirmed.app, confirmed.bundleId);
          let safeTabRefs = new Map<string, string>();
          if (isBrowser && cmd.verb === "snapshot") {
            const treeKey = data.tree !== undefined ? "tree" : data.nodes !== undefined ? "nodes" : data.root !== undefined ? "root" : null;
            if (treeKey) {
              const pruned = pruneUnswitchBrowserChrome(data[treeKey] as ADNode | ADNode[] | undefined, policy);
              data = { ...data, [treeKey]: pruned.tree };
              safeTabRefs = pruned.safeTabRefs;
              if (pruned.prunedUnswitchTab) {
                if (confirmed.windowId) scope.selfTabWindows.add(confirmed.windowId);
                scope.selfTabApps.add(normalizeAppName(confirmed.app));
              }
            }
          } else if (isBrowser && cmd.verb === "find") {
            const matchKey = data.matches !== undefined ? "matches" : data.elements !== undefined ? "elements" : data.nodes !== undefined ? "nodes" : null;
            if (matchKey) {
              const pruned = pruneUnswitchBrowserFindMatches(data[matchKey], policy);
              data = { ...data, [matchKey]: pruned.matches };
              if (pruned.prunedUnswitchTab) {
                if (confirmed.windowId) scope.selfTabWindows.add(confirmed.windowId);
                scope.selfTabApps.add(normalizeAppName(confirmed.app));
              }
            }
          }
          if (cmd.verb === "snapshot" && confirmed.windowId) {
            for (const [existingRef, entry] of scope.refs) {
              if (entry.target.windowId === confirmed.windowId) scope.refs.delete(existingRef);
            }
          }
          const tree = data.tree ?? data.matches ?? data.elements ?? data.nodes ?? data.root;
          for (const [refId, meta] of renderSnapshotTree(tree as ADNode[]).refMap) {
            if (meta.secure || meta.disabled) {
              scope.refs.delete(refId);
            } else if (scope.refs.size < 4096) {
              const tabLabel = safeTabRefs.get(refId);
              scope.refs.set(refId, {
                target: confirmed,
                readonly: tabLabel ? true : meta.readonly,
                ...(tabLabel ? { tabLabel } : {}),
              });
            }
          }
          data = sanitizeDesktopPayload(data) as Record<string, unknown>;
        }
        return JSON.stringify({ok: true, command: result.command, data}) + "\n";
      };
      if (useWinBridge) {
        const runRemote: RemoteDesktopRunner = (stdinBuf, remoteSignal) =>
          this.winBridge!.execAgentDesktop({
            args,
            scope: id || undefined,
            session: scope?.session,
            stdinB64: stdinBuf.length ? stdinBuf.toString("base64") : undefined,
            timeoutMs: cmd.verb === "wait" ? 35_000 : 30_000,
            maxBytes: 16 * 1024 * 1024,
            signal: AbortSignal.any([signal, remoteSignal]),
          });
        return {
          wrapped: remoteWrapped(args),
          runRemote,
          finish,
          validate: valid,
          filter,
          immediateResult: undefined as string | undefined,
        };
      }
      return {
        wrapped: wrap(args),
        runRemote: undefined as RemoteDesktopRunner | undefined,
        finish,
        validate: valid,
        filter,
        immediateResult: undefined as string | undefined,
      };
    } catch (error) { this.running.delete(id); throw error; }
  }
}
