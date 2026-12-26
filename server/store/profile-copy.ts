// Offline legacy reader. Never load the live Db singleton, instantiate the
// old broker, follow settings paths or normalize away unknown user fields.
import { createHmac } from "node:crypto";
import { isAbsolute, join, resolve, sep } from "node:path";
import { readdirSync } from "node:fs";
import { migrateBuiltInNotes, verifyBuiltInNotes } from "../notes/migration.ts";
import { readBrokerRecord, writeBrokerRecord } from "./broker-records.ts";
import { decryptVault, encryptVault } from "./keyring/index.ts";
import { readBlob, writeBlob } from "./sealed-blobs.ts";
import { migrateArchive, verifyArchive } from "./sealed-archive.ts";
import { seal, unseal } from "./sealed.ts";
import { writePrivateExclusive } from "./private.ts";
import { isChatFiles, readChatFile, type ChatFiles } from "./chat-logs.ts";
import {
  BLOB_DIRS,
  CHATS,
  PRIVATE_RECORDS,
  ROLLBACK,
  STATE,
  VAULT,
  digest,
  makeFolder,
  present,
  readOwned,
} from "./profile-files.ts";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function checkState(data: Buffer) {
  const db: unknown = JSON.parse(data.toString());
  if (!object(db) || !object(db.users) || ![undefined, 1, 2, 3].includes(db.version as number))
    throw new Error("Unsupported or damaged state. Preserve the original data.");
  for (const state of Object.values(db.users)) {
    // From format 3 on, the messages are in a file for each chat.
    if (!object(state) || !object(state.settings) || !Array.isArray(state.chats) ||
      !(db.version === 3 ? isChatFiles(state.chatFiles) : object(state.messages)))
      throw new Error("Incomplete profile. Use recovery.");
  }
}
export function effective(dir: string, name: string) {
  return ROLLBACK.map((s) => join(dir, name + s)).find(present);
}
function hostMac(key: Buffer, body: string) {
  const sub = createHmac("sha256", key).update("unswitch:purpose:host-permissions").digest();
  return createHmac("sha256", sub).update(body).digest("hex");
}
function transferPolicy(raw: string, oldKey: Buffer | undefined, newKey: Buffer) {
  const p: unknown = JSON.parse(raw);
  if (!oldKey || !object(p) || p.version !== 1 || !object(p.payload))
    throw new Error("Unverifiable original host permissions.");
  const body = JSON.stringify({ version: 1, machine: p.machine, generation: p.generation, payload: p.payload });
  if (hostMac(oldKey, body) !== p.mac) throw new Error("Original host policy signature is invalid.");
  return JSON.stringify({ ...p, mac: hostMac(newKey, body) });
}
export function verifiedVault(raw: Buffer, key: Buffer) {
  const clear = decryptVault(raw.toString(), key);
  const value: unknown = JSON.parse(clear);
  if (!object(value) || !object(value.credentials) || !object(value.blobs))
    throw new Error("Invalid credential store.");
  return clear;
}

export function preflightLegacy(dir: string, key?: Buffer) {
  const file = effective(dir, "state.json");
  if (file) {
    const raw = readOwned(file);
    checkState(raw);
    const state = JSON.parse(raw.toString()) as {
      users: Record<
        string,
        { settings: { notes?: { provider?: string; path?: string } }; folders?: { path?: string }[] }
      >;
    };
    for (const { settings, folders } of Object.values(state.users)) {
      const paths = (folders ?? []).map((item) => item.path);
      if (settings.notes?.provider === "obsidian") paths.push(settings.notes.path);
      for (const name of paths) {
        if (!name || !isAbsolute(name)) continue;
        const path = resolve(name);
        if (path === dir || path.startsWith(dir + sep) || dir.startsWith(path + sep)) {
          throw new Error("An external folder overlaps Unswitch data. Separate them before migrating.");
        }
      }
    }
  }
  const vault = effective(dir, VAULT);
  if (vault) {
    if (!key) throw new Error("Original vault key missing. Restore the original key before migration.");
    verifiedVault(readOwned(vault), key);
  }
  const policy = join(dir, "broker-private/permissions.json");
  if (present(policy)) transferPolicy(readOwned(policy).toString(), key, Buffer.alloc(32));
}

