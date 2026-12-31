import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND, brandCopy, envName } from "../../shared/brand.ts";
import { toWindowsPath } from "../../shared/windows-paths.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { VAULT_ALL_FILES, VAULT_DIR_NAME } from "../store/vault-paths.ts";
import {
  AUTO_RUN_DIRS,
  bestGrant,
  BUNDLE_DIR,
  foldedSegments,
  hasUnsafePathChars,
  inGitFolder,
  inside,
  insideFolded,
  isPathWithin,
  isSecretFile,
  realTarget,
  relativeInside,
  SECRET_BASENAMES,
  SECRET_DIRS,
} from "./rules.mjs";

export {
  bestGrant,
  hasUnsafePathChars,
  inGitFolder,
  inside,
  insideFolded,
  isPathWithin,
  isSecretFile,
  realTarget,
  SECRET_BASENAMES,
  SECRET_DIRS,
};

/** The folder that holds this app's own code (the one with `server/` in it). */
export const APP_ROOT = realTarget(fileURLToPath(new URL("../../", import.meta.url)));

/** In the person's home folder: closed even when a folder around them is shared. */
const CLOSED_IN_HOME = [
  // Keys, passwords, and sign-ins.
  ".ssh", ".aws", ".azure", ".gnupg", ".config/gcloud", ".config/gh", ".config/git", ".docker", ".kube",
  ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".env", ".pgpass",
  ".1password", ".config/1Password", ".password-store", ".local/share/keyrings",
  "Library/Keychains", "Library/Cookies",
  // Other assistants' settings and sign-ins.
  ".claude", ".claude.json", ".hermes", ".gemini", ".codex", ".cursor",
  "AppData/Roaming/Claude",
  // Files the computer runs by itself: a change here is a program that runs later without being asked.
  ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".bashrc", ".bash_profile", ".profile", ".config/fish",
  ".gitconfig", "Library/LaunchAgents", ".config/autostart",
  // What was typed in a terminal.
  ".zsh_history", ".bash_history",
  // Browsers, mail and messages.
  "Library/Application Support/uber", ".local/state/uber", "AppData/Roaming/uber",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
  "Library/Safari", "Library/Messages", "Library/Mail",
  "AppData/Local/Google/Chrome", "AppData/Roaming/Mozilla/Firefox",
  // The installed app's own data and per-user CLI install root.
  `Library/Application Support/${brandCopy().name}`, `AppData/Local/${brandCopy().name}`, `.local/share/${BRAND.id}`,
  `.local/lib/${BRAND.id}`, `.local/bin/${BRAND.id}`,
];

/**
 * Places that are never readable or writable by the assistant, even inside a shared folder: the
 * app's own data, code and settings (a change there could switch these very limits off), and the
 * places on a computer where keys, sign-ins and start-up scripts live.
 * Recomputed dynamically so paths created or symlinked after startup are never missed.
 */
export function alwaysDenied(): string[] {
  const home = os.homedir();
  const bundle = process.env[envName("APP_PATH")];
  const raw = [DATA_DIR, APP_ROOT, ...(bundle ? [bundle] : []), ...CLOSED_IN_HOME.map((p) => path.join(home, p))];
  const resolved = raw.flatMap((p) => {
    const r = realTarget(p);
    return r === path.resolve(p) ? [r] : [path.resolve(p), r];
  });
  return [...new Set(resolved)];
}

/** True when `target` is one of the always-denied places or inside one. Compared with the aggressive fold. */
export function isAlwaysDenied(target: string, denied: string[] = alwaysDenied()): boolean {
  return denied.some((p) => insideFolded(p, target));
}

const DATA_DIR_PRIVATE_SIBLINGS = [
  "state.json",
  "state.enc",
  "context-archive",
  ...VAULT_ALL_FILES,
  "device-id",
  "runtime.log",
  "runtime-port",
  VAULT_DIR_NAME,
  "child-work",
  "mcp-home",
  "chat-files",
  "chats",
  "docks",
  "audio",
  "memory-index",
  "models",
  "skills",
  "oauth-state",
  "fastforward",
  "agent-desktop",
  "bin",
  "run",
  "windows-acls.json",
];

const APP_ROOT_PROTECTED_SUBS = [
  "server",
  "shared",
  "src",
  "plugins",
  "skills",
  "dist",
  "packaging",
  "scripts",
  "node_modules",
  ".git",
  "package.json",
];

