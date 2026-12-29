// File helper. This is the only code that opens files on the assistant's behalf.
//
// It runs as its own process confined by the OS sandbox (macOS Seatbelt or Linux Bubblewrap),
// with no network access and no secrets in its environment. Every open uses O_NOFOLLOW
// where supported and shares the canonical path, .git, and secret-file rules from
// `server/files/rules.mjs` as a second lock. Plain JavaScript with no external dependencies.

import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileTarget, entryIdentity, moveReviewedFile, publishExclusive, recoveryMessage, syncIfSupported, withReviewedFile } from "./target.mjs";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { attachJsonLineReader, DEFAULT_MAX_FRAME_BYTES, encodeJsonLine } from "../workers/framing.mjs";
import {
  artifactWriteLimit,
  assertNoteMovePermissions,
  bestGrant,
  decideHostWrite,
  findObsidianRoot,
  folderDestinationRefusal as folderDestinationRefusalBase,
  folderRefusal as folderRefusalBase,
  foldName,
  hasUnsafePathChars,
  inGitFolder,
  inside,
  insideFolded,
  isSecretFile,
  MAX_HOST_WRITE_BYTES,
  norm,
  realTarget,
  SECRET_DIRS,
} from "./rules.mjs";

// Direct starts also keep SIGUSR1 from opening a debugger.
process.on("SIGUSR1", () => {});
// Files published to Notes need exactly 0644, even under a restrictive host umask.
process.umask(0o022);

// The Linux filter must be in force across all threads before accepting even a probe.
if (process.platform === "linux") createRequire(import.meta.url)("./build/file-filter.node");

const config = JSON.parse(process.argv[2] ?? '{"grants":[]}');
const grants = config.grants.map((g) => ({ path: g.path, mode: g.mode }));
const grantPaths = grants.map((g) => g.path);
// Places that are never opened, even inside a shared folder (keys, sign-ins, start-up scripts, the app itself).
const denied = Array.isArray(config.denied) ? config.denied.map(String) : [];
const readOnlyRoots = Array.isArray(config.readOnlyRoots) ? config.readOnlyRoots.map(String) : [];
const MAX_WRITE_BYTES = MAX_HOST_WRITE_BYTES;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

const SKIP_DIRS = new Set(["node_modules", ".git", ".svn", ".hg", "Library", ".Trash", "__pycache__", ".venv", "dist", "build"]);
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|sql|log|ini|toml|sh|tex|rtf|env\.example)$/i;

const isDenied = (real) => denied.some((p) => insideFolded(p, real));
const isReadOnlyRoot = (real) => readOnlyRoots.some((p) => insideFolded(p, real));

function rejectSymlinkComponents(target, grant) {
  const lexical = path.resolve(target);
  // Check the target itself first (catches leaf symlinks even when grant paths differ via /var -> /private/var).
  try {
    if (fs.lstatSync(lexical).isSymbolicLink()) throw new Error("Symbolic links cannot be accessed here.");
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  }
  // Walk lexical path components from root, enter the first grant root encountered, and reject
  // every symlink component inside it (including `..lnk` names and cross-grant symlinks).
  const parsed = path.parse(lexical);
  const parts = lexical.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;
  let matchedGrant = null;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!matchedGrant) {
      const direct = bestGrant(grants, cur);
      if (direct) {
        matchedGrant = direct;
      } else {
        try {
          const realCur = fs.realpathSync(cur);
          const resolved = bestGrant(grants, realCur);
          if (resolved) matchedGrant = resolved;
        } catch {
          // Not yet inside a grant root.
        }
      }
      if (matchedGrant && !inside(cur, matchedGrant.path)) {
        // Already strictly below the grant root (e.g. a symlink parent jumped into the grant); check this component too.
        try {
          if (fs.lstatSync(cur).isSymbolicLink()) throw new Error("Symbolic links cannot be accessed here.");
        } catch (err) {
          if (err && err.code === "ENOENT") break;
          throw err;
        }
      }
      continue;
    }
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) throw new Error("Symbolic links cannot be accessed here.");
    } catch (err) {
      if (err && err.code === "ENOENT") break;
      throw err;
    }
    const deeper = bestGrant(grants, cur);
    if (deeper && deeper.path.length > matchedGrant.path.length && inside(deeper.path, cur) && inside(cur, deeper.path)) {
      matchedGrant = deeper;
    }
  }
  if (matchedGrant && !inside(matchedGrant.path, grant.path)) {
    throw new Error("Symbolic links cannot be accessed here.");
  }
}

function check(target, need) {
  if (hasUnsafePathChars(target)) throw new Error("Paths containing control or invisible spoofing characters are not allowed.");
  const real = realTarget(target);
  const grant = bestGrant(grants, real);
  if (!grant) throw new Error("That location is outside the folders shared with the assistant.");
  rejectSymlinkComponents(target, grant);
  if (isDenied(real)) throw new Error("That location is never available to the assistant.");
  if (isSecretFile(real)) {
    if (SECRET_DIRS.has(foldName(path.basename(real)))) {
      throw new Error("That location is a folder for keys and sign-ins and is never opened by the assistant.");
    }
    throw new Error("Environment and private key files are never opened by the assistant.");
  }
  if (need === "write" && (grant.mode !== "write" || isReadOnlyRoot(real))) throw new Error("That folder is shared for reading only.");
  if (inGitFolder(real)) throw new Error("Files inside a .git folder are never opened or changed by the assistant.");
  return real;
}

