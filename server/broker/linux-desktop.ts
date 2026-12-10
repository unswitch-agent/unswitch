// Linux desktop session detection and verified `.desktop` application lookup helpers.
// Used exclusively by the outside Vault Broker when running Computer Use on native Linux.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DesktopTarget } from "../desktop/agent-desktop-parse.ts";
import { isBlockedAppName, isBlockedBundleId, normalizeAppName } from "../desktop/guardrails.ts";

const VALID_WAYLAND_DISPLAY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VALID_X11_DISPLAY_RE = /^:[0-9]{1,3}(?:\.[0-9]{1,2})?$/;
const VALID_DESKTOP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** Shells, privilege escalators, script interpreters, and command launchers rejected in `.desktop` Exec=. */
const FORBIDDEN_EXEC_WRAPPERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ash",
  "csh",
  "tcsh",
  "ksh",
  "mksh",
  "pkexec",
  "sudo",
  "su",
  "doas",
  "gksu",
  "gksudo",
  "kdesu",
  "kdesudo",
  "xdg-open",
  "gio",
  "gnome-open",
  "kde-open",
  "kde-open5",
  "kioclient",
  "kioclient5",
  "dbus-launch",
  "dbus-run-session",
  "nohup",
  "setsid",
  "timeout",
  "nice",
  "ionice",
  "stdbuf",
  "chrt",
  "taskset",
  "xargs",
  "eval",
  "exec",
  "command",
  "python",
  "python2",
  "python3",
  "perl",
  "ruby",
  "node",
  "nodejs",
  "bun",
  "deno",
  "php",
  "lua",
  "awk",
  "gawk",
  "tclsh",
  "wish",
  "screen",
  "tmux",
  "expect",
]);

export interface LinuxDesktopSessionStatus {
  available: boolean;
  backend: "wayland" | "x11" | "none";
  atSpiAvailable: boolean;
}

/** Checks whether the current Linux environment has a Wayland/X11 session and AT-SPI bus. */
export function detectLinuxDesktopSession(
  env: NodeJS.ProcessEnv = process.env,
  existsFn: (p: string) => boolean = fs.existsSync,
): LinuxDesktopSessionStatus {
  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim() || "";
  const wayland = env.WAYLAND_DISPLAY?.trim() || "";
  const display = env.DISPLAY?.trim() || "";

  let backend: "wayland" | "x11" | "none" = "none";
  if (wayland && VALID_WAYLAND_DISPLAY_RE.test(wayland)) {
    if (!xdgRuntime || existsFn(path.posix.join(xdgRuntime, wayland))) {
      backend = "wayland";
    }
  }
  if (backend === "none" && display && VALID_X11_DISPLAY_RE.test(display)) {
    const displayNum = display.slice(1).split(".")[0]!;
    if (existsFn(`/tmp/.X11-unix/X${displayNum}`) || !existsFn("/tmp/.X11-unix")) {
      backend = "x11";
    }
  }

  let atSpiAvailable = false;
  const atSpiEnv = env.AT_SPI_BUS_ADDRESS?.trim() || "";
  if (atSpiEnv.startsWith("unix:path=")) {
    const sock = atSpiEnv.slice("unix:path=".length).split(",")[0]?.trim() || "";
    atSpiAvailable = sock.length > 0 && existsFn(sock);
  }
  if (!atSpiAvailable && xdgRuntime) {
    atSpiAvailable =
      existsFn(path.posix.join(xdgRuntime, "at-spi", "bus_0")) ||
      existsFn(path.posix.join(xdgRuntime, "at-spi", "bus")) ||
      existsFn(path.posix.join(xdgRuntime, "at-spi2-socket"));
  }

  return {
    available: backend !== "none",
    backend,
    atSpiAvailable,
  };
}

/** Returns XDG application directories in the exact precedence order used by `gtk-launch`. */
function desktopEntrySearchDirs(homeDir = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const xdgHome = env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share");
  const xdgDirsRaw = env.XDG_DATA_DIRS?.trim() || "/usr/local/share:/usr/share";
  const xdgDirs = xdgDirsRaw
    .split(":")
    .map((d) => d.trim())
    .filter((d) => d.startsWith("/"));
  const dirs = [
    path.join(xdgHome, "applications"),
    ...xdgDirs.map((d) => path.join(d, "applications")),
    "/var/lib/flatpak/exports/share/applications",
    path.join(homeDir, ".local", "share", "flatpak", "exports", "share", "applications"),
    "/var/lib/snapd/desktop/applications",
  ];
  return [...new Set(dirs)];
}

