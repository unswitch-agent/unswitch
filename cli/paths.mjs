// Per-user installation, data, log, and runtime path resolution for the Unswitch CLI.
// Keeps installed code (`~/.local/lib/unswitch` / `%LOCALAPPDATA%\Unswitch\bin`) strictly separate
// from `<DATA_DIR>` so sandboxed runtimes never gain write access to their own code or launcher.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDirForBrand, defaultRuntimeLogDirForBrand } from "../shared/paths.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const pathApiFor = (platform) => (platform === "win32" ? path.win32 : path.posix);

export function installHome(
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  existsSyncFn = fs.existsSync,
) {
  const override = env.UNSWITCH_HOME?.trim();
  if (override) return path.resolve(override);
  const p = pathApiFor(platform);
  if (platform === "win32") {
    return p.join(env.LOCALAPPDATA || env.APPDATA || p.join(home, "AppData", "Local"), "Unswitch");
  }
  if (platform === "linux" && existsSyncFn("/opt/unswitch/app/current/package.json")) {
    return "/opt/unswitch/app";
  }
  return p.join(home, ".local", "lib", "unswitch");
}

/** Both lead to the same folder on the disk. */
export function samePlace(a, b) {
  try { return Boolean(a && b) && fs.realpathSync.native(a) === fs.realpathSync.native(b); }
  catch { return false; } // One of them is not there.
}

/** Whether a program works in the code of this installation: in one of its releases, or in its checkout. */
export function belongsToInstall(installRoot, folder) {
  const inside = path.basename(path.dirname(folder)) === "releases" ? path.dirname(path.dirname(folder))
    : path.basename(folder) === "src" ? path.dirname(folder) : null;
  return inside !== null && samePlace(inside, installRoot);
}

/** The installation that a Mac app starts, or null for an app that carries its own code. */
export function appInstall(app) {
  try { return fs.readFileSync(path.join(app, "Contents/Resources/install-root.txt"), "utf8").split("\n")[0].trim() || null; }
  catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

/**
 * The installation this command belongs to. It manages the one that it runs from, whatever the terminal says about another.
 * A developer's checkout is no installation, and manages the one in UNSWITCH_HOME or in the usual place.
 */
export function currentInstall(env = process.env, code = REPO_ROOT) {
  const named = installHome(process.platform, env);
  const own = path.basename(code) === "src" ? path.dirname(code) : path.dirname(path.dirname(code));
  if (!belongsToInstall(own, code) || !fs.lstatSync(path.join(own, "current"), { throwIfNoEntry: false }) || samePlace(named, own)) return named;
  if (env.UNSWITCH_HOME?.trim()) {
    throw new Error(`UNSWITCH_HOME names another installation (${named}). This command belongs to ${own}.`);
  }
  return own;
}

export function binDir(
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  const p = pathApiFor(platform);
  if (platform === "win32") return p.join(installHome(platform, env, home), "bin");
  return p.join(home, ".local", "bin");
}

export function dataDir(
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  const override = env.UNSWITCH_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  return defaultDataDirForBrand({ id: "unswitch", name: "Unswitch" }, platform, env, home);
}

export function logFilePath(
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  const logDir = defaultRuntimeLogDirForBrand({ id: "unswitch", name: "Unswitch", envPrefix: "UNSWITCH" }, platform, env, home);
  const p = env.UNSWITCH_LOG_DIR?.trim() ? path : pathApiFor(platform);
  return p.join(logDir, "launcher.log");
}

export function brokerPrivateDir(dataRoot) {
  return path.join(dataRoot, "broker-private");
}

export function portFilePath(dataRoot) {
  return path.join(brokerPrivateDir(dataRoot), "runtime-port");
}

export function controlSocketPath(dataRoot, platform = process.platform) {
  if (platform === "win32") {
    const digest = createHash("sha256").update(path.resolve(dataRoot).toLowerCase()).digest("hex").slice(0, 24);
    return `\\\\.\\pipe\\unswitch-launcher-${digest}`;
  }
  return path.join(brokerPrivateDir(dataRoot), "launcher.sock");
}

/** Stored inside installHome (outside `<DATA_DIR>`) so the confined runtime cannot modify browser prefs. */
export function launcherPrefsPath(
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  const p = env.UNSWITCH_HOME?.trim() ? path : pathApiFor(platform);
  return p.join(installHome(platform, env, home), "launcher-prefs.json");
}

export function resolveAppRoot(
  installRoot = installHome(),
  repoFallback = REPO_ROOT,
) {
  const current = path.join(installRoot, "current");
  if (fs.existsSync(path.join(current, "package.json"))) {
    try {
      return fs.realpathSync(current);
    } catch {
      return current;
    }
  }
  const fallback = path.resolve(repoFallback);
  if (fs.existsSync(path.join(fallback, "package.json"))) {
    return fallback;
  }
  return current;
}

export function resolvePinnedNode(
  installRoot = installHome(),
  execPath = process.execPath,
) {
  const candidates = [
    path.join(installRoot, "runtime", "node", "bin", "node"),
    path.join(installRoot, "runtime", "node", "node.exe"),
    path.join(installRoot, "runtime", "node"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return execPath;
}