const folderRefusal = (dir) => folderRefusalBase(dir, grantPaths, denied);
const folderDestinationRefusal = (dst) => folderDestinationRefusalBase(dst, grantPaths, denied);

const noteRoots = [...(config.notesRoots ?? [])].sort((a, b) => b.length - a.length);
/** Any subtree (at any depth, including symlinked `.obsidian` or an enclosing vault above a subfolder grant) holding `.obsidian/` is treated as a Notes root so active note syntax is always blocked. */
const enclosingObsidianRoot = (file) => findObsidianRoot(path.dirname(file)) ?? undefined;
const noteRootFor = (file) => noteRoots.find(root => inside(root, file)) ?? enclosingObsidianRoot(file);

function requireChange(file, options) {
  const decision = decideHostWrite({ path: file, grant: bestGrant(grants, file), notesRoot: noteRootFor(file), ...options });
  if (decision.outcome === "refuse") throw new Error(decision.reason);
  return decision;
}

function sameFileTarget(current, snapshotJson) {
  let expected;
  try {
    expected = JSON.parse(snapshotJson);
  } catch {
    return false;
  }
  if (!expected || typeof expected !== "object") return false;
  return (
    current.path === expected.path &&
    current.exists === expected.exists &&
    current.mode === expected.mode &&
    current.size === expected.size &&
    current.identity === expected.identity
  );
}

function requireMove(src, dst, directory, existingMode) {
  const options = { operation: "rename", directory, existingMode, empty: directory && directoryEmpty(src) };
  requireChange(src, options);
  requireChange(dst, { ...options, sourcePath: src });
  const destinationVault = noteRootFor(dst);
  if (!directory && destinationVault) {
    const fd = openReadNoFollow(src);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("This file cannot be moved into Notes.");
      assertNoteMovePermissions(stat.mode, noteRootFor(src) === destinationVault);
      requireChange(dst, { ...options, existingMode: stat.mode, content: readExact(fd, stat.size) });
    } finally { fs.closeSync(fd); }
  }
}

// rmdir is the kernel's emptiness check. Never rename a directory whose contents can change
// between inspection and publication.
function moveFile(src, dst, identity) {
  const vault = noteRootFor(dst);
  moveReviewedFile(src, dst, identity, vault ? (content, mode) => {
    assertNoteMovePermissions(mode, noteRootFor(src) === vault);
    requireChange(dst, { operation: "rename", existingMode: mode, content });
  } : undefined, !!vault && noteRootFor(src) === vault);
}

function moveEmptyDirectory(src, dst, mode, sameEntry = false) {
  if (sameEntry) {
    // Both names are the same folder here, so the old one makes room first.
    fs.rmdirSync(src);
    try { fs.mkdirSync(dst, { mode: mode & 0o777 }); }
    catch (err) { fs.mkdirSync(src, { mode: mode & 0o777 }); throw err; }
    return;
  }
  fs.mkdirSync(dst, { mode: mode & 0o777 });
  try { fs.rmdirSync(src); }
  catch (err) { fs.rmdirSync(dst); throw err; }
}

function looksBinary(buffer) {
  const n = Math.min(buffer.length, 8192);
  for (let i = 0; i < n; i++) if (buffer[i] === 0) return true;
  return false;
}

