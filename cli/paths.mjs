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
