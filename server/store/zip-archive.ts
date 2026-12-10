// Zero-dependency hardened PKZIP archive writer and reader backed by Node's built-in `node:zlib`.
// Defends against ZIP-slip path traversal, symlinks/special files, encrypted entries, CRC mismatches,
// lying header sizes, and ZIP decompression bombs via bounded `inflateRawSync({ maxOutputLength })`.

import { deflateRawSync, inflateRawSync } from "node:zlib";

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const ENCRYPTED_FLAG = 0x0001;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export class ZipArchiveError extends Error {
  readonly code: "invalid" | "too-large" | "unsafe-path";
  constructor(message: string, code: "invalid" | "too-large" | "unsafe-path" = "invalid") {
    super(message);
    this.name = "ZipArchiveError";
    this.code = code;
  }
}

export interface ZipWriteEntry {
  /** POSIX relative path inside the archive (trailing `/` marks a directory entry). */
  path: string;
  /** File content; ignored for directory entries. */
  data?: Uint8Array | string;
  /** Optional modification timestamp (ms since epoch). */
  mtimeMs?: number;
  /** Set `false` to skip DEFLATE on already-compressed media. Defaults to `true`. */
  compress?: boolean;
}

export interface ZipReadEntry {
  path: string;
  isDirectory: boolean;
  data: Buffer;
}

export interface ZipReadLimits {
  maxZipBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalUncompressedBytes: number;
  /** Optional per-path uncompressed byte cap (must be `<= maxEntryBytes`). */
  entryByteLimit?: (entryPath: string) => number;
}

const MAX_PATH_LEN = 512;
const UNSAFE_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Validates and canonicalizes a relative POSIX archive entry path (rejects traversal, drive letters, backslashes, controls). */
export function validateZipEntryPath(rawPath: string): { path: string; isDirectory: boolean } {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > MAX_PATH_LEN) {
    throw new ZipArchiveError("Archive contains an empty or overly long file path.", "unsafe-path");
  }
  if (
    UNSAFE_CONTROL_RE.test(rawPath) ||
    rawPath.includes("\\") ||
    rawPath.startsWith("/") ||
    /^[A-Za-z]:/.test(rawPath)
  ) {
    throw new ZipArchiveError(`Archive contains an unsafe path: "${rawPath.slice(0, 80)}".`, "unsafe-path");
  }
  const isDirectory = rawPath.endsWith("/");
  const trimmed = isDirectory ? rawPath.slice(0, -1) : rawPath;
  if (!trimmed || trimmed.endsWith("/") || trimmed.includes("//")) {
    throw new ZipArchiveError(`Archive contains a malformed path: "${rawPath.slice(0, 80)}".`, "unsafe-path");
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new ZipArchiveError(`Archive contains path traversal: "${rawPath.slice(0, 80)}".`, "unsafe-path");
    }
  }
  return { path: isDirectory ? `${trimmed}/` : trimmed, isDirectory };
}

function toDosDateTime(mtimeMs: number): { time: number; date: number } {
  const d = new Date(Number.isFinite(mtimeMs) ? mtimeMs : Date.now());
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  const time = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const date = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { time, date };
}

