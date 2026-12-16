import { execFile, type ChildProcess } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { BRAND, brandCopy, envName, ownPorts } from "../../shared/brand.ts";
import { detectHostPlatform, type HostPlatform } from "../../shared/host-platform.ts";
import { buildLinuxLaunchCommand, resolveInstalledLinuxApp } from "./linux-desktop.ts";
import type { WinHostBridge, WinHostExecResult } from "./win-host-bridge.ts";
import {
  buildTabStripOnlyTree,
  bundleIdsByPid,
  confirmResultTarget,
  extractSafeBrowserTabs,
  isUsableWindow,
  locateAgentDesktopOnHost,
  matchBrowserTab,
  parseADResult,
  parseWindowBounds,
  parseWindowList,
  pruneUnswitchBrowserChrome,
  pruneUnswitchBrowserFindMatches,
  renderSnapshotTree,
  scrubbedAgentDesktopEnv,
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
import { observerChildEnv, resolveObserverBinary } from "../desktop/observer-binary.ts";
import { spawnWrapped, wrapComputerUseCommand, wrapObserverCommand, type WrappedSpawn } from "../security/process-sandbox.ts";
import { brokerDirectory } from "../store/private.ts";
import { desktopChatKey, desktopScope } from "./desktop-state.ts";
import { desktopCommand } from "./desktop-command.ts";
import {
  buildCommitGateChallenge,
  CommitTokenStore,
  commitWindowKey,
  evaluateDesktopCommit,
  needsCommitInspection,
  type CommitElementInspection,
  type InspectTargetRequest,
} from "./desktop-commit-gate.ts";
import {
  executeDesktopBatch,
  parseDesktopBatchRequest,
  type DesktopBatchResult,
} from "./desktop-batch.ts";
import {
  BrokerDesktopInputHelper,
  type DesktopInputHelperClient,
  type VerifyWindowResult,
} from "./desktop-input-helper.ts";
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
type ScopeRef = { target: DesktopTarget; readonly: boolean; role?: string; label?: string; tabLabel?: string; tabSwitchOnly?: boolean };
type Scope = {
  chatKey: string;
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
const INSPECT_TIMEOUT_MS = 2_500;
const INSPECT_MAX_BYTES = 32 * 1024;
const refuse = refuseDesktopTarget;

/** Broker-only macOS read-only Accessibility element/context inspector under Seatbelt. */
async function inspectTargetMac(
  req: InspectTargetRequest,
  opts: {
    dataDir: string;
    agentDesktopHome: string;
    tmpDir: string;
    blocked: readonly string[];
    signal: AbortSignal;
    track?: (child: ChildProcess) => ChildProcess;
  },
): Promise<CommitElementInspection> {
  if (process.platform !== "darwin") {
    return { ok: false, errorCode: "UNSUPPORTED_PLATFORM" };
  }
  const resolved = await resolveObserverBinary(path.join(opts.dataDir, "child-work", "observer-code"));
  const binary = resolved.path;
  if (!binary) {
    return { ok: false, errorCode: "OBSERVER_UNAVAILABLE" };
  }
  const policyJson = JSON.stringify({
    blocked: opts.blocked,
    ownPorts: ownPorts(),
    brandBundleId: BRAND.bundleId,
    brandNames: [...new Set([BRAND.id, ...Object.values(BRAND.copy).map((c) => c.name)])],
    endpoint: "",
    prompt: false,
    typed: false,
    ghost: false,
    desktop: false,
  });
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(observerChildEnv())) {
    if (typeof v === "string") childEnv[k] = v;
  }
  childEnv.HOME = opts.tmpDir;
  childEnv.TMPDIR = opts.tmpDir;
  childEnv.UNSWITCH_OBSERVER_POLICY = policyJson;
  const wrapped = wrapObserverCommand(
    binary,
    ["--inspect-target"],
    childEnv,
    {
      dataDir: opts.dataDir,
      agentDesktopHome: opts.agentDesktopHome,
      tmpDir: opts.tmpDir,
      observerFeatures: { screen: false, typing: false, clipboard: false, desktop: false },
    },
  );
  const rawChild = spawnWrapped(wrapped, { cwd: opts.tmpDir, stdio: ["pipe", "pipe", "ignore"] });
  const child = opts.track ? opts.track(rawChild) : rawChild;
  const chunks: Buffer[] = [];
  let bytes = 0;
  let timedOut = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > INSPECT_MAX_BYTES) {
      try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
    } else {
      chunks.push(chunk);
    }
  });
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
  }, INSPECT_TIMEOUT_MS);
  timer.unref?.();
  try {
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(req));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (timedOut) return { ok: false, errorCode: "INSPECT_TIMEOUT" };
    if (code !== 0) return { ok: false, errorCode: "INSPECT_EXIT_NONZERO" };
    const line = Buffer.concat(chunks).toString("utf8").trim().split(/\r?\n/)[0] ?? "";
    if (!line) return { ok: false, errorCode: "INSPECT_EMPTY" };
    const parsed = JSON.parse(line) as Partial<CommitElementInspection>;
    if (typeof parsed.ok !== "boolean") return { ok: false, errorCode: "INSPECT_MALFORMED" };
    return parsed as CommitElementInspection;
  } catch {
    return { ok: false, errorCode: opts.signal.aborted ? "ABORTED" : "INSPECT_ERROR" };
  } finally {
    clearTimeout(timer);
  }
}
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

export interface DesktopAuthorityTestHooks {
  inputHelper?: DesktopInputHelperClient;
  runFallbackCli?: (args: string[], signal: AbortSignal) => Promise<boolean>;
  /** Test-only host platform override (honored only when `NODE_ENV === "test"`). */
  hostPlatform?: HostPlatform;
}

