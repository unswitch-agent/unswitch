import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  ftruncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND } from "../../shared/brand.ts";
import { defaultRuntimeLogDirForBrand } from "../../shared/paths.mjs";
import { KNOWN_SECRET_LOG_RE, PEM_PRIVATE_KEY_RE } from "../security/secret-patterns.ts";

/**
 * Everything Unswitch keeps on disk is for this person only: folders 0700, files 0600. Other
 * accounts on the same computer cannot list or read them. Used everywhere a folder or file is
 * made, so nothing depends on the system's default permissions.
 */

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const UNSUPPORTED_FSYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EROFS"]);

type WritePrivateHooks = {
  onFileFsync?: (file: string) => void;
  onDirFsync?: (dir: string) => void;
};
let writePrivateHooks: WritePrivateHooks | null = null;

/** Test-only hook to exercise file and directory fsync failure paths without mocking `node:fs`. @internal */
export function _setWritePrivateHooksForTest(hooks: WritePrivateHooks | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Write-private test hooks are available in tests only.");
  writePrivateHooks = hooks;
}

function isUnsupportedFsyncError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && UNSUPPORTED_FSYNC_CODES.has(code);
}

/** Makes sure the folder exists and only the owner can enter it. Returns the path. */
export function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try {
    chmodSync(path, 0o700);
  } catch {
    // Not ours to change (for example a folder the person pointed us at): leave it as it is.
  }
  return path;
}

/** Create a single directory beneath a trusted, pinned parent. Never chmod a pathname supplied by a child. */
export function brokerDirectory(dir: string): string {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (process.platform === "win32") {
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Untrusted broker directory.");
    return dir;
  }
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error("Untrusted broker directory.");
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  return dir;
}

