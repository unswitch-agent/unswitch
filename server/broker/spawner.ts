// Sibling OS-sandboxed process spawner, lifecycle cleanup, and Hardware Escape monitor for BrokerServer.

import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { observerBinary, observerChildEnv } from "../desktop/mac-helper-binary.ts";
import { locateAgentDesktopOnHost } from "../desktop/agent-desktop-parse.ts";
import { validateLocalLlmUrl } from "../desktop/guardrails.ts";
import { BRAND, envName, ownPorts } from "../../shared/brand.ts";
import type { WinHostBridge } from "./win-host-bridge.ts";
import type { LinuxWindowOpacityController } from "./linux-window-opacity.ts";
import { decodeStdioSecret, MCP_COMMAND_CHANGED, sameCommand } from "../connectors/mcp-secrets.ts";
import { attachLocalCompletion } from "../egress/local-completion.ts";
import { isPathWithin } from "../files/paths.ts";
import { probeLocalFileSandbox } from "../files/sandbox/local-probe.ts";
import { linuxSandboxDriver } from "../files/sandbox/linux.ts";
import { macosSandboxDriver } from "../files/sandbox/macos.ts";
import type { SandboxStatus } from "../files/sandbox/types.ts";
import { launchGuest, launchStdioGuest } from "../guest/launch.ts";
import {
  type ObserverFeatureAccess,
  type ProcessSandboxEngine,
  spawnWrapped,
  wrapClaudeCodeCommand,
  wrapMlWorkerCommand,
  wrapObserverCommand,
} from "../security/process-sandbox.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { brokerDirectory, safeRmTree } from "../store/private.ts";
import { openClaudeEgress } from "./claude-egress.ts";
import {
  CLAUDE_SESSION_UUID_RE,
  claudeCommand,
  claudeConfigDir,
  findBinary as findClaudeBinary,
} from "./claude-invocation.ts";
import { DesktopAuthority, DesktopEscapeMonitor } from "./desktop-authority.ts";
import type { HostPermissions, ObserverPermissions } from "./host-permissions.ts";
import type { BrokerFrame } from "./protocol.ts";
import { requireChildVolume } from "./child-volumes.ts";
import { sanitizeSpawnProfile, type SpawnPolicyContext } from "./spawn-policy.ts";

const ALLOWED_CHILD_SIGNALS = new Set<NodeJS.Signals>(["SIGTERM", "SIGINT", "SIGKILL"]);
const CLAUDE_STOP_GRACE_MS = 3_000;
const OBSERVER_PROMPT_MIN_SPACING_MS = 1_500;
const OBSERVER_PROMPT_WINDOW_MS = 60_000;
const OBSERVER_PROMPT_MAX_PER_WINDOW = 6;

export type NativeObserverAction = "run" | "status" | "accessibility" | "screen-recording" | "input-monitoring" | "setup-prompts";

/**
 * Computes narrow macOS Seatbelt feature access for `native-observer` spawns.
 * Permission prompt actions receive only the Mach service needed for their specific TCC dialog,
 * strictly gated behind the broker's trusted host policy.
 */
export function observerFeaturesForAction(
  action: NativeObserverAction,
  policy: ObserverPermissions,
  desktop: boolean,
): ObserverFeatureAccess {
  const isRun = action === "run";
  const anyDesktop = desktop || policy.prompt || policy.ghost || policy.clicks === true;
  return {
    screen: (isRun && policy.prompt) || ((action === "screen-recording" || action === "setup-prompts") && (policy.prompt || desktop)),
    typing: (isRun && (policy.typed || policy.ghost || policy.prompt || policy.clicks === true)) || ((action === "input-monitoring" || action === "setup-prompts") && anyDesktop),
    clipboard: isRun && policy.prompt,
    desktop: isRun && desktop,
  };
}

/** The private profile has no Keychain. Claude interprets Seatbelt's EPERM as an
 * unreadable existing login and refuses its own .credentials.json fallback.
 * Report errSecItemNotFound from the broker's read-only turn directory. Never
 * open the host Keychain, read input, or report a successful write. */
export function claudeMacPath(turnDir: string, searchPath?: string): string {
  if (turnDir.includes(path.delimiter)) throw new Error("Invalid Claude Code work directory.");
  fs.writeFileSync(path.join(turnDir, "security"), "#!/bin/sh\nexit 44\n", { mode: 0o500, flag: "wx" });
  return turnDir + path.delimiter + (searchPath || "/usr/bin:/bin");
}

function stopChildren(list: Iterable<ChildProcess>): Promise<void> {
  return Promise.all(
    [...list].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 5_000);
          timer.unref();
          child.once("close", done);
          try {
            child.kill("SIGKILL");
          } catch {
            done();
          }
        }),
    ),
  ).then(() => undefined);
}

export interface BrokerSpawnerDeps {
  dataDir: string;
  vault: EncryptedVaultStore;
  spawnPolicy: Partial<SpawnPolicyContext>;
  claudeProviderFixture?: typeof fetch;
  getHostPermissions: () => HostPermissions;
  getTransactions: () => import("./transaction.ts").TransactionReview;
  getDesktopAuthority: () => DesktopAuthority;
  winHostBridge?: WinHostBridge;
  linuxWindowOpacity?: LinuxWindowOpacityController;
  onObserversStopped?: () => void;
}

interface RemoteDesktopChild {
  scopeName: string;
  abort: AbortController;
  chunks: Buffer[];
  stdinBytes: number;
  launched: boolean;
  killed: boolean;
  launch: (stdinBuf: Buffer) => void;
}

