import { join } from "node:path";
import { lstatSync, readdirSync, statfsSync, unlinkSync } from "node:fs";
import { setBrokerRecordKey } from "./broker-records.ts";
import { decryptRecord, encryptRecord, setSealingKey, subkey } from "./sealed.ts";
import { copySnapshotData, openSnapshot, writeSnapshot } from "./profile-backup.ts";
import { convertProfile, effective, preflightLegacy, verifyProfile } from "./profile-copy.ts";
import {
  STATE,
  VAULT,
  LEGACY_FILE_KEY,
  PROFILE,
  inventory,
  legacyNames,
  makeFolder,
  matches,
  move,
  present,
  readOwned,
  retireTree,
  type Inventory,
} from "./profile-files.ts";
import { type ProfileHeader, storageId } from "./profile-keys.ts";
import { syncPrivateDirectory, writePrivateExclusive } from "./private.ts";

export function installProfileKeys(root: Buffer | null) {
  setBrokerRecordKey(root && subkey(root, "broker"));
  setSealingKey(root && subkey(root, "application"));
}

export function inspectLegacy(dir: string, key?: Buffer) {
  if (
    [
      "vault.enc",
      "vault.key",
      "vault.key.dpapi",
      "pending-removals.json",
      STATE,
      STATE + ".rollback",
      STATE + ".rollback.retired",
      "broker-private/child-volumes",
      "broker-private/work.retired",
      "broker-private/signal.retired",
      "broker-private/signal-mount",
      "notes/tree.enc",
    ].some((name) => present(join(dir, name))) ||
    readdirSync(join(dir, "broker-private")).some((n) => /^storage-v(?!2$)\d+$/.test(n))
  ) {
    throw new Error("Unrecognized key or encrypted data. Preserve this directory and use recovery.");
  }
  const sources = inventory(dir, legacyNames(dir));
  if (sources[LEGACY_FILE_KEY] && !effective(dir, VAULT))
    throw new Error("Original vault is missing. Preserve the original key.");
  if (sources["memory-index"]) {
    const cache = join(dir, "memory-index");
    for (const name of readdirSync(cache)) {
      if (!/^(notes\.db(?:-shm|-wal|-journal)?|index\.json)$/.test(name) || !lstatSync(join(cache, name)).isFile()) {
        throw new Error("Unexpected files in memory-index. Keep them separate before migration.");
      }
    }
  }
  if (
    !effective(dir, "state.json") &&
    Object.keys(sources).some(
      (name) =>
        name.startsWith("state.json.") ||
        name.startsWith("chat-files") ||
        name.startsWith("audio") ||
        name === "docks" ||
        name === "context-archive",
    )
  ) {
    throw new Error("The original state file is missing. Restore it before migrating.");
  }
  if (
    (sources["broker-private/pending-removals.json"] || sources["broker-private/permissions.json"]) &&
    !effective(dir, VAULT)
  )
    throw new Error("Missing original vault.");
  // A legacy fallback file is only a reader for the matching authenticated
  // broker vault. It is never used to provision a new device or replace a slot.
  if (sources[LEGACY_FILE_KEY]) {
    const file = join(dir, LEGACY_FILE_KEY);
    const text = readOwned(file).toString().trim();
    if (!/^[a-f0-9]{64}$/i.test(text) || (process.platform !== "win32" && (lstatSync(file).mode & 0o077) !== 0)) {
      throw new Error("Unsafe legacy key file.");
    }
    const original = Buffer.from(text, "hex");
    if (key && !original.equals(key)) throw new Error("Conflicting original vault keys. Preserve both copies.");
    key = original;
  }
  preflightLegacy(dir, key);
  const bytes = Object.values(sources).reduce((n, item) => n + item.bytes, 0);
  const fs = statfsSync(dir);
  if (fs.bavail * fs.bsize < bytes * 3 + 16 * 1024 * 1024)
    throw new Error("Insufficient space for migration and backup. No user data was changed.");
  return { sources, bytes, key };
}

interface Journal {
  transaction: string;
  sources: Inventory;
  target: Inventory;
  metadata: Inventory;
}
export type MigrationPhase = "header" | "staged" | "held" | "published" | "active" | "cleanup";
export type Checkpoint = (phase: MigrationPhase) => void;

function encode(root: Buffer, id: string, value: unknown) {
  return encryptRecord(subkey(root, "migration"), "journal", id, Buffer.from(JSON.stringify(value)));
}
function readJournal(meta: string, root: Buffer) {
  const journal = JSON.parse(
    decryptRecord(subkey(root, "migration"), "journal", "pending", readOwned(join(meta, "pending"))).toString(),
  ) as Journal;
  if (!/^[0-9a-f]{32}$/.test(journal.transaction)) throw new Error("Invalid storage transaction.");
  return journal;
}