/** Parses one XDG `.desktop` entry cleanly enough to verify Name/Exec/Terminal/Hidden/Type. */
export function parseDesktopEntry(content: string): {
  type?: string;
  name?: string;
  exec?: string;
  terminal?: boolean;
  noDisplay?: boolean;
  hidden?: boolean;
} | null {
  let inDesktopEntry = false;
  const out: {
    type?: string;
    name?: string;
    exec?: string;
    terminal?: boolean;
    noDisplay?: boolean;
    hidden?: boolean;
  } = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      if (inDesktopEntry) break;
      inDesktopEntry = line === "[Desktop Entry]";
      continue;
    }
    if (!inDesktopEntry) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key === "Type" && !out.type) out.type = val;
    else if (key === "Name" && !out.name) out.name = val;
    else if (key === "Exec" && !out.exec) out.exec = val;
    else if (key === "Terminal") out.terminal = val.toLowerCase() === "true";
    else if (key === "NoDisplay") out.noDisplay = val.toLowerCase() === "true";
    else if (key === "Hidden") out.hidden = val.toLowerCase() === "true";
  }
  return out.name || out.exec ? out : null;
}

/** Splits an XDG `.desktop` `Exec=` line into tokens honoring single/double quotes and backslash escapes. */
function tokenizeDesktopExec(execLine: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < execLine.length; i++) {
    const ch = execLine[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < execLine.length) {
        current += execLine[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < execLine.length) {
      current += execLine[++i]!;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote) return null; // Unterminated quote
  if (inToken) tokens.push(current);
  return tokens;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Inspects a `.desktop` `Exec=` command and returns the verified executable basename/app ID
 * or `null` if the entry invokes a forbidden shell/wrapper/script interpreter or blocked app.
 */
function inspectDesktopExec(execLine: string | undefined, extraBlocked: readonly string[]): { ok: true; execBase: string } | { ok: false } {
  if (!execLine?.trim()) return { ok: false };
  const tokens = tokenizeDesktopExec(execLine.trim());
  if (!tokens || !tokens.length) return { ok: false };

  let idx = 0;
  // Unwrap leading `env [VAR=VAL ...] [-u VAR] [--] <cmd>` invocations, refusing arbitrary env flags like `-S`.
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (ENV_ASSIGN_RE.test(tok)) {
      idx++;
      continue;
    }
    const base = path.basename(tok).toLowerCase();
    if (base === "env") {
      idx++;
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === "--") {
          idx++;
          break;
        }
        if (ENV_ASSIGN_RE.test(arg)) {
          const eq = arg.indexOf("=");
          const varName = eq > 0 ? arg.slice(0, eq).toUpperCase() : "";
          if (
            !varName ||
            varName.startsWith("LD_") ||
            varName.startsWith("DYLD_") ||
            varName.startsWith("PYTHON") ||
            varName.startsWith("NODE_") ||
            varName.startsWith("RUBY") ||
            varName.startsWith("PERL") ||
            varName.startsWith("XDG_") ||
            varName === "PATH" ||
            varName === "IFS" ||
            varName === "ENV" ||
            varName === "BASH_ENV" ||
            varName === "ZDOTDIR" ||
            varName === "GCONV_PATH" ||
            varName === "LOCPATH" ||
            varName === "GTK_MODULES" ||
            varName === "QT_PLUGIN_PATH" ||
            varName === "ELECTRON_RUN_AS_NODE" ||
            varName === "JAVA_TOOL_OPTIONS" ||
            varName === "_JAVA_OPTIONS" ||
            varName === "JDK_JAVA_OPTIONS"
          ) {
            return { ok: false };
          }
          idx++;
          continue;
        }
        if (arg === "-u" || arg === "--unset") {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-")) {
          // Reject `-S` / `-C` / unknown `env` flags that can split or inject commands.
          return { ok: false };
        }
        break;
      }
      continue;
    }
    break;
  }

  const cmdToken = tokens[idx];
  if (!cmdToken) return { ok: false };
  const cmdBase = path.basename(cmdToken).toLowerCase();

  // Handle verified `flatpak run <appId>` and `snap run <snapName>` launchers without letting `--command=bash` slip through.
  if (cmdBase === "flatpak") {
    if (tokens[idx + 1] !== "run") return { ok: false };
    let appId = "";
    for (let i = idx + 2; i < tokens.length; i++) {
      const arg = tokens[i]!;
      if (arg.startsWith("--command=")) {
        const sub = path.basename(arg.slice("--command=".length)).toLowerCase();
        if (!sub || FORBIDDEN_EXEC_WRAPPERS.has(sub) || isBlockedAppName(sub, extraBlocked)) return { ok: false };
        continue;
      }
      if (arg === "--command") {
        const sub = path.basename(tokens[i + 1] ?? "").toLowerCase();
        if (!sub || FORBIDDEN_EXEC_WRAPPERS.has(sub) || isBlockedAppName(sub, extraBlocked)) return { ok: false };
        i++;
        continue;
      }
      if (arg.startsWith("-")) continue;
      appId = arg;
      break;
    }
    if (!appId || isBlockedBundleId(appId, extraBlocked) || isBlockedAppName(appId, extraBlocked)) {
      return { ok: false };
    }
    return { ok: true, execBase: appId };
  }

  if (cmdBase === "snap") {
    if (tokens[idx + 1] !== "run") return { ok: false };
    const rest = tokens.slice(idx + 2).filter((a) => !a.startsWith("-"));
    const snapName = rest[0] ?? "";
    if (!snapName || FORBIDDEN_EXEC_WRAPPERS.has(snapName.toLowerCase()) || isBlockedBundleId(snapName, extraBlocked) || isBlockedAppName(snapName, extraBlocked)) {
      return { ok: false };
    }
    return { ok: true, execBase: snapName };
  }

  if (FORBIDDEN_EXEC_WRAPPERS.has(cmdBase) || /^python\d(?:\.\d+)?$/.test(cmdBase)) {
    return { ok: false };
  }
  if (isBlockedAppName(cmdBase, extraBlocked) || isBlockedBundleId(cmdBase, extraBlocked)) {
    return { ok: false };
  }
  return { ok: true, execBase: cmdBase };
}

