import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const HEADER_SIZE = 512;
const ALLOWED_ENTRY_TYPES = new Set(["0", "\0", "2", "5"]);
const META_ENTRY_TYPES = new Set(["L", "K", "x", "g"]);
export const DEFAULT_MAX_TAR_BYTES = 1024 * 1024 * 1024; // 1 GiB uncompressed safety ceiling against gzip bombs
const MAX_TAR_ENTRIES = 100_000;

/** Case- and Unicode-normalization-folded lookup key so macOS APFS / Windows NTFS collisions are caught. */
function foldArchiveKey(normPath) {
  return String(normPath ?? "").normalize("NFC").toLowerCase();
}

function readCString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop += 1;
  return buf.subarray(start, stop).toString("utf8");
}

function parseOctal(buf, start, end) {
  const raw = readCString(buf, start, end).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal field: ${raw}`);
  }
  return Number.parseInt(raw, 8);
}

function isZeroBlock(buf, offset) {
  for (let i = 0; i < HEADER_SIZE; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function verifyHeaderChecksum(buf, offset) {
  const expected = parseOctal(buf, offset + 148, offset + 156);
  let sum = 0;
  for (let i = 0; i < HEADER_SIZE; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : buf[offset + i];
  }
  if (sum !== expected) {
    throw new Error("Invalid tar header checksum.");
  }
}

function parsePaxRecords(payload) {
  const out = {};
  let pos = 0;
  while (pos < payload.length) {
    const sp = payload.indexOf(0x20, pos);
    if (sp <= pos) break;
    const len = Number.parseInt(payload.subarray(pos, sp).toString("ascii"), 10);
    if (!Number.isInteger(len) || len <= 0 || pos + len > payload.length) {
      throw new Error("Malformed PAX extended tar header.");
    }
    const line = payload.subarray(sp + 1, pos + len);
    const trimmed = line.length > 0 && line[line.length - 1] === 0x0a ? line.subarray(0, line.length - 1) : line;
    const eq = trimmed.indexOf(0x3d);
    if (eq > 0) {
      const key = trimmed.subarray(0, eq).toString("utf8");
      const value = trimmed.subarray(eq + 1).toString("utf8");
      out[key] = value;
    }
    pos += len;
  }
  return out;
}

function normalizeArchivePath(raw, label = "path") {
  const value = String(raw ?? "");
  if (
    !value ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value)
  ) {
    throw new Error(`Unsafe tar archive ${label}: ${value}`);
  }
  const clean = value.replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (clean && clean !== ".") {
    const parts = clean.split("/");
    if (parts.some((p) => p === "..")) {
      throw new Error(`Tar archive ${label} traversal rejected: ${value}`);
    }
  }
  return clean === "." ? "" : clean;
}

function ancestorPrefixes(normPath) {
  if (!normPath) return [];
  const parts = normPath.split("/");
  const prefixes = [];
  for (let i = 1; i < parts.length; i += 1) {
    prefixes.push(parts.slice(0, i).join("/"));
  }
  return prefixes;
}

function assertSafeSymlinkTarget(entryPath, linkTarget, symlinks) {
  const target = String(linkTarget ?? "");
  if (
    !target ||
    target.includes("\0") ||
    target.includes("\\") ||
    target.startsWith("/") ||
    /^[A-Za-z]:/.test(target)
  ) {
    throw new Error(`Unsafe tar symlink target for ${entryPath}: ${target}`);
  }
  const parent = entryPath.includes("/") ? path.posix.dirname(entryPath) : ".";
  const resolved = path.posix.normalize(path.posix.join(parent, target)).replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (resolved === ".." || resolved.startsWith("../") || path.posix.isAbsolute(resolved)) {
    throw new Error(`Tar symlink target escapes archive root: ${entryPath} -> ${target}`);
  }
  if (symlinks.has(foldArchiveKey(resolved)) || ancestorPrefixes(resolved).some((prefix) => symlinks.has(foldArchiveKey(prefix)))) {
    throw new Error(`Chained tar symlink target rejected: ${entryPath} -> ${target}`);
  }
}

/**
 * Validates raw tar or tar.gz buffer headers before extraction: rejects unsafe paths,
 * hardlinks, device nodes/FIFOs, escaping/chained symlinks, case-folded symlink collisions,
 * gzip bombs, and directory writes through symlinks.
 */
export function assertSafeTarBuffer(inputBytes, opts = {}) {
  const maxBytes = Number.isSafeInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_TAR_BYTES;
  const maxEntries = Number.isSafeInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : MAX_TAR_ENTRIES;
  const raw = Buffer.isBuffer(inputBytes) ? inputBytes : Buffer.from(inputBytes);
  if (raw.length > maxBytes) {
    throw new Error(`Tar archive exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  let tarBytes;
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    try {
      tarBytes = gunzipSync(raw, { maxOutputLength: maxBytes });
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE") {
        throw new Error(`Decompressed tar archive exceeds maximum allowed size (${maxBytes} bytes).`);
      }
      throw err;
    }
  } else {
    tarBytes = raw;
  }
  if (tarBytes.length === 0 || tarBytes.length % HEADER_SIZE !== 0) {
    throw new Error("Malformed tar archive size.");
  }

  let offset = 0;
  let entries = 0;
  let globalPax = {};
  let nextPax = null;
  let nextLongName = null;
  let nextLongLink = null;
  const symlinks = new Set();
  const symlinkTargets = [];
  const seenDirs = new Set();
  const seenFiles = new Set();

  while (offset + HEADER_SIZE <= tarBytes.length) {
    if (isZeroBlock(tarBytes, offset)) {
      offset += HEADER_SIZE;
      continue;
    }
    if (++entries > maxEntries) {
      throw new Error(`Tar archive exceeds maximum allowed entry count (${maxEntries}).`);
    }
    verifyHeaderChecksum(tarBytes, offset);

    const nameField = readCString(tarBytes, offset, offset + 100);
    const prefixField = readCString(tarBytes, offset + 345, offset + 500);
    const basePath = prefixField ? `${prefixField}/${nameField}` : nameField;
    const rawTypeByte = tarBytes[offset + 156];
    const typeFlag = rawTypeByte === 0 ? "0" : String.fromCharCode(rawTypeByte);
    const rawLinkName = readCString(tarBytes, offset + 157, offset + 257);

    let size = parseOctal(tarBytes, offset + 124, offset + 136);
    if (!META_ENTRY_TYPES.has(typeFlag)) {
      const paxSize = nextPax?.size ?? globalPax.size;
      if (typeof paxSize === "string" && /^\d+$/.test(paxSize.trim())) {
        size = Number.parseInt(paxSize.trim(), 10);
      }
    }
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error("Invalid tar entry size.");
    }

    const dataStart = offset + HEADER_SIZE;
    const paddedSize = Math.ceil(size / HEADER_SIZE) * HEADER_SIZE;
    if (dataStart + paddedSize > tarBytes.length) {
      throw new Error("Truncated tar archive entry.");
    }
    const payload = tarBytes.subarray(dataStart, dataStart + size);
    offset = dataStart + paddedSize;

    if (typeFlag === "L") {
      nextLongName = payload.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "K") {
      nextLongLink = payload.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    if (typeFlag === "x") {
      nextPax = { ...nextPax, ...parsePaxRecords(payload) };
      continue;
    }
    if (typeFlag === "g") {
      globalPax = { ...globalPax, ...parsePaxRecords(payload) };
      continue;
    }

    const effectiveRawPath = nextPax?.path ?? nextLongName ?? globalPax.path ?? basePath;
    const effectiveRawLink = nextPax?.linkpath ?? nextLongLink ?? globalPax.linkpath ?? rawLinkName;
    nextPax = null;
    nextLongName = null;
    nextLongLink = null;

    if (!ALLOWED_ENTRY_TYPES.has(typeFlag)) {
      throw new Error(`Disallowed tar entry type '${typeFlag}' for ${effectiveRawPath}`);
    }

    const normPath = normalizeArchivePath(effectiveRawPath, "path");
    const foldedPath = foldArchiveKey(normPath);
    const ancestors = ancestorPrefixes(normPath);
    for (const prefix of ancestors) {
      const foldedPrefix = foldArchiveKey(prefix);
      if (symlinks.has(foldedPrefix)) {
        throw new Error(`Tar entry traverses symlinked directory '${prefix}': ${effectiveRawPath}`);
      }
      seenDirs.add(foldedPrefix);
    }

    if (typeFlag === "2") {
      if (!normPath) throw new Error("Refusing symlink at archive root.");
      if (seenDirs.has(foldedPath) || seenFiles.has(foldedPath)) {
        throw new Error(`Tar symlink conflicts with earlier path: ${normPath}`);
      }
      assertSafeSymlinkTarget(normPath, effectiveRawLink, symlinks);
      const parent = normPath.includes("/") ? path.posix.dirname(normPath) : ".";
      const resolvedTarget = path.posix.normalize(path.posix.join(parent, effectiveRawLink)).replace(/^\.\/+/, "").replace(/\/+$/, "");
      symlinks.add(foldedPath);
      symlinkTargets.push([normPath, resolvedTarget]);
    } else if (typeFlag === "5") {
      if (normPath) {
        if (symlinks.has(foldedPath)) {
          throw new Error(`Tar directory conflicts with symlink: ${normPath}`);
        }
        seenDirs.add(foldedPath);
      }
    } else {
      if (!normPath) throw new Error("Refusing unnamed regular file entry in tar archive.");
      if (symlinks.has(foldedPath)) {
        throw new Error(`Tar file overwrites symlink: ${normPath}`);
      }
      seenFiles.add(foldedPath);
    }
  }

  for (const [linkPath, target] of symlinkTargets) {
    if (symlinks.has(foldArchiveKey(target)) || ancestorPrefixes(target).some((prefix) => symlinks.has(foldArchiveKey(prefix)))) {
      throw new Error(`Chained tar symlink target rejected: ${linkPath} -> ${target}`);
    }
  }
}

/** Validates a `.tar`, `.tar.gz`, or `.tgz` file on disk before extraction. */
export function assertSafeTarArchive(archivePath, opts = {}) {
  const maxBytes = Number.isSafeInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_TAR_BYTES;
  const st = fs.statSync(archivePath);
  if (st.size > maxBytes) {
    throw new Error(`Tar archive exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  assertSafeTarBuffer(fs.readFileSync(archivePath), opts);
}
