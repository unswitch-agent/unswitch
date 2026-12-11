// Canonical OS-native data & runtime-log directory resolution shared across CLI (`cli/paths.mjs`),
// runtime (`server/store/data-dir.ts`), and reset/log cleanup (`server/store/private.ts`).
// Keeps installed code (`installHome`) strictly separate from user data (`dataDir`) on all OSes,
// including Windows (`%LOCALAPPDATA%\Unswitch` vs `%LOCALAPPDATA%\Unswitch\data`).
import os from "node:os";
import path from "node:path";

const pathApiFor = (platform) => (platform === "win32" ? path.win32 : path.posix);

export function defaultDataDirForBrand(
  brand = { id: "unswitch", name: "Unswitch" },
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  const p = pathApiFor(platform);
  if (platform === "darwin") return p.join(home, "Library", "Application Support", brand.name);
  if (platform === "win32") {
    return p.join(env.LOCALAPPDATA || env.APPDATA || p.join(home, "AppData", "Local"), brand.name, "data");
  }
  return p.join(env.XDG_DATA_HOME || p.join(home, ".local", "share"), brand.id);
}

export function defaultRuntimeLogDirForBrand(
  brand = { id: "unswitch", name: "Unswitch", envPrefix: "UNSWITCH" },
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
) {
  // Runtime brand prefixes include a trailing separator. CLI brand prefixes omit it.
  const prefix = (brand.envPrefix || brand.id.toUpperCase()).replace(/_+$/, "");
  const override = env[`${prefix}_LOG_DIR`]?.trim();
  if (override) return path.resolve(override);
  const p = pathApiFor(platform);
  if (platform === "darwin") return p.join(home, "Library", "Logs", brand.name);
  if (platform === "win32") {
    const installRoot = env[`${prefix}_HOME`]?.trim()
      ? path.resolve(env[`${prefix}_HOME`].trim())
      : p.join(env.LOCALAPPDATA || env.APPDATA || p.join(home, "AppData", "Local"), brand.name);
    return p.join(installRoot, "logs");
  }
  return p.join(env.XDG_STATE_HOME || p.join(home, ".local", "state"), brand.id);
}
