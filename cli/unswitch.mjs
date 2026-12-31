#!/usr/bin/env node
// Unified Unswitch CLI: manages launching the OS app window, runtime supervision, updates, and icons.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readIfPresent, runningReleaseProblem, runtimeRecord } from "./activate-install.mjs";
import { readBrowserPreference, writeBrowserPreference } from "./browser.mjs";
import {
  binDir,
  controlSocketPath,
  dataDir as resolveDataDir,
  installHome,
  launcherPrefsPath,
  logFilePath,
  portFilePath,
  resolveAppRoot,
  resolvePinnedNode,
} from "./paths.mjs";
import { HANDOVERS } from "./handover.mjs";
import { setShortcuts } from "./linux-desktop.mjs";
import { linuxDataHome, removeFileMenus } from "../shared/file-menus.mjs";
import { linuxAutostart } from "../shared/linux-autostart.mjs";
import { sendControlCommand, runSupervisor } from "./supervisor.mjs";
import { checkForUpdate, performUpdate, refreshInstalledIcon } from "./updater.mjs";

const __filename = fileURLToPath(import.meta.url);

export function parseCliArgs(argv) {
  const args = [...argv];
  let command = "open";
  const rest = [];
  if (args.length > 0 && !args[0].startsWith("-")) {
    command = args.shift();
  }
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    // Everything after this is a name, even when it starts with a dash.
    if (tok === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (tok === "--background" || tok === "--foreground" || tok === "--check" || tok === "--json" || tok === "--from-source" ||
        tok === "--print" || tok === "--choose" || tok === "--text" || tok === "--selection" || tok === "--screen" || tok === "--purge-data" || tok === "--force" || tok === "-f" || tok === "--help" || tok === "-h") {
      flags[tok.replace(/^-+/, "")] = true;
    } else if (tok.startsWith("--browser=")) {
      flags.browser = tok.slice("--browser=".length);
    } else if (tok === "--browser" && i + 1 < args.length) {
      flags.browser = args[++i];
    } else if (tok === "--skill" && i + 1 < args.length) {
      flags.skill = args[++i];
    } else if (tok.startsWith("--version=")) {
      flags.version = tok.slice("--version=".length);
    } else if (tok === "--version" && i + 1 < args.length) {
      flags.version = args[++i];
    } else {
      rest.push(tok);
    }
  }
  return { command, subcommand: rest[0], args: rest, flags };
}

function readPackageVersion(appRoot) {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(appRoot, "package.json"), "utf8")).version ?? "0.1.10");
  } catch {
    return "0.1.10";
  }
}

/**
 * Verifies that `pid` is actually an Unswitch runtime process owned by the current user before
 * sending fallback termination signals without a live control socket (`I5`).
 */
export function verifyRuntimePidOwner(pid, opts = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return { owned: false };
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return { owned: false };
  const execFileFn = opts.execFileSync ?? execFileSync;
  const expectedUid = opts.expectedUid !== undefined ? opts.expectedUid : process.getuid?.();
  try {
    const out = String(
      execFileFn("/bin/ps", ["-o", "uid=,pgid=,args=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 2_000,
      }),
    ).trim();
    if (!out) return { owned: false };
    const line = out.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
    const m = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) return { owned: false };
    const uid = Number(m[1]);
    const pgid = Number(m[2]);
    const args = m[3];
    if (expectedUid !== undefined && uid !== expectedUid) return { owned: false };
    if (!/(?:server\/boot\.mjs|cli\/unswitch\.mjs|\bunswitch\b)/.test(args)) return { owned: false };
    return { owned: true, pgid, isGroupLeader: pgid === pid };
  } catch {
    return { owned: false };
  }
}

/**
 * Checks if `runtimePid` on macOS was spawned by `Unswitch.app/Contents/MacOS/Unswitch` owned
 * by the current user, returning the menu-bar launcher PID so `stop` / `update` can ask the
 * launcher to terminate gracefully instead of triggering its "Restart or Quit" modal.
 */