/**
 * Denied paths for the dedicated built-in Notes file-worker (`<DATA_DIR>/notes`).
 * Asserts that `notesDir` resolves directly to `<realData>/notes` and excludes only exact
 * ancestors of `<realData>/notes` (`realData`, plus `APP_ROOT` in dev when `DATA_DIR` sits at `./.data`)
 * while keeping all sibling private state, app code, and host sensitive directories denied.
 */
export function deniedForBuiltinNotes(dataDir = DATA_DIR, notesDir = realTarget(path.join(dataDir, "notes"))): string[] {
  const realData = realTarget(dataDir);
  const expectedNotes = path.join(realData, "notes");
  const realNotes = realTarget(notesDir);
  if (realNotes !== expectedNotes) {
    throw new Error("Built-in notes folder must live directly inside the app data directory.");
  }
  const realAppRoot = realTarget(APP_ROOT);
  const allowedAncestors = new Set<string>([realData]);
  if (insideFolded(realAppRoot, realData)) allowedAncestors.add(realAppRoot);
  const base = alwaysDenied().filter((p) => !allowedAncestors.has(realTarget(p)));
  const extras = [
    ...DATA_DIR_PRIVATE_SIBLINGS.map((name) => path.join(realData, name)),
    ...(insideFolded(realAppRoot, realData) ? APP_ROOT_PROTECTED_SUBS.map((name) => path.join(realAppRoot, name)) : []),
  ];
  return [...new Set([...base, ...extras.map((p) => realTarget(p))])];
}


/** Container roots that cannot be shared themselves, while user folders inside them can be. */
const CONTAINER_ROOTS = ["/Users", "/Volumes", "/home", "/private", "/private/var", "/private/var/folders", "/private/tmp", "/var", "/var/folders", "/tmp", "C:\\Users"];

/** OS system trees where neither the root nor any subdirectory inside it may be shared. */
const SYSTEM_TREES = [
  "/System",
  "/Library",
  "/Applications",
  "/private/etc",
  "/private/var/db",
  "/private/var/log",
  "/private/var/root",
  "/private/var/run",
  "/private/var/tmp",
  "/var/log",
  "/var/lib",
  "/var/run",
  "/var/tmp",
  "/run",
  "/proc",
  "/sys",
  "/dev",
  "/root",
  "/boot",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/opt",
  "C:\\Windows",
  "C:\\Program Files",
  "C:\\Program Files (x86)",
  "C:\\ProgramData",
];

/** Folders at the top of a Windows drive that hold Windows itself, installed programs or their data. */
const WINDOWS_SYSTEM = new Set([
  "windows", "windows.old", "program files", "program files (x86)", "programdata", "recovery", "perflogs", "boot", "efi",
  "msocache", "system volume information", "documents and settings", "config.msi",
]);

/** Programs, their data and hidden folders in someone's home folder on Windows. */
function isWindowsAppData([first = "", second]: string[]): boolean {
  return first.startsWith(".") || ["appdata", "bin", "applications"].includes(first) || (first === "go" && second === "bin");
}

/** Windows itself, installed programs and app data, by name alone. Files there are never copied either. */
export function isWindowsInternal(windowsPath: string): boolean {
  const [top = "", , ...rest] = foldedSegments(windowsPath.slice(3).replaceAll("\\", "/"));
  return WINDOWS_SYSTEM.has(top) || top.startsWith("$") || (top === "users" && isWindowsAppData(rest));
}

/**
 * The same limits for a folder on the Windows side, by name alone. The Windows launcher also refuses the places
 * Windows reports as its own, wherever they are (`WindowsFolders.cs`).
 */
function unshareableWindows(windowsPath: string): string | null {
  const [top, person, ...rest] = foldedSegments(windowsPath.slice(3).replaceAll("\\", "/"));
  if (top === undefined) return "The whole disk cannot be shared. Choose a folder inside it.";
  if (WINDOWS_SYSTEM.has(top) || top.startsWith("$")) return "System folders cannot be shared. Choose one of your own folders.";
  if (top !== "users") return null;
  if (person === undefined) return "System folders cannot be shared. Choose one of your own folders.";
  if (rest[0] === undefined) return "Your whole home folder cannot be shared. Choose a folder inside it, such as Documents.";
  return isWindowsAppData(rest) ? SETTINGS_FOLDER : null;
}

/** Tool settings, Git storage and runnable bundles, wherever they are. */
function holdsToolSettings(resolved: string): boolean {
  return foldedSegments(resolved).some((s) => AUTO_RUN_DIRS.has(s) || s === ".github" || s === ".git" || s.endsWith(".git") || BUNDLE_DIR.test(s));
}

const SETTINGS_FOLDER = "That folder holds settings or installed programs that other software runs, so it cannot be shared. Choose a folder with your own documents or projects.";
const TOOL_SETTINGS_FOLDER = "That folder holds tool configuration, repository metadata, or runnable bundles, so it cannot be shared.";

