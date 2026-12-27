// This module runs only in the host broker or the offline maintenance command.
// The writer lock is released by the kernel if the process is killed.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { brokerDirectory, writePrivate, writePrivateExclusive } from "./private.ts";
import {
  BINDING,
  CHATS_FORMAT,
  ensureFolder,
  makeFolder,
  move,
  present,
  PROFILE,
  readOwned,
  rejectVaultOverlap,
} from "./profile-files.ts";
import {
  openRoot,
  readHeader,
  recoverySecret,
  storageId,
  vaultKey,
  wrapRoot,
  type KeySource,
  type ProfileHeader,
  type RecoveryPrompt,
} from "./profile-keys.ts";
import {
  authenticateActive,
  createProfile,
  installProfileKeys,
  leftoverConversion,
  requireNoData,
  type Checkpoint,
} from "./profile-setup.ts";
import { backupProfile } from "./profile-backup.ts";
import { removeOrphanedFiles, removeTemporaryFiles } from "./profile-cleanup.ts";
import { subkey } from "./sealed.ts";

export interface ProfileOptions {
  keys: KeySource;
  prompt: RecoveryPrompt;
  recoveryFile?: Buffer | (() => Buffer);
  action?: "recover" | "renew" | "backup" | "open";
  destination?: string;
  checkpoint?: Checkpoint;
  offerRecovery?: boolean;
}

export function assertDetached(dir: string) {
  const device = ensureFolder(dir).dev;
  for (const name of ["child-work", "broker-private/signal-mount"]) {
    const path = join(dir, name);
    if (present(path) && ensureFolder(path).dev !== device)
      throw new Error("Stop Unswitch and unmount encrypted work volumes first.");
  }
}

export function lockProfile(dir: string) {
  ensureFolder(dir);
  rejectVaultOverlap(dir);
  const privateDir = brokerDirectory(join(dir, "broker-private"));
  const file = join(privateDir, "writer.lock");
  if (present(file)) readOwned(file);
  const sqlite: typeof import("node:sqlite") = createRequire(import.meta.url)("node:sqlite");
  const lock = new sqlite.DatabaseSync(file);
  try {
    lock.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
  } catch {
    lock.close();
    throw new Error("Unswitch storage is in use. Stop the other instance before continuing.");
  }
  return () => lock.close();
}

export async function askRecovery(opts: Pick<ProfileOptions, "recoveryFile" | "prompt">, create: boolean) {
  if (typeof opts.recoveryFile === "function") return opts.recoveryFile();
  if (opts.recoveryFile) return Buffer.from(opts.recoveryFile);
  const offer = create ? randomBytes(32).toString("hex") : null;
  const entered = recoverySecret(await opts.prompt(offer));
  if (offer && entered.toString("hex") !== offer) throw new Error("Recovery code did not match. No new key was saved.");
  return entered;
}

export function loadHeader(meta: string, useSpare = false) {
  const primary = join(meta, "profile.json"),
    copy = join(meta, "profile.copy");
  if (!present(primary) && !present(copy)) throw new Error("Missing encrypted profile header. Recovery required.");
  if (useSpare && present(copy)) {
    try {
      return readHeader(readOwned(primary).toString());
    } catch {
      return readHeader(readOwned(copy).toString());
    }
  }
  return readHeader(readOwned(present(primary) ? primary : copy).toString());
}

// Independent of the application installation and of the key slots.
// Disappearance of the active generation can never look like a fresh profile.
export function checkBinding(dir: string, store: string) {
  const file = join(dir, BINDING);
  if (!present(file)) writePrivateExclusive(file, store);
  if (readOwned(file).toString() !== store) throw new Error("Conflicting store identity. Preserve both profiles.");
}

export function saveHeader(meta: string, h: ProfileHeader, previous?: ProfileHeader) {
  const body = JSON.stringify(h);
  if (previous) {
    // Keep the last working slots until a newly enrolled device can reopen the store.
    writePrivateExclusive(join(meta, "previous-" + storageId()), JSON.stringify(previous));
    writePrivate(join(meta, "profile.json"), body);
    writePrivate(join(meta, "profile.copy"), body);
  } else {
    writePrivateExclusive(join(meta, "profile.json"), body);
    writePrivateExclusive(join(meta, "profile.copy"), body);
  }
  if (JSON.stringify(loadHeader(meta)) !== body) throw new Error("Could not verify storage header.");
}

/** A setup that stopped before its header was saved. No key or data was ever stored under its ID. */
function abandonedSetup(dir: string, pending: string) {
  return !present(join(dir, BINDING)) &&
    readdirSync(pending).every((name) => /^(?:preparing|(?:preparing|profile\.json)\.tmp-\d+-[0-9a-f]{12})$/.test(name));
}