function findOwnedMacLauncherPid(runtimePid, opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin" || !Number.isInteger(runtimePid) || runtimePid <= 1) return null;
  const execFileFn = opts.execFileSync ?? execFileSync;
  const expectedUid = opts.expectedUid !== undefined ? opts.expectedUid : process.getuid?.();
  try {
    const ppidRaw = String(execFileFn("/bin/ps", ["-o", "ppid=", "-p", String(runtimePid)], { encoding: "utf8", timeout: 2_000 })).trim();
    const ppid = Number(ppidRaw);
    if (!Number.isInteger(ppid) || ppid <= 1) return null;
    const parentRaw = String(execFileFn("/bin/ps", ["-o", "uid=,args=", "-p", String(ppid)], { encoding: "utf8", timeout: 2_000 })).trim();
    const m = /^(\d+)\s+(.+)$/.exec(parentRaw);
    if (!m) return null;
    if (expectedUid !== undefined && Number(m[1]) !== expectedUid) return null;
    if (!/Unswitch\.app\/Contents\/MacOS\/Unswitch\b/.test(m[2])) return null;
    return ppid;
  } catch {
    return null;
  }
}

function readOwnedRunningRuntime(dataRoot) {
  const pFile = portFilePath(dataRoot);
  if (!fs.existsSync(pFile)) return null;
  try {
    const [, pidStr] = fs.readFileSync(pFile, "utf8").trim().split(/\s+/);
    const pid = Number(pidStr);
    const ownership = verifyRuntimePidOwner(pid);
    if (!ownership.owned) return null;
    return { pid, ownership };
  } catch {
    return null;
  }
}

/**
 * Guards `unswitch uninstall` against destructive `rmSync(..., { recursive: true })` calls when
 * `UNSWITCH_HOME` or `UNSWITCH_DATA_DIR` points to a root, home, or shared system directory.
 */
