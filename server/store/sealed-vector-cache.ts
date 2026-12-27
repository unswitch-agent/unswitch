// Encrypted derived cache for local semantic embedding vectors and extracted document text.
// Files live strictly inside `<DATA_DIR>/memory-index/` and are never created when `!isSealed()`.
// Never unlink the `memory-index` directory itself: macOS Seatbelt pins it as a stable mount root.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { privateDir, scrubLogMessage, writePrivate } from "./private.ts";
import { isSealed, seal, unseal } from "./sealed.ts";

const VEC_MAGIC = Buffer.from("UVEC");
const VEC_VERSION = 1;
const MAX_DIMS = 8192;
const MAX_VEC_COUNT = 2048;
const MAX_CONFIG_BYTES = 1024;
const HASH_BYTES = 32;

const TEXT_MAGIC = Buffer.from("UTXT");
const TEXT_VERSION = 1;
const MAX_TEXT_ENTRIES = 10_000;
const MAX_TEXT_TOTAL_BYTES = 4 * 1024 * 1024;

const CACHE_FILE_RE = /^(?:vec|art-text)-[a-f0-9]{64}\.enc(?:\.tmp-.*)?$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export interface ExtractedTextEntry {
  fingerprint: string;
  text: string;
}

const cacheDir = (root: string) => join(root, "memory-index");
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
const vecFileName = (scopeKey: string) => `vec-${sha256Hex(scopeKey)}.enc`;
const textFileName = (userId: string) => `art-text-${sha256Hex(userId)}.enc`;

