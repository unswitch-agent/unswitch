// The first start of a profile, and the record that makes it the active one.
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { encodeTree } from "../notes/sealed.ts";
import { setBrokerRecordKey } from "./broker-records.ts";
import { encryptVault } from "./keyring/index.ts";
import { brokerDirectory, isStateBackup, syncPrivateDirectory, writePrivateExclusive } from "./private.ts";
import {
  DATA_TREES,
  present,
  PRIVATE_RECORDS,
  PROFILE,
  readOwned,
  STATE,
  VAULT,
} from "./profile-files.ts";
import { type ProfileHeader, storageId } from "./profile-keys.ts";
import { verifyProfile } from "./profile-verify.ts";
import { decryptRecord, encryptRecord, seal, setSealingKey, subkey } from "./sealed.ts";

export type Checkpoint = (phase: "header" | "stored" | "active") => void;

/** Releases up to 0.1.3 did not encrypt a profile. 0.1.22 is the last one that converts it. */
export class OlderProfileError extends Error {
  constructor() {
    super("This profile is from Unswitch 0.1.3 or earlier. Open it once with Unswitch 0.1.22, then update again. Nothing was changed.");
  }
}

export function installProfileKeys(root: Buffer | null) {
  setBrokerRecordKey(root && subkey(root, "broker"));
  setSealingKey(root && subkey(root, "application"));
}

const holdsData = (path: string) => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return !!info && (!info.isDirectory() || readdirSync(path).length > 0);
};

/** A new profile only starts in a folder without data. This never changes what it finds. */
export function requireNoData(dir: string) {
  const secret = readdirSync(join(dir, "broker-private"));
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
    secret.some((name) => /^storage-v(?!2$)\d+$/.test(name))
  ) {
    throw new Error("Unrecognized key or encrypted data. Preserve this directory and use recovery.");
  }
  const state = lstatSync(join(dir, "state.json"), { throwIfNoEntry: false });
  if (state?.isDirectory()) throw new Error("Encrypted profile missing. Locate the original directory.");
  const cache = join(dir, "memory-index");
  const cached = present(cache) ? readdirSync(cache) : [];
  if (
    state ||
    readdirSync(dir).some(isStateBackup) ||
    secret.some((name) => /^vault\.(?:key$|enc)/.test(name)) ||
    [...DATA_TREES, ...PRIVATE_RECORDS].some((name) => holdsData(join(dir, name))) ||
    cached.some((name) => /^(?:notes\.db|index\.json)/.test(name))
  ) {
    throw new OlderProfileError();
  }
  // Encrypted caches of a profile that was purged can't be read, and the app makes them again.
  if (cached.some((name) => !/\.enc(?:\.tmp-.*)?$/.test(name)))
    throw new Error("Unexpected files in memory-index. Move them elsewhere first.");
}

const journal = (root: Buffer) => subkey(root, "migration");

/** Up to 0.1.22 this record stayed until the first successful start. It lists the unencrypted originals that are still there. */
export function leftoverConversion(dir: string, root: Buffer) {
  const file = join(dir, PROFILE, "pending");
  if (!present(file)) return null;
  const { sources } = JSON.parse(decryptRecord(journal(root), "journal", "pending", readOwned(file)).toString()) as { sources: object };
  if (Object.keys(sources).length) throw new OlderProfileError();
  return () => {
    unlinkSync(file);
    syncPrivateDirectory(join(dir, PROFILE));
  };
}

/** Each file appears complete or not at all, so an interrupted first start continues with what is missing. */
export function createProfile(dir: string, header: ProfileHeader, root: Buffer, checkpoint?: Checkpoint) {
  const key = subkey(root, "vault");
  const add = (name: string, make: () => string | Uint8Array) => {
    if (!present(join(dir, name))) writePrivateExclusive(join(dir, name), make());
  };
  // A folder with this name makes releases that don't encrypt fail instead of starting an empty profile.
  brokerDirectory(join(dir, "state.json"));
  add(STATE, () => seal("state", "main", Buffer.from(JSON.stringify({ version: 2, users: {} }))));
  add(VAULT, () => encryptVault(JSON.stringify({ credentials: {}, blobs: {} }), key));
  brokerDirectory(join(dir, "notes"));
  add("notes/tree.enc", () => encodeTree([]));
  checkpoint?.("stored");
  verifyProfile(dir, key, true);
  activate(join(dir, PROFILE), header, root);
  checkpoint?.("active");
}

export function activate(meta: string, header: ProfileHeader, root: Buffer) {
  const record = { store: header.store, format: 2, transaction: storageId() };
  writePrivateExclusive(join(meta, "active"), encryptRecord(journal(root), "journal", "active", Buffer.from(JSON.stringify(record))));
}

export function authenticateActive(dir: string, header: ProfileHeader, root: Buffer) {
  const active = JSON.parse(
    decryptRecord(journal(root), "journal", "active", readOwned(join(dir, PROFILE, "active"))).toString(),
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
}