export class BrokerSpawner {
  private readonly observers = new Set<ChildProcess>();
  private readonly fileWorkers = new Set<ChildProcess>();
  private readonly guests = new Map<string, Promise<void>>();
  private readonly children = new Map<string, ChildProcess>();
  private readonly desktopChildren = new Map<ChildProcess, string>();
  private readonly reviewingInput = new AsyncLocalStorage<RemoteDesktopChild>();
  private readonly remoteDesktopChildren = new Map<string, RemoteDesktopChild>();
  private readonly claudeChildren = new Map<ChildProcess, string | undefined>();
  private readonly spawnSlots = new Map<ReturnType<typeof sanitizeSpawnProfile>["kind"], number>();
  private observerPromptTimes: number[] = [];
  private fileSandboxCheck?: Promise<SandboxStatus>;

  readonly desktopEscape: DesktopEscapeMonitor;

  constructor(private readonly deps: BrokerSpawnerDeps) {
    this.desktopEscape = new DesktopEscapeMonitor(() => {
      const authority = this.deps.getDesktopAuthority();
      authority.erase(() => true);
      void authority.abortAndReleaseInputs().catch(() => undefined);
      for (const child of this.desktopChildren.keys()) this.killChild(child, "SIGKILL");
      for (const remote of this.remoteDesktopChildren.values()) {
        remote.killed = true;
        remote.abort.abort();
      }
      if (this.deps.winHostBridge?.connected) {
        void this.deps.winHostBridge.killAgentDesktop().catch(() => undefined);
      }
    });
  }

  desktopEscapeReady(): boolean {
    if (process.platform === "darwin") return this.desktopEscape.ready;
    if (this.deps.winHostBridge) return this.deps.winHostBridge.connected && this.desktopEscape.ready;
    // Native Linux currently has no host-wide hardware Escape monitor unless one connects explicitly.
    return this.desktopEscape.ready;
  }

  verifyFileSandbox(): Promise<SandboxStatus> {
    return (this.fileSandboxCheck ??= probeLocalFileSandbox().then((r) => r.status));
  }