/** Builds a standards-compliant PKZIP 2.0 archive (UTF-8 filenames, adaptive DEFLATE/STORE, IEEE CRC32). */
export function writeZipArchive(entries: readonly ZipWriteEntry[]): Buffer {
  if (entries.length > 0xffff - 1) {
    throw new ZipArchiveError("Archive has too many entries.", "too-large");
  }
  const seen = new Set<string>();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const { path: cleanPath, isDirectory } = validateZipEntryPath(entry.path);
    if (seen.has(cleanPath)) {
      throw new ZipArchiveError(`Duplicate archive entry: "${cleanPath}".`, "invalid");
    }
    seen.add(cleanPath);

    const nameBuf = Buffer.from(cleanPath, "utf8");
    const rawBuf = isDirectory
      ? Buffer.alloc(0)
      : typeof entry.data === "string"
        ? Buffer.from(entry.data, "utf8")
        : entry.data
          ? Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength)
          : Buffer.alloc(0);

    let method = METHOD_STORE;
    let payload = rawBuf;
    if (!isDirectory && entry.compress !== false && rawBuf.length >= 64) {
      const deflated = deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        method = METHOD_DEFLATE;
        payload = deflated;
      }
    }

    const checksum = crc32(rawBuf);
    const { time, date } = toDosDateTime(entry.mtimeMs ?? Date.now());
    const unixMode = isDirectory ? 0o040755 : 0o100644;
    const externalAttrs = (unixMode << 16) >>> 0;

    if (offset + 30 + nameBuf.length + payload.length > 0xffffffff) {
      throw new ZipArchiveError("Archive exceeds the 4 GiB ZIP format limit.", "too-large");
    }

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local);
    if (payload.length > 0) localParts.push(payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix + PKZIP 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(externalAttrs, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  if (offset + centralSize + 22 > 0xffffffff) {
    throw new ZipArchiveError("Archive exceeds the 4 GiB ZIP format limit.", "too-large");
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function findEocdOffset(bytes: Buffer): number {
  const minOffset = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (bytes.readUInt32LE(i) !== EOCD_SIG) continue;
    const commentLen = bytes.readUInt16LE(i + 20);
    if (i + 22 + commentLen === bytes.length) return i;
  }
  return -1;
}

/**
 * Extracts and validates all entries from a PKZIP archive under strict size, entry-count,
 * path-traversal, file-type, and CRC-32 invariants.
 */
export function readZipArchive(bytes: Buffer, limits: ZipReadLimits): ZipReadEntry[] {
  if (bytes.length > limits.maxZipBytes) {
    throw new ZipArchiveError("Archive exceeds the maximum allowed upload size.", "too-large");
  }
  if (bytes.length < 22) {
    throw new ZipArchiveError("That file is not a valid ZIP archive.", "invalid");
  }

  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) {
    throw new ZipArchiveError("That file is not a valid ZIP archive.", "invalid");
  }

  const diskNumber = bytes.readUInt16LE(eocdOffset + 4);
  const startDisk = bytes.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocdOffset + 8);
  const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
  const cdSize = bytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = bytes.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    startDisk !== 0 ||
    entriesOnDisk !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new ZipArchiveError("Multi-disk or unsupported ZIP64 archives cannot be imported.", "invalid");
  }
  if (totalEntries > limits.maxEntries) {
    throw new ZipArchiveError("Archive contains too many entries.", "too-large");
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ZipArchiveError("Archive directory is corrupted or truncated.", "invalid");
  }

  const seen = new Set<string>();
  const out: ZipReadEntry[] = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ZipArchiveError("Archive directory entry is truncated.", "invalid");
    }
    if (bytes.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new ZipArchiveError("Archive directory signature is invalid.", "invalid");
    }

    const versionMadeBy = bytes.readUInt16LE(cursor + 4);
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const expectedCrc = bytes.readUInt32LE(cursor + 16);
    const compSize = bytes.readUInt32LE(cursor + 20);
    const uncompSize = bytes.readUInt32LE(cursor + 24);
    const nameLen = bytes.readUInt16LE(cursor + 28);
    const extraLen = bytes.readUInt16LE(cursor + 30);
    const commentLen = bytes.readUInt16LE(cursor + 32);
    const externalAttrs = bytes.readUInt32LE(cursor + 38);
    const localOffset = bytes.readUInt32LE(cursor + 42);

    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw new ZipArchiveError("Archive directory entry extends past central directory.", "invalid");
    }

    if ((flags & ENCRYPTED_FLAG) !== 0) {
      throw new ZipArchiveError("Encrypted ZIP archives are not supported.", "invalid");
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new ZipArchiveError("Archive uses an unsupported compression method.", "invalid");
    }

    // Reject symlinks, FIFOs, sockets, and device nodes on Unix-created archives.
    if ((versionMadeBy >> 8) === 3) {
      const fileType = (externalAttrs >>> 16) & 0o170000;
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
        throw new ZipArchiveError("Archive contains a symbolic link or unsupported special file.", "unsafe-path");
      }
    }

    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLen);
    const rawName = nameBytes.toString("utf8");
    const { path: cleanPath, isDirectory } = validateZipEntryPath(rawName);
    if (seen.has(cleanPath)) {
      throw new ZipArchiveError(`Archive contains duplicate entry "${cleanPath}".`, "invalid");
    }
    seen.add(cleanPath);

    // Cross-check the local file header against the central directory header.
    if (localOffset + 30 > cdOffset || bytes.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new ZipArchiveError("Archive local file header is corrupted.", "invalid");
    }
    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localMethod = bytes.readUInt16LE(localOffset + 8);
    const localNameLen = bytes.readUInt16LE(localOffset + 26);
    const localExtraLen = bytes.readUInt16LE(localOffset + 28);
    if (
      (localFlags & ENCRYPTED_FLAG) !== 0 ||
      localMethod !== method ||
      localNameLen !== nameLen ||
      localOffset + 30 + localNameLen + localExtraLen > cdOffset
    ) {
      throw new ZipArchiveError("Archive local header does not match directory.", "invalid");
    }
    const localNameBytes = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLen);
    if (!localNameBytes.equals(nameBytes)) {
      throw new ZipArchiveError("Archive local filename does not match directory.", "invalid");
    }
    if ((localFlags & DATA_DESCRIPTOR_FLAG) === 0) {
      const localCrc = bytes.readUInt32LE(localOffset + 14);
      const localCompSize = bytes.readUInt32LE(localOffset + 18);
      const localUncompSize = bytes.readUInt32LE(localOffset + 22);
      if (localCrc !== expectedCrc || localCompSize !== compSize || localUncompSize !== uncompSize) {
        throw new ZipArchiveError("Archive entry sizes or checksums are inconsistent.", "invalid");
      }
    }

    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new ZipArchiveError("Archive entry payload is truncated.", "invalid");
    }

    if (isDirectory) {
      if (compSize !== 0 || uncompSize !== 0) {
        throw new ZipArchiveError("Archive directory entry contains unexpected payload bytes.", "invalid");
      }
      out.push({ path: cleanPath, isDirectory: true, data: Buffer.alloc(0) });
      cursor = nextCursor;
      continue;
    }

    const customCap = limits.entryByteLimit ? limits.entryByteLimit(cleanPath) : limits.maxEntryBytes;
    const entryCap = Math.min(limits.maxEntryBytes, Math.max(0, customCap));
    if (uncompSize > entryCap) {
      throw new ZipArchiveError(`Archive entry "${cleanPath}" exceeds the allowed size limit.`, "too-large");
    }
    if (totalUncompressed + uncompSize > limits.maxTotalUncompressedBytes) {
      throw new ZipArchiveError("Archive uncompressed contents exceed the allowed size limit.", "too-large");
    }

    const compressed = bytes.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === METHOD_STORE) {
      if (compressed.length !== uncompSize) {
        throw new ZipArchiveError("Stored archive entry size mismatch.", "invalid");
      }
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entryCap) });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_OUT_OF_RANGE") {
          throw new ZipArchiveError(`Archive entry "${cleanPath}" exceeds the allowed size limit.`, "too-large");
        }
        throw new ZipArchiveError(`Archive entry "${cleanPath}" could not be decompressed.`, "invalid");
      }
      if (data.length > entryCap) {
        throw new ZipArchiveError(`Archive entry "${cleanPath}" exceeds the allowed size limit.`, "too-large");
      }
      if (data.length !== uncompSize) {
        throw new ZipArchiveError(`Archive entry "${cleanPath}" size does not match header.`, "invalid");
      }
    }

    if (crc32(data) !== expectedCrc) {
      throw new ZipArchiveError(`Archive entry "${cleanPath}" failed integrity check.`, "invalid");
    }

    totalUncompressed += data.length;
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      throw new ZipArchiveError("Archive uncompressed contents exceed the allowed size limit.", "too-large");
    }

    out.push({ path: cleanPath, isDirectory: false, data });
    cursor = nextCursor;
  }

  return out;
}