export function syncPrivateDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
    writePrivateHooks?.onDirFsync?.(dir);
    fsyncSync(fd);
  } catch (error) {
    if (!isUnsupportedFsyncError(error)) throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function isStateBackup(name: string): boolean {
  return /^state\.json\.(?:corrupt-|(?:rollback\.)?tmp-|(?:tmp|bak|rollback(?:\.retired)?)$)/.test(name) ||
    name === "state.before-examples-removed.json";
}

/** An unfinished or earlier copy of the encrypted state. It belongs to a current profile, unlike a state backup. */
export function isSealedStateCopy(name: string): boolean {
  return /^state\.enc\.(?:(?:rollback\.)?tmp-\d+-[0-9a-f]{12}|rollback(?:\.retired)?)$/.test(name);
}

/** Recover the restrictive policy before reading or publishing another snapshot. */
export function recoverPermissionFile(file: string): void {
  // A process can stop while flushing the retirement rename. Both names still hold the restriction.
  for (const marker of [file + ".rollback.retired", file + ".rollback"]) {
    try { renameSync(marker, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

/** A crash at any point before the widened file is durable leaves the restrictive copy authoritative. */
export function stagePermissionFile(file: string, restricted: string | Uint8Array): (commit: boolean) => void {
  const rollback = file + ".rollback";
  try { writePrivate(rollback, restricted); }
  catch (error) { recoverPermissionFile(file); throw error; }
  return commit => {
    if (!commit) return recoverPermissionFile(file);
    // Keep the restrictive inode until the disappearance of the rollback marker is durable.
    // Restoring it then needs only a rename, even when the disk has no free space.
    const retired = rollback + ".retired";
    renameSync(rollback, retired);
    syncPrivateDirectory(dirname(file));
    unlinkSync(retired);
    // The change and its retirement rename are already durable. Flush this final cleanup as well.
    // A volume that loses the cleanup can recover the restrictive copy on its next mount.
    try { syncPrivateDirectory(dirname(file)); } catch { /* Only the redundant checkpoint can return. */ }
  };
}

/**
 * Writes a file only the owner can read, using a unique O_CREAT|O_EXCL|O_NOFOLLOW sibling temp
 * file, fchmod(0o600), fsync, and atomic rename so crashes, concurrent writers, and planted
 * symlinks can never corrupt or hijack the target.
 */
export function writePrivate(file: string, data: string | Uint8Array): void {
  writePrivateChunks(file, [typeof data === "string" ? Buffer.from(data, "utf8") : data]);
}

/** Publish a completely written file only if its name is still unused, even under concurrent creation. */
export function writePrivateExclusive(file: string, data: string | Uint8Array): void {
  writePrivateChunks(file, [typeof data === "string" ? Buffer.from(data, "utf8") : data], { exclusive: true });
}

/**
 * Encrypt large payloads incrementally without creating an unencrypted staging file. A caller that writes
 * many files can turn `syncFolder` off and flush the folder once, before anything refers to them.
 */
export function writePrivateChunks(file: string, chunks: Iterable<Uint8Array>, { exclusive = false, syncFolder = true } = {}): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600);
  let closed = false;
  let renamed = false;
  try {
    for (const payload of chunks) {
      let written = 0;
      while (written < payload.byteLength) {
        const n = writeSync(fd, payload, written, payload.byteLength - written, null);
        if (n <= 0) throw new Error("Could not finish writing private file.");
        written += n;
      }
    }
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX modes (Windows).
    }
    try {
      writePrivateHooks?.onFileFsync?.(file);
      fsyncSync(fd);
    } catch (err) {
      // Only ignore errnos indicating the filesystem itself does not support fsync;
      // propagate genuine device/quota errors (EIO, ENOSPC, EDQUOT) so callers never report false durability.
      if (!isUnsupportedFsyncError(err)) throw err;
    }
    closeSync(fd);
    closed = true;
    if (exclusive) {
      linkSync(tmp, file);
      unlinkSync(tmp);
    } else renameSync(tmp, file);
    renamed = true;
    if (syncFolder) syncPrivateDirectory(dirname(file));
  } finally {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

/**
 * Best-effort recursive removal that repairs owner-unreadable directories (e.g. mode 0000 created
 * by a sandboxed child) without following symlinks, and never throws to crash the broker.
 */
export function safeRmTree(target: string): void {
  if (!target) return;
  try {
    rmSync(target, { recursive: true, force: true });
    return;
  } catch {
    // Retry after restoring owner permissions on non-symlink directories.
  }
  let rootReal: string;
  try {
    if (!lstatSync(target).isDirectory()) return;
    rootReal = realpathSync(target);
  } catch {
    return;
  }
  const MAX_REPAIR_ENTRIES = 10_000;
  let visited = 0;
  const pending = [target];
  while (pending.length && visited < MAX_REPAIR_ENTRIES) {
    visited++;
    const dir = pending.pop()!;
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      // Guard against ancestor symlink swaps before mutating directory permissions.
      const resolvedDir = realpathSync(dir);
      if (resolvedDir !== rootReal && !resolvedDir.startsWith(rootReal + "/")) continue;
      // lchmod never follows the final component. On Linux pin a possibly
      // unreadable directory with O_PATH before changing its mode via procfs.
      if (process.platform === "darwin") execFileSync("/bin/chmod", ["-h", "700", resolvedDir], { env: { PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 1000 });
      else if (process.platform === "linux") {
        const fd = openSync(resolvedDir, 0x200000 | constants.O_DIRECTORY | O_NOFOLLOW);
        try { if (fstatSync(fd).isDirectory()) chmodSync("/proc/self/fd/" + fd, 0o700); }
        finally { closeSync(fd); }
      }
      for (const name of readdirSync(resolvedDir)) pending.push(join(resolvedDir, name));
    } catch { /* Already removed or inaccessible. */ }
  }
  try { rmSync(target, { recursive: true, force: true }); } catch { /* Best-effort cleanup. */ }
}

/** Lists non-symlink status logs and legacy runtime logs, including rotations. */
export function listRuntimeLogs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string[] {
  const logDir = defaultRuntimeLogDirForBrand(
    { id: BRAND.id, name: BRAND.copy.en.name, envPrefix: BRAND.envPrefix },
    platform,
    env,
    home,
  );
  let entries;
  try {
    entries = readdirSync(logDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!/^(?:runtime|launcher)\.log(?:\.\d+)?$/.test(entry.name)) continue;
    const file = join(logDir, entry.name);
    // Skip already-empty runtime.log so reset doesn't report phantom pending cleanup.
    if (entry.name.endsWith(".log")) {
      if (lstatSync(file).size === 0) continue;
    }
    out.push(file);
  }
  return out;
}

/** Truncates current logs and removes rotated logs without following symlinks. */
export function clearRuntimeLogs(): number {
  let cleared = 0;
  const files = listRuntimeLogs();
  for (const file of files) {
    try {
      if (file.endsWith(".log")) {
        const fd = openSync(file, constants.O_WRONLY | O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe runtime log.");
          ftruncateSync(fd, 0);
        } finally {
          closeSync(fd);
        }
      } else {
        unlinkSync(file);
      }
      cleared++;
    } catch (err) {
      // Rotation can remove the file concurrently. Report any other failure after the remaining files.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") cleared++;
    }
  }
  if (cleared !== files.length) throw new Error("Some runtime logs could not be cleared.");
  return cleared;
}

/** Strips credentials, auth headers, URL userinfo/secret params, and local filesystem paths from log messages. */
export function scrubLogMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw
    .replace(new RegExp(PEM_PRIVATE_KEY_RE.source + "[\\s\\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)", "gi"), "<redacted>")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>")
    .replace(/((?:https?|imaps?|smtps?|wss?):\/\/)[^/\s@]+@/gi, "$1<redacted>@")
    .replace(/([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|key|secret|password|passwd|code|signature|sig)=)[^&\s]+/gi, "$1<redacted>")
    .replace(KNOWN_SECRET_LOG_RE, (m) => (m.length >= 12 ? "<redacted>" : m))
    .replace(/(?:\/(?:Users|home|Volumes|private\/var|private\/tmp|var|tmp)|~)\/[^\n\r'"<>|]+/g, "<path>")
    .replace(/[A-Za-z]:[\\/][^\n\r'"<>|]+/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function sweepStaleChildDirs(dataDir: string): void {
  const parent = join(dataDir, "child-work");
  let entries: import("node:fs").Dirent[];
  try { entries = readdirSync(parent, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const n = entry.name;
    if (n.startsWith("turn-") || n.startsWith("vm-") || n.startsWith("browser-") || n === "claude-tmp") {
      safeRmTree(join(parent, n));
    }
  }
}