  stopFileWorkersAndDesktop(): Promise<void> {
    for (const remote of this.remoteDesktopChildren.values()) {
      remote.killed = true;
      remote.abort.abort();
    }
    const tasks: Promise<unknown>[] = [
      this.deps.getDesktopAuthority().stopInputHelper().catch(() => undefined),
      stopChildren([
        ...this.fileWorkers,
        ...this.desktopChildren.keys(),
        ...this.deps.getDesktopAuthority().preparationChildren(),
      ]),
    ];
    if (this.deps.winHostBridge?.connected) {
      const bridge = this.deps.winHostBridge;
      tasks.push(
        bridge.killAgentDesktop().catch(() => undefined),
        bridge.setOverlayState({ active: false }).catch(() => undefined),
        bridge.setWindowOpacity(1.0).catch(() => undefined),
      );
    }
    if (this.deps.linuxWindowOpacity?.hasTrackedDimmedWindows) {
      tasks.push(this.deps.linuxWindowOpacity.setOpacity(1.0).catch(() => undefined));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  stopObservers(): Promise<void> {
    this.deps.onObserversStopped?.();
    const tasks: Promise<unknown>[] = [stopChildren(this.observers)];
    if (this.deps.winHostBridge?.connected) {
      const bridge = this.deps.winHostBridge;
      tasks.push(
        bridge.setObservationWatch({ active: false }).catch(() => undefined),
        bridge.setOverlayState({ active: false }).catch(() => undefined),
        bridge.setWindowOpacity(1.0).catch(() => undefined),
        bridge.setHotkeyWatch(false, false).catch(() => undefined),
      );
    }
    if (this.deps.linuxWindowOpacity?.hasTrackedDimmedWindows) {
      tasks.push(this.deps.linuxWindowOpacity.setOpacity(1.0).catch(() => undefined));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  stopDesktop(): Promise<void> {
    // A native confirmation can be opened while checking buffered input. Only
    // the requesting, still-unlaunched operation can resume after that dialog.
    // Escape, revocation and disconnect still cancel every pending operation.
    const waiting = this.reviewingInput.getStore();
    for (const remote of this.remoteDesktopChildren.values()) {
      if (remote === waiting) continue;
      remote.killed = true;
      remote.abort.abort();
    }
    const tasks: Promise<unknown>[] = [
      this.deps.getDesktopAuthority().stopInputHelper().catch(() => undefined),
      stopChildren([
        ...this.desktopChildren.keys(),
        ...this.deps.getDesktopAuthority().preparationChildren(),
      ]),
    ];
    if (this.deps.winHostBridge?.connected) {
      const bridge = this.deps.winHostBridge;
      tasks.push(
        bridge.killAgentDesktop().catch(() => undefined),
        bridge.setOverlayState({ active: false }).catch(() => undefined),
        bridge.setWindowOpacity(1.0).catch(() => undefined),
        bridge.setEscapeWatch(false).catch(() => undefined),
      );
    }
    if (this.deps.linuxWindowOpacity?.hasTrackedDimmedWindows) {
      tasks.push(this.deps.linuxWindowOpacity.setOpacity(1.0).catch(() => undefined));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  private stopGuestChild(child: ChildProcess | undefined, fastExit = false): void {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }
    const term = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          /* Already exited. */
        }
      }
    }, fastExit ? 500 : 5_000);
    term.unref();
    const kill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* Already exited. */
        }
      }
    }, fastExit ? 1_500 : 7_000);
    kill.unref();
    child.once("close", () => {
      clearTimeout(term);
      clearTimeout(kill);
    });
  }

  private killChild(child: ChildProcess, sig: NodeJS.Signals): void {
    if (this.claudeChildren.has(child) && process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        /* Group already exited. */
      }
    }
    try {
      child.kill(sig);
    } catch {
      /* Already exited. */
    }
  }

  writeChildStdin(childId: string, ownedChildren: Set<string>, b64: unknown, eof: unknown): void {
    const remote = this.remoteDesktopChildren.get(childId);
    if (remote && ownedChildren.has(childId)) {
      if (remote.launched || remote.killed) return;
      if (typeof b64 === "string" && b64) {
        const buf = Buffer.from(b64, "base64");
        if (remote.stdinBytes + buf.length <= 1024 * 1024) {
          remote.chunks.push(buf);
          remote.stdinBytes += buf.length;
        }
      }
      if (eof === true) {
        remote.launched = true;
        remote.launch(Buffer.concat(remote.chunks));
      }
      return;
    }
    const child = this.children.get(childId);
    const input = child?.stdin;
    if (!ownedChildren.has(childId) || !input || input.destroyed) return;
    if (typeof b64 === "string" && b64) input.write(Buffer.from(b64, "base64"));
    if (eof === true) input.end();
  }

  killOwnedChild(childId: string, ownedChildren: Set<string>, signal: unknown): void {
    const remote = this.remoteDesktopChildren.get(childId);
    if (remote && ownedChildren.has(childId)) {
      remote.killed = true;
      remote.abort.abort();
      if (!remote.launched) {
        remote.launched = true;
        remote.launch(Buffer.alloc(0));
      }
      return;
    }
    const child = this.children.get(childId);
    if (!child || !ownedChildren.has(childId)) return;
    if (this.guests.has(childId)) {
      this.stopGuestChild(child);
      return;
    }
    const sig: NodeJS.Signals =
      typeof signal === "string" && ALLOWED_CHILD_SIGNALS.has(signal as NodeJS.Signals)
        ? (signal as NodeJS.Signals)
        : "SIGTERM";
    this.killChild(child, sig);
    // A chat stays busy until its CLI has closed, and a hung CLI can ignore a request to stop.
    if (sig !== "SIGKILL" && this.claudeChildren.has(child)) {
      const force = setTimeout(() => this.killChild(child, "SIGKILL"), CLAUDE_STOP_GRACE_MS);
      child.once("close", () => clearTimeout(force));
    }
  }

  cleanupOwned(ownedChildren: Iterable<string>): void {
    for (const id of ownedChildren) {
      const remote = this.remoteDesktopChildren.get(id);
      if (remote) {
        remote.killed = true;
        remote.abort.abort();
        if (!remote.launched) {
          remote.launched = true;
          remote.launch(Buffer.alloc(0));
        }
        continue;
      }
      const ch = this.children.get(id);
      if (this.guests.has(id)) {
        this.stopGuestChild(ch);
        continue;
      }
      if (ch) this.killChild(ch, "SIGKILL");
    }
  }

  async stopAll(): Promise<void> {
    for (const [id, child] of this.children) {
      if (this.guests.has(id)) {
        this.stopGuestChild(child, true);
        continue;
      }
      this.killChild(child, "SIGKILL");
    }
    for (const remote of this.remoteDesktopChildren.values()) {
      remote.killed = true;
      remote.abort.abort();
    }
    if (this.deps.winHostBridge?.connected) {
      void this.deps.winHostBridge.killAgentDesktop().catch(() => undefined);
    }
    await this.deps.getDesktopAuthority().stopInputHelper().catch(() => undefined);
    await Promise.all(this.guests.values());
  }

  async killDesktopChildrenMatching(include: (name: string) => boolean): Promise<void> {
    const writers = [...this.desktopChildren].filter(([, name]) => include(name)).map(([child]) => child);
    writers.push(...this.deps.getDesktopAuthority().preparationChildren(include));
    for (const remote of this.remoteDesktopChildren.values()) {
      if (include(remote.scopeName)) {
        remote.killed = true;
        remote.abort.abort();
      }
    }
    if (this.deps.winHostBridge?.connected) {
      await this.deps.winHostBridge.killAgentDesktop().catch(() => undefined);
    }
    await Promise.all(writers.map((child) => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("close", () => resolve());
      this.killChild(child, "SIGKILL");
    })));
  }

  async eraseClaudeData(params: Record<string, unknown>): Promise<void> {
    const id = params.sessionId;
    if (id !== undefined && (typeof id !== "string" || !CLAUDE_SESSION_UUID_RE.test(id))) {
      throw new Error("Invalid Claude session.");
    }
    // Wait for writers before erasing transcripts or scratch directories. The broker never traverses CLI-controlled paths.
    const writers = [...this.claudeChildren].filter(([, session]) => id === undefined || session === id);
    await Promise.all(writers.map(([child]) => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("close", () => resolve());
      this.killChild(child, "SIGKILL");
    })));
    if (!requireChildVolume(this.deps.dataDir, "work", false)) return;
    const config = claudeConfigDir(this.deps.dataDir);
    if (fs.existsSync(config)) {
      brokerDirectory(config);
      const workerPath = fileURLToPath(new URL("../engine/claude-code/erase-worker.mjs", import.meta.url));
      const wrapped = wrapMlWorkerCommand(
        JSON.stringify({ config, sessionId: id, credentials: params.forgetKeys === true && id === undefined }),
        {},
        { workerPath, extraWriteDirs: [config], dataDir: this.deps.dataDir },
      );
      const child = spawnWrapped(wrapped, { stdio: ["ignore", "ignore", "ignore"] });
      const eraseId = `erase_${randomBytes(6).toString("hex")}`;
      this.children.set(eraseId, child);
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            child.kill("SIGKILL");
          } catch {
            /* Already exited. */
          }
          this.children.delete(eraseId);
          reject(new Error("Timed out erasing this app's Claude data."));
        }, 30_000);
        timer.unref();
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.children.delete(eraseId);
          if (err) reject(err);
          else resolve();
        };
        child.once("error", (err) => finish(err));
        child.once("close", (code) =>
          finish(code === 0 ? undefined : new Error("Could not erase this app's Claude data.")),
        );
      });
    }
    if (id === undefined) {
      safeRmTree(path.join(this.deps.dataDir, "child-work", "claude"));
      safeRmTree(path.join(this.deps.dataDir, "child-work", "claude-tmp"));
    }
  }

  async start(
    requested: unknown,
    send: (frame: BrokerFrame) => boolean,
    ownedChildren: Set<string>,
    signal: AbortSignal,
    channel: Duplex,
  ): Promise<{ childId: string; pid?: number }> {
    // Nothing below reads the request directly. Every program path, folder and environment used
    // from here on is one the policy fixed or checked.
    const reqObj = typeof requested === "object" && requested !== null && !Array.isArray(requested)
      ? (requested as { kind?: unknown })
      : null;
    let bridgeAgentDesktopPath: string | null | undefined;
    if (reqObj?.kind === "computer-use" && this.deps.winHostBridge?.connected && !this.deps.spawnPolicy.findAgentDesktop) {
      bridgeAgentDesktopPath = await this.deps.winHostBridge.locateAgentDesktop(
        process.env[envName("AGENT_DESKTOP_PATH")]?.trim() || undefined,
      );
    }
    const profile = sanitizeSpawnProfile(requested, {
      dataDir: this.deps.dataDir,
      findClaude: findClaudeBinary,
      findAgentDesktop: locateAgentDesktopOnHost,
      ...this.deps.spawnPolicy,
      ...(bridgeAgentDesktopPath !== undefined ? { findAgentDesktop: () => bridgeAgentDesktopPath ?? null } : {}),
    });
    const limits = {
      "native-observer": 3,
      "run-guest": 6,
      "file-worker": 10,
      "document-worker": 6,
      "ml-worker": 8,
      "stdio-mcp": 6,
      "claude-code": 7,
      "computer-use": 8,
    };
    const count = this.spawnSlots.get(profile.kind) ?? 0;
    const total = Array.from(this.spawnSlots.values()).reduce((a, b) => a + b, 0);
    if (count >= limits[profile.kind] || total >= 40) throw new Error("All process slots for this operation are in use.");
    this.spawnSlots.set(profile.kind, count + 1);
    const releaseSlot = () => this.spawnSlots.set(profile.kind, (this.spawnSlots.get(profile.kind) ?? 1) - 1);
    try {
      return await this.spawnChecked(profile, send, ownedChildren, signal, releaseSlot, channel);
    } catch (error) {
      releaseSlot();
      throw error;
    }
  }

  private async spawnChecked(
    profile: ReturnType<typeof sanitizeSpawnProfile>,
    send: (frame: BrokerFrame) => boolean,
    ownedChildren: Set<string>,
    signal: AbortSignal,
    releaseSlot: () => void,
    channel: Duplex,
  ) {
    const hostPermissions = this.deps.getHostPermissions();
    const desktopAuthority = this.deps.getDesktopAuthority();
    let command: string;
    let args: string[];
    let cwd: string | undefined;
    let env: Record<string, string>;
    let turnSnapshot: string | undefined;
    let egress: Awaited<ReturnType<typeof openClaudeEgress>> | undefined;
    let completion: { endpoint: string; revision: number } | undefined;
    let desktop: Awaited<ReturnType<DesktopAuthority["prepare"]>> | undefined;
    const cleanTurn = () => {
      desktop?.finish();
      egress?.close();
      if (turnSnapshot) safeRmTree(turnSnapshot);
    };
    let engine: ProcessSandboxEngine = "none";

    switch (profile.kind) {
      case "run-guest": {
        // launchGuest checks the guest inventory and verifies QEMU immediately before launch.
        break;
      }
      case "document-worker": {
        cwd = "/";
        const wrapped = wrapMlWorkerCommand("", profile.env, {
          workerPath: profile.workerPath,
          nodeArgs: ["--max-old-space-size=256"],
          dataDir: this.deps.dataDir,
        });
        command = wrapped.command;
        args = wrapped.args;
        env = wrapped.env;
        engine = wrapped.engine;
        break;
      }
      case "file-worker": {
        const driver =
          process.platform === "darwin"
            ? macosSandboxDriver
            : process.platform === "linux"
              ? linuxSandboxDriver
              : null;
        if (!driver) throw new Error("No OS sandbox driver available for file worker.");
        const verified = await this.verifyFileSandbox();
        if (verified.level !== "os" || verified.engine !== driver.engine) {
          throw new Error("File sandbox verification failed.");
        }
        let sandboxGrants = profile.grants;
        if (!profile.builtinNotes) {
          profile.grants = await hostPermissions.checkFoldersAsync(profile.grants);
          const inactiveDrives = hostPermissions.inactiveDrivePaths();
          if (inactiveDrives.length) profile.denied = [...new Set([...profile.denied, ...inactiveDrives])];
          profile.configJson = JSON.stringify({
            ...JSON.parse(profile.configJson),
            grants: profile.grants,
            denied: profile.denied,
          });
          // Mirror broker-owned read-only iCloud roots and strictly nested runtime readOnlyRoots
          // as read-only grants in the OS sandbox profile (Seatbelt / Bubblewrap). Never append a
          // path unless it is strictly inside an already-authorized writable grant.
          const effectiveReadOnlyRoots = [
            ...new Set([...hostPermissions.readOnlyDrivePaths(), ...(profile.readOnlyRoots ?? [])]),
          ];
          sandboxGrants = profile.grants.map((g) => ({ ...g }));
          if (effectiveReadOnlyRoots.length) {
            for (const ro of effectiveReadOnlyRoots) {
              let exactMatch = false;
              let strictlyInsideWrite = false;
              for (const g of sandboxGrants) {
                if (isPathWithin({ parent: ro, child: g.path })) {
                  g.mode = "read";
                  if (isPathWithin({ parent: g.path, child: ro })) exactMatch = true;
                } else if (g.mode === "write" && isPathWithin({ parent: g.path, child: ro })) {
                  strictlyInsideWrite = true;
                }
              }
              if (strictlyInsideWrite && !exactMatch) {
                sandboxGrants.push({ path: ro, mode: "read" });
              }
            }
          }
        }
        const spec = driver.spawnSpec(sandboxGrants, profile.workerPath, profile.configJson, {
          strict: verified.profile === "strict",
          denied: profile.denied,
          dataDir: this.deps.dataDir,
        });
        command = spec.command;
        args = spec.args;
        cwd = spec.cwd;
        env = spec.env;
        engine = driver.engine;
        break;
      }
      case "stdio-mcp": {
        if (profile.serverId) {
          const raw = await this.deps.vault.readSecret(`mcp_env:${profile.serverId}`);
          const saved = decodeStdioSecret(raw);
          if (raw && (!saved || !sameCommand(saved, { command: profile.command, args: profile.args }))) {
            throw new Error(MCP_COMMAND_CHANGED);
          }
          if (saved && Object.keys(saved.env).length) {
            throw new Error("This server requires managed credentials. Configure a destination-bound HTTP MCP connection.");
          }
        }
        break;
      }
      case "claude-code": {
        // Always inside the Claude Code sandbox. A request cannot ask for anything else: the wire
        // type has no such field, and one sent anyway is never read.
        requireChildVolume(this.deps.dataDir, "work");
        cwd = brokerDirectory(profile.workDir);
        if (profile.env.CLAUDE_CONFIG_DIR) brokerDirectory(profile.env.CLAUDE_CONFIG_DIR);
        const call = profile.invocation;
        const transactions = this.deps.getTransactions();
        if (call.action === "verify") {
          if (!transactions.grants.consumeVerification("claude-code", call.model)) throw new Error("Model verification expired.");
        } else if (call.action === "turn" || call.action === "complete") {
          await transactions.model("claude-code", call.model, { system: call.system, tools: "tools" in call ? call.tools : undefined }, signal, call.action === "turn" ? "chat" : "completion");
        } else if (call.action === "login" || call.action === "logout") transactions.grants.revoke("claude-code");
        turnSnapshot = fs.mkdtempSync(path.join(path.dirname(cwd), "turn-"));
        try {
          egress = await openClaudeEgress(this.deps.dataDir, turnSnapshot, call, profile.port, this.deps.claudeProviderFixture, data => transactions.inspect(data));
          if (process.platform === "darwin") profile.env.PATH = claudeMacPath(turnSnapshot, profile.env.PATH);
          const { args: cliArgs, mcp } = claudeCommand(call, turnSnapshot, egress.port);
          if (mcp && (call.action === "verify" || "system" in call)) {
            const system = call.action === "verify" ? "This is a connection test. Answer in one word." : call.system;
            fs.writeFileSync(path.join(turnSnapshot, "system.txt"), system, { mode: 0o600, flag: "wx" });
            fs.writeFileSync(path.join(turnSnapshot, "mcp.json"), mcp, { mode: 0o600, flag: "wx" });
          }
          const wrapped = wrapClaudeCodeCommand(cliArgs, { ...profile.env, ...egress.env }, {
            binaryPath: profile.binaryPath,
            workDir: profile.workDir,
            runDir: turnSnapshot,
            tmpDir: profile.tmpDir ? brokerDirectory(profile.tmpDir) : undefined,
            gatewayPort: egress.port,
            gatewaySocket: egress.socketPath,
            login: call.action === "login",
            claudeConfigDir: profile.env.CLAUDE_CONFIG_DIR,
            dataDir: this.deps.dataDir,
          });
          command = wrapped.command;
          args = wrapped.args;
          env = wrapped.env;
          engine = wrapped.engine;
        } catch (error) {
          cleanTurn();
          throw error;
        }
        break;
      }
      case "ml-worker": {
        const wrapped = wrapMlWorkerCommand(profile.configJson, profile.env, {
          workerPath: profile.workerPath,
          cacheDir: profile.cacheDir,
          extraWriteDirs: profile.extraWriteDirs,
          dataDir: this.deps.dataDir,
        });
        command = wrapped.command;
        args = wrapped.args;
        env = wrapped.env;
        engine = wrapped.engine;
        break;
      }
      case "native-observer": {
        if (process.platform !== "darwin") throw new Error("The native observer requires macOS.");
        const revision = hostPermissions.observerRevision;
        const policy = hostPermissions.observerPolicy;
        const desktopEnabled = hostPermissions.desktopEnabled;
        if (!desktopEnabled && !policy.prompt && !policy.ghost && !policy.clicks) {
          throw new Error("Enable the native feature in trusted Settings first.");
        }
        if (profile.action !== "run" && profile.action !== "status") {
          const now = Date.now();
          this.observerPromptTimes = this.observerPromptTimes.filter((at) => now - at < OBSERVER_PROMPT_WINDOW_MS);
          const last = this.observerPromptTimes.at(-1);
          if (
            (last !== undefined && now - last < OBSERVER_PROMPT_MIN_SPACING_MS) ||
            this.observerPromptTimes.length >= OBSERVER_PROMPT_MAX_PER_WINDOW
          ) {
            throw new Error("Please wait a moment before requesting another macOS permission.");
          }
          this.observerPromptTimes.push(now);
        }
        requireChildVolume(this.deps.dataDir, "work");
        const dir = brokerDirectory(path.join(this.deps.dataDir, "child-work", "observer-code"));
        const resolved =
          profile.action === "status" ? { path: await observerBinary.findExisting(dir) } : await observerBinary.resolve(dir);
        if (!resolved.path) throw new Error(resolved.error ?? "The macOS observer is not installed.");
        const currentPolicy = hostPermissions.observerPolicy;
        const currentDesktop = hostPermissions.desktopEnabled;
        if (
          hostPermissions.observerRevision !== revision ||
          currentDesktop !== desktopEnabled ||
          (!currentDesktop && !currentPolicy.prompt && !currentPolicy.ghost && !currentPolicy.clicks)
        ) {
          throw new Error("Native permissions changed during startup.");
        }
        const tmp = brokerDirectory(path.join(this.deps.dataDir, "child-work", "observer-tmp"));
        const flags =
          profile.action === "run"
            ? []
            : profile.action === "status"
              ? ["--check-permissions"]
              : ["--request-permission", profile.action];
        const ports = ownPorts();
        const checkedEndpoint = currentPolicy.endpoint ? validateLocalLlmUrl(currentPolicy.endpoint, ports) : "";
        const authorized = {
          ...currentPolicy,
          endpoint: checkedEndpoint,
          desktop: currentDesktop,
          blocked: hostPermissions.desktopPolicy.blocked,
          ownPorts: ports,
          brandBundleId: BRAND.bundleId,
          brandNames: [...new Set([BRAND.id, ...Object.values(BRAND.copy).map((c) => c.name)])],
        };
        const childEnv = {
          ...observerChildEnv(),
          HOME: tmp,
          TMPDIR: tmp,
          UNSWITCH_OBSERVER_POLICY: JSON.stringify(authorized),
        } as Record<string, string>;
        if (profile.action === "run" && currentPolicy.ghost && checkedEndpoint) {
          completion = { endpoint: checkedEndpoint, revision };
        }
        const wrapped = wrapObserverCommand(resolved.path, flags, childEnv, {
          tmpDir: tmp,
          dataDir: this.deps.dataDir,
          observerFeatures: observerFeaturesForAction(profile.action, currentPolicy, currentDesktop),
        });
        command = wrapped.command;
        args = wrapped.args;
        env = wrapped.env;
        engine = wrapped.engine;
        cwd = tmp;
        break;
      }
      case "computer-use": {
        if (!this.deps.winHostBridge?.connected) requireChildVolume(this.deps.dataDir, "work");
        desktop = await desktopAuthority.prepare(profile, signal);
        if (desktop.immediateResult !== undefined) {
          const childId = `ch_${randomBytes(8).toString("hex")}`;
          const out = Buffer.from(desktop.immediateResult, "utf8");
          const { finish: finishDesktop, validate } = desktop;
          setImmediate(() => {
            try {
              validate();
            } catch {
              releaseSlot();
              finishDesktop();
              send({ type: "child_exit", childId, code: 1, signal: null, error: "Desktop operation was stopped." });
              return;
            }
            for (let i = 0; i < out.length; i += 64 * 1024) {
              send({ type: "child_data", childId, stream: "stdout", b64: out.subarray(i, i + 64 * 1024).toString("base64") });
            }
            releaseSlot();
            finishDesktop();
            send({ type: "child_exit", childId, code: 0, signal: null });
          });
          return { childId };
        }
        if (desktop.runRemote || desktop.checkStdin) {
          const childId = `ch_${randomBytes(8).toString("hex")}`;
          const { finish: finishDesktop, validate, filter, runRemote, checkStdin, wrapped: desktopWrapped } = desktop;
          const abort = new AbortController();
          const scopeName = path.basename(profile.agentDesktopHome);
          let fallbackTimer: NodeJS.Timeout | undefined;
          const entry: RemoteDesktopChild = {
            scopeName,
            abort,
            chunks: [],
            stdinBytes: 0,
            launched: false,
            killed: false,
            launch: (stdinBuf: Buffer) => {
              if (fallbackTimer) clearTimeout(fallbackTimer);
              void (async () => {
                let code = 0;
                let error: string | undefined;
                try {
                  validate();
                  if (entry.killed || signal.aborted || abort.signal.aborted) {
                    throw new Error("Desktop operation was stopped.");
                  }
                  const combinedSignal = AbortSignal.any([signal, abort.signal]);
                  if (checkStdin) {
                    const gate = await this.reviewingInput.run(entry, checkStdin, stdinBuf, combinedSignal);
                    if (!gate.ok) {
                      const out = Buffer.from(gate.immediateResult, "utf8");
                      for (let i = 0; i < out.length; i += 64 * 1024) {
                        send({ type: "child_data", childId, stream: "stdout", b64: out.subarray(i, i + 64 * 1024).toString("base64") });
                      }
                      code = 0;
                      return;
                    }
                    validate();
                    if (entry.killed || combinedSignal.aborted) {
                      throw new Error("Desktop operation was stopped.");
                    }
                  }
                  if (runRemote) {
                    const res = await runRemote(stdinBuf, combinedSignal);
                    validate();
                    if (res.timedOut) {
                      const msg = JSON.stringify({
                        ok: false,
                        error: { code: "TIMEOUT", message: "Desktop helper timed out on Windows." },
                      }) + "\n";
                      const out = Buffer.from(msg, "utf8");
                      send({ type: "child_data", childId, stream: "stdout", b64: out.toString("base64") });
                      code = 1;
                    } else if (filter) {
                      const out = Buffer.from(filter(res.stdout, res.code), "utf8");
                      for (let i = 0; i < out.length; i += 64 * 1024) {
                        send({ type: "child_data", childId, stream: "stdout", b64: out.subarray(i, i + 64 * 1024).toString("base64") });
                      }
                      code = res.code;
                    } else {
                      const out = Buffer.from(res.stdout, "utf8");
                      for (let i = 0; i < out.length; i += 64 * 1024) {
                        send({ type: "child_data", childId, stream: "stdout", b64: out.subarray(i, i + 64 * 1024).toString("base64") });
                      }
                      if (res.stderr) {
                        send({ type: "child_data", childId, stream: "stderr", b64: Buffer.from(res.stderr, "utf8").toString("base64") });
                      }
                      code = res.code;
                    }
                  } else {
                    const localChild = spawnWrapped(desktopWrapped, { cwd: profile.tmpDir, stdio: ["pipe", "pipe", "pipe"] });
                    this.desktopChildren.set(localChild, scopeName);
                    const onAbortLocal = () => this.killChild(localChild, "SIGKILL");
                    combinedSignal.addEventListener("abort", onAbortLocal, { once: true });
                    const outChunks: Buffer[] = [];
                    let outBytes = 0;
                    localChild.stdout?.on("data", (chunk: Buffer) => {
                      outBytes += chunk.length;
                      if (outBytes > 16 * 1024 * 1024) this.killChild(localChild, "SIGKILL");
                      else outChunks.push(chunk);
                    });
                    localChild.stdin?.on("error", () => undefined);
                    if (stdinBuf.length) localChild.stdin?.end(stdinBuf);
                    else localChild.stdin?.end();
                    try {
                      const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
                        localChild.once("error", rejectExit);
                        localChild.once("close", (c) => resolveExit(c));
                      });
                      if (outBytes > 16 * 1024 * 1024) throw new Error("Desktop output is too large.");
                      const rawOut = Buffer.concat(outChunks).toString("utf8");
                      const finalOut = filter ? Buffer.from(filter(rawOut, exitCode ?? 1), "utf8") : Buffer.from(rawOut, "utf8");
                      for (let i = 0; i < finalOut.length; i += 64 * 1024) {
                        send({ type: "child_data", childId, stream: "stdout", b64: finalOut.subarray(i, i + 64 * 1024).toString("base64") });
                      }
                      code = exitCode ?? 1;
                    } finally {
                      combinedSignal.removeEventListener("abort", onAbortLocal);
                      this.desktopChildren.delete(localChild);
                    }
                  }
                } catch (err) {
                  code = 1;
                  error = err instanceof Error ? err.message : "Desktop operation failed.";
                } finally {
                  this.remoteDesktopChildren.delete(childId);
                  ownedChildren.delete(childId);
                  releaseSlot();
                  finishDesktop();
                  send({ type: "child_exit", childId, code, signal: null, error });
                }
              })();
            },
          };
          this.remoteDesktopChildren.set(childId, entry);
          ownedChildren.add(childId);
          fallbackTimer = setTimeout(() => {
            if (!entry.launched) {
              entry.launched = true;
              entry.launch(Buffer.concat(entry.chunks));
            }
          }, checkStdin ? 500 : 150);
          fallbackTimer.unref?.();
          return { childId };
        }
        try {
          desktop.validate();
        } catch (error) {
          desktop.finish();
          throw error;
        }
        const wrapped = desktop.wrapped;
        command = wrapped.command;
        args = wrapped.args;
        env = wrapped.env;
        engine = wrapped.engine;
        cwd = profile.tmpDir;
        break;
      }
      default: {
        const unknown: never = profile;
        throw new Error("Unsupported child profile: " + String(unknown));
      }
    }

    if (signal.aborted) {
      cleanTurn();
      signal.throwIfAborted();
    }
    const childId = `ch_${randomBytes(8).toString("hex")}`;
    // `engine` is set for the kinds wrapped by the process sandbox; on Linux their sandbox options
    // (which carry the child's environment) go down a private pipe, not the command line.
    const isGuest = profile.kind === "run-guest" || profile.kind === "stdio-mcp";
    let child: ChildProcess;
    try {
      if (isGuest) {
        const guest = profile.kind === "stdio-mcp"
          ? await launchStdioGuest(this.deps.dataDir, [profile.command, ...profile.args], signal)
          : launchGuest(this.deps.dataDir);
        child = guest;
        this.guests.set(childId, guest.shutdownComplete);
      } else {
        // Spawn Claude CLI detached on POSIX so it gets its own session with no controlling terminal (`F80`).
        const detachClaude = profile.kind === "claude-code" && process.platform !== "win32";
        // The fixed verification prompt is in argv. Never expose a writable pipe for it.
        const verify = profile.kind === "claude-code" && profile.invocation.action === "verify";
        child = spawnWrapped(
          { command: command!, args: args!, env: env!, engine },
          {
            cwd,
            detached: detachClaude,
            stdio: completion ? ["pipe", "pipe", "pipe", "pipe"] : [verify ? "ignore" : "pipe", "pipe", "pipe"],
          },
        );
        if (completion) {
          const { revision, endpoint } = completion;
          attachLocalCompletion(
            child.stdio[3] as Duplex,
            this.deps.dataDir,
            endpoint,
            () => hostPermissions.observerRevision === revision,
          );
        }
      }
    } catch (error) {
      cleanTurn();
      throw error;
    }
    if (profile.kind === "native-observer") this.observers.add(child);
    if (profile.kind === "file-worker") this.fileWorkers.add(child);
    child.stdin?.on("error", () => {});
    if (profile.kind === "claude-code") {
      this.claudeChildren.set(child, profile.invocation.action === "turn" ? profile.invocation.session : undefined);
    }
    if (profile.kind === "computer-use" && profile.agentDesktopHome) {
      this.desktopChildren.set(child, path.basename(profile.agentDesktopHome));
    }
    this.children.set(childId, child);
    ownedChildren.add(childId);

    const desktopOutput: Buffer[] = [];
    let desktopBytes = 0;
    let observerLineBuf = "";
    let observerLineDropping = false;
    const watchObserverEscape = profile.kind === "native-observer" && profile.action === "run";
    if (watchObserverEscape) child.once("exit", () => this.desktopEscape.disconnected(child));
    let drainPending = false;
    const onChannelDrain = () => {
      drainPending = false;
      child.stdout?.resume();
      child.stderr?.resume();
    };
    const relayStream = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const ok = send({ type: "child_data", childId, stream, b64: chunk.toString("base64") });
      if (!ok && !channel.destroyed) {
        if (watchObserverEscape) {
          // Never pause the observer pipe (pausing would stall the broker's global Escape listener).
          // Normal snapshot_episode/redacted_screenshot replies exceed Node's 16 KB socket highWaterMark;
          // only kill if the runtime stops draining until backpressure exceeds 32 MB.
          if (channel.writableLength > 32 * 1024 * 1024) {
            this.desktopEscape.disconnected(child);
            try {
              child.kill("SIGKILL");
            } catch {
              /* Already exited. */
            }
          }
          return;
        }
        if (profile.kind === "stdio-mcp" && channel.writableLength > 32 * 1024 * 1024) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* Already exited. */
          }
          return;
        }
        child.stdout?.pause();
        child.stderr?.pause();
        if (!drainPending) {
          drainPending = true;
          channel.once("drain", onChannelDrain);
        }
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (desktop?.filter) {
        desktopBytes += chunk.length;
        if (desktopBytes > 16 * 1024 * 1024) child.kill("SIGKILL");
        else desktopOutput.push(chunk);
        return;
      }
      if (watchObserverEscape) {
        const text = chunk.toString("utf8");
        let pos = 0;
        while (pos < text.length) {
          const nl = text.indexOf("\n", pos);
          if (nl === -1) {
            if (!observerLineDropping) {
              const tailLen = text.length - pos;
              if (observerLineBuf.length + tailLen > 4096) {
                observerLineBuf = "";
                observerLineDropping = true;
              } else {
                observerLineBuf += pos === 0 ? text : text.slice(pos);
              }
            }
            break;
          }
          if (observerLineDropping) {
            observerLineDropping = false;
            observerLineBuf = "";
            pos = nl + 1;
            continue;
          }
          const lineLen = observerLineBuf.length + (nl - pos);
          if (lineLen <= 4096) {
            const line = (observerLineBuf + text.slice(pos, nl)).trim();
            observerLineBuf = "";
            if (line.includes("escape") || line.includes("physical_user_input")) {
              try {
                const ev = JSON.parse(line) as { event?: unknown; ready?: unknown };
                if (ev.event === "physical_user_input") {
                  desktopAuthority.notePhysicalUserInput();
                } else {
                  this.desktopEscape.observe(child, ev);
                }
              } catch {
                /* Ignore non-JSON observer lines. */
              }
            }
          } else {
            observerLineBuf = "";
          }
          pos = nl + 1;
        }
      }
      relayStream("stdout", chunk);
    });
    if (profile.kind === "stdio-mcp") child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer) => {
      if (desktop?.filter) return;
      relayStream("stderr", chunk);
    });
    const done = (code: number | null, signalName: string | null, error?: string) => {
      if (!this.children.has(childId)) return;
      if (drainPending) {
        drainPending = false;
        channel.off("drain", onChannelDrain);
      }
      if (desktop?.filter) {
        try {
          if (desktopBytes > 16 * 1024 * 1024) throw new Error("Desktop output is too large.");
          const out = Buffer.from(desktop.filter(Buffer.concat(desktopOutput).toString("utf8"), code ?? 1));
          for (let i = 0; i < out.length; i += 64 * 1024) {
            send({ type: "child_data", childId, stream: "stdout", b64: out.subarray(i, i + 64 * 1024).toString("base64") });
          }
        } catch (e) {
          error = e instanceof Error ? e.message : "Desktop target changed.";
          code = 1;
        }
      }
      releaseSlot();
      this.guests.delete(childId);
      this.children.delete(childId);
      if (watchObserverEscape) this.desktopEscape.disconnected(child);
      this.observers.delete(child);
      this.fileWorkers.delete(child);
      this.claudeChildren.delete(child);
      this.desktopChildren.delete(child);
      ownedChildren.delete(childId);
      cleanTurn();
      send({ type: "child_exit", childId, code, signal: signalName, error, blocked: egress?.outcome.blocked });
    };
    let spawnError: string | undefined;
    child.on("error", (err) => {
      spawnError = err.message;
    });
    child.once("close", (code, signalName) => {
      const complete = this.guests.get(childId);
      if (complete) void complete.then(() => done(code, signalName, spawnError));
      else done(code, signalName, spawnError);
    });
    return { childId, pid: child.pid };
  }
}