function readSealedFile(root: string, fileName: string): Buffer | null {
  const file = join(cacheDir(root), fileName);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) {
    rmSync(file, { force: true });
    return null;
  }
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.nlink !== 1) {
      rmSync(file, { force: true });
      return null;
    }
    return unseal("vector-cache", fileName, readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

function removeCacheFile(root: string, fileName: string): void {
  try {
    rmSync(join(cacheDir(root), fileName), { force: true });
  } catch {
    // Best-effort cleanup of derived cache shard.
  }
}

function healAndDrop(root: string, fileName: string, err: unknown): void {
  console.warn("[vector-cache] discarding unreadable cache shard:", scrubLogMessage(err));
  removeCacheFile(root, fileName);
}

/** Loads cached `(sha256Hex -> Float32 vector Buffer)` entries for one scope from its encrypted shard. */
export function loadVectorCache(root: string, scopeKey: string, expectedConfigKey: string): Map<string, Buffer> {
  const empty = new Map<string, Buffer>();
  if (!isSealed() || !scopeKey || !expectedConfigKey) return empty;
  const fileName = vecFileName(scopeKey);
  try {
    const raw = readSealedFile(root, fileName);
    if (!raw) return empty;
    if (raw.length < 16 || !raw.subarray(0, 4).equals(VEC_MAGIC)) {
      removeCacheFile(root, fileName);
      return empty;
    }
    const version = raw.readUInt16BE(4);
    const dims = raw.readUInt16BE(6);
    const configLen = raw.readUInt32BE(8);
    if (version !== VEC_VERSION || dims < 1 || dims > MAX_DIMS || configLen > MAX_CONFIG_BYTES) {
      removeCacheFile(root, fileName);
      return empty;
    }
    const headerEnd = 12 + configLen + 4;
    if (raw.length < headerEnd) {
      removeCacheFile(root, fileName);
      return empty;
    }
    const configKey = raw.subarray(12, 12 + configLen).toString("utf8");
    if (configKey !== expectedConfigKey) {
      removeCacheFile(root, fileName);
      return empty;
    }
    const count = raw.readUInt32BE(12 + configLen);
    if (count > MAX_VEC_COUNT) {
      removeCacheFile(root, fileName);
      return empty;
    }
    const vecBytes = dims * 4;
    const recordBytes = HASH_BYTES + vecBytes;
    if (headerEnd + count * recordBytes !== raw.length) {
      removeCacheFile(root, fileName);
      return empty;
    }
    const result = new Map<string, Buffer>();
    let offset = headerEnd;
    for (let i = 0; i < count; i++) {
      const hashHex = raw.subarray(offset, offset + HASH_BYTES).toString("hex");
      const vec = Buffer.from(raw.subarray(offset + HASH_BYTES, offset + recordBytes));
      result.set(hashHex, vec);
      offset += recordBytes;
    }
    return result;
  } catch (err) {
    healAndDrop(root, fileName, err);
    return empty;
  }
}

/** Saves `(sha256Hex -> Float32 vector Buffer)` entries encrypted to disk; deletes the shard when empty. */
export function saveVectorCache(
  root: string,
  scopeKey: string,
  configKey: string,
  dims: number,
  entries: ReadonlyMap<string, Buffer>,
): void {
  if (!isSealed() || !scopeKey || !configKey) return;
  const fileName = vecFileName(scopeKey);
  if (entries.size === 0) {
    removeCacheFile(root, fileName);
    return;
  }
  if (!Number.isInteger(dims) || dims < 1 || dims > MAX_DIMS) return;
  const configBuf = Buffer.from(configKey, "utf8");
  if (configBuf.length > MAX_CONFIG_BYTES) return;
  const vecBytes = dims * 4;
  const valid: Array<[Buffer, Buffer]> = [];
  for (const [hashHex, vec] of entries) {
    if (!SHA256_HEX_RE.test(hashHex) || vec.byteLength !== vecBytes) continue;
    valid.push([Buffer.from(hashHex, "hex"), vec]);
  }
  // The newest entries come last.
  if (valid.length > MAX_VEC_COUNT) valid.splice(0, valid.length - MAX_VEC_COUNT);
  if (valid.length === 0) {
    removeCacheFile(root, fileName);
    return;
  }
  const headerLen = 12 + configBuf.length + 4;
  const recordBytes = HASH_BYTES + vecBytes;
  const payload = Buffer.allocUnsafe(headerLen + valid.length * recordBytes);
  VEC_MAGIC.copy(payload, 0);
  payload.writeUInt16BE(VEC_VERSION, 4);
  payload.writeUInt16BE(dims, 6);
  payload.writeUInt32BE(configBuf.length, 8);
  configBuf.copy(payload, 12);
  payload.writeUInt32BE(valid.length, 12 + configBuf.length);
  let offset = headerLen;
  for (const [hashBuf, vec] of valid) {
    hashBuf.copy(payload, offset);
    vec.copy(payload, offset + HASH_BYTES);
    offset += recordBytes;
  }
  try {
    const dir = privateDir(cacheDir(root));
    writePrivate(join(dir, fileName), seal("vector-cache", fileName, payload));
  } catch (err) {
    console.warn("[vector-cache] could not persist cache shard:", scrubLogMessage(err));
  }
}

/** Deletes a single scope's encrypted vector shard (if present). */
export function deleteVectorCacheScope(root: string, scopeKey: string): void {
  if (!scopeKey) return;
  removeCacheFile(root, vecFileName(scopeKey));
}

/** Loads cached extracted document text for saved artifacts from its encrypted shard. */
export function loadExtractedTextCache(root: string, userId: string): Map<string, ExtractedTextEntry> {
  const empty = new Map<string, ExtractedTextEntry>();
  if (!isSealed() || !userId) return empty;
  const fileName = textFileName(userId);
  try {
    const raw = readSealedFile(root, fileName);
    if (!raw) return empty;
    if (raw.length < 6 || !raw.subarray(0, 4).equals(TEXT_MAGIC) || raw.readUInt16BE(4) !== TEXT_VERSION) {
      removeCacheFile(root, fileName);
      return empty;
    }
    const parsed: unknown = JSON.parse(raw.subarray(6).toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length > MAX_TEXT_ENTRIES) {
      removeCacheFile(root, fileName);
      return empty;
    }
    const result = new Map<string, ExtractedTextEntry>();
    let totalBytes = 0;
    for (const item of parsed) {
      if (!Array.isArray(item) || item.length !== 3) continue;
      const [id, fingerprint, text] = item;
      if (typeof id !== "string" || !id || typeof fingerprint !== "string" || typeof text !== "string") continue;
      const entryBytes = Buffer.byteLength(id, "utf8") + Buffer.byteLength(fingerprint, "utf8") + Buffer.byteLength(text, "utf8");
      if (totalBytes + entryBytes > MAX_TEXT_TOTAL_BYTES) break;
      result.set(id, { fingerprint, text });
      totalBytes += entryBytes;
    }
    return result;
  } catch (err) {
    healAndDrop(root, fileName, err);
    return empty;
  }
}

/** Persists bounded extracted document text for saved artifacts encrypted to disk; deletes shard when empty. */
export function saveExtractedTextCache(
  root: string,
  userId: string,
  entries: ReadonlyMap<string, ExtractedTextEntry>,
): void {
  if (!isSealed() || !userId) return;
  const fileName = textFileName(userId);
  if (entries.size === 0) {
    removeCacheFile(root, fileName);
    return;
  }
  // Keep the most recently inserted entries (Map preserves insertion order) within count & byte caps.
  const all = [...entries.entries()];
  const kept: Array<[string, string, string]> = [];
  let totalBytes = 0;
  for (let i = all.length - 1; i >= 0 && kept.length < MAX_TEXT_ENTRIES; i--) {
    const pair = all[i];
    if (!pair) continue;
    const [id, entry] = pair;
    const entryBytes =
      Buffer.byteLength(id, "utf8") +
      Buffer.byteLength(entry.fingerprint, "utf8") +
      Buffer.byteLength(entry.text, "utf8");
    if (totalBytes + entryBytes > MAX_TEXT_TOTAL_BYTES) continue;
    kept.push([id, entry.fingerprint, entry.text]);
    totalBytes += entryBytes;
  }
  if (kept.length === 0) {
    removeCacheFile(root, fileName);
    return;
  }
  kept.reverse();
  const body = Buffer.from(JSON.stringify(kept), "utf8");
  const payload = Buffer.allocUnsafe(6 + body.length);
  TEXT_MAGIC.copy(payload, 0);
  payload.writeUInt16BE(TEXT_VERSION, 4);
  body.copy(payload, 6);
  try {
    const dir = privateDir(cacheDir(root));
    writePrivate(join(dir, fileName), seal("vector-cache", fileName, payload));
  } catch (err) {
    console.warn("[vector-cache] could not persist extracted text cache:", scrubLogMessage(err));
  }
}

/** Deletes a user's encrypted extracted-text cache shard (if present). */
export function deleteExtractedTextCache(root: string, userId: string): void {
  if (!userId) return;
  removeCacheFile(root, textFileName(userId));
}

/** Removes all encrypted vector & extracted-text cache files inside `memory-index/` without removing the folder. */
export function clearAllVectorCaches(root: string): void {
  const dir = cacheDir(root);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info || !info.isDirectory()) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!CACHE_FILE_RE.test(name)) continue;
    removeCacheFile(root, name);
  }
}
