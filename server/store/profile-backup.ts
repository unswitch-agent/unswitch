// A complete recovery image is a closed set of ciphertext files. Authenticate
// the inventory before accepting any file name. Never restore onto a live store.
import { basename, dirname, join, resolve, sep } from "node:path";
import { readdirSync, realpathSync } from "node:fs";
import { decryptRecord, encryptRecord, subkey } from "./sealed.ts";
import {
  ACTIVE,
  copyTree,
  ensureFolder,
  inventory,
  makeFolder,
  matches,
  present,
  readOwned,
  rejectVaultOverlap,
  type Inventory,
} from "./profile-files.ts";
import { readHeader, openRoot, type ProfileHeader } from "./profile-keys.ts";
import { verifyProfile } from "./profile-verify.ts";
import { syncPrivateDirectory, writePrivateExclusive } from "./private.ts";

function manifest(root: Buffer, store: string, data: Buffer) {
  return encryptRecord(subkey(root, "backup"), "inventory", store, data);
}
function checkContents(dir: string, files: Inventory) {
  ensureFolder(dir);
  ensureFolder(join(dir, "broker-private"));
  for (const name of Object.keys(files)) {
    if (!ACTIVE.includes(name)) throw new Error("Unsupported backup entry.");
    matches(join(dir, name), files[name]!);
  }
  for (const name of readdirSync(dir))
    if (name !== "broker-private" && !Object.hasOwn(files, name)) throw new Error("Unexpected backup contents.");
  for (const name of readdirSync(join(dir, "broker-private"))) {
    if (!Object.hasOwn(files, "broker-private/" + name)) throw new Error("Unexpected private backup contents.");
  }
}

export function writeSnapshot(dir: string, header: ProfileHeader, root: Buffer) {
  const source = join(dir, "data");
  const items = inventory(source, ACTIVE);
  checkContents(source, items);
  verifyProfile(source, subkey(root, "vault"), true);
  writePrivateExclusive(join(dir, "profile.json"), JSON.stringify(header));
  writePrivateExclusive(join(dir, "inventory.enc"), manifest(root, header.store, Buffer.from(JSON.stringify(items))));
  syncPrivateDirectory(dir);
}

export function openSnapshot(dir: string, recovery: Buffer) {
  ensureFolder(dir);
  const header = readHeader(readOwned(join(dir, "profile.json")).toString());
  const root = openRoot(header, "recovery", recovery);
  const raw = decryptRecord(subkey(root, "backup"), "inventory", header.store, readOwned(join(dir, "inventory.enc")));
  const items = JSON.parse(raw.toString()) as Inventory;
  checkContents(join(dir, "data"), items);
  return { root, header, items };
}
export function copySnapshotData(source: string, dest: string, items: Inventory) {
  makeFolder(dest);
  makeFolder(join(dest, "broker-private"));
  for (const [name, info] of Object.entries(items)) {
    if (!ACTIVE.includes(name)) throw new Error("Unexpected backup entry.");
    copyTree(join(source, name), join(dest, name));
    matches(join(dest, name), info);
  }
  syncPrivateDirectory(dest);
}

export function newDestination(source: string, destination: string) {
  const path = join(realpathSync.native(dirname(resolve(destination))), basename(resolve(destination)));
  rejectVaultOverlap(dirname(path));
  if (present(path) || path.startsWith(realpathSync.native(source) + sep))
    throw new Error("Choose a new directory outside the source.");
  return path;
}

export function backupProfile(source: string, destination: string, header: ProfileHeader, recovery: Buffer) {
  destination = newDestination(source, destination);
  const root = openRoot(header, "recovery", recovery);
  const files = inventory(source, ACTIVE);
  verifyProfile(source, subkey(root, "vault"), true);
  makeFolder(destination);
  copySnapshotData(source, join(destination, "data"), files);
  writeSnapshot(destination, header, root);
  const verified = openSnapshot(destination, recovery);
  verifyProfile(join(destination, "data"), subkey(verified.root, "vault"), true);
}
