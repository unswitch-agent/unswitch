#!/usr/bin/env node
// Unified Unswitch CLI: manages launching the OS app window, runtime supervision, updates, and icons.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runningBroker, runningReleaseProblem, startedFrom, stopRuntime } from "./activate-install.mjs";
import { readBrowserPreference, writeBrowserPreference } from "./browser.mjs";
import {
  belongsToInstall,
  binDir,
  controlSocketPath,
  currentInstall,
  dataDir as resolveDataDir,
  launcherPrefsPath,
  logFilePath,
  resolveAppRoot,
  resolvePinnedNode,
} from "./paths.mjs";
import { HANDOVERS } from "./handover.mjs";
import { linuxAutostart } from "../shared/linux-autostart.mjs";
import { sendControlCommand, runSupervisor } from "./supervisor.mjs";
import { checkUninstall, removeIcon, removeInstall } from "./uninstall.mjs";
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

/** The program inside the Mac app takes what is sent and starts the app when it is not running. Null without the app. */
function askMacApp(args, text = "") {
  const app = process.platform === "darwin" ? macAppPath() : null;
  if (!app) return null;
  const done = spawnSync(path.join(app, "Contents/MacOS/Unswitch"), args, { input: text, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 60_000 });
  if (done.error || done.status !== 0) throw new Error("Unswitch did not answer. Open the app and try again.");
  return done.stdout;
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

  const installRoot = currentInstall();
  const dataRoot = resolveDataDir();
  const appRoot = resolveAppRoot(installRoot);
  const nodeBin = resolvePinnedNode(installRoot);
  const sockPath = controlSocketPath(dataRoot);
  const logPath = logFilePath();
  const prefsPath = launcherPrefsPath(process.platform, { ...process.env, UNSWITCH_HOME: installRoot });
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
      console.log(await stopRuntime(installRoot, appRoot, dataRoot) ? "Unswitch stopped." : "Unswitch is not running.");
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
      const live = existing?.ok ? existing : runningBroker(dataRoot);
      if (live) {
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
      const supervised = await sendControlCommand(sockPath, { cmd: "status" }, 800).catch(() => null);
      const broker = supervised?.ok ? null : runningBroker(dataRoot);
      const wasRunning = Boolean(supervised?.ok || (broker && startedFrom(broker, installRoot, appRoot)));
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
            if (!wasRunning) return;
            await runCli(["stop"]);
            stoppedForPublish = true;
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
        const left = removeIcon(installRoot);
        for (const line of left) console.warn(line);
        if (!left.length) console.log("Removed Unswitch application icon.");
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
      checkUninstall(installRoot);
      // Another installation can go on with the same data, because only the code of this one goes.
      const broker = runningBroker(dataRoot);
      if (!broker || belongsToInstall(installRoot, broker.cwd)) await runCli(["stop"]);
      if (parsed.flags["purge-data"] && fs.existsSync(dataRoot)) {
        const status = await runCli(["storage", "purge"]);
        if (status !== 0) return status;
      }
      for (const line of removeInstall(installRoot, dataRoot)) console.log(line);
      console.log(parsed.flags["purge-data"]
        ? "Removed Unswitch installation. Owner-managed files and keys preserved."
        : `Removed Unswitch installation. User data preserved at ${dataRoot} (pass --purge-data to remove it).`);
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
