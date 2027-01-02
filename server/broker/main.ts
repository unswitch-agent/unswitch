// Vault Broker & Sandbox Supervisor main process.
//
// Starts OUTSIDE the OS sandbox, holds the encrypted vault + master key + launcher HMAC secret, and
// starts the runtime (`server/boot.mjs --role=runtime`) inside macOS Seatbelt / Linux Bubblewrap with
// vault files, Keychain, and host key dirs kernel-denied. The RPC channel is one private socket pair
// that the runtime inherits at startup. In production the broker owns the UI origin and
// forwards API requests over a separate, private Unix socket.

import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { BRAND, brandCopy, envName } from "../../shared/brand.ts";
import { detectHostPlatform } from "../../shared/host-platform.ts";
import type { ProcessIsolation } from "../../shared/types.ts";
import { APP_ROOT, realTarget } from "../files/paths.ts";
import { installProviderPolicy, isolatedFetch } from "../egress/dispatch.ts";
import { azureRequestOrigin } from "../models/azure-models.ts";
import { openTrustedUI } from "./trusted-ui.ts";
import { openRuntimeListeners } from "./listeners.ts";
import { TailscaleHttpsManager } from "./tailscale.ts";
import { pairingLinkNotice, printPairingLinkOnSignal, shouldPrintPairingLink, PORT, WEB_PORT, PROD } from "../security/gate-helpers.ts";
import { detectProcessSandboxEngine, spawnWrapped, verifyRuntimeSandbox, wrapRuntimeCommand, type RuntimeSandboxOptions } from "../security/process-sandbox.ts";
import { isInheritedPipe, takeLauncherSecret, takeStdinMasterKey } from "../security/secret-pipe.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { rejectVaultOverlap } from "../store/profile-files.ts";
import { OlderProfileError } from "../store/profile-setup.ts";
import { unlockProfile } from "../store/profile.ts";
import { prepareChildVolumes } from "./child-volumes.ts";
import { hostOptions } from "./storage-setup.ts";
import { privateDir, safeRmTree, scrubLogMessage, writePrivate } from "../store/private.ts";
import { removeRetiredPluginData } from "../store/retired-plugins.ts";
import { APP_VERSION } from "../version.ts";
import { pickEnv } from "./child-env.ts";
import { setHostPromptHooks } from "./host-permissions.ts";
import { BROKER_CHANNEL_FD, BROKER_ROLE_ENV } from "./protocol.ts";
import { BrokerServer } from "./service.ts";
import { WinHostBridge } from "./win-host-bridge.ts";