/**
 * Why a folder may not be shared, or null when it may. The home folder as a whole, OS system
 * trees, `~/AppData`, `~/Applications`, `~/bin`, `~/go/bin`, hidden home folders, and `~/Library`
 * (except CloudStorage / iCloud Drive) are refused so keys, sign-ins, and start-up scripts are
 * never swept in accidentally.
 */
export function unshareable(resolved: string): string | null {
  if (hasUnsafePathChars(resolved)) return "That folder path contains unsupported control or invisible characters.";
  if (resolved === path.parse(resolved).root || resolved === "/windows") return "The whole disk cannot be shared. Choose a folder inside it.";
  const windowsPath = toWindowsPath(resolved);
  if (windowsPath) return unshareableWindows(windowsPath) ?? (holdsToolSettings(resolved) ? TOOL_SETTINGS_FOLDER : null);
  const home = realTarget(os.homedir());
  if (inside(resolved, home) && inside(home, resolved)) {
    return "Your whole home folder cannot be shared. Choose a folder inside it, such as Documents.";
  }
  if (inside(resolved, home)) {
    return "That folder contains your whole home folder, so it cannot be shared. Choose a folder inside your home folder.";
  }
  const tmp = realTarget(os.tmpdir());
  if (inside(resolved, tmp) && inside(tmp, resolved)) {
    return "System temporary folders cannot be shared as a whole. Choose one of your own folders.";
  }
  if (inside("/private/var/folders", resolved) && !inside(tmp, resolved)) {
    return "System folders cannot be shared. Choose one of your own folders.";
  }
  if (CONTAINER_ROOTS.some((r) => inside(r, resolved) && inside(resolved, r))) {
    return "System folders cannot be shared. Choose one of your own folders.";
  }
  if (SYSTEM_TREES.some((sys) => inside(sys, resolved))) {
    return "System folders cannot be shared. Choose one of your own folders.";
  }
  // Hidden folders directly in the home folder (~/.config, ~/.local, ~/.nvm, ~/.cargo, ...) plus
  // ~/bin, ~/go/bin, ~/Applications, and ~/AppData hold settings, executables, or credentials.
  const belowHome = relativeInside(home, resolved);
  if (belowHome !== null) {
    if (
      belowHome.startsWith(".") ||
      insideFolded(path.join(home, "bin"), resolved) ||
      insideFolded(path.join(home, "go", "bin"), resolved) ||
      insideFolded(path.join(home, "Applications"), resolved) ||
      (insideFolded(path.join(home, "AppData"), resolved) && !insideFolded(tmp, resolved))
    ) {
      return SETTINGS_FOLDER;
    }
  }
  // ~/Library holds Keychains, Mail, Safari, and LaunchAgents; allow only CloudStorage (Google Drive / OneDrive)
  // and Apple's user-facing iCloud Drive folder (~/Library/Mobile Documents/com~apple~CloudDocs).
  const userLibrary = path.join(home, "Library");
  const cloudStorage = path.join(userLibrary, "CloudStorage");
  const icloudDocs = path.join(userLibrary, "Mobile Documents", "com~apple~CloudDocs");
  if (inside(userLibrary, resolved) && !inside(cloudStorage, resolved) && !inside(icloudDocs, resolved)) {
    return "Your Library folder holds app data, keys and sign-ins, and cannot be shared. Choose a folder such as Documents, CloudStorage, or iCloud Drive.";
  }
  if (isAlwaysDenied(resolved)) {
    return "That folder holds keys, sign-in data or the app itself, and cannot be shared.";
  }
  return holdsToolSettings(resolved) ? TOOL_SETTINGS_FOLDER : null;
}

/** Screens external Notes roots (accessed exclusively through the broker-started confined file worker) so no vault can enclose app code, Node, or private state. */
export function unsafeNotesRoot(resolved: string, dataDir = DATA_DIR): string | null {
  const node = realTarget(process.execPath);
  const nodeDir = path.dirname(node);
  const nodeInstall = path.basename(nodeDir) === "bin" ? path.dirname(nodeDir) : nodeDir;
  const bundle = process.env[envName("APP_PATH")];
  if ([APP_ROOT, dataDir, nodeInstall, ...(bundle ? [bundle] : [])].some(protectedPath => insideFolded(resolved, realTarget(protectedPath)) || insideFolded(realTarget(protectedPath), resolved))) {
    return "This folder contains application files. Choose a separate notes folder.";
  }
  return unshareable(resolved);
}
