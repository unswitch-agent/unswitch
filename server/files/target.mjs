import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

/** A snapshot from the filesystem namespace that will actually perform the write. */
export function fileTarget(path) {
  try {
    const stat = fs.lstatSync(path, { bigint: true });
    if (!stat.isFile()) throw new Error("That is not an ordinary file, so it cannot be replaced or edited.");
    return { path, exists: true, mode: Number(stat.mode), size: Number(stat.size),
      identity: [stat.dev, stat.ino, stat.ctimeNs].join("/") };
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return { path, exists: false, mode: 0, size: 0, identity: "" };
  }
}

/** A review binds both files and directories to their inode and metadata generation. */
export function entryIdentity(file) {
  const st = fs.lstatSync(file, { bigint: true });
  return [st.dev, st.ino, st.ctimeNs].join("/");
}

const unsupportedLink = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"]);

export function syncIfSupported(fd) {
  try { fs.fsyncSync(fd); }
  catch (error) {
    if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(error.code) && !(process.platform === "win32" && error.code === "EPERM")) throw error;
  }
}

// On Linux libuv's copyFile applies the source mode with fchmod, which the
// worker must deny. Set non-executable permissions only at exclusive creation.
function copyWithoutChmod(source, destination) {
  const input = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(input, { bigint: true });
    if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid recovery file.");
    const output = fs.openSync(destination, "wx", Number(before.mode) & 0o666);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (let left = Number(before.size); left > 0;) {
        const bytes = fs.readSync(input, buffer, 0, Math.min(left, buffer.length), null);
        if (!bytes) throw new Error("The file changed during the copy.");
        fs.writeFileSync(output, buffer.subarray(0, bytes));
        left -= bytes;
      }
      syncIfSupported(output);
      const after = fs.fstatSync(input, { bigint: true });
      const written = fs.fstatSync(output, { bigint: true });
      const published = fs.lstatSync(destination, { bigint: true });
      if (after.ctimeNs !== before.ctimeNs || written.size !== before.size ||
          published.dev !== written.dev || published.ino !== written.ino) throw new Error("The file changed during the copy.");
    } finally { fs.closeSync(output); }
  } finally { fs.closeSync(input); }
}

/** Both publication paths require a vacant destination. A failed copy leaves its source intact. */
export function publishExclusive(source, destination) {
  try { fs.linkSync(source, destination); }
  catch (error) {
    if (!unsupportedLink.has(error.code)) throw error;
    if (process.platform === "linux") return copyWithoutChmod(source, destination);
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    // The fallback creates a separate inode. Flush its bytes before retiring the original.
    // On Windows FlushFileBuffers requires write access on the handle.
    const openFlags = process.platform === "win32"
      ? fs.constants.O_RDWR
      : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const fd = fs.openSync(destination, openFlags);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error("The destination changed during the copy.");
      syncIfSupported(fd);
    } finally { fs.closeSync(fd); }
  }
}

function recoveryPrefix(source) {
  const key = createHash("sha256").update(path.basename(source).normalize("NFC").toLowerCase()).digest("hex").slice(0, 20);
  return "Unswitch Recovery " + key + "-";
}

/** Report ordinary recovery files by name only. Moving one back is a normal, separately authorized move. */
export function recoveryMessage(source) {
  const parent = path.dirname(source), prefix = recoveryPrefix(source);
  let entries;
  try { entries = fs.readdirSync(parent, { withFileTypes: true }); }
  catch { return; }
  const copies = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix) || entry.name.length !== prefix.length + 6) continue;
    const candidate = path.join(parent, entry.name, path.basename(source));
    try { if (fs.lstatSync(candidate).isFile()) copies.push(candidate); }
    catch { /* An operation may already have finished. */ }
    if (copies.length === 4) break;
  }
  if (copies.length) return "The document is missing. Review these possible recovery files before asking to move one back: " + copies.join(", ");
}

function syncDirectory(dir) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { syncIfSupported(fd); }
  finally { fs.closeSync(fd); }
}

/** Keep the original identifiable even if the worker is killed after taking the reviewed entry. */
export function withReviewedFile(source, expected, publish) {
  const original = fs.lstatSync(source, { bigint: true });
  if (!original.isFile() || (expected && expected !== [original.dev, original.ino, original.ctimeNs].join("/"))) throw new Error("The file changed. Review it again.");
  const parent = path.dirname(source);
  const stage = fs.mkdtempSync(path.join(parent, recoveryPrefix(source)));
  const held = path.join(stage, path.basename(source));
  let restore = false;
  try {
    syncDirectory(parent);
    fs.renameSync(source, held);
    restore = true;
    syncDirectory(stage);
    syncDirectory(parent);
    const fd = fs.openSync(held, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const current = fs.fstatSync(fd, { bigint: true });
      const checkOriginal = stat => {
        if (original.ino !== stat.ino || original.dev !== stat.dev || original.mtimeNs !== stat.mtimeNs || original.mode !== stat.mode || original.size !== stat.size) throw new Error("The file changed. Review it again.");
      };
      checkOriginal(current);
      publish(held, fd, current);
      syncDirectory(parent);
      checkOriginal(fs.fstatSync(fd, { bigint: true }));
      restore = false;
    } finally { fs.closeSync(fd); }
    fs.unlinkSync(held);
  } finally {
    if (restore) {
      try {
        if (!fs.lstatSync(held).isFile()) throw new Error("The recovery entry is not an ordinary file.");
        publishExclusive(held, source);
        syncDirectory(parent);
        fs.unlinkSync(held);
      }
      catch { throw new Error("The original could not be restored at its old name. It is preserved at " + held); }
    }
    fs.rmdirSync(stage);
    syncDirectory(parent);
  }
}

export function moveReviewedFile(source, destination, expected, validateBytes, sameVault = false) {
  withReviewedFile(source, expected, (held, fd, current) => {
    if (destination && validateBytes) {
      if (current.size > 8n * 1024n * 1024n) throw new Error("The file exceeds the Notes size limit.");
      const bytes = Buffer.alloc(Number(current.size));
      for (let offset = 0; offset < bytes.length;) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) throw new Error("The file changed. Review it again.");
        offset += count;
      }
      validateBytes(bytes, Number(current.mode));
      const tmp = fs.mkdtempSync(path.join(path.dirname(destination), ".unswitch-publish-"));
      const copy = path.join(tmp, "validated");
      try {
        // Publish exactly the bytes reviewed, even when another process still holds the original open.
        const mode = sameVault ? Number(current.mode) & 0o644 : 0o644;
        const output = fs.openSync(copy, "wx", mode);
        try {
          fs.writeFileSync(output, bytes);
          if (process.platform !== "win32" && (fs.fstatSync(output).mode & 0o777) !== mode) fs.fchmodSync(output, mode);
        } finally { fs.closeSync(output); }
        publishExclusive(copy, destination);
      } finally {
        fs.rmSync(copy, { force: true });
        fs.rmdirSync(tmp);
      }
    } else if (destination) {
      try { publishExclusive(held, destination); }
      catch (error) {
        if (error.code === "EXDEV") throw new Error("Could not move the file across filesystems.");
        throw error;
      }
    }
    if (destination && path.dirname(source) !== path.dirname(destination)) syncDirectory(path.dirname(destination));
  });
}