function openReadNoFollow(file) {
  try {
    return fs.openSync(file, fs.constants.O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  } catch (err) {
    if (err && err.code === "ELOOP") throw new Error("Symbolic links are not followed.");
    if (err && err.code === "ENOENT") {
      const recovery = recoveryMessage(file);
      if (recovery) throw new Error(recovery);
    }
    throw err;
  }
}

/** Reads up to `limit` bytes from `fd` in a loop so short reads never silently truncate or leave zero padding. */
function readExact(fd, limit, start = 0) {
  const buf = Buffer.allocUnsafe(limit);
  let total = 0;
  while (total < limit) {
    const n = fs.readSync(fd, buf, total, limit - total, start + total);
    if (n === 0) break;
    total += n;
  }
  return total === limit ? buf : buf.subarray(0, total);
}

/** Bounds of one part of a longer file: never inside a character, and after a line or word that ends near the limit. */
function wholeLines(buffer, continued, more) {
  const inside = at => at < buffer.length && (buffer[at] & 0xc0) === 0x80;
  let from = 0;
  while (continued && from < 3 && inside(from)) from++;
  if (!more) return [from, buffer.length];
  const line = buffer.lastIndexOf(10) + 1;
  if (line > buffer.length * 0.55) return [from, line];
  const word = buffer.lastIndexOf(32) + 1;
  if (word > from && word > buffer.length - 200) return [from, word];
  // Step back to the start of the last character. It opens the next part.
  let to = Math.max(from, buffer.length - 1);
  while (to > from + 1 && buffer.length - to < 4 && inside(to)) to--;
  return [from, to > from ? to : buffer.length];
}

/** Writes the entire `payload` buffer to `fd` in a loop so short writes never leave partial files. */
function writeAll(fd, payload) {
  let written = 0;
  while (written < payload.byteLength) {
    const n = fs.writeSync(fd, payload, written, payload.byteLength - written, written);
    if (n <= 0) throw new Error("Could not finish writing the file.");
    written += n;
  }
}

/** Flush all approved bytes before publishing into a vacant destination. */
function atomicWriteFile(file, payload, mode, snapshot, extraOptions = {}) {
  requireChange(file, { existingMode: JSON.parse(snapshot).mode, content: payload, ...extraOptions });
  if (noteRootFor(file)) mode = 0o644;
  const dir = path.dirname(file);
  const temp = check(path.join(dir, `.unswitch-${randomUUID()}.tmp`), "write");
  let fd;
  try {
    fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW | O_NONBLOCK, mode);
  } catch (err) {
    if (err && err.code === "ELOOP") throw new Error("Symbolic links cannot be replaced.");
    throw err;
  }
  let closed = false;
  let renamed = false;
  try {
    if (process.platform !== "win32" && noteRootFor(file) && (fs.fstatSync(fd).mode & 0o777) !== 0o644) throw new Error("Cannot create a note with standard permissions.");
    writeAll(fd, payload);
    syncIfSupported(fd);
    fs.closeSync(fd);
    closed = true;
    // Re-check destination immediately before publishing.
    check(file, "write");
    if (!sameFileTarget(fileTarget(file), snapshot)) throw new Error("The file changed. Review the request again.");
    const publish = () => publishExclusive(temp, file);
    const expected = JSON.parse(snapshot);
    if (expected.exists) withReviewedFile(file, expected.identity, publish);
    else publish();
    fs.unlinkSync(temp);
    renamed = true;
  } finally {
    if (!closed) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    if (!renamed) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }
}

function pathExistsOrDanglingLink(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (err) {
    return Boolean(err && err.code !== "ENOENT");
  }
}

// Virtual filesystem requests use canonical targets only, with an identity snapshot for
// each name. Return the opaque identity to the policy controller, never to generated code.
function workspacePath(target, access) {
  const file = check(target, access);
  if (file !== target) throw new Error("Virtual files do not follow links.");
  return file;
}

function directoryEmpty(dir) {
  const handle = fs.opendirSync(dir);
  try { return handle.readSync() === null; } finally { handle.closeSync(); }
}

function workspaceStat(target) {
  const notesRoot = noteRootFor(target);
  try {
    const stat = fs.lstatSync(workspacePath(target, "read"), { bigint: true });
    if (!stat.isFile() && !stat.isDirectory()) throw new Error("Unsupported virtual file type.");
    return { kind: stat.isDirectory() ? "directory" : "file", ...(stat.isDirectory() ? { empty: directoryEmpty(target) } : {}), size: Number(stat.size),
      stamp: [stat.dev, stat.ino, stat.ctimeNs].join("/"), mode: Number(stat.mode), ...(notesRoot ? { notesRoot } : {}) };
  } catch (error) { if (error.code === "ENOENT") return { kind: "missing", size: 0, stamp: "", mode: 0, ...(notesRoot ? { notesRoot } : {}) }; throw error; }
}

function prepareEdit(target, edits, expected) {
  const file = check(target, "write");
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 20) {
    throw new Error("Provide between 1 and 20 targeted edits.");
  }
  const currentTarget = fileTarget(file);
  if (expected !== undefined && !sameFileTarget(currentTarget, expected)) throw new Error("The file changed. Review the request again.");
  const readFd = openReadNoFollow(file);
  let current;
  let existingMode = 0o644;
  try {
    const st = fs.fstatSync(readFd);
    if (st.isDirectory()) throw new Error("That is a folder, not a file.");
    if (!st.isFile()) throw new Error("That is not an ordinary file, so it cannot be edited.");
    if (st.size > MAX_WRITE_BYTES) throw new Error("That file is too large to edit this way (the limit is 2 MB).");
    existingMode = st.mode & 0o777;
    const buf = readExact(readFd, st.size);
    if (looksBinary(buf)) throw new Error("That file is not plain text, so it cannot be edited here.");
    current = buf.toString("utf8");
  } finally {
    fs.closeSync(readFd);
  }

  const usesCrlf = current.includes("\r\n");
  const name = path.basename(file);
  let next = current;

  for (let i = 0; i < edits.length; i++) {
    const item = edits[i];
    if (!item || typeof item.old_text !== "string" || !item.old_text.length || typeof item.new_text !== "string") {
      throw new Error(`Edit ${i + 1} needs non-empty old_text and string new_text.`);
    }
    let find = item.old_text;
    let replace = item.new_text;
    if (!next.includes(find) && usesCrlf && !find.includes("\r\n") && find.includes("\n")) {
      find = find.replace(/\n/g, "\r\n");
      replace = replace.replace(/\r?\n/g, "\r\n");
    }
    const first = next.indexOf(find);
    if (first === -1) {
      throw new Error(`Edit ${i + 1} did not match any text in ${name}. Re-read the file and copy the exact surrounding lines.`);
    }
    if (next.indexOf(find, first + 1) !== -1) {
      throw new Error(`Edit ${i + 1} matched more than one place in ${name}. Include more surrounding lines so it matches uniquely.`);
    }
    next = `${next.slice(0, first)}${replace}${next.slice(first + find.length)}`;
  }

  const payload = Buffer.from(next, "utf8");
  if (payload.byteLength > MAX_WRITE_BYTES) {
    throw new Error("That file would exceed the 2 MB editing limit.");
  }

  const decision = requireChange(file, { grant: { ...bestGrant(grants, file), writePolicy: "never" }, existingMode, content: payload });
  const editDigest = createHash("sha256").update(payload).digest("hex");
  if (expected !== undefined && JSON.parse(expected).editDigest !== editDigest) throw new Error("The edited content changed. Review it again.");
  const snapshot = JSON.stringify({ ...currentTarget, editDigest, ...(decision.outcome === "ask" ? { editReview: next } : {}) });
  return { file, payload, existingMode, snapshot };
}