export async function unlockProfile(directory: string, opts: ProfileOptions) {
  const dir = realpathSync.native(directory);
  const release = lockProfile(dir);
  const close = () => {
    installProfileKeys(null);
    release();
  };
  try {
    const meta = join(dir, PROFILE);
    const action = opts.action ?? "open";
    if (action !== "open") assertDetached(dir);
    let header: ProfileHeader;
    let root: Buffer;
    let device;
    let recovery: Buffer | undefined;
    const remnants = readdirSync(join(dir, "broker-private")).filter((name) =>
      /^storage-v2\.setup-[0-9a-f]{32}$/.test(name),
    );
    let abandoned: string | undefined;
    if (remnants.length) {
      if (present(meta) || remnants.length !== 1) throw new Error("Conflicting storage setup records.");
      const pending = join(dir, "broker-private", remnants[0]!);
      ensureFolder(pending);
      if (action === "open" && abandonedSetup(dir, pending)) abandoned = pending;
      else {
        const prepared = loadHeader(pending);
        if (!pending.endsWith(prepared.store)) throw new Error("Inconsistent interrupted setup.");
        move(pending, meta);
      }
    }
    const initial = !present(meta);
    if (initial) {
      if (action !== "open") throw new Error("There is no initialized encrypted store here.");
      if (present(join(dir, BINDING))) throw new Error("Encrypted profile missing. Locate the original directory.");
      requireNoData(dir);
      if (opts.keys.earlier()) {
        throw new Error("A key still exists but the original profile is missing. Locate or restore the data.");
      }
      if (abandoned) move(abandoned, meta + ".retired-" + abandoned.slice(-32));
      recovery = await askRecovery(opts, true);
      const store = storageId(),
        slot = storageId();
      // Creating a slot cannot change any prior slot, even across a power loss.
      // No root or user data exists under this ID until the header is durable.
      device = await opts.keys.open(slot, true);
      root = randomBytes(32);
      header = wrapRoot(store, slot, root, device.key, recovery);
      const pending = makeFolder(meta + ".setup-" + store);
      writePrivateExclusive(join(pending, "preparing"), JSON.stringify({ store, slot, empty: true }));
      saveHeader(pending, header);
      move(pending, meta);
      device = await opts.keys.open(slot, false);
      if (!openRoot(loadHeader(meta), "device", device.key).equals(root))
        throw new Error("Could not reopen device slot.");
      opts.checkpoint?.("header");
    } else {
      ensureFolder(meta);
      header = loadHeader(meta, action === "recover");
      const unlockWithRecovery = async () => {
        recovery = await askRecovery(opts, false);
        return openRoot(header, "recovery", recovery);
      };
      if (action === "recover") root = await unlockWithRecovery();
      else {
        try {
          device = await opts.keys.open(header.slot, false);
          root = openRoot(header, "device", device.key);
        } catch (error) {
          if (!opts.offerRecovery || action !== "open" || opts.recoveryFile) throw error;
          device = undefined;
          root = await unlockWithRecovery();
        }
      }
    }
    installProfileKeys(root);
    const active = present(join(meta, "active"));
    const settle = action === "open" || !active ? leftoverConversion(dir, root) : null;
    if (!active) {
      if (present(join(meta, "complete"))) throw new Error("Missing activation record.");
      if (action !== "open" && action !== "recover")
        throw new Error("Start Unswitch once before using maintenance commands.");
      const intent = JSON.parse(readOwned(join(meta, "preparing")).toString());
      if (intent.store !== header.store || intent.slot !== header.slot) throw new Error("Missing activation record.");
      // A first start that a release before this one began has not said yet that the folder was empty.
      if (!intent.empty && !settle) requireNoData(dir);
      recovery ??= await askRecovery(opts, false);
      if (!openRoot(header, "recovery", recovery).equals(root)) throw new Error("Recovery code verification failed.");
      checkBinding(dir, header.store);
      createProfile(dir, header, root, opts.checkpoint);
    }
    authenticateActive(dir, header, root);
    checkBinding(dir, header.store);
    removeTemporaryFiles(dir);
    if (!device) {
      // Recovery can finish an interrupted first start, but cannot enroll a
      // replacement until the original store has passed every activation check.
      if (!recovery) throw new Error("Recovery code required.");
      const slot = storageId();
      const created = await opts.keys.open(slot, true);
      const enrolled = wrapRoot(header.store, slot, root, created.key, recovery);
      device = await opts.keys.open(slot, false);
      if (!openRoot(enrolled, "device", device.key).equals(root))
        throw new Error("Device enrollment could not be verified.");
      saveHeader(meta, enrolled, header);
      header = enrolled;
    }
    if (!present(join(meta, "complete"))) writePrivateExclusive(join(meta, "complete"), "2");
    if (action === "open") {
      // Before the runtime can save a chat in the new format.
      if (!present(join(dir, CHATS_FORMAT))) makeFolder(join(dir, CHATS_FORMAT));
      settle?.();
      removeOrphanedFiles(dir);
    }
    if (action === "backup" || action === "renew") {
      if (!opts.destination) throw new Error("Provide a new encrypted backup directory.");
      recovery = await askRecovery(opts, action === "renew");
      const target = action === "renew" ? wrapRoot(header.store, header.slot, root, device.key, recovery) : header;
      if (!openRoot(target, "recovery", recovery).equals(root)) throw new Error("Incorrect recovery code.");
      backupProfile(dir, opts.destination, target, recovery);
      if (action === "renew") saveHeader(meta, target, header);
    }
    return {
      volumeKey: subkey(root, "volumes"),
      runtimeKey: subkey(root, "application"),
      vaultKey: vaultKey(root, device),
      id: header.store,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