export function convertProfile(from: string, to: string, legacyKey: Buffer | undefined, vaultKey: Buffer) {
  makeFolder(join(to, "broker-private"));
  const file = effective(from, "state.json");
  const state = file ? readOwned(file) : Buffer.from(JSON.stringify({ version: 2, users: {} }));
  checkState(state);
  writePrivateExclusive(join(to, STATE), seal("state", "main", state));
  if (!unseal("state", "main", readOwned(join(to, STATE))).equals(state)) throw new Error("State verification failed.");
  const vault = effective(from, VAULT);
  if (vault && !legacyKey) throw new Error("Missing credential key.");
  const clearVault =
    vault && legacyKey ? verifiedVault(readOwned(vault), legacyKey) : JSON.stringify({ credentials: {}, blobs: {} });
  writePrivateExclusive(join(to, VAULT), encryptVault(clearVault, vaultKey));
  if (verifiedVault(readOwned(join(to, VAULT)), vaultKey) !== clearVault) throw new Error("Vault verification failed.");
  for (const name of PRIVATE_RECORDS) {
    if (!present(join(from, name))) continue;
    let raw = readOwned(join(from, name)).toString();
    if (name.endsWith("permissions.json")) raw = transferPolicy(raw, legacyKey, vaultKey);
    writeBrokerRecord(join(to, name), raw);
    if (readBrokerRecord(join(to, name)) !== raw) throw new Error("Broker record verification failed.");
  }
  for (const name of BLOB_DIRS) {
    const folder = join(from, name);
    if (!present(folder)) continue;
    makeFolder(join(to, name));
    for (const item of readdirSync(folder)) {
      if (!(name === "audio" ? /^[a-z0-9_]+\.(wav|mp3)$/i : name === "docks" ? /^dock_[0-9a-f]{16}$/ : /^art_[0-9a-f]{16}$/).test(item))
        throw new Error("Unrecognized attachment. No data was removed.");
      const id = name + "/" + item;
      const raw = readOwned(join(from, id));
      writeBlob(join(to, id), id, raw, { exclusive: true });
      if (digest(readBlob(join(to, id), id)) !== digest(raw)) throw new Error("Attachment verification failed.");
    }
  }
  migrateBuiltInNotes(from, to);
  migrateArchive(from, to);
  verifyProfile(to, vaultKey, true);
}

export function verifyProfile(dir: string, key: Buffer, thorough = false) {
  const file = effective(dir, STATE),
    vault = effective(dir, VAULT);
  if (!file || !vault || !present(join(dir, "notes", "tree.enc")))
    throw new Error("The encrypted store is incomplete. Recover from a verified backup.");
  const bytes = unseal("state", "main", readOwned(file));
  checkState(bytes);
  verifiedVault(readOwned(vault), key);
  for (const name of PRIVATE_RECORDS) if (present(join(dir, name))) readBrokerRecord(join(dir, name));
  const db = JSON.parse(bytes.toString()) as {
    users: Record<
      string,
      { chatFiles?: ChatFiles; artifacts?: { id: string; file?: { sha256?: string; bytes: number }; audio?: { bytes: number } }[]; docks?: { id: string }[] }
    >;
  };
  for (const user of Object.values(db.users)) {
    for (const [id, name] of Object.entries(user.chatFiles ?? {})) {
      if (!present(join(dir, CHATS, name))) throw new Error("A saved chat is missing. Recover from a verified backup.");
      if (thorough) readChatFile(dir, id, name);
    }
  }
  if (!thorough) return;
  verifyBuiltInNotes(dir);
  verifyArchive(dir);
  for (const name of BLOB_DIRS) {
    if (present(join(dir, name)))
      for (const item of readdirSync(join(dir, name))) readBlob(join(dir, name, item), name + "/" + item);
  }
  for (const user of Object.values(db.users)) {
    for (const { id } of user.docks ?? []) {
      if (!/^dock_[0-9a-f]{16}$/.test(id) || !present(join(dir, "docks", id))) throw new Error("Dock verification failed.");
    }
    for (const item of user.artifacts ?? []) {
      if (!/^[a-z0-9_-]+$/i.test(item.id)) throw new Error("Invalid artifact identifier.");
      if (item.file) {
        const data = readBlob(join(dir, "chat-files", item.id), "chat-files/" + item.id);
        if (data.length !== item.file.bytes || (item.file.sha256 && digest(data) !== item.file.sha256))
          throw new Error("Attachment verification failed.");
      }
      if (item.audio) {
        const ext = [".wav", ".mp3"].find((s) => present(join(dir, "audio", item.id + s)));
        if (!ext || readBlob(join(dir, "audio", item.id + ext), "audio/" + item.id + ext).length !== item.audio.bytes)
          throw new Error("Recording verification failed.");
      }
    }
  }
}