export function stageMigration(
  dir: string,
  header: ProfileHeader,
  root: Buffer,
  recovery: Buffer,
  legacyKey: Buffer | undefined,
  sources: Inventory,
) {
  const meta = join(dir, PROFILE);
  const transaction = storageId();
  const work = makeFolder(join(meta, transaction));
  const backup = makeFolder(join(work, "backup"));
  const data = makeFolder(join(backup, "data"));
  const stableArchive = () => inventory(dir, ["context-archive/archive.sqlite", "context-archive/archive.sqlite-wal"]);
  const originalArchive = stableArchive();
  convertProfile(dir, data, legacyKey, subkey(root, "vault"));
  writeSnapshot(backup, header, root);
  const opened = openSnapshot(backup, recovery);
  if (!opened.root.equals(root)) throw new Error("Recovery verification failed.");
  const next = join(work, "next");
  copySnapshotData(data, next, opened.items);
  verifyProfile(next, subkey(opened.root, "vault"), true);
  // Preserve older backup and abandoned state revisions without promoting
  // them or making deleted credentials available to an active owner.
  const extras = makeFolder(join(work, "retained"));
  for (const name of Object.keys(sources)) {
    if (!name.startsWith("state.") && !name.includes(".tmp-") && name !== "device-id" && name !== LEGACY_FILE_KEY)
      continue;
    const bytes = readOwned(join(dir, name));
    const output = join(extras, storageId());
    writePrivateExclusive(output, encode(root, "retained", { name, bytes: bytes.toString("base64") }));
    const saved = JSON.parse(
      decryptRecord(subkey(root, "migration"), "journal", "retained", readOwned(output)).toString(),
    );
    if (saved.name !== name || !Buffer.from(saved.bytes, "base64").equals(bytes))
      throw new Error("Could not retain an old revision.");
  }
  // A read-only SQLite connection may refresh its volatile SHM index.
  if (sources["context-archive"]) {
    const after = inventory(dir, ["context-archive"])["context-archive"]!;
    if (
      sources["context-archive"].identity !== after.identity ||
      JSON.stringify(stableArchive()) !== JSON.stringify(originalArchive)
    )
      throw new Error("Tool archive changed.");
    sources["context-archive"] = after;
  }
  if (JSON.stringify(inventory(dir, legacyNames(dir))) !== JSON.stringify(sources))
    throw new Error("Original storage changed during migration.");
  makeFolder(join(work, "original"));
  const metadata = inventory(backup, ["profile.json", "inventory.enc"]);
  const journal: Journal = { transaction, sources, target: opened.items, metadata };
  writePrivateExclusive(join(meta, "pending"), encode(root, "pending", journal));
}

// Authentication of the staged data alone is insufficient. A missing header or
// inventory would leave the backup unusable on an independent recovery host.
function verifyStagedBackup(meta: string, plan: Journal, root: Buffer) {
  const backup = join(meta, plan.transaction, "backup");
  for (const name of ["profile.json", "inventory.enc"]) matches(join(backup, name), plan.metadata[name]!);
  const data = join(backup, "data");
  for (const [name, item] of Object.entries(plan.target)) matches(join(data, name), item);
  verifyProfile(data, subkey(root, "vault"), true);
}

export function publish(dir: string, header: ProfileHeader, root: Buffer, checkpoint?: Checkpoint) {
  const meta = join(dir, PROFILE);
  const plan = readJournal(meta, root);
  const work = join(meta, plan.transaction);
  verifyStagedBackup(meta, plan, root);
  const next = join(work, "next");
  const original = join(work, "original");
  // A same-filesystem rename is the durable record of each individual step.
  // Never move a name twice. Even a partially installed directory is checked.
  for (const [i, [name, item]] of Object.entries(plan.sources).entries()) {
    const stored = join(original, String(i));
    if (!present(stored)) {
      matches(join(dir, name), item, true);
      move(join(dir, name), stored);
      checkpoint?.("held");
    }
    matches(stored, item, true);
  }
  const guard = join(dir, "state.json");
  if (!present(guard)) makeFolder(guard);
  if (!lstatSync(guard).isDirectory() || readdirSync(guard).length)
    throw new Error("Unexpected legacy writer. Both stores are preserved.");
  for (const [name, item] of Object.entries(plan.target)) {
    const staged = join(next, name);
    if (present(staged)) {
      matches(staged, item);
      move(staged, join(dir, name));
      checkpoint?.("published");
    }
    matches(join(dir, name), item);
  }
  verifyProfile(dir, subkey(root, "vault"), true);
  activate(meta, header, root, plan.transaction);
  checkpoint?.("active");
}

export function activate(meta: string, header: ProfileHeader, root: Buffer, transaction: string) {
  writePrivateExclusive(join(meta, "active"), encode(root, "active", { store: header.store, format: 2, transaction }));
}

export function authenticateActive(dir: string, header: ProfileHeader, root: Buffer) {
  const meta = join(dir, PROFILE);
  const active = JSON.parse(
    decryptRecord(subkey(root, "migration"), "journal", "active", readOwned(join(meta, "active"))).toString(),
  );
  if (active.store !== header.store || active.format !== 2 || !/^[a-f0-9]{32}$/.test(active.transaction))
    throw new Error("Unsupported active profile.");
  const guard = join(dir, "state.json");
  if (
    !lstatSync(guard).isDirectory() ||
    readdirSync(guard).length ||
    readdirSync(dir).some((n) => n.startsWith("state.json."))
  ) {
    throw new Error("A previous version has written new data. Preserve both copies.");
  }
  verifyProfile(dir, subkey(root, "vault"));
  return String(active.transaction);
}

export function cleanupOriginals(dir: string, root: Buffer, id: string, checkpoint?: Checkpoint) {
  const meta = join(dir, PROFILE);
  if (!present(join(meta, "pending"))) return;
  const plan = readJournal(meta, root);
  if (plan.transaction !== id) throw new Error("Conflicting migration.");
  const work = join(meta, id);
  verifyStagedBackup(meta, plan, root);
  for (const [i, item] of Object.values(plan.sources).entries()) {
    const path = join(work, "original", String(i)),
      retired = path + ".retired";
    if (present(path)) {
      matches(path, item, true);
      move(path, retired);
      checkpoint?.("cleanup");
    }
    if (present(retired)) retireTree(retired);
  }
  syncPrivateDirectory(join(work, "original"));
  unlinkSync(join(meta, "pending"));
  syncPrivateDirectory(meta);
}