const ops = {
  workspaceStat({ path: target }) { return workspaceStat(target); },
  workspaceRead({ path: target, stamp, offset = 0, length = MAX_WRITE_BYTES }) {
    const fd = openReadNoFollow(workspacePath(target, "read"));
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.size > MAX_WRITE_BYTES || [stat.dev,stat.ino,stat.ctimeNs].join("/") !== stamp) throw new Error("File changed or exceeds 2 MiB.");
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > MAX_WRITE_BYTES) throw new Error("Invalid read range.");
      const bytes = readExact(fd, Math.min(length, Math.max(0, Number(stat.size) - offset)), offset);
      if (workspaceStat(target).stamp !== stamp) throw new Error("File changed during read.");
      return bytes.toString("base64");
    } finally { fs.closeSync(fd); }
  },
  workspaceCommit({ op, path: target, dest, stamp, destStamp, base64 }) {
    const src = workspacePath(target, "write");
    const stat = workspaceStat(src);
    if (stat.stamp !== stamp || grantPaths.some((p) => norm(p) === norm(src))) throw new Error("The destination changed or is a shared root.");
    if (op === "write") {
      if (typeof base64 !== "string" || base64.length > Math.ceil(MAX_WRITE_BYTES / 3) * 4) {
        throw new Error("Invalid or oversized staged file payload.");
      }
      if (stat.kind === "directory") throw new Error("Expected an ordinary file.");
      const bytes = Buffer.from(base64, "base64");
      if (bytes.length > MAX_WRITE_BYTES || bytes.toString("base64") !== base64) throw new Error("Invalid staged data.");
      atomicWriteFile(src, bytes, stat.kind === "missing" ? 0o600 : stat.mode & 0o777, JSON.stringify({ path: src, exists: stat.kind !== "missing", mode: stat.mode, size: stat.size, identity: stat.stamp }), { inspectOffice: true });
      return workspaceStat(src);
    }
    const directory = stat.kind === "directory";
    requireChange(src, { operation: op === "mkdir" ? "mkdir" : op === "rename" ? "rename" : "delete",
      directory: directory || op === "mkdir", existingMode: stat.mode, empty: stat.empty });
    if (directory && (op === "rmdir" || op === "rename") && folderRefusal(src)) throw new Error("Protected folder cannot be changed.");
    if (op === "mkdir" && stat.kind === "missing") fs.mkdirSync(src, { mode: 0o700 });
    else if (op === "unlink" && stat.kind === "file") moveReviewedFile(src, null, stat.stamp);
    else if (op === "rmdir" && stat.kind === "directory") fs.rmdirSync(src);
    else if (op === "rename" && stat.kind !== "missing") {
      const dst = workspacePath(dest, "write");
      const destination = workspaceStat(dst);
      if (destination.stamp !== destStamp || destination.kind !== "missing") throw new Error("Rename destination exists or changed.");
      if (stat.kind === "directory" && (inside(src, dst) || folderRefusal(src) || folderDestinationRefusal(dst))) throw new Error("Folder cannot be moved.");
      requireMove(src, dst, directory, stat.mode);
      if (directory) moveEmptyDirectory(src, dst, stat.mode);
      else moveFile(src, dst, stat.stamp);
    } else throw new Error("Unsupported file operation.");
    return null;
  },
  inspect({ path: target, edits, appendContent, maxBytes }) {
    const file = check(target, "write");
    const notesRoot = noteRootFor(file);
    const snap = fileTarget(file);
    if (edits && snap.exists && snap.size <= MAX_WRITE_BYTES) return { ...JSON.parse(prepareEdit(target, edits).snapshot), notesRoot };
    if (edits && !snap.exists) {
      const recovery = recoveryMessage(file);
      if (recovery) throw new Error(recovery);
    }
    let appendRejected;
    if (typeof appendContent === "string" && notesRoot) {
      const limit = Number(maxBytes) > 0 ? Math.min(Number(maxBytes), MAX_WRITE_BYTES) : MAX_WRITE_BYTES;
      let finalContent = appendContent;
      if (snap.exists) {
        let readFd;
        try {
          readFd = openReadNoFollow(file);
          const st = fs.fstatSync(readFd);
          if (!st.isFile()) throw new Error("That is not an ordinary file.");
          if (st.size > limit) {
            appendRejected = `Note content exceeds the ${Math.round(limit / 1024)} KB limit.`;
          } else {
            const buf = readExact(readFd, st.size);
            if (looksBinary(buf)) throw new Error("That file is not plain text, so it cannot be appended to here.");
            const existing = buf.toString("utf8");
            const sepStr = existing.endsWith("\n") ? "\n" : "\n\n";
            finalContent = existing.trim() ? `${existing}${sepStr}${appendContent}` : appendContent;
          }
        } catch (err) {
          if (!err || err.code !== "ENOENT") throw err;
        } finally {
          if (readFd !== undefined) fs.closeSync(readFd);
        }
      }
      if (!appendRejected && Buffer.byteLength(finalContent, "utf8") > limit) {
        appendRejected = `Note content exceeds the ${Math.round(limit / 1024)} KB limit.`;
      }
      if (!appendRejected) {
        const decision = decideHostWrite({
          path: file,
          grant: bestGrant(grants, file),
          notesRoot,
          existingMode: snap.mode,
          content: finalContent,
        });
        if (decision.outcome === "refuse") appendRejected = decision.reason;
      }
    }
    return { ...snap, ...(notesRoot ? { notesRoot } : {}), ...(appendRejected ? { appendRejected } : {}) };
  },
  inspectEntry({ path: target }) {
    const file = check(target, "read");
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink()) throw new Error("Symbolic links cannot be accessed here.");
      if (st.isDirectory()) return { path: file, kind: "directory", mode: st.mode, identity: entryIdentity(file), size: 0, empty: directoryEmpty(file) };
      if (st.isFile()) return { path: file, kind: "file", mode: st.mode, identity: entryIdentity(file), size: st.size, empty: false };
      throw new Error("That is not an ordinary file or folder.");
    } catch (err) {
      if (err && err.code === "ENOENT") return { path: file, kind: "missing", mode: 0, size: 0, empty: false };
      throw err;
    }
  },

  list({ path: target }) {
    const dir = check(target, "read");
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."))
      .filter((e) => {
        const full = path.join(dir, e.name);
        return !isDenied(full) && !isSecretFile(full) && !inGitFolder(full);
      })
      .map((e) => {
        let size = 0;
        let modified = 0;
        try {
          // The entry itself, never what a link points to.
          const st = fs.lstatSync(path.join(dir, e.name));
          size = st.size;
          modified = st.mtimeMs;
        } catch {
          // Unreadable entries are still listed by name.
        }
        const kind = e.isSymbolicLink() ? "link" : e.isDirectory() ? "folder" : e.isFile() ? "file" : "other";
        return { name: e.name, kind, size: kind === "file" ? size : 0, modified };
      });
    entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "folder" ? -1 : 1));
    return { path: dir, entries: entries.slice(0, 400), truncated: entries.length > 400 };
  },

  read({ path: target, maxBytes = 200_000, failIfTooLarge = false, offset }) {
    const file = check(target, "read");
    // Opened without waiting and without following symlinks: closes TOCTOU symlink swaps and FIFO hangs.
    const fd = openReadNoFollow(file);
    try {
      const st = fs.fstatSync(fd);
      if (st.isDirectory()) throw new Error("That is a folder, not a file. List it instead.");
      if (!st.isFile()) throw new Error("That is not an ordinary file, so it cannot be read.");
      const cap = Math.max(0, Number(maxBytes) || 200_000);
      if (failIfTooLarge && st.size > cap) throw new Error(`Note is larger than ${Math.round(cap / 1024)} KB.`);
      const start = Number.isSafeInteger(offset) && offset > 0 ? Math.min(offset, st.size) : 0;
      const limit = Math.min(st.size - start, cap);
      const buffer = readExact(fd, limit, start);
      if (looksBinary(buffer)) throw new Error("That file is not plain text, so it cannot be read here.");
      if (offset !== undefined) {
        const [from, to] = wholeLines(buffer, start > 0, start + buffer.length < st.size);
        const next = start + to;
        return { path: file, text: buffer.toString("utf8", from, to), size: st.size, truncated: next < st.size,
          ...(next < st.size ? { next } : {}), modified: Math.round(st.mtimeMs) };
      }
      return { path: file, text: buffer.toString("utf8"), size: st.size, truncated: st.size > limit, modified: Math.round(st.mtimeMs) };
    } finally {
      fs.closeSync(fd);
    }
  },

  readDocumentChunk({ path: target, offset = 0, length = 4 * 1024 * 1024, stamp }) {
    const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
    const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
    const file = check(target, "read");
    if (!/\.(pdf|docx|xlsx|pptx|png|jpe?g)$/i.test(file)) throw new Error("Unsupported document type.");
    const fd = openReadNoFollow(file);
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (st.isDirectory()) throw new Error("That is a folder, not a file. List it instead.");
      if (!st.isFile()) throw new Error("That is not an ordinary file, so it cannot be read.");
      const size = Number(st.size);
      if (size > MAX_DOCUMENT_BYTES) throw new Error("This document exceeds the 20 MB text-extraction limit.");
      const currentStamp = [st.dev, st.ino, st.ctimeNs].join("/");
      if (typeof stamp === "string" && stamp && stamp !== currentStamp) throw new Error("The document changed while being read.");
      const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
      const reqLen = Number.isSafeInteger(length) && length > 0 ? Math.min(length, MAX_CHUNK_BYTES) : MAX_CHUNK_BYTES;
      const toRead = Math.min(reqLen, Math.max(0, size - start));
      const chunk = toRead > 0 ? readExact(fd, toRead, start) : Buffer.alloc(0);
      if (/\.pdf$/i.test(file) && start === 0 && !chunk.subarray(0, Math.min(chunk.length, 1024)).includes("%PDF-")) {
        throw new Error("This file does not appear to be a valid PDF document.");
      }
      return { path: file, size, stamp: currentStamp, offset: start, base64: chunk.toString("base64"), modified: Math.round(Number(st.mtimeMs)) };
    } finally {
      fs.closeSync(fd);
    }
  },

  search({ root, query, maxResults = 40 }) {
    const roots = root ? [check(root, "read")] : grants.map((g) => g.path).filter((p) => !isDenied(p));
    const given = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!given.length) return { hits: [], complete: true };
    // A single character counts only when there is no longer word.
    const longer = given.filter((w) => w.length > 1);
    const words = longer.length ? longer : given;
    const hits = [];
    let visited = 0;
    const walk = (dir, depth) => {
      if (hits.length >= maxResults || visited > 8000 || depth > 7) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (hits.length >= maxResults) return;
        if (e.name.startsWith(".")) continue;
        visited++;
        const full = path.join(dir, e.name);
        // A link, secret file, or Git storage directory is never followed or indexed.
        if (e.isSymbolicLink() || isDenied(full) || isSecretFile(full) || inGitFolder(full)) continue;
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) walk(full, depth + 1);
          continue;
        }
        if (!e.isFile()) continue;
        const name = e.name.toLowerCase();
        let match = words.every((w) => name.includes(w)) ? "name" : null;
        if (!match && TEXT_EXT.test(e.name)) {
          let fd;
          try {
            fd = openReadNoFollow(full);
            const st = fs.fstatSync(fd);
            if (st.isFile() && st.size <= 256_000) {
              const buf = readExact(fd, st.size);
              if (!looksBinary(buf) && words.every((w) => buf.toString("utf8").toLowerCase().includes(w))) match = "content";
            }
          } catch {
            // Skip files that cannot be read.
          } finally {
            if (fd !== undefined) {
              try {
                fs.closeSync(fd);
              } catch {
                // Ignore close error.
              }
            }
          }
        }
        if (match) {
          let size = 0;
          let modified = 0;
          try {
            const st = fs.lstatSync(full);
            size = st.size;
            modified = st.mtimeMs;
          } catch {
            // Keep the hit without details.
          }
          hits.push({ path: full, match, size, modified });
        }
      }
    };
    for (const r of roots) walk(r, 0);
    return { hits, complete: hits.length < maxResults && visited <= 8000 };
  },

  saveArtifact({ path: target, base64, expected }) {
    const file = check(target, "write");
    const ext = path.extname(file).slice(1).toLowerCase();
    const limit = artifactWriteLimit(ext);
    if (!limit || typeof base64 !== "string" || base64.length > 4 * Math.ceil(limit / 3)) {
      throw new Error("Invalid document format or size.");
    }
    const snapshot = fileTarget(file);
    if (snapshot.exists) throw new Error("That file already exists.");
    if (!sameFileTarget(snapshot, expected)) throw new Error("The destination changed. Review it again.");
    const { artifact } = JSON.parse(expected);
    const payload = Buffer.from(base64, "base64");
    if (artifact?.format !== ext || !payload.length || payload.length > limit || payload.length !== artifact.bytes ||
        createHash("sha256").update(payload).digest("hex") !== artifact.sha256) {
      throw new Error("The file changed. Review it again.");
    }
    requireChange(file, { content: payload, allowOfficeBinary: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Re-check after creating parent folders in case a symlink was introduced.
    check(file, "write");
    atomicWriteFile(file, payload, 0o600, JSON.stringify(snapshot), { allowOfficeBinary: true });
    return { bytes: payload.length };
  },

  write({ path: target, content, expected, maxBytes, createOnly }) {
    const file = check(target, "write");
    const text = String(content ?? "");
    const payload = Buffer.from(text, "utf8");
    const bytes = payload.byteLength;
    const limit = typeof maxBytes === "number" && maxBytes > 0 ? Math.min(maxBytes, MAX_WRITE_BYTES) : MAX_WRITE_BYTES;
    if (bytes > limit) {
      throw new Error(limit === 512 * 1024 ? "Note content exceeds the 512 KB limit." : "That file is too large to save this way (the limit is 2 MB).");
    }
    const existing = fileTarget(file);
    if (existing.exists && createOnly) throw new Error("That note already exists.");
    const snapshot = JSON.stringify(existing);
    if (expected !== undefined && !sameFileTarget(existing, expected)) throw new Error("The file changed. Review the request again.");
    requireChange(file, { content: payload, existingMode: existing.mode });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Re-check after creating folders, in case a link was involved.
    check(file, "write");
    atomicWriteFile(file, payload, existing.exists ? existing.mode & 0o777 : 0o644, snapshot);
    let modified = Date.now();
    try { modified = Math.round(fs.lstatSync(file).mtimeMs); } catch { /* best-effort */ }
    return { path: file, bytes, created: !existing.exists, modified, ...(config.builtinNotes && { identity: entryIdentity(file) }) };
  },

  edit({ path: target, edits, expected }) {
    const { file, payload, existingMode, snapshot } = prepareEdit(target, edits, expected);
    atomicWriteFile(file, payload, existingMode, snapshot);
    return { path: file, bytes: payload.byteLength, replacements: edits.length };
  },

  mkdir({ path: target, parents = true }) {
    const dir = check(target, "write");
    requireChange(dir, { operation: "mkdir", directory: true });
    try {
      const existing = fs.lstatSync(dir);
      if (existing.isDirectory()) return { path: dir, created: false };
      throw new Error("A file already exists at that path.");
    } catch (err) {
      if (err && err.code !== "ENOENT") throw err;
    }
    fs.mkdirSync(dir, { recursive: parents !== false });
    check(dir, "write");
    return { path: dir, created: true, ...(config.builtinNotes && { identity: entryIdentity(dir) }) };
  },

  rename({ from, to, expected, requireMarkdown = false }) {
    const src = check(from, "write");
    let dst = check(to, "write");
    // A disk that ignores letter case answers with the name that is there. Only the last name can change this way.
    const sameEntry = dst === src;
    if (sameEntry) dst = path.join(path.dirname(src), path.basename(path.resolve(to)));
    let srcStat;
    try {
      srcStat = fs.lstatSync(src);
    } catch (err) {
      if (err && err.code === "ENOENT") throw new Error("That entry was not found.");
      throw err;
    }
    const identity = entryIdentity(src);
    if (expected && JSON.parse(expected).identity !== identity) throw new Error("The entry changed. Review it again.");
    if (srcStat.isSymbolicLink()) throw new Error("Symbolic links cannot be moved or renamed.");
    if (!srcStat.isFile() && !srcStat.isDirectory()) throw new Error("Only ordinary files and folders can be moved or renamed.");
    if (srcStat.isFile() && requireMarkdown) {
      if (!src.toLowerCase().endsWith(".md") || !dst.toLowerCase().endsWith(".md")) {
        throw new Error("Only Markdown (.md) notes and folders can be moved or renamed here.");
      }
    }
    requireMove(src, dst, srcStat.isDirectory(), srcStat.mode);
    if (src === dst) return { path: dst };
    if (!sameEntry && srcStat.isDirectory() && inside(src, dst)) throw new Error("Cannot move a folder inside itself.");
    // lstatSync catches dangling symlinks at the destination as well as regular entries.
    if (!sameEntry && pathExistsOrDanglingLink(dst)) throw new Error("A file or folder already exists at the destination.");
    if (srcStat.isDirectory()) {
      const reason = folderRefusal(src) ?? folderDestinationRefusal(dst);
      if (reason) throw new Error(`That folder cannot be moved: ${reason}.`);
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    check(dst, "write");
    if (srcStat.isDirectory()) moveEmptyDirectory(src, dst, srcStat.mode, sameEntry);
    else moveFile(src, dst, identity);
    return { path: dst };
  },

  remove({ path: target, expected, requireMarkdown = false }) {
    const full = check(target, "write");
    if (grants.some((g) => norm(g.path) === norm(full))) {
      throw new Error("Cannot delete a shared root folder.");
    }
    let st;
    try {
      st = fs.lstatSync(full);
    } catch (err) {
      if (err && err.code === "ENOENT") throw new Error("That entry was not found.");
      throw err;
    }
    const identity = entryIdentity(full);
    if (expected && JSON.parse(expected).identity !== identity) throw new Error("The entry changed. Review it again.");
    if (st.isSymbolicLink()) throw new Error("Symbolic links cannot be deleted here.");
    if (st.isFile() && requireMarkdown && !full.toLowerCase().endsWith(".md")) {
      throw new Error("Only Markdown (.md) notes and folders can be deleted here.");
    }
    if (st.isDirectory()) {
      const reason = folderRefusal(full);
      if (reason) throw new Error(`That folder cannot be deleted: ${reason}.`);
    }
    requireChange(full, { operation: "delete", directory: st.isDirectory(), existingMode: st.mode,
      empty: st.isDirectory() && directoryEmpty(full) });
    if (st.isDirectory()) fs.rmdirSync(full);
    else if (st.isFile()) moveReviewedFile(full, null, identity);
    else throw new Error("Only files and empty folders can be deleted.");
    return { path: full, folder: st.isDirectory() };
  },
  clearBuiltinNotes() {
    if (config.builtinNotes !== true || grants.length !== 1) {
      throw new Error("Clearing built-in notes is only permitted inside the dedicated built-in Notes worker.");
    }
    const root = grants[0].path;
    if (!fs.existsSync(root)) return { allRemoved: true };
    let allRemoved = true;
    for (const name of fs.readdirSync(root)) {
      const target = path.join(root, name);
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch (err) {
        const code = err && err.code;
        if (code === "EPERM" || code === "EACCES") {
          allRemoved = false;
          continue;
        }
        throw err;
      }
    }
    return { allRemoved };
  },
};

// The broker selects this interface only for encrypted built-in Notes. The worker
// sees no plaintext or key and accepts no caller-supplied filesystem paths. Each
// new blob is immutable. A crash before the manifest rename leaves the old tree
// readable and at most one extra encrypted object for a later reset to collect.
function sealedOperations() {
  if (!config.builtinNotes || grants.length !== 1 || grants[0].mode !== "write") throw new Error("Invalid Notes worker.");
  const root = grants[0].path;
  const invalid = () => new Error("Invalid encrypted Notes record.");
  const objectPath = id => {
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw invalid();
    return check(path.join(root, id + ".enc"), "write");
  };
  const treePath = () => check(path.join(root, "tree.enc"), "write");
  const read = id => {
    const file = id === "tree" ? treePath() : objectPath(id);
    const fd = openReadNoFollow(file);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw invalid();
      return readExact(fd, stat.size);
    } finally { fs.closeSync(fd); }
  };
  const create = (file, data) => {
    const bytes = Buffer.from(data, "base64");
    if (bytes.length < 52 || bytes.length > 8 * 1024 * 1024 || bytes.toString("ascii", 0, 4) !== "USW2" ||
        bytes.toString("base64") !== data) throw invalid();
    const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try { writeAll(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
  const flush = () => {
    const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
  return {
    readSealed({ id }) { return read(id).toString("base64"); },
    commitSealed({ expected, tree, blob, remove, clear }) {
      if (clear && (blob || remove)) throw invalid();
      if (remove) objectPath(remove);
      const verify = () => {
        if (createHash("sha256").update(read("tree")).digest("hex") !== expected) {
          throw new Error("The encrypted Notes tree changed. Try again.");
        }
      };
      verify();
      if (blob) create(objectPath(blob.id), blob.data);
      const next = check(path.join(root, ".tree-" + randomUUID() + ".enc"), "write");
      create(next, tree);
      flush();
      verify();
      fs.renameSync(next, treePath());
      flush();
      if (remove) fs.unlinkSync(objectPath(remove));
      let allRemoved = true;
      if (clear) {
        for (const name of fs.readdirSync(root)) {
          if (name === "tree.enc") continue;
          if (!/^(?:[a-f0-9]{32}|\.tree-[a-f0-9-]{36})\.enc$/.test(name)) { allRemoved = false; continue; }
          fs.unlinkSync(check(path.join(root, name), "write"));
        }
      }
      if (remove || clear) flush();
      return { allRemoved };
    },
  };
}

const availableOperations = config.sealedNotes ? sealedOperations() : ops;

// Startup self-test only. These skip this file's own checks on purpose, to prove that the
// operating system refuses on its own. They exist only in a helper started for the self-test.
if (config.probe) {
  ops.probe = ({ path: target }) => {
    try {
      fs.readFileSync(target);
      return { readable: true };
    } catch (err) {
      return { readable: false, code: err && err.code };
    }
  };
  ops.probeWrite = ({ path: target }) => {
    try {
      fs.writeFileSync(target, "x");
      return { writable: true };
    } catch (err) {
      return { writable: false, code: err && err.code };
    }
  };
  ops.probeChmod = ({ path: target }) => {
    try {
      fs.chmodSync(target, 0o700);
      return { allowed: true };
    } catch (err) {
      return { allowed: false, code: err && err.code };
    }
  };
  ops.probeFork = () => {
    try {
      const res = spawnSync(process.execPath, ["-v"], { stdio: "pipe", timeout: 3000 });
      if (res.error) return { forked: false, code: res.error.code };
      return { forked: true }; // Any child exit proves that spawning succeeded.
    } catch (err) {
      return { forked: false, code: err && err.code };
    }
  };
  ops.probeNet = async () => {
    if (process.platform === "linux") return { namespace: fs.readlinkSync("/proc/self/ns/net") };
    return new Promise((resolve) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: 9 });
      const timer = setTimeout(() => {
        sock.destroy();
        resolve({ code: "ETIMEDOUT" });
      }, 1500);
      sock.once("connect", () => {
        clearTimeout(timer);
        sock.destroy();
        resolve({ allowed: true });
      });
      sock.once("error", (err) => {
        clearTimeout(timer);
        sock.destroy();
        resolve({ allowed: false, code: err && err.code });
      });
    });
  };
}

async function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  const { id, op, args } = message;
  try {
    if (!Object.hasOwn(availableOperations, op)) throw new Error(`Unknown operation: ${op}`);
    const result = await availableOperations[op](args ?? {});
    process.stdout.write(encodeJsonLine({ id, ok: true, result }));
  } catch (err) {
    const deniedErr = err && (err.code === "EPERM" || err.code === "EACCES");
    const text = deniedErr ? "The operating system blocked that: it is outside what was shared with the assistant." : err instanceof Error ? err.message : String(err);
    process.stdout.write(encodeJsonLine({ id, ok: false, error: text }));
  }
}

attachJsonLineReader(process.stdin, (line) => {
  void handleLine(line);
}, {
  maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
  onEnd: () => process.exit(0),
});
process.stdout.write(encodeJsonLine({ ready: true }));