const DEFAULT_VOICE_HOLD_TTL_MS = 5_500;
const MAX_VOICE_HOLD_TTL_MS = 8_000;

export class DesktopAuthority {
  private scopes = new Map<string, Scope>();
  private running = new Set<string>();
  private preparations = new Map<ChildProcess, string>();
  private commitTokens = new CommitTokenStore();
  private sessionCommitApps = new Map<string, { revision: number; apps: Set<string>; expires: number }>();
  private escapeWatched = false;
  /** Timestamp until which macOS skips global `list-windows` after `global_window_inventory_unstable` / `TIMEOUT`. */
  private globalWindowsUnstableUntil = 0;
  private physicalInputSeq = 0;
  private activeActionAborts = new Map<string, Set<AbortController>>();
  private voiceHolds = new Map<string, { expiresAt: number; timer: NodeJS.Timeout; waiters: Set<() => void> }>();
  private readonly inputHelper: DesktopInputHelperClient;
  private readonly injectedHelper: boolean;
  private readonly runFallbackCliOverride?: (args: string[], signal: AbortSignal) => Promise<boolean>;
  private readonly hostPlatformOverride?: HostPlatform;
  constructor(
    private host: HostPermissions,
    private dataDir: string,
    private readonly readInventory?: (verb: "list-apps" | "list-windows") => Promise<Record<string, unknown>>,
    private readonly lookupApp?: (input: string) => Promise<DesktopTarget>,
    private readonly launchApp?: (bundleId: string) => Promise<void>,
    private readonly checkEscape?: (fullControl: boolean) => void,
    private readonly winBridge?: WinHostBridge,
    private readonly isEscapeReady?: () => boolean,
    private readonly inspectTarget?: (req: InspectTargetRequest, signal: AbortSignal) => Promise<CommitElementInspection>,
    hooks?: DesktopAuthorityTestHooks,
  ) {
    this.injectedHelper = Boolean(hooks?.inputHelper);
    this.inputHelper = hooks?.inputHelper ?? new BrokerDesktopInputHelper(dataDir);
    this.runFallbackCliOverride = hooks?.runFallbackCli;
    this.hostPlatformOverride = process.env.NODE_ENV === "test" ? hooks?.hostPlatform : undefined;
  }
  private resolvedHostPlatform(): HostPlatform {
    return this.hostPlatformOverride ?? detectHostPlatform();
  }
  private useFastHelper(): boolean {
    if (this.injectedHelper) return this.inputHelper.available;
    if (process.env.NODE_ENV === "test" && process.env.UNSWITCH_DESKTOP_INPUT_HELPER_IN_TEST !== "1") return false;
    return process.platform === "darwin" && !this.winBridge?.connected && !this.readInventory && this.inputHelper.available;
  }
  notePhysicalUserInput(): void {
    this.physicalInputSeq++;
  }
  getPhysicalInputSeq(): number {
    return this.physicalInputSeq;
  }
  private trackActionAbort(chatKey: string, ctrl: AbortController): () => void {
    let set = this.activeActionAborts.get(chatKey);
    if (!set) {
      set = new Set();
      this.activeActionAborts.set(chatKey, set);
    }
    set.add(ctrl);
    return () => {
      set?.delete(ctrl);
      if (set?.size === 0) this.activeActionAborts.delete(chatKey);
    };
  }
  private abortChatActions(chatKey: string): void {
    const set = this.activeActionAborts.get(chatKey);
    if (!set) return;
    for (const ctrl of set) ctrl.abort();
  }
  setVoiceHold(chatId: unknown, held: boolean, opts: { ttlMs?: number; cancelActive?: boolean } = {}): { held: boolean } {
    if (typeof chatId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(chatId)) {
      return { held: false };
    }
    const chatKey = desktopChatKey(chatId);
    const existing = this.voiceHolds.get(chatKey);
    if (held) {
      const ttl = Math.max(500, Math.min(MAX_VOICE_HOLD_TTL_MS, Math.round(opts.ttlMs ?? DEFAULT_VOICE_HOLD_TTL_MS)));
      if (existing) clearTimeout(existing.timer);
      const waiters = existing?.waiters ?? new Set<() => void>();
      const timer = setTimeout(() => {
        const cur = this.voiceHolds.get(chatKey);
        if (cur && cur.timer === timer) {
          this.voiceHolds.delete(chatKey);
          for (const wake of cur.waiters) wake();
        }
      }, ttl);
      timer.unref?.();
      this.voiceHolds.set(chatKey, { expiresAt: Date.now() + ttl, timer, waiters });
      if (opts.cancelActive) {
        this.abortChatActions(chatKey);
        void this.inputHelper.cancelAndRelease();
      }
      return { held: true };
    }
    if (existing) {
      clearTimeout(existing.timer);
      this.voiceHolds.delete(chatKey);
      for (const wake of existing.waiters) wake();
    }
    if (opts.cancelActive) {
      this.abortChatActions(chatKey);
      void this.inputHelper.cancelAndRelease();
    }
    return { held: false };
  }
  isVoiceHeld(chatKey: string): boolean {
    const entry = this.voiceHolds.get(chatKey);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now()) {
      clearTimeout(entry.timer);
      this.voiceHolds.delete(chatKey);
      for (const wake of entry.waiters) wake();
      return false;
    }
    return true;
  }
  async waitWhileVoiceHeld(chatKey: string, signal: AbortSignal): Promise<void> {
    while (this.isVoiceHeld(chatKey)) {
      signal.throwIfAborted();
      const entry = this.voiceHolds.get(chatKey);
      if (!entry) return;
      await new Promise<void>((resolve, reject) => {
        let done = false;
        const onWake = () => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          if (done) return;
          done = true;
          entry.waiters.delete(onWake);
          reject(new Error("Desktop operation was stopped."));
        };
        entry.waiters.add(onWake);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
  abortAndReleaseInputs(opts: { hardKill?: boolean } = {}): Promise<void> {
    for (const set of this.activeActionAborts.values()) {
      for (const ctrl of set) ctrl.abort();
    }
    return this.inputHelper.cancelAndRelease(opts);
  }
  stopInputHelper(): Promise<void> {
    for (const entry of this.voiceHolds.values()) {
      clearTimeout(entry.timer);
      for (const wake of entry.waiters) wake();
    }
    this.voiceHolds.clear();
    return this.inputHelper.stop();
  }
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
  private pruneSessionCommits(now: number, revision: number) {
    for (const [chatKey, entry] of this.sessionCommitApps) {
      if (entry.expires <= now || entry.revision !== revision) {
        this.sessionCommitApps.delete(chatKey);
      }
    }
  }
  private hasSessionCommitGrant(chatKey: string, revision: number, appKey: string): boolean {
    if (!chatKey || !appKey) return false;
    const now = Date.now();
    this.pruneSessionCommits(now, revision);
    const entry = this.sessionCommitApps.get(chatKey);
    return Boolean(entry && entry.revision === revision && entry.expires > now && entry.apps.has(appKey));
  }
  private grantSessionCommit(chatKey: string, revision: number, appKey: string): void {
    if (!chatKey || !appKey) return;
    const now = Date.now();
    this.pruneSessionCommits(now, revision);
    const existing = this.sessionCommitApps.get(chatKey);
    if (existing && existing.revision === revision && existing.expires > now) {
      existing.apps.add(appKey);
      existing.expires = now + lifetime;
      return;
    }
    if (this.sessionCommitApps.size >= 128) {
      const oldest = this.sessionCommitApps.keys().next().value;
      if (oldest !== undefined) this.sessionCommitApps.delete(oldest);
    }
    this.sessionCommitApps.set(chatKey, { revision, apps: new Set([appKey]), expires: now + lifetime });
  }
  private pruneScopes(now: number, revision: number) {
    for (const [id, scope] of this.scopes) {
      if (scope.expires <= now || scope.revision !== revision) {
        this.scopes.delete(id);
        this.commitTokens.eraseScope(id);
        scope.abort.abort();
      }
    }
    this.pruneSessionCommits(now, revision);
    this.syncWinEscapeWatch();
  }
  async begin(chatId: unknown, signal: AbortSignal, observation = false) {
    if (typeof chatId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(chatId)) return refuse();
    const now = Date.now();
    const revision = this.host.revision;
    this.pruneScopes(now, revision);
    if (this.scopes.size >= 64) throw new Error("Too many active desktop sessions.");
    const isNativeLinux = this.resolvedHostPlatform() === "linux" && !this.winBridge;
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
      chatKey: desktopChatKey(chatId),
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
      this.commitTokens.eraseScope(id);
      scope.abort.abort();
    }
    for (const chatKey of this.sessionCommitApps.keys()) {
      if (matches(`ad-${chatKey}-00000000-0000-0000-0000-000000000000`)) {
        this.sessionCommitApps.delete(chatKey);
      }
    }
    this.syncWinEscapeWatch();
  }
  preparationChildren(matches: (name: string) => boolean = () => true) {
    return [...this.preparations].filter(([, name]) => matches(name)).map(([child]) => child);
  }
  async prepare(p: Profile, requestSignal: AbortSignal) {
    const hostPlatform = this.resolvedHostPlatform();
    const cmd = desktopCommand(p.args, hostPlatform);
    const id = p.desktopScope ?? "";
    const revision = this.host.revision;
    if (cmd.access !== "status" && !id) return refuse();
    if (this.running.has(id)) throw new Error("Another desktop operation is active for this conversation.");
    this.running.add(id);
    const prepareStarted = performance.now();
    let inventoryMs = 0;
    const brokerTimings = () => ({
      prepareMs: Math.round((performance.now() - prepareStarted) * 100) / 100,
      ...(inventoryMs > 0 ? { inventoryMs: Math.round(inventoryMs * 100) / 100 } : {}),
    });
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
      type StdinGateChecker = (stdinBuf: Buffer, stdinSignal: AbortSignal) => Promise<{ ok: true } | { ok: false; immediateResult: string }>;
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
            checkStdin: undefined as StdinGateChecker | undefined,
            finish,
            validate: () => requestSignal.throwIfAborted(),
            filter: statusFilter,
            immediateResult: undefined as string | undefined,
          };
        }
        return {
          wrapped: wrap(p.args),
          runRemote: undefined as RemoteDesktopRunner | undefined,
          checkStdin: undefined as StdinGateChecker | undefined,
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
        } else if (targetHint && (targetHint.app || Object.keys(windowOwners).length > 0)) {
          // Targeted focus/window recheck for a closed or non-running target must not fall back to scanning all open apps.
          return { ok: true, data: { windows: [] } };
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
        const appPidByName = new Map<string, number>();
        for (const a of selected) {
          if (a.pid > 0) {
            const norm = normalizeAppName(a.name);
            if (norm && !appPidByName.has(norm)) appPidByName.set(norm, a.pid);
          }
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

        const CONCURRENCY = 8;
        let nextIndex = 0;
        const worker = async () => {
          while (nextIndex < entries.length) {
            valid();
            const entry = entries[nextIndex++];
            if (!entry) break;
            const { name, onScreen } = entry;
            const { code, timedOut, res } = await runHelper(
              ["list-windows", "--app", name, "--timeout-ms", onScreen ? "2000" : "1000"],
              onScreen ? 2800 : 1600,
            );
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
                const wPid = typeof w.pid === "number" && w.pid > 0 ? w.pid : -1;
                const rawOwner = wid ? windowOwners[wid] : undefined;
                const ownerPid = typeof rawOwner === "number" && rawOwner > 0 ? rawOwner : -1;
                const namePid = typeof w.app === "string" ? (appPidByName.get(normalizeAppName(w.app)) ?? -1) : -1;
                const resolvedPid = wPid > 0 ? wPid : ownerPid > 0 ? ownerPid : namePid;
                const rawFocused = w.is_focused === true || w.focused === true;
                const focused = rawFocused && (frontmostPid <= 0 || resolvedPid === frontmostPid);
                const resolvedBounds = parseWindowBounds(w.bounds) ?? (wid ? parseWindowBounds(windowBounds[wid]) : undefined);
                merged.push({
                  ...w,
                  ...(resolvedPid > 0 ? { pid: resolvedPid } : {}),
                  is_focused: focused,
                  focused,
                  ...(resolvedBounds ? { bounds: resolvedBounds } : {}),
                });
              }
            } else if (res.errorCode === "PERM_DENIED") {
              sawPermDenied = true;
            } else if (timedOut || res.errorCode === "TIMEOUT" || res.errorCode === "APP_UNRESPONSIVE") {
              sawTimeout = true;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, entries.length) }, () => worker()));
        if (succeededApps > 0) return { ok: true, data: { windows: merged } };
        return { ok: false, errorCode: sawPermDenied ? "PERM_DENIED" : sawTimeout ? "TIMEOUT" : "FAILED" };
      };
      const inventory = async (verb: "list-apps" | "list-windows", appsData?: Record<string, unknown>, targetHint?: { app?: string; windowId?: string }) => {
        const invStart = performance.now();
        try {
        if (this.readInventory) {
          const data = await this.readInventory(verb);
          valid();
          return data;
        }
        if (this.useFastHelper()) {
          if (verb === "list-apps") {
            const fastApps = await this.inputHelper.listApps(signal);
            if (fastApps) {
              valid();
              return fastApps;
            }
          } else if (verb === "list-windows") {
            const fastWins = await this.inputHelper.listWindows(
              { app: targetHint?.app, windowId: targetHint?.windowId },
              signal,
            );
            if (fastWins && Array.isArray(fastWins.windows)) {
              valid();
              return fastWins;
            }
          }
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
        // (skipping the global probe whenever a target is known) and fast-fail global sweeps to per-app `list-windows --app <name>`.
        if (process.platform === "darwin" && !useWinBridge && appsData) {
          if (hasTargetedAppMatch(appsData, targetHint)) {
            const targeted = await listWindowsPerApp(appsData, targetHint);
            if (targeted.ok) return targeted.data;
            throw new Error(inventoryError("list-windows", targeted.errorCode));
          }
          if (this.globalWindowsUnstableUntil <= Date.now()) {
            const probe = await runHelper(["list-windows", "--timeout-ms", "1000"], 1800);
            if (probe.code === 0 && probe.res.ok && probe.res.data) return probe.res.data;
            if (probe.res.errorCode === "PERM_DENIED") {
              throw new Error(inventoryError("list-windows", "PERM_DENIED"));
            }
            if (!probe.timedOut && probe.res.errorCode !== "TIMEOUT" && probe.res.errorCode !== "APP_UNRESPONSIVE") {
              throw new Error(inventoryError("list-windows", probe.res.errorCode));
            }
            this.globalWindowsUnstableUntil = Date.now() + 5 * 60_000;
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
        } finally {
          inventoryMs += performance.now() - invStart;
        }
      };
      const windows = async (targetHint?: { app?: string; windowId?: string }) => {
        const apps = await inventory("list-apps");
        const parsed = parseWindowList(await inventory("list-windows", apps, targetHint), policy, bundleIdsByPid(apps), {
          allowNonMacFallback: hostPlatform !== "darwin",
        });
        if (parsed.some((w) => !w.pid)) {
          const { apps: macApps, windowOwners } = parseMacAppsData(apps);
          for (const w of parsed) {
            if (w.pid) continue;
            const rawOwner = w.id ? windowOwners[w.id] : undefined;
            const ownerPid = typeof rawOwner === "number" && rawOwner > 0 ? rawOwner : undefined;
            if (ownerPid) {
              w.pid = ownerPid;
              continue;
            }
            if (w.bundleId) {
              const bundleMatches = macApps.filter((a) => a.pid > 0 && a.bundle_id.toLowerCase() === w.bundleId!.toLowerCase());
              const onlyMatch = bundleMatches.length === 1 ? bundleMatches[0] : undefined;
              if (onlyMatch) w.pid = onlyMatch.pid;
            }
          }
        }
        return parsed;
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
      let targetPid: number | undefined;
      const resolve = async (): Promise<DesktopTarget> => {
        tabStripOnly = false;
        rewrittenRef = undefined;
        targetPid = undefined;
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
          targetPid = w.pid;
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
          targetPid = restored.window.pid;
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
      let screenPoint: { x: number; y: number } | undefined;
      let checkStdin: StdinGateChecker | undefined;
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
          screenPoint = pt;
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
        if (scope.fullControl && settings.commitGate && cmd.access === "operate") {
          const runCommitInspection = async (
            liveTarget: DesktopTarget,
            includePoint: boolean,
            inspectSignal: AbortSignal,
          ): Promise<CommitElementInspection> => {
            const req: InspectTargetRequest = {
              pid: targetPid ?? 0,
              bundleId: liveTarget.bundleId,
              appName: liveTarget.app,
              windowTitle: liveTarget.windowTitle,
              bounds: targetBounds ?? liveTarget.bounds,
              ...(includePoint && screenPoint ? { x: screenPoint.x, y: screenPoint.y } : {}),
            };
            if (this.inspectTarget) {
              return this.inspectTarget(req, inspectSignal);
            }
            if (hostPlatform !== "darwin") {
              return { ok: false, errorCode: "UNSUPPORTED_PLATFORM" };
            }
            if (!targetPid) {
              return { ok: false, errorCode: "MISSING_PID" };
            }
            if (this.useFastHelper()) {
              const fastInspected = await this.inputHelper.inspectTarget(
                {
                  pid: req.pid,
                  bundleId: req.bundleId,
                  windowId: liveTarget.windowId,
                  x: req.x,
                  y: req.y,
                },
                inspectSignal,
              );
              if (fastInspected) return fastInspected;
            }
            return inspectTargetMac(req, {
              dataDir: this.dataDir,
              agentDesktopHome: options.agentDesktopHome,
              tmpDir: options.tmpDir,
              blocked: settings.blocked,
              signal: inspectSignal,
              track,
            });
          };
          const enforceCommitGate = async (
            liveTarget: DesktopTarget,
            stdinText?: string,
            gateSignal: AbortSignal = signal,
          ): Promise<string | null> => {
            const inspectNeed = needsCommitInspection(cmd, stdinText);
            let inspection: CommitElementInspection | undefined;
            if (inspectNeed.needed && (this.inspectTarget || hostPlatform === "darwin")) {
              inspection = await runCommitInspection(liveTarget, inspectNeed.includePoint, gateSignal);
              valid();
            }
            const decision = evaluateDesktopCommit({
              cmd,
              target: liveTarget,
              hostPlatform,
              refMeta: ref,
              toRefMeta: toRefEntry,
              stdinText,
              inspection,
              screenPoint,
            });
            if (decision.outcome === "allow") return null;
            if (decision.outcome === "refuse") {
              return JSON.stringify({
                ok: false,
                error: { code: "BLOCKED_ACTION", message: decision.reason },
                timings: brokerTimings(),
              }) + "\n";
            }
            const appKey = (liveTarget.bundleId || normalizeAppName(liveTarget.app)).trim().toLowerCase();
            if (this.hasSessionCommitGrant(scope.chatKey, revision, appKey)) {
              return null;
            }
            const binding = {
              scopeId: id,
              windowKey: commitWindowKey(liveTarget),
              elementSignature: decision.elementSignature,
              actionSignature: decision.actionSignature,
            };
            if (this.commitTokens.consume(p.commitToken, binding)) {
              if (p.allowSessionCommit === true) {
                this.grantSessionCommit(scope.chatKey, revision, appKey);
              }
              return null;
            }
            const issued = this.commitTokens.issue(binding);
            const challenge = buildCommitGateChallenge(decision, issued, liveTarget, cmd.verb);
            return JSON.stringify({
              ok: false,
              error: {
                code: "COMMIT_CONFIRMATION_REQUIRED",
                message: "Confirm this desktop action before continuing.",
                details: challenge,
              },
              timings: brokerTimings(),
            }) + "\n";
          };
          if (cmd.verb === "type") {
            const initialWindowKey = commitWindowKey(target);
            checkStdin = async (stdinBuf, stdinSignal) => {
              valid();
              stdinSignal.throwIfAborted();
              const stdinText = stdinBuf.toString("utf8");
              if (!/[\r\n]/.test(stdinText)) return { ok: true as const };
              const liveTarget = await resolve();
              if (commitWindowKey(liveTarget) !== initialWindowKey) refuse();
              const blockedResult = await enforceCommitGate(liveTarget, stdinText, AbortSignal.any([signal, stdinSignal]));
              if (blockedResult) return { ok: false as const, immediateResult: blockedResult };
              return { ok: true as const };
            };
          } else {
            const blockedResult = await enforceCommitGate(target);
            if (blockedResult) {
              return {
                wrapped: remoteWrapped(args),
                runRemote: undefined as RemoteDesktopRunner | undefined,
                checkStdin: undefined as StdinGateChecker | undefined,
                finish,
                validate: valid,
                filter: undefined,
                immediateResult: blockedResult,
              };
            }
          }
        }
        if (cmd.access === "operate" && this.isVoiceHeld(scope.chatKey)) {
          await this.waitWhileVoiceHeld(scope.chatKey, signal);
          valid();
        }
        if (
          cmd.access === "operate" &&
          target?.windowId &&
          this.useFastHelper() &&
          (cmd.verb === "focus-window" ||
            cmd.verb === "press" ||
            (cmd.verb === "mouse-click" && Boolean(screenPoint)) ||
            (cmd.verb === "hover" && Boolean(cmd.relPoint) && Boolean(targetBounds)) ||
            (cmd.verb === "drag" && Boolean(cmd.fromRelPoint) && Boolean(cmd.toRelPoint) && Boolean(targetBounds)) ||
            (cmd.verb === "mouse-wheel" && Boolean(cmd.relPoint) && Boolean(cmd.wheel) && Boolean(targetBounds)))
        ) {
          const actionAbort = new AbortController();
          const untrackAction = this.trackActionAbort(scope.chatKey, actionAbort);
          const dispatchSignal = AbortSignal.any([signal, actionAbort.signal]);
          try {
            const liveWin = await this.inputHelper.verifyWindow(target.windowId, dispatchSignal);
            valid();
            const liveOk =
              liveWin?.ok &&
              !liveWin.secureInput &&
              liveWin.app &&
              normalizeAppName(liveWin.app) === normalizeAppName(target.app) &&
              (!target.bundleId || !liveWin.bundleId || liveWin.bundleId.toLowerCase() === target.bundleId.toLowerCase()) &&
              !isBlockedAppName(liveWin.app, settings.blocked) &&
              !isBlockedBundleId(liveWin.bundleId, settings.blocked) &&
              !isUnswitchWindowTitle(liveWin.title, policy.ownPorts) &&
              (cmd.verb === "focus-window" || (liveWin.focused && (liveWin.title ?? "") === (target.windowTitle ?? "")));
            if (liveOk && liveWin) {
              let dispatched = false;
              const liveBounds = liveWin.bounds ?? targetBounds;
              if (cmd.verb === "focus-window" && liveWin.pid) {
                dispatched = await this.inputHelper.focusWindow({ pid: liveWin.pid, windowId: target.windowId }, dispatchSignal);
              } else if (cmd.verb === "mouse-click" && liveBounds) {
                const pt = cmd.relPoint ? toScreenXY(liveBounds, cmd.relPoint) : screenPoint!;
                dispatched = await this.inputHelper.mouseClick(
                  { x: pt.x, y: pt.y, button: cmd.button ?? "left", count: cmd.count ?? 1, modifiers: cmd.modifiers },
                  dispatchSignal,
                );
              } else if (cmd.verb === "hover" && cmd.relPoint && liveBounds) {
                const pt = toScreenXY(liveBounds, cmd.relPoint);
                dispatched = await this.inputHelper.hover(pt, dispatchSignal);
              } else if (cmd.verb === "drag" && cmd.fromRelPoint && cmd.toRelPoint && liveBounds) {
                const fromPt = toScreenXY(liveBounds, cmd.fromRelPoint);
                const toPt = toScreenXY(liveBounds, cmd.toRelPoint);
                dispatched = await this.inputHelper.drag(
                  {
                    fromX: fromPt.x,
                    fromY: fromPt.y,
                    toX: toPt.x,
                    toY: toPt.y,
                    durationMs: cmd.dragOptions?.duration,
                    dropDelayMs: cmd.dragOptions?.dropDelay,
                  },
                  dispatchSignal,
                );
              } else if (cmd.verb === "mouse-wheel" && cmd.relPoint && cmd.wheel && liveBounds) {
                const pt = toScreenXY(liveBounds, cmd.relPoint);
                dispatched = await this.inputHelper.mouseWheel(
                  { x: pt.x, y: pt.y, dx: cmd.wheel.dx, dy: cmd.wheel.dy },
                  dispatchSignal,
                );
              } else if (cmd.verb === "press" && cmd.normalizedKey) {
                dispatched = await this.inputHelper.press({ key: cmd.normalizedKey }, dispatchSignal);
              }
              if (dispatched) {
                valid();
                const immediateResult = JSON.stringify({
                  ok: true,
                  command: cmd.verb,
                  data: { fast: true, app: liveWin.app, window_id: target.windowId },
                  timings: brokerTimings(),
                }) + "\n";
                return {
                  wrapped: remoteWrapped(args),
                  runRemote: undefined as RemoteDesktopRunner | undefined,
                  checkStdin: undefined as StdinGateChecker | undefined,
                  finish,
                  validate: valid,
                  filter: undefined,
                  immediateResult,
                };
              }
              if (dispatchSignal.aborted) {
                throw new Error("Desktop operation was stopped.");
              }
            }
          } finally {
            untrackAction();
          }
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
            checkStdin: undefined as StdinGateChecker | undefined,
            finish,
            validate: valid,
            filter: undefined,
            immediateResult,
          };
        }
      }
      if (cmd.verb === "list-windows" && process.platform === "darwin" && !useWinBridge && !this.readInventory) {
        const appsData = await inventory("list-apps");
        const owners = bundleIdsByPid(appsData);
        const listHint = cmd.app || cmd.window ? { app: cmd.app, windowId: cmd.window } : undefined;
        try {
          const raw = await inventory("list-windows", appsData, listHint);
          valid();
          const parsed = parseWindowList(raw, policy, owners);
          const immediateResult = JSON.stringify({
            ok: true,
            command: "list-windows",
            data: buildWindowListPayload(parsed),
            timings: brokerTimings(),
          }) + "\n";
          return {
            wrapped: remoteWrapped(args),
            runRemote: undefined as RemoteDesktopRunner | undefined,
            checkStdin: undefined as StdinGateChecker | undefined,
            finish,
            validate: valid,
            filter: undefined,
            immediateResult,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : inventoryError("list-windows");
          const code = /Accessibility/i.test(message) ? "PERM_DENIED" : /Timed out/i.test(message) ? "TIMEOUT" : "FAILED";
          const immediateResult = JSON.stringify({ ok: false, error: { code, message }, timings: brokerTimings() }) + "\n";
          return {
            wrapped: remoteWrapped(args),
            runRemote: undefined as RemoteDesktopRunner | undefined,
            checkStdin: undefined as StdinGateChecker | undefined,
            finish,
            validate: valid,
            filter: undefined,
            immediateResult,
          };
        }
      }
      if (cmd.verb === "list-windows" && args.length > 1) {
        // Non-macOS agent-desktop binaries may not accept `--window-id` on `list-windows`; forward `--app` when present.
        args = cmd.app ? ["list-windows", "--app", cmd.app] : ["list-windows"];
      }
      const owners = cmd.verb === "list-windows" ? bundleIdsByPid(await inventory("list-apps")) : undefined;
      valid();
      const timingsSnapshot = brokerTimings();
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
          return JSON.stringify({ ok: false, error: errorObj, timings: timingsSnapshot }) + "\n";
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
            this.commitTokens.eraseScope(id);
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
          // `snapshot` emits `window.id` on full-window reads; `--root` subtree drills, `find`, and
          // `screenshot` may omit `window` while still pinning execution to the verified ref or `--window-id`,
          // so confirm any returned target fields against `target` without rejecting their documented schema.
          const confirmed = confirmResultTarget(data, target, policy, {
            requireWindowId: cmd.verb === "snapshot" && !cmd.ref && Boolean(target.windowId),
          });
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
          if (cmd.verb === "snapshot" && !cmd.ref && confirmed.windowId) {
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
                role: meta.role,
                label: meta.label,
                ...(tabLabel ? { tabLabel } : {}),
              });
            }
          }
          data = sanitizeDesktopPayload(data) as Record<string, unknown>;
        }
        return JSON.stringify({ ok: true, command: result.command, data, timings: timingsSnapshot }) + "\n";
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
          checkStdin,
          finish,
          validate: valid,
          filter,
          immediateResult: undefined as string | undefined,
        };
      }
      return {
        wrapped: wrap(args),
        runRemote: undefined as RemoteDesktopRunner | undefined,
        checkStdin,
        finish,
        validate: valid,
        filter,
        immediateResult: undefined as string | undefined,
      };
    } catch (error) { this.running.delete(id); throw error; }
  }

  /**
   * Executes a validated short batch of up to 5 non-commit actions in one verified window.
   * Uses the broker-only macOS fast input helper when available and falls back cleanly to
   * `agent-desktop` (including on Windows and Linux) with identical per-action live checks.
   */
  async runBatch(rawParams: Record<string, unknown>, requestSignal: AbortSignal): Promise<DesktopBatchResult> {
    const hostPlatform = this.resolvedHostPlatform();
    const parsed = parseDesktopBatchRequest(rawParams, hostPlatform);
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    const req = parsed.value;
    const id = req.scope;
    const revision = this.host.revision;
    if (this.running.has(id)) {
      throw new Error("Another desktop operation is active for this conversation.");
    }
    const now = Date.now();
    this.pruneScopes(now, revision);
    const scope = this.scopes.get(id);
    if (!scope || scope.observation) return refuse();
    const settings = this.host.desktopPolicy;
    if (!this.host.desktopEnabled || settings.readOnly || !settings.physical) return refuse();

    this.running.add(id);
    const batchAbort = new AbortController();
    const untrackBatch = this.trackActionAbort(scope.chatKey, batchAbort);
    const signal = AbortSignal.any([requestSignal, scope.abort.signal, batchAbort.signal]);
    const policy = { extraBlocked: settings.blocked, ownPorts: ownPorts() };
    const useWinBridge = Boolean(this.winBridge?.connected);
    const homeDir = path.join(this.dataDir, "child-work", "ad-" + id);
    const tmpDir = path.join(homeDir, "tmp");

    const validateScope = () => {
      signal.throwIfAborted();
      this.checkEscape?.(scope.fullControl);
      if (
        this.host.revision !== revision ||
        !this.host.desktopEnabled ||
        this.host.desktopPolicy.readOnly ||
        !this.host.desktopPolicy.physical ||
        this.scopes.get(id) !== scope ||
        scope.expires <= Date.now()
      ) {
        refuse();
      }
    };

    const runCliFallback = async (cliArgs: string[], stepSignal: AbortSignal): Promise<boolean> => {
      validateScope();
      if (this.runFallbackCliOverride) {
        return this.runFallbackCliOverride(cliArgs, stepSignal);
      }
      if (useWinBridge) {
        const res = await this.winBridge!.execAgentDesktop({
          args: cliArgs,
          scope: id,
          session: scope.session,
          timeoutMs: 12_000,
          maxBytes: MAX_STANDARD_BODY_BYTES,
          signal: stepSignal,
        });
        return res.code === 0 && parseADResult(res.stdout, res.code).ok;
      }
      const binary = locateAgentDesktopOnHost(process.env[envName("AGENT_DESKTOP_PATH")]?.trim() || undefined);
      if (!binary) return false;
      const opts = {
        agentDesktopHome: brokerDirectory(homeDir),
        tmpDir: brokerDirectory(tmpDir),
        dataDir: this.dataDir,
      };
      const childEnv = scrubbedAgentDesktopEnv({
        TMPDIR: opts.tmpDir,
        AGENT_DESKTOP_HOME: opts.agentDesktopHome,
        ...(scope.session ? { AGENT_DESKTOP_SESSION: scope.session } : {}),
      }) as Record<string, string>;
      const wrapped = wrapComputerUseCommand(binary, cliArgs, childEnv, opts);
      const child = spawnWrapped(wrapped, { cwd: opts.tmpDir, stdio: ["ignore", "pipe", "ignore"] });
      this.preparations.set(child, "ad-" + id);
      const onAbort = () => {
        try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
      };
      stepSignal.addEventListener("abort", onAbort, { once: true });
      const chunks: Buffer[] = [];
      let bytes = 0;
      child.stdout?.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_STANDARD_BODY_BYTES) {
          try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
        } else {
          chunks.push(chunk);
        }
      });
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
      }, 12_000);
      timer.unref?.();
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        return code === 0 && parseADResult(Buffer.concat(chunks).toString("utf8"), code).ok;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        stepSignal.removeEventListener("abort", onAbort);
        this.preparations.delete(child);
      }
    };

    const verifyWindowFallback = async (windowId: string, stepSignal: AbortSignal): Promise<VerifyWindowResult | null> => {
      validateScope();
      let rawApps: Record<string, unknown> | undefined;
      let rawWins: Record<string, unknown> | undefined;
      if (this.readInventory) {
        rawApps = await this.readInventory("list-apps");
        rawWins = await this.readInventory("list-windows");
      } else if (useWinBridge) {
        const res = await this.winBridge!.execAgentDesktop({
          args: ["list-windows"],
          scope: id,
          session: scope.session,
          timeoutMs: 6_000,
          maxBytes: MAX_STANDARD_BODY_BYTES,
          signal: stepSignal,
        });
        const parsedRes = parseADResult(res.stdout, res.code);
        if (!parsedRes.ok || !parsedRes.data) return null;
        rawWins = parsedRes.data;
      } else {
        const binary = locateAgentDesktopOnHost(process.env[envName("AGENT_DESKTOP_PATH")]?.trim() || undefined);
        if (!binary) return null;
        const opts = {
          agentDesktopHome: brokerDirectory(homeDir),
          tmpDir: brokerDirectory(tmpDir),
          dataDir: this.dataDir,
        };
        const childEnv = scrubbedAgentDesktopEnv({
          TMPDIR: opts.tmpDir,
          AGENT_DESKTOP_HOME: opts.agentDesktopHome,
          ...(scope.session ? { AGENT_DESKTOP_SESSION: scope.session } : {}),
        }) as Record<string, string>;
        const winArgs = req.app ? ["list-windows", "--app", req.app] : ["list-windows"];
        const wrapped = wrapComputerUseCommand(binary, winArgs, childEnv, opts);
        const child = spawnWrapped(wrapped, { cwd: opts.tmpDir, stdio: ["ignore", "pipe", "ignore"] });
        const chunks: Buffer[] = [];
        child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
        const code = await new Promise<number | null>((resolve) => {
          child.once("error", () => resolve(1));
          child.once("close", resolve);
        });
        const parsedRes = parseADResult(Buffer.concat(chunks).toString("utf8"), code ?? 1);
        if (!parsedRes.ok || !parsedRes.data) return null;
        rawWins = parsedRes.data;
      }
      const listed = parseWindowList(rawWins, policy, rawApps ? bundleIdsByPid(rawApps) : undefined, {
        allowNonMacFallback: hostPlatform !== "darwin",
      });
      const live = listed.find((w) => w.id === windowId);
      if (!live || !isUsableWindow(live)) {
        return { ok: false, errorCode: "WINDOW_NOT_FOUND", focused: false, secureInput: false, dialogCount: 0 };
      }
      return {
        ok: true,
        windowId,
        pid: live.pid,
        app: live.app,
        bundleId: live.bundleId,
        title: live.title ?? "",
        focused: isExclusivelyFocused(listed, live),
        secureInput: false,
        dialogCount: 0,
        bounds: live.bounds,
      };
    };

    try {
      validateScope();
      if (!scope.fullControl) {
        const preCheck = this.useFastHelper()
          ? (await this.inputHelper.verifyWindow(req.windowId, signal)) ?? (await verifyWindowFallback(req.windowId, signal))
          : await verifyWindowFallback(req.windowId, signal);
        validateScope();
        if (!preCheck?.ok || !preCheck.app) {
          return refuse();
        }
        const preTarget: DesktopTarget = {
          app: preCheck.app,
          bundleId: preCheck.bundleId,
          windowId: req.windowId,
          windowTitle: preCheck.title,
        };
        const cls = grantClass("mouse-click", "operate");
        const permission = JSON.stringify([cls.kind, key({ ...preTarget, bounds: undefined }), true]);
        const grantExp = scope.grants.get(permission) ?? 0;
        if (grantExp <= Date.now()) {
          if (scope.grants.size >= 128) refuse();
          const lines: string[] = [`App: ${clipDialogField(preTarget.app, 80)}`];
          if (preTarget.bundleId) lines.push(`Bundle ID: ${clipDialogField(preTarget.bundleId, 80)}`);
          if (preTarget.windowTitle) lines.push(`Window title: ${clipDialogField(preTarget.windowTitle, 120)}`);
          const minutes = Math.round(cls.ttl / 60_000);
          await this.host.confirmDesktop(
            `Allow this ${brandCopy().name} conversation to ${cls.actionText} the following target for up to ${minutes} minutes?\n\n` + lines.join("\n"),
            false,
          );
          validateScope();
          scope.grants.set(permission, Date.now() + cls.ttl);
        }
      }
      return await executeDesktopBatch({
        req,
        hostPlatform,
        blockedApps: settings.blocked,
        ownPorts: ownPorts(),
        commitGateEnabled: settings.commitGate,
        fullControl: scope.fullControl,
        hasSessionCommitGrant: (appKey) => this.hasSessionCommitGrant(scope.chatKey, revision, appKey),
        hasSelfSiblingApp: (appName, winId) =>
          scope.selfTabWindows.has(winId) || scope.selfTabApps.has(normalizeAppName(appName)),
        validateScope,
        getPhysicalInputSeq: () => this.physicalInputSeq,
        isVoiceHeld: () => this.isVoiceHeld(scope.chatKey),
        waitWhileVoiceHeld: (s) => this.waitWhileVoiceHeld(scope.chatKey, s),
        fastHelper: this.useFastHelper() ? this.inputHelper : undefined,
        verifyWindowFallback,
        inspectTargetFallback: async (inspectReq, inspectSignal) => {
          if (this.inspectTarget) return this.inspectTarget(inspectReq, inspectSignal);
          if (hostPlatform !== "darwin") return { ok: false, errorCode: "UNSUPPORTED_PLATFORM" };
          return inspectTargetMac(inspectReq, {
            dataDir: this.dataDir,
            agentDesktopHome: brokerDirectory(homeDir),
            tmpDir: brokerDirectory(tmpDir),
            blocked: settings.blocked,
            signal: inspectSignal,
          });
        },
        runFallbackCli: runCliFallback,
        signal,
      });
    } finally {
      untrackBatch();
      this.running.delete(id);
    }
  }
}