export function isSafeRemovalPath(targetPath, opts = {}) {
  if (typeof targetPath !== "string" || !targetPath.trim()) return false;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const home = opts.home ?? os.homedir();
  const normalize = (p) => {
    const abs = pathMod.resolve(p);
    const root = pathMod.parse(abs).root;
    const trimmed = abs === root ? root : abs.replace(/[\\/]+$/, "") || root;
    return platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  const resolvedTarget = pathMod.resolve(targetPath);
  const candidate = normalize(resolvedTarget);
  const rootNorm = normalize(pathMod.parse(resolvedTarget).root);
  if (!candidate || candidate === rootNorm || (platform === "win32" && /^[a-z]:\\?$/i.test(candidate))) {
    return false;
  }

  const protectedRaw = [
    home,
    pathMod.join(home, ".local"),
    pathMod.join(home, ".local", "lib"),
    pathMod.join(home, ".local", "share"),
    pathMod.join(home, ".local", "bin"),
    pathMod.join(home, "Library"),
    pathMod.join(home, "Library", "Application Support"),
    pathMod.join(home, "Applications"),
    ...(platform === "win32"
      ? [env.LOCALAPPDATA, env.APPDATA, env.ProgramFiles, env["ProgramFiles(x86)"]]
      : ["/Applications", "/opt", "/usr", "/usr/local", "/Users", "/home", "/var", "/etc", "/Library"]),
  ].filter((p) => typeof p === "string" && p.trim().length > 0);

  const protectedSet = new Set(protectedRaw.map(normalize));
  return !protectedSet.has(candidate);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

async function startDetachedSupervisor({ background, browserMode, dataRoot, logPath, sockPath, appRoot, nodeBin }) {
  const args = ["--disable-sigusr1", __filename, "_supervise", "--foreground", ...(background ? ["--background"] : []), ...(browserMode ? [`--browser=${browserMode}`] : [])];
  const child = spawn(nodeBin, args, {
    cwd: appRoot,
    detached: true,
    // Only the supervisor's fixed status messages belong in launcher.log.
    stdio: "ignore",
    env: { ...process.env, UNSWITCH_DATA_DIR: dataRoot },
  });
  let failed = false;
  child.once("error", () => { failed = true; });
  child.unref();

  const deadline = Date.now() + 30 * 60_000 + 5_000;
  while (!failed && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    const status = await sendControlCommand(sockPath, { cmd: "status" }, 800).catch(() => null);
    if (status?.ok && status.state === "running") return status;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Unswitch did not become ready. See ${logPath}`);
}

export function macAppPath(
  home = os.homedir(),
  systemAppsDir = process.env.UNSWITCH_SYSTEM_APPS_DIR || "/Applications",
) {
  const sysApp = path.join(systemAppsDir, "Unswitch.app");
  if (fs.existsSync(sysApp)) return sysApp;
  const userApp = path.join(home, "Applications", "Unswitch.app");
  return fs.existsSync(userApp) ? userApp : null;
}

export function removeMacAppIcons({
  home = os.homedir(),
  systemAppsDir = process.env.UNSWITCH_SYSTEM_APPS_DIR || "/Applications",
} = {}) {
  const candidates = [
    path.join(systemAppsDir, "Unswitch.app"),
    path.join(home, "Applications", "Unswitch.app"),
  ];
  const seen = new Set();
  const removed = [];
  const notRemoved = [];
  for (const rawPath of candidates) {
    const appPath = path.resolve(rawPath);
    if (seen.has(appPath)) continue;
    seen.add(appPath);
    if (!fs.existsSync(appPath)) continue;
    try {
      fs.rmSync(appPath, { recursive: true, force: true });
      if (fs.existsSync(appPath)) notRemoved.push(appPath);
      else removed.push(appPath);
    } catch {
      notRemoved.push(appPath);
    }
  }
  return { removed, notRemoved };
}

export const MAC_PRIVACY_BUNDLE_IDS = ["com.unswitch.app"];
export const MAC_PRIVACY_TCC_SERVICES = ["Accessibility", "ScreenCapture", "ListenEvent", "AppleEvents"];
const MAC_BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9-]+$/;

/**
 * Resets macOS TCC privacy entries for Unswitch so uninstall removes it from System Settings ->
 * Privacy & Security (Accessibility, Screen Recording, Input Monitoring, Automation).
 * Never runs `tccutil reset` without an explicit, validated reverse-DNS bundle identifier.
 */
export function resetMacPrivacyPermissions(opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") {
    return { attempted: false, reset: [], failed: [] };
  }
  const execFileFn = opts.execFileSync ?? execFileSync;
  const tccutilBin = opts.tccutilBin ?? "/usr/bin/tccutil";
  const candidateIds = Array.isArray(opts.bundleIds) ? opts.bundleIds : MAC_PRIVACY_BUNDLE_IDS;
  const validBundleIds = [...new Set(
    candidateIds
      .filter((id) => typeof id === "string")
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && id.length <= 120 && !id.includes("..") && MAC_BUNDLE_ID_RE.test(id)),
  )];
  if (validBundleIds.length === 0) {
    return { attempted: false, reset: [], failed: [] };
  }

  const reset = [];
  const failed = [];
  const callOpts = { stdio: "pipe", timeout: 5_000, env: { PATH: "/usr/bin:/bin" } };

  for (const bundleId of validBundleIds) {
    let resetAllOk = false;
    try {
      execFileFn(tccutilBin, ["reset", "All", bundleId], callOpts);
      reset.push(`${bundleId}:All`);
      resetAllOk = true;
    } catch {
      resetAllOk = false;
    }
    if (resetAllOk) continue;

    for (const service of MAC_PRIVACY_TCC_SERVICES) {
      try {
        execFileFn(tccutilBin, ["reset", service, bundleId], callOpts);
        reset.push(`${bundleId}:${service}`);
      } catch {
        failed.push(`${bundleId}:${service}`);
      }
    }
  }
  return { attempted: true, reset, failed };
}

/** The program inside the Mac app takes what is sent and starts the app when it is not running. Null without the app. */
function askMacApp(args, text = "") {
  const app = process.platform === "darwin" ? macAppPath() : null;
  if (!app) return null;
  const done = spawnSync(path.join(app, "Contents/MacOS/Unswitch"), args, { input: text, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 60_000 });
  if (done.error || done.status !== 0) throw new Error("Unswitch did not answer. Open the app and try again.");
  return done.stdout;
}

function linuxDesktopPaths(home = os.homedir(), env = process.env) {
  const xdg = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return {
    desktopFile: path.join(xdg, "applications", "unswitch.desktop"),
    iconBase: path.join(xdg, "icons", "hicolor"),
  };
}

function printHelp() {
  console.log(`Unswitch CLI

Usage:
  unswitch [command] [options]

Commands:
  open [--browser=app|default]      Start or reuse Unswitch and open its window
  start [--background]              Start Unswitch runtime (--background skips browser)
  stop                              Stop the running Unswitch runtime
  restart                           Restart the running Unswitch runtime
  status                            Show installed version, live build and file worker readiness
  logs [-f]                         Show launcher status (or follow with -f)
  send [--skill ID] [--choose] [--text] -- FILES
                                    Put files, or text from another command, in a new message, or start a skill with them
  send --selection | --screen       The same with the selected text or a part of the screen (Linux)
  skills                            List your skills and their IDs
  shortcuts [on|off]                Keyboard shortcuts for both of these (Linux)
  pair [--print]                    Mint a single-use pairing URL
  update [--check] [--version TAG] [--from-source]
                                    Check for or install updates
  icon install | remove             Create or remove the native OS application icon
  browser [app|default]             Use standalone app window (app) or OS default browser
  autostart [on|off]                Start Unswitch when you log in (Linux; elsewhere, see Settings -> This computer)
  storage backup NEW_DIR            Create and verify an encrypted backup while stopped
  storage verify BACKUP             Verify all files with the recovery code
  storage restore BACKUP NEW_DIR     Recover into a new profile with permissions reset
  storage recover                   Enroll a device key using the saved recovery code
  storage renew NEW_BACKUP          Save and verify a new recovery code and backup
  storage purge                     Remove encrypted profile after typed confirmation
  doctor                            Check sandbox, guest VM, and OS keyring readiness
  uninstall [--purge-data]          Remove Unswitch CLI, code, icon, and macOS privacy permissions`);
}

export async function runCli(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.flags.help || parsed.flags.h || parsed.command === "help") {
    printHelp();
    return 0;
  }

  const installRoot = installHome();
  const dataRoot = resolveDataDir();
  const appRoot = resolveAppRoot(installRoot);
  const nodeBin = resolvePinnedNode(installRoot);
  const sockPath = controlSocketPath(dataRoot);
  const logPath = logFilePath();
  const prefsPath = launcherPrefsPath();
  const currentVersion = readPackageVersion(appRoot);

  switch (parsed.command) {
    case "_supervise": {
      if (parsed.flags.foreground) {
        const sup = await runSupervisor({
          dataDir: dataRoot,
          appRoot,
          nodePath: nodeBin,
          logFile: logPath,
          prefsPath,
          background: Boolean(parsed.flags.background),
          browserMode: parsed.flags.browser,
        });
        await sup.waitForExit();
      } else {
        await startDetachedSupervisor({
          background: Boolean(parsed.flags.background),
          browserMode: parsed.flags.browser,
          dataRoot,
          logPath,
          sockPath,
          appRoot,
          nodeBin,
        });
      }
      return 0;
    }

    case "open":
    case "start": {
      const background = parsed.command === "start" && Boolean(parsed.flags.background);
      const browserMode = parsed.flags.browser === "default" || parsed.flags.browser === "app"
        ? parsed.flags.browser
        : undefined;
      if (process.platform === "darwin" && !parsed.flags.foreground && macAppPath()) {
        const app = macAppPath();
        const extraArgs = [
          ...(background ? ["--background"] : []),
          ...(browserMode ? [`--browser=${browserMode}`] : []),
        ];
        const openArgs = ["-a", app, ...(extraArgs.length > 0 ? ["--args", ...extraArgs] : [])];
        execFileSync("/usr/bin/open", openArgs, {
          stdio: "inherit",
          env: { ...process.env, ...(browserMode ? { UNSWITCH_BROWSER: browserMode } : {}) },
        });
        return 0;
      }
      const existing = await sendControlCommand(sockPath, { cmd: "status" }, 800).catch(() => null);
      if (existing?.ok) {
        if (!background) {
          await sendControlCommand(sockPath, { cmd: "open", ...(browserMode ? { browserMode } : {}) }, 5_000);
        }
        return 0;
      }
      if (parsed.flags.foreground) {
        const sup = await runSupervisor({
          dataDir: dataRoot,
          appRoot,
          nodePath: nodeBin,
          logFile: logPath,
          prefsPath,
          background,
          browserMode,
        });
        await sup.waitForExit();
        return 0;
      }
      const started = await startDetachedSupervisor({
        background,
        browserMode,
        dataRoot,
        logPath,
        sockPath,
        appRoot,
        nodeBin,
      });
      console.log(`Unswitch running on http://localhost:${started.port}/`);
      return 0;
    }

    case "send":
    case "skills":
    case "shortcuts": {
      const start = () => startDetachedSupervisor({ background: true, dataRoot, logPath, sockPath, appRoot, nodeBin });
      const said = await HANDOVERS[parsed.command](parsed, { sockPath, dataRoot, command: path.join(binDir(), "unswitch"), start, askMacApp });
      if (said) console.log(said);
      return 0;
    }

    case "version": {
      console.log(currentVersion);
      return 0;
    }

    case "stop": {
      const existing = await sendControlCommand(sockPath, { cmd: "status" }, 800).catch(() => null);
      if (existing?.ok) {
        await sendControlCommand(sockPath, { cmd: "stop" }, 10_000);
        // The answer comes before the shutdown is done. What follows, such as a start, must not meet the old runtime.
        const { pid } = existing;
        const deadline = Date.now() + 15_000;
        while (pid && (pidAlive(pid) || runtimeRecord(dataRoot)?.pid === pid)) {
          if (Date.now() >= deadline) throw new Error("Unswitch is still stopping. Try again in a moment.");
          await new Promise((r) => setTimeout(r, 100));
        }
        console.log("Unswitch stopped.");
        return 0;
      }
      const pFile = portFilePath(dataRoot);
      const record = readIfPresent(pFile);
      if (record !== null) {
        const [, pidStr] = record.trim().split(/\s+/);
        const pid = Number(pidStr);
        const ownership = verifyRuntimePidOwner(pid);
        if (ownership.owned) {
          const macLauncherPid = findOwnedMacLauncherPid(pid);
          try {
            if (macLauncherPid) {
              process.kill(macLauncherPid, "SIGTERM");
            } else {
              process.kill(ownership.isGroupLeader && process.platform !== "win32" ? -pid : pid, "SIGTERM");
            }
            const stopDeadline = Date.now() + (macLauncherPid ? 15_000 : 5_000);
            while (Date.now() < stopDeadline && (verifyRuntimePidOwner(pid).owned || (macLauncherPid && pidAlive(macLauncherPid)))) {
              await new Promise((r) => setTimeout(r, 150));
            }
            console.log("Stopped Unswitch.");
            return 0;
          } catch {
            // Process exited between ownership check and SIGTERM delivery.
          }
        } else {
          try {
            fs.rmSync(pFile, { force: true });
          } catch {
            // Best-effort cleanup of stale port record.
          }
        }
      }
      console.log("Unswitch is not running.");
      return 0;
    }

    case "restart": {
      await runCli(["stop"]);
      return runCli(["start", ...(parsed.flags.background ? ["--background"] : [])]);
    }

    case "status": {
      const existing = await sendControlCommand(sockPath, { cmd: "status" }, 800).catch(() => null);
      console.log(`Version: ${currentVersion} (installed)`);
      console.log(`Install: ${installRoot}`);
      console.log(`Data:    ${dataRoot}`);
      console.log(`Browser: ${readBrowserPreference(prefsPath)}`);
      const live = existing?.ok ? existing : runtimeRecord(dataRoot);
      if (live && (existing?.ok || verifyRuntimePidOwner(live.pid).owned)) {
        const state = existing?.ok ? ` (${existing.state})` : "";
        console.log(`Status:  running${state} on http://localhost:${live.port}/ (pid ${live.pid})`);
        const problem = runningReleaseProblem(dataRoot, appRoot, currentVersion, live);
        console.log("Runtime: " + (problem ?? "Installed build verified, file worker ready."));
      } else {
        console.log("Status:  stopped");
      }
      return 0;
    }

    case "logs": {
      if (!fs.existsSync(logPath)) {
        console.log(`No log file yet at ${logPath}`);
        return 0;
      }
      if (parsed.flags.f) {
        spawnSync("tail", ["-n", "100", "-f", logPath], { stdio: "inherit" });
      } else {
        const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
        console.log(lines.slice(-120).join("\n"));
      }
      return 0;
    }

    case "pair": {
      const res = await sendControlCommand(sockPath, {
        cmd: "pair",
        openBrowser: !parsed.flags.print,
        ...(parsed.flags.browser ? { browserMode: parsed.flags.browser } : {}),
      }, 5_000).catch(() => null);
      if (res?.ok) {
        if (parsed.flags.print) console.log(res.url);
        else console.log(`Opened pairing link on ${res.url.split("#")[0]}`);
        return 0;
      }
      console.error("Start Unswitch with CLI supervision (`unswitch start --background`) or use the menu-bar icon / SIGUSR2 to obtain a pairing link.");
      return 1;
    }

    case "update": {
      if (parsed.flags.check) {
        const res = await checkForUpdate({ currentVersion });
        if (parsed.flags.json) {
          console.log(JSON.stringify({
            currentVersion: res.currentVersion,
            latestVersion: res.latestVersion,
            updateAvailable: res.updateAvailable,
            releaseUrl: res.releaseUrl,
          }));
        } else if (res.updateAvailable) {
          console.log(`Update available: ${res.latestVersion} (current: ${res.currentVersion}). Run \`unswitch update\` to install.`);
        } else {
          console.log(`Unswitch is up to date (${res.currentVersion}).`);
        }
        return 0;
      }
      const wasRunning =
        Boolean((await sendControlCommand(sockPath, { cmd: "status" }, 800).catch(() => null))?.ok) ||
        Boolean(readOwnedRunningRuntime(dataRoot));
      let stoppedForPublish = false;
      try {
        const out = await performUpdate({
          installRoot,
          currentVersion,
          version: parsed.flags.version,
          fromSource: Boolean(parsed.flags["from-source"]),
          force: Boolean(parsed.flags.force),
          nodeBin,
          shim: path.join(binDir(), "unswitch"),
          onBeforePublish: async () => {
            if (wasRunning) {
              stoppedForPublish = true;
              await runCli(["stop"]);
            }
          },
        });
        if (out.updated) {
          console.log(out.mode === "source" ? "Updated Unswitch from source." : `Updated Unswitch to ${out.latestVersion}.`);
        } else {
          console.log(`Unswitch is already up to date (${out.currentVersion}).`);
        }
      } finally {
        if (stoppedForPublish) {
          await runCli(["start", "--background"]);
        }
      }
      return 0;
    }

    case "icon": {
      if (parsed.subcommand === "install") {
        refreshInstalledIcon(appRoot, installRoot, process.platform);
        console.log("Installed native Unswitch application icon.");
        return 0;
      }
      if (parsed.subcommand === "remove") {
        if (process.platform === "darwin") {
          const { notRemoved } = removeMacAppIcons();
          for (const stuck of notRemoved) {
            console.warn(`Could not remove ${stuck} automatically; drag it to Trash or remove with administrator privileges.`);
          }
        } else if (process.platform === "linux") {
          const { desktopFile, iconBase } = linuxDesktopPaths();
          fs.rmSync(desktopFile, { force: true });
          for (const sz of ["64x64", "128x128", "256x256", "512x512"]) {
            fs.rmSync(path.join(iconBase, sz, "apps", "unswitch.png"), { force: true });
          }
        }
        console.log("Removed Unswitch application icon.");
        return 0;
      }
      console.error("Usage: unswitch icon install | remove");
      return 1;
    }

    case "browser": {
      if (!parsed.subcommand) {
        console.log(readBrowserPreference(prefsPath));
        return 0;
      }
      writeBrowserPreference(prefsPath, parsed.subcommand);
      console.log(`Browser launch mode set to "${parsed.subcommand}".`);
      return 0;
    }

    case "autostart": {
      if (process.platform !== "linux" || process.env.UNSWITCH_WSL_HOST === "1") {
        console.error("Open Unswitch and go to Settings -> This computer.");
        return 1;
      }
      const entry = linuxAutostart({ dataRoot });
      const choice = parsed.subcommand;
      if (choice !== undefined && choice !== "on" && choice !== "off") {
        console.error("Usage: unswitch autostart [on|off]");
        return 1;
      }
      if (choice === "on" && !entry.available()) {
        console.error("Start at login needs Unswitch installed, in folders without quotes, backslashes or $ in their names.");
        return 1;
      }
      if (choice) entry.set(choice === "on");
      console.log(entry.enabled() ? "on" : "off");
      return 0;
    }

    case "storage": {
      const [action, ...paths] = parsed.args;
      const args = [action ?? "", ...paths.map(p => path.resolve(p))];
      const res = spawnSync(nodeBin, ["--disable-sigusr1", "--import", "tsx/esm", path.join(appRoot, "server", "storage-command.ts"), ...args], {
        cwd: appRoot, stdio: "inherit", env: { ...process.env, TSX_DISABLE_CACHE: "1", UNSWITCH_DATA_DIR: dataRoot },
      });
      return res.status ?? 1;
    }

    case "doctor": {
      // Checks the Node.js that Unswitch runs on. The tsx command would look for one on the PATH.
      const doctorScript = path.join(appRoot, "scripts", "doctor.ts");
      const res = spawnSync(nodeBin, ["--disable-sigusr1", "--import", "tsx/esm", doctorScript], {
        cwd: appRoot, stdio: "inherit", env: { ...process.env, TSX_DISABLE_CACHE: "1", UNSWITCH_DATA_DIR: dataRoot },
      });
      return res.status ?? 1;
    }

    case "uninstall": {
      const canonical = p => fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p);
      if (canonical(dataRoot) === canonical(installRoot) || canonical(dataRoot).startsWith(canonical(installRoot) + path.sep)) {
        throw new Error("Installation overlaps user data. Refusing removal.");
      }
      await runCli(["stop"]);
      if (parsed.flags["purge-data"] && fs.existsSync(dataRoot)) {
        const status = await runCli(["storage","purge"]);
        if (status !== 0) return status;
      }
      const tccResult = resetMacPrivacyPermissions();
      await runCli(["icon", "remove"]);
      if (process.platform === "linux") {
        const dataHome = linuxDataHome(process.env, os.homedir());
        removeFileMenus(dataHome);
        setShortcuts(false, { command: "", dataHome });
        linuxAutostart({ dataRoot }).set(false);
      }
      const shim = path.join(binDir(), process.platform === "win32" ? "unswitch.cmd" : "unswitch");
      fs.rmSync(shim, { force: true });
      if (fs.existsSync(installRoot)) {
        if (!isSafeRemovalPath(installRoot)) {
          throw new Error(`Refusing to delete unsafe install directory: ${installRoot}`);
        }
        fs.rmSync(installRoot, { recursive: true, force: true });
      }
      if (parsed.flags["purge-data"]) {
        console.log("Removed Unswitch installation. Owner-managed files and keys preserved.");
      } else {
        console.log(`Removed Unswitch installation. User data preserved at ${dataRoot} (pass --purge-data to remove it).`);
      }
      if (process.platform === "darwin") {
        if (tccResult.reset.length > 0) {
          console.log("Removed Unswitch from macOS Privacy & Security permissions.");
        } else if (tccResult.attempted && tccResult.failed.length > 0) {
          console.log(
            "Could not automatically clear macOS Privacy & Security permissions. Run 'tccutil reset All com.unswitch.app' in Terminal or remove Unswitch in System Settings -> Privacy & Security.",
          );
        }
        console.log("If you added Unswitch to macOS System Settings -> General -> Login Items, remove it there as well.");
      }
      return 0;
    }

    default:
      console.error(`Unknown command: ${parsed.command}`);
      printHelp();
      return 1;
  }
}

const isEntry = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return false;
  }
})();

if (isEntry) {
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