// Strip ANSI CSI/OSC/ESC sequences, 8-bit C1 controls, Bidi overrides, and control chars (keeping \n and \t)
// so a compromised runtime cannot repaint or spoof broker TTY prompts.
const TERMINAL_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]|\u009d[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)|[\x00-\x08\x0b-\x1f\x7f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const MAX_PAUSED_LOG_BYTES = 64 * 1024;
const MAX_RUNTIME_LOG_LINE = 4096;
const RUNTIME_LOG_PREFIX = "[runtime] ";

export const SDK_PROVIDER_ORIGINS: ReadonlySet<string> = new Set([
  "https://api.anthropic.com",
  "https://api.mistral.ai",
  "https://api.openai.com",
  "https://api.trustedrouter.com",
  "https://auth.openai.com",
  "https://chatgpt.com",
  "https://openrouter.ai",
  "https://generativelanguage.googleapis.com",
]);

/** Installs the broker's default-deny global fetch override and provider Web Policy hook. */
export function installBrokerEgress(
  dataDir: string,
  broker: Pick<BrokerServer, "authorizeProvider">,
): typeof fetch {
  const boundFetch = isolatedFetch(dataDir, {
    authorize: (url) => {
      // An Azure request may reach the person's own resource and nothing else. No other request may reach Azure.
      const azure = azureRequestOrigin();
      if (azure ? url.origin !== azure : !SDK_PROVIDER_ORIGINS.has(url.origin)) throw new Error("Unknown model provider destination.");
    },
    idleTimeoutMs: 120_000,
    timeoutMs: 15 * 60_000,
  });
  globalThis.fetch = boundFetch;
  installProviderPolicy((url, method) => broker.authorizeProvider(url, method));
  return boundFetch;
}

export function sanitizeRuntimeStreamChunk(text: string): string {
  return text.replace(TERMINAL_ESCAPE_RE, "");
}

/**
 * What the sandboxed runtime inherits from the broker's environment: these names and nothing else.
 * A list of what to remove can never be complete (any provider's key, any tool's token, a loader
 * hook), so this is a list of what to keep. Provider keys, the master key and the launcher secret
 * are simply not on it.
 */
const RUNTIME_ENV: ReadonlySet<string> = new Set([
  "HOME", "USER", "LOGNAME", "PATH", "SHELL", "TERM", "LANG", "LANGUAGE", "TZ",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TEMP", "TMP", "PATHEXT", "COMSPEC",
  "NODE_ENV", "FORCE_COLOR", "NO_COLOR",
  // The app's own settings that are not secrets.
  ...[
    "APP_PATH", "PORT", "WEB_PORT", "DATA_DIR", "BUNDLED_MODELS_DIR", "VOICE_LANGUAGE", "VOICE_IDLE_MS",
    "MEMORY_POOLING", "MEMORY_IDLE_MS", "AGENT_DESKTOP_PATH", "HOST_PLATFORM",
    "LAUNCH_SECRET_WARNING",
  ].map((name) => envName(name)),
]);

/**
 * Decides how the runtime will be confined, or ends the process. The app does not start when the
 * runtime sandbox cannot be shown to work.
 */
function checkIsolationOrRefuse(sandboxOptions: RuntimeSandboxOptions, onFail?: () => void): ProcessIsolation {
  const name = brandCopy().name;
  const check = verifyRuntimeSandbox(sandboxOptions);
  if (!check.verified) {
    onFail?.();
    console.error(
      `\n[isolation] ${name} did not start: its process sandbox is not working on this system.\n` +
        `  ${check.detail}` + (check.remediation ? `\n  ${check.remediation}` : ""),
    );
    // The launchers do not see this text, only the code. They point to `unswitch doctor`, which shows it.
    process.exit(77);
  }
  return { engine: check.engine, state: "enforced", detail: check.detail };
}

function buildRuntimeEnv(tmpDir: string): Record<string, string> {
  const env = pickEnv(RUNTIME_ENV, process.env, { locale: true });
  env[BROKER_ROLE_ENV] = "runtime";
  env[envName("HOST_PLATFORM")] = detectHostPlatform();
  // A temp folder of its own, so nothing the runtime leaves there is picked up by another program.
  env.TMPDIR = tmpDir;
  return env;
}

/** The launcher writes runtime-port before boot. This companion record confirms the runtime answered. */
export function recordRuntimeReady(dataDir: string, filesReady: boolean): void {
  try {
    const record = { pid: process.pid, port: PORT, version: APP_VERSION, filesReady };
    writePrivate(path.join(dataDir, "broker-private", "runtime-ready.json"), JSON.stringify(record) + "\n");
  } catch {
    // The installer may be unable to confirm this start, but the launcher must still get its reply.
    console.warn("[launcher] Could not record runtime readiness.");
  }
}

export async function runBrokerSupervisor(): Promise<void> {
  // The tray app or terminal reading these may go away first. A log line it no longer takes must not end the broker.
  for (const out of [process.stdout, process.stderr]) out.on("error", () => undefined);
  const launcherSecret = takeLauncherSecret();
  const expectsKey = process.env[envName("MASTER_KEY_STDIN")] === "1";
  const stdinMasterKey = takeStdinMasterKey();
  const winBridgeKey = envName("WIN_HOST_BRIDGE");
  const wantsWinBridge = process.env[winBridgeKey] === "1";
  delete process.env[winBridgeKey];
  const winHostBridge =
    wantsWinBridge && launcherSecret && isInheritedPipe(0) && isInheritedPipe(1)
      ? new WinHostBridge({ secret: launcherSecret, input: process.stdin, output: process.stdout })
      : undefined;

  const dataDir = DATA_DIR;
  rejectVaultOverlap(dataDir);
  if (fs.existsSync(dataDir)) rejectVaultOverlap(fs.realpathSync.native(dataDir));
  privateDir(dataDir);

  // On Linux, Bubblewrap mounts a dedicated in-namespace tmpfs at /tmp, so no host temp directory is needed.
  // Create `runtimeTmp` BEFORE `verifyRuntimeSandbox` so the start-up probe runs the exact profile launched (`F246`).
  const engine = detectProcessSandboxEngine();
  const runtimeTmp = engine === "linux-bwrap" || engine === "none"
    ? null
    : fs.mkdtempSync(path.join(realTarget(os.tmpdir()), `${BRAND.id}-runtime-`));
  // Obsidian notes operations outside DATA_DIR route through the confined file-worker,
  // so the runtime never receives direct write access to paths read from runtime-writable state.json.
  const sandboxOptions: RuntimeSandboxOptions = { dataDir, appRoot: APP_ROOT, writablePaths: runtimeTmp ? [runtimeTmp] : [] };

  // Checked first, before the vault is opened or anything is started: without a working sandbox
  // the runtime would hold everything this design keeps from it.
  const isolation = checkIsolationOrRefuse(sandboxOptions, () => {
    if (runtimeTmp) safeRmTree(runtimeTmp);
  });
  const rawHttpsPort = process.env[envName("HTTPS_PORT")]?.trim();
  let explicitHttpsPort: number | undefined;
  if (rawHttpsPort) {
    const parsed = Number(rawHttpsPort);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535 || parsed === PORT || (!PROD && parsed === WEB_PORT)) {
      throw new RangeError(`Invalid ${envName("HTTPS_PORT")}: must be an unused port between 1024 and 65535.`);
    }
    explicitHttpsPort = parsed;
  }
  if (wantsWinBridge && !winHostBridge) throw new Error("Windows host authentication is required.");
  let profile: Awaited<ReturnType<typeof unlockProfile>>;
  let volumes: ReturnType<typeof prepareChildVolumes>;
  try {
    if (expectsKey && !stdinMasterKey && !winHostBridge) throw new Error("Missing supplied master key.");
    profile = await unlockProfile(dataDir,hostOptions(dataDir,stdinMasterKey,winHostBridge));
    volumes = prepareChildVolumes(dataDir,profile.volumeKey);
    profile.volumeKey.fill(0);
    removeRetiredPluginData(dataDir);
  } catch (error) {
    if (runtimeTmp) safeRmTree(runtimeTmp);
    if (error instanceof OlderProfileError) {
      console.error(error.message);
      process.exit(79);
    }
    console.error("Storage locked. Unlock the key store, confirm recovery setup or use unswitch storage recover.");
    process.exit(78);
  }
  process.once("exit",() => {
    try { volumes.close(); }
    catch { console.error("Encrypted work volume remains mounted. Close open files and restart Unswitch."); }
    finally { profile.close(); }
  });
  delete process.env[envName("RECOVERY_FILE")];
  const lanProxySecret = randomBytes(32).toString("hex");
  const tailscale = new TailscaleHttpsManager({
    dataDir,
    runtimePort: PORT,
    webPort: PROD ? undefined : WEB_PORT,
    ...(explicitHttpsPort !== undefined ? { httpsPort: explicitHttpsPort } : {}),
    proxySecret: lanProxySecret,
    ...(winHostBridge ? { windows: winHostBridge } : {}),
  });
  const broker = new BrokerServer({
    dataDir,
    launcherSecret,
    profileKey: profile.vaultKey,
    runtimeReady: recordRuntimeReady,
    isolation,
    tailscale,
    winHostBridge,
  });
  // Provider SDKs including Gemini use global fetch internally. This override is installed
  // exclusively in the supervisor process. Tool arguments cannot choose its destination.
  installBrokerEgress(dataDir, broker);
  // Eagerly resolve the vault master key inside the broker, then clear UNSWITCH_MASTER_KEY /
  // UNSWITCH_MASTER_KEY_FILE from process.env so no broker helper process can inherit them (`F250`).
  broker.warmVault();
  delete process.env[envName("MASTER_KEY")];
  delete process.env[envName("MASTER_KEY_FILE")];
  void tailscale.tryStartOnBoot();

  // The runtime starts through the same plain-JS bootstrap as the broker, so it also runs with the
  // tsx cache off and is one process (the `tsx` command would put a wrapper process in between,
  // and the inherited channel would stop at the wrapper).
  const bootEntry = fileURLToPath(new URL("../boot.mjs", import.meta.url));
  // --disable-sigusr1: the runtime must never open Node's debugger on a signal (see boot.mjs).
  const runtimeArgs = ["--disable-sigusr1", bootEntry, "--role=runtime"];
  const runtimeEnv = buildRuntimeEnv(runtimeTmp ?? "/tmp");

  const frontend = PROD ? await openTrustedUI(PORT, path.join(APP_ROOT, "dist"), () => tailscale.activeProxyConfig()) : undefined;
  if (frontend) process.once("exit", frontend.shutdown);
  const listeners = frontend ?? await openRuntimeListeners(PORT);
  runtimeEnv[envName("IPV6_LISTENER")] = listeners.ipv6 === undefined ? "0" : "1";
  const wrapped = wrapRuntimeCommand(process.execPath, runtimeArgs, runtimeEnv, sandboxOptions);

  const useGroup = process.platform !== "win32";
  // The fourth entry is the broker channel: a socket pair made here, whose other end the runtime
  // inherits as descriptor 3. It is the only way to reach the broker.
  // (On Linux a fifth one carries the sandbox options, so the runtime's environment is not on a command line.)
  // Pipe runtime stdout/stderr through the broker so terminal escape sequences are stripped
  // and forwarding pauses while a host TTY confirmation prompt is active.
  let runtime: ChildProcess;
  try {
    runtime = spawnWrapped(wrapped, { cwd: APP_ROOT, detached: useGroup,
      stdio: ["pipe", "pipe", "pipe", "pipe", listeners.ipv4, ...(listeners.ipv6 === undefined ? [] : [listeners.ipv6])] });
  } finally { listeners.close(); }
  if (!runtime.stdin) throw new Error("Runtime storage pipe unavailable.");
  runtime.stdin.end(profile.runtimeKey.toString("hex") + "\n");
  profile.runtimeKey.fill(0);
  let promptPaused = false;
  let pausedBytes = 0;
  const pausedQueue: Array<{ target: NodeJS.WriteStream; text: string }> = [];
  const forwardStream = (source: NodeJS.ReadableStream | null | undefined, target: NodeJS.WriteStream) => {
    if (!source) return;
    source.setEncoding("utf8");
    let pending = "";
    const emitLine = (rawLine: string) => {
      const clipped = rawLine.length > MAX_RUNTIME_LOG_LINE ? rawLine.slice(0, MAX_RUNTIME_LOG_LINE) + "…" : rawLine;
      const formatted = `${RUNTIME_LOG_PREFIX}${clipped}\n`;
      if (!promptPaused) {
        target.write(formatted);
        return;
      }
      if (pausedBytes + formatted.length <= MAX_PAUSED_LOG_BYTES) {
        pausedQueue.push({ target, text: formatted });
        pausedBytes += formatted.length;
      }
    };
    source.on("data", (chunk: string) => {
      const clean = sanitizeRuntimeStreamChunk(chunk);
      if (!clean) return;
      pending += clean;
      let nl = pending.indexOf("\n");
      while (nl !== -1) {
        emitLine(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
        nl = pending.indexOf("\n");
      }
      if (pending.length > MAX_RUNTIME_LOG_LINE) {
        emitLine(pending.slice(0, MAX_RUNTIME_LOG_LINE));
        pending = "";
      }
    });
    source.on("end", () => {
      if (pending) {
        emitLine(pending);
        pending = "";
      }
    });
  };
  forwardStream(runtime.stdout, process.stdout);
  forwardStream(runtime.stderr, process.stderr);
  setHostPromptHooks({
    onStart: () => { promptPaused = true; },
    onEnd: () => {
      promptPaused = false;
      const pending = pausedQueue.splice(0);
      pausedBytes = 0;
      for (const item of pending) item.target.write(item.text);
    },
  });
  const channel = runtime.stdio[BROKER_CHANNEL_FD] as Duplex | null | undefined;
  if (!channel) {
    runtime.kill("SIGKILL");
    throw new Error("Could not create the private channel to the runtime.");
  }
  broker.attach(channel);

  const killRuntimeTree = (signal: NodeJS.Signals) => {
    if (useGroup && runtime.pid) {
      try {
        process.kill(-runtime.pid, signal);
        return;
      } catch {
        // Group already exited; fall through to direct child kill.
      }
    }
    try {
      runtime.kill(signal);
    } catch {
      // Already exited.
    }
  };

  process.on("exit", () => {
    killRuntimeTree("SIGKILL");
  });

  // The channel only closes when the runtime has gone or has closed it. A runtime that cannot
  // reach the broker must not keep running, so it is stopped; its exit handler below ends the broker.
  channel.on("close", () => {
    if (runtime.exitCode === null && runtime.signalCode === null) killRuntimeTree("SIGKILL");
  });

  const waitForRuntimeGroupExit = async (timeoutMs = 300) => {
    if (!useGroup || !runtime.pid) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        process.kill(-runtime.pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Notify the runtime over the broker channel first so Linux bwrap (--unshare-pid) can flush cleanly.
    broker.notifyShutdown();
    const waitGraceful = new Promise<void>((resolve) => {
      if (runtime.exitCode !== null || runtime.signalCode !== null) return resolve();
      const term = setTimeout(() => {
        killRuntimeTree(signal);
      }, isolation.engine === "linux-bwrap" ? 400 : 0);
      term.unref();
      const force = setTimeout(() => {
        killRuntimeTree("SIGKILL");
      }, 1500);
      force.unref();
      runtime.once("exit", () => {
        clearTimeout(term);
        clearTimeout(force);
        resolve();
      });
    });
    await waitGraceful;
    winHostBridge?.close();
    await Promise.all([broker.stop().catch(() => undefined), tailscale.close().catch(() => undefined)]);
    killRuntimeTree("SIGKILL");
    await waitForRuntimeGroupExit();
    if (runtimeTmp) safeRmTree(runtimeTmp);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  // SIGUSR2 mints a fresh pairing link directly in the broker when opted in (avoids killing Linux bwrap).
  // SIGUSR1 is never forwarded: to Node it means "open the debugger".
  const printNotice = () => {
    if (!shuttingDown) process.stdout.write(pairingLinkNotice(broker.mintPairingToken(5 * 60_000)));
  };
  if (shouldPrintPairingLink(Boolean(process.stdout.isTTY) && !launcherSecret)) printNotice();
  if (printPairingLinkOnSignal(printNotice)) process.stdout.write(`  For a fresh link later, send SIGUSR2 to this process: kill -USR2 ${process.pid}\n`);

  runtime.on("exit", async (code, signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    killRuntimeTree("SIGKILL");
    winHostBridge?.close();
    await Promise.all([broker.stop().catch(() => undefined), tailscale.close().catch(() => undefined)]);
    // Wait for surviving process-group members to exit before cleaning runtimeTmp.
    await waitForRuntimeGroupExit();
    if (runtimeTmp) safeRmTree(runtimeTmp);
    if (signal) process.exit(128);
    process.exit(code ?? 0);
  });

  runtime.on("error", async (err) => {
    console.error("[broker] failed to start runtime:", scrubLogMessage(err));
    await broker.stop().catch(() => undefined);
    process.exit(1);
  });
}
