// Checks a whole profile or backup without changing it. Never load the live Db singleton,
// follow settings paths or normalize away unknown user fields.
import { join } from "node:path";
import { readdirSync } from "node:fs";
import { verifyBuiltInNotes } from "../notes/verify.ts";
import { readBrokerRecord } from "./broker-records.ts";
import { decryptVault } from "./keyring/index.ts";
import { readBlob } from "./sealed-blobs.ts";
import { verifyArchive } from "./sealed-archive.ts";
import { unseal } from "./sealed.ts";
import { isChatFiles, readChatFile, type ChatFiles } from "./chat-logs.ts";
import { BLOB_DIRS, CHATS, PRIVATE_RECORDS, ROLLBACK, STATE, VAULT, digest, present, readOwned } from "./profile-files.ts";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function checkState(data: Buffer) {
  const db: unknown = JSON.parse(data.toString());
  if (!object(db) || !object(db.users) || ![2, 3].includes(db.version as number))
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
function checkVault(raw: Buffer, key: Buffer) {
  const value: unknown = JSON.parse(decryptVault(raw.toString(), key));
  if (!object(value) || !object(value.credentials) || !object(value.blobs))
    throw new Error("Invalid credential store.");
}

export function verifyProfile(dir: string, key: Buffer, thorough = false) {
  const file = effective(dir, STATE),
    vault = effective(dir, VAULT);
  if (!file || !vault || !present(join(dir, "notes", "tree.enc")))
    throw new Error("The encrypted store is incomplete. Recover from a verified backup.");
  const bytes = unseal("state", "main", readOwned(file));
  checkState(bytes);
  checkVault(readOwned(vault), key);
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
