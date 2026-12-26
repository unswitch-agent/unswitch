import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  rmdirSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isStateBackup, syncPrivateDirectory, writePrivateChunks } from "./private.ts";

// Directories listed here are app-owned. No configured host path, skill,
// downloaded asset or external Notes provider belongs in this registry.
export const STATE = "state.enc";
export const VAULT = "broker-private/vault.enc";
export const BINDING = "broker-private/storage.binding";
export const LEGACY_FILE_KEY = "broker-private/vault.key";
export const PROFILE = "broker-private/storage-v2";
export const PRIVATE_RECORDS = [
  "broker-private/permissions.json",
  "broker-private/permissions.revoked",
  "broker-private/tailscale-tls.json",
  "broker-private/pending-removals.json",
];
export const BLOB_DIRS = ["chat-files", "audio", "docks"];
// One file for each chat, named by state.enc. Profiles that have them carry this marker, so that an installer
// never puts back a release that would not find the chats.
export const CHATS = "chats";
export const CHATS_FORMAT = "broker-private/storage-v3";
export const DATA_TREES = ["notes", "context-archive", CHATS, ...BLOB_DIRS];
export const ROLLBACK = [".rollback", ".rollback.retired", ""];
export const ACTIVE = [
  "broker-private/child-volumes",
  ...DATA_TREES,
  ...PRIVATE_RECORDS,
  ...[STATE, VAULT].flatMap((file) => ROLLBACK.map((s) => file + s)),
];
export const LEGACY = [
  "state.json",
  LEGACY_FILE_KEY,
  ...DATA_TREES,
  "memory-index",
  ...PRIVATE_RECORDS,
  ...ROLLBACK.map((s) => VAULT + s),
  "device-id",
];
export const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

export function present(file: string) {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function ensureFolder(dir: string) {
  const s = lstatSync(dir);
  if (!s.isDirectory() || (process.getuid && s.uid !== process.getuid())) throw new Error("Unsafe storage directory.");
  return s;
}

export function makeFolder(dir: string) {
  mkdirSync(dir, { mode: 0o700 });
  syncPrivateDirectory(dirname(dir));
  return dir;
}

function openRegular(file: string) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || (process.getuid && s.uid !== process.getuid()))
      throw new Error("Unsafe storage file.");
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}
export function readOwned(file: string) {
  const fd = openRegular(file);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function* chunks(file: string) {
  const fd = openRegular(file);
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      yield buf.subarray(0, n);
    }
  } finally {
    closeSync(fd);
  }
}

export interface Fingerprint {
  hash: string;
  bytes: number;
  identity: string;
}
export type Inventory = Record<string, Fingerprint>;

// Hash full directory trees including empty folders and names. Keep identity
// separately so a retry can distinguish a rename from an unrelated replacement.
export function fingerprint(path: string, device: number, depth = 0): Fingerprint {
  const stat = lstatSync(path);
  const identity = stat.dev + "/" + stat.ino;
  if (stat.dev !== device || depth > 64 || stat.isSymbolicLink())
    throw new Error("Unsafe link or mount in local storage.");
  if (stat.isDirectory()) {
    ensureFolder(path);
    let bytes = 0;
    const hash = createHash("sha256").update("directory");
    for (const name of readdirSync(path).sort()) {
      if (name.toLowerCase() === ".obsidian")
        throw new Error("Obsidian files overlap private storage. No migration attempted.");
      const child = fingerprint(join(path, name), device, depth + 1);
      hash.update(JSON.stringify([name, child.hash]));
      bytes += child.bytes;
    }
    return { hash: hash.digest("hex"), bytes, identity };
  }
  if (!stat.isFile()) throw new Error("Unexpected storage entry.");
  const hash = createHash("sha256");
  for (const data of chunks(path)) hash.update(data);
  return { hash: hash.digest("hex"), bytes: stat.size, identity };
}
export function inventory(root: string, names: string[]): Inventory {
  const device = ensureFolder(root).dev;
  const files: Inventory = {};
  for (const name of names) {
    const file = join(root, name);
    if (present(file)) files[name] = fingerprint(file, device);
  }
  return files;
}
export function matches(path: string, expected: Fingerprint, sameFile = false) {
  const actual = fingerprint(path, lstatSync(dirname(path)).dev);
  if (actual.hash !== expected.hash || (sameFile && actual.identity !== expected.identity)) {
    throw new Error("Local data changed during migration. Both copies have been preserved.");
  }
}
export function rejectVaultOverlap(dir: string) {
  for (let at = dir; at !== dirname(at); at = dirname(at)) {
    if (present(join(at, ".obsidian"))) throw new Error("Unswitch data must be outside Obsidian.");
  }
}

export function legacyNames(dir: string) {
  const backups = readdirSync(dir).filter(isStateBackup);
  const privateCopies = readdirSync(join(dir, "broker-private"))
    .filter((n) =>
      /^(vault\.enc|permissions\.json|permissions\.revoked|pending-removals\.json|tailscale-tls\.json)(\.rollback)?\.tmp-/.test(
        n,
      ),
    )
    .map((n) => "broker-private/" + n);
  return [...new Set([...LEGACY, ...backups, ...privateCopies])].sort();
}
export function copyTree(from: string, to: string) {
  if (lstatSync(from).isDirectory()) {
    makeFolder(to);
    for (const name of readdirSync(from)) copyTree(join(from, name), join(to, name));
    syncPrivateDirectory(to);
  } else writePrivateChunks(to, chunks(from), { exclusive: true });
}
export function move(from: string, to: string) {
  if (present(to)) throw new Error("Storage destination already exists.");
  renameSync(from, to);
  syncPrivateDirectory(dirname(to));
  syncPrivateDirectory(dirname(from));
}
export function retireTree(dir: string) {
  const s = lstatSync(dir);
  if (s.isDirectory()) {
    for (const name of readdirSync(dir)) retireTree(join(dir, name));
    rmdirSync(dir);
  } else if (s.isFile() && s.nlink === 1) unlinkSync(dir);
  else throw new Error("Unsafe file during cleanup.");
}
