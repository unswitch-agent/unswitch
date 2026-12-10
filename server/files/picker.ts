import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FolderListing } from "../../shared/types.ts";
import { hasUnsafePathChars, inGitFolder, isAlwaysDenied, isSecretFile, realTarget, unshareable } from "./paths.ts";

export function expand(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

export function verifyFolder(input: string): string {
  if (typeof input !== "string" || !input.trim()) throw new Error("Choose a folder path to share.");
  if (hasUnsafePathChars(input)) throw new Error("That folder path contains unsupported control or invisible characters.");
  const expanded = expand(input);
  // Check lexical policy BEFORE touching the filesystem so denied/private paths never become an existence or symlink oracle.
  if (isAlwaysDenied(expanded) || isSecretFile(expanded) || inGitFolder(expanded)) {
    throw new Error("That location cannot be shared.");
  }
  const lexicalRefusal = unshareable(expanded);
  if (lexicalRefusal) throw new Error(lexicalRefusal);
  const resolved = realTarget(expanded);
  if (hasUnsafePathChars(resolved)) throw new Error("That folder path contains unsupported control or invisible characters.");
  if (isAlwaysDenied(resolved) || isSecretFile(resolved) || inGitFolder(resolved)) {
    throw new Error("That location cannot be shared.");
  }
  const refusal = unshareable(resolved);
  if (refusal) throw new Error(refusal);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error("That folder could not be found.");
  }
  if (!stat.isDirectory()) throw new Error("Choose a folder, not a file.");
  return resolved;
}

/**
 * True for a folder, and for a link that leads to one. Cloud drives (Google Drive, OneDrive) sit in
 * the home folder as links into ~/Library/CloudStorage, and Finder shows them as folders. Following
 * a link is safe in the picker: the folder that is opened or shared is always resolved to its real
 * location and checked there.
 */
function isFolder(dir: string, entry: fs.Dirent): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(dir, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

/** Folder picker for the person's own interface. This is the trusted runtime, not the assistant. */
export function browseRoot(input: string | undefined): string {
  const home = os.homedir();
  let current = input ? realTarget(expand(input)) : home;
  if (isAlwaysDenied(current) || isSecretFile(current) || inGitFolder(current)) throw new Error("This location is private.");
  try {
    if (!fs.statSync(current).isDirectory()) current = path.dirname(current);
  } catch {
    current = home;
  }
  if (isAlwaysDenied(current) || isSecretFile(current) || inGitFolder(current)) throw new Error("This location is private.");
  return current;
}

export function browse(input: string | undefined): FolderListing {
  const home = os.homedir();
  const current = browseRoot(input);
  let folders: { name: string; path: string }[] = [];
  let unreadable = false;
  try {
    folders = fs
      .readdirSync(current, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && isFolder(current, e))
      .map((e) => ({ name: e.name, path: path.join(current, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 300);
  } catch {
    unreadable = true;
    folders = [];
  }
  const icloudDrivePath =
    process.platform === "darwin"
      ? path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs")
      : process.platform === "win32"
        ? path.join(home, "iCloudDrive")
        : null;
  const shortcuts = [
    { name: "Home", path: home },
    ...["Documents", "Desktop", "Downloads"].map((name) => ({ name, path: path.join(home, name) })).filter((s) => fs.existsSync(s.path)),
    ...(icloudDrivePath && fs.existsSync(icloudDrivePath) ? [{ name: "iCloud Drive", path: icloudDrivePath }] : []),
  ];
  const parent = path.dirname(current);
  const reason = unshareable(current);
  return {
    path: current,
    parent: parent === current ? null : parent,
    home,
    folders,
    shortcuts,
    shareable: reason === null,
    reason: reason ?? undefined,
    ...(unreadable ? { unreadable: true } : {}),
  };
}