/** Resolves an installed, non-blocked Linux GUI application from standard `.desktop` entries. */
export function resolveInstalledLinuxApp(
  input: string,
  extraBlocked: readonly string[] = [],
  opts: { dirs?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): DesktopTarget | null {
  const needle = input.trim();
  if (!needle || needle.length > 120 || needle.includes("/") || needle.includes("\\") || /[\0\r\n]/.test(needle)) {
    return null;
  }
  const normalizedNeedle = normalizeAppName(needle.replace(/\.desktop$/i, ""));
  const searchDirs = opts.dirs ?? desktopEntrySearchDirs(undefined, opts.env);
  // Track every desktop ID encountered in higher-priority XDG directories BEFORE filtering,
  // matching the XDG Desktop Entry Specification and `gtk-launch` shadowing semantics.
  const seenDesktopIds = new Set<string>();

  for (const dir of searchDirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.name.endsWith(".desktop")) continue;
      const desktopId = ent.name.slice(0, -".desktop".length);
      if (!VALID_DESKTOP_ID_RE.test(desktopId)) continue;
      const idKey = desktopId.toLowerCase();
      if (seenDesktopIds.has(idKey)) continue;
      seenDesktopIds.add(idKey);

      let content: string;
      try {
        content = fs.readFileSync(path.join(dir, ent.name), "utf8");
      } catch {
        continue;
      }
      const parsed = parseDesktopEntry(content);
      if (!parsed || parsed.type !== "Application" || parsed.hidden || parsed.noDisplay || parsed.terminal) continue;
      const execCheck = inspectDesktopExec(parsed.exec, extraBlocked);
      if (!execCheck.ok) continue;

      const execBase = execCheck.execBase;
      const appName = parsed.name?.trim() || desktopId;
      if (
        isBlockedBundleId(desktopId, extraBlocked) ||
        isBlockedAppName(appName, extraBlocked) ||
        (execBase && (isBlockedAppName(execBase, extraBlocked) || isBlockedBundleId(execBase, extraBlocked)))
      ) {
        continue;
      }
      if (
        idKey === needle.replace(/\.desktop$/i, "").toLowerCase() ||
        normalizeAppName(appName) === normalizedNeedle ||
        (execBase && normalizeAppName(execBase) === normalizedNeedle)
      ) {
        return { app: appName, bundleId: desktopId };
      }
    }
  }
  return null;
}

/** Returns the scrubbed `gtk-launch` command specification for a verified XDG `.desktop` identifier. */
export function buildLinuxLaunchCommand(
  desktopId: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[]; env: Record<string, string> } {
  if (!VALID_DESKTOP_ID_RE.test(desktopId)) {
    throw new Error("Invalid Linux desktop application identifier.");
  }
  const cleanEnv: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  for (const k of [
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "DBUS_SESSION_BUS_ADDRESS",
  ]) {
    const v = env[k];
    if (v) cleanEnv[k] = v;
  }
  const command = fs.existsSync("/usr/bin/gtk-launch") ? "/usr/bin/gtk-launch" : "gtk-launch";
  return { command, args: [desktopId], env: cleanEnv };
}
