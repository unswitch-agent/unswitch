// Only the offline host command can restore. A backup proves authenticity, but
// it cannot prove that no permission has been revoked in the meantime.
import { join } from "node:path";
import { freshUserState, type UserState } from "./db.ts";
import { encryptVault } from "./keyring/index.ts";
import { writePrivateExclusive } from "./private.ts";
import { newDestination, openSnapshot } from "./profile-backup.ts";
import { effective, verifyProfile } from "./profile-copy.ts";
import { copyTree, DATA_TREES, makeFolder, matches, PROFILE, readOwned, STATE, VAULT } from "./profile-files.ts";
import { type KeySource, storageId, wrapRoot } from "./profile-keys.ts";
import { activate, authenticateActive, installProfileKeys } from "./profile-migration.ts";
import { checkBinding, lockProfile, saveHeader } from "./profile.ts";
import { seal, subkey, unseal } from "./sealed.ts";

function reviewedState(original: UserState): UserState {
  const clean = freshUserState();
  clean.chats = original.chats.map((chat) => ({
    ...chat,
    browserTypingAllowed: undefined,
    browserTypingRevision: undefined,
    readGrants: [],
    sheetAccounts: {},
    readGrantRevisions: {},
    running: false,
    waiting: null,
  }));
  clean.messages = original.messages;
  clean.transcripts = original.transcripts ?? {};
  clean.disclosureEvidence = original.disclosureEvidence;
  clean.scheduleEvidence = original.scheduleEvidence;
  clean.projects = original.projects ?? [];
  clean.memories = original.memories ?? [];
  clean.memorySuggestions = original.memorySuggestions ?? [];
  clean.graph = original.graph ?? clean.graph;
  clean.graphBackfilled = original.graphBackfilled;
  clean.personality = original.personality ?? clean.personality;
  clean.artifacts = original.artifacts ?? [];
  clean.schedules = (original.schedules ?? []).map((task) => ({
    ...task,
    enabled: false,
    createdBy: "assistant",
    needsImportReview: true,
    approvedUrls: [],
    nextRunAt: null,
    stoppedFor: undefined,
    model: null,
  }));
  clean.settings.locale = original.settings.locale ?? clean.settings.locale;
  return clean;
}

export function verifySnapshot(source: string, recovery: Buffer) {
  const { header, root } = openSnapshot(source, recovery);
  try {
    installProfileKeys(root);
    verifyProfile(join(source, "data"), subkey(root, "vault"), true);
    return header.store;
  } finally {
    installProfileKeys(null);
  }
}

export async function restoreSnapshot(source: string, destination: string, recovery: Buffer, keys: KeySource) {
  const target = newDestination(source, destination);
  const { header, root, items } = openSnapshot(source, recovery);
  const data = join(source, "data");
  const key = subkey(root, "vault");
  const slot = storageId();
  let release;
  try {
    installProfileKeys(root);
    verifyProfile(data, key, true);
    const db = JSON.parse(unseal("state", "main", readOwned(effective(data, STATE)!)).toString()) as {
      users: Record<string, UserState>;
    };
    for (const id of Object.keys(db.users)) db.users[id] = reviewedState(db.users[id]!);
    // Leave the authenticated original (including credentials and policy) in
    // the untouched backup. Never stage those records in a launchable profile.
    makeFolder(target);
    release = lockProfile(target);
    const meta = makeFolder(join(target, PROFILE));
    const device = await keys.open(slot, true);
    const enrolled = wrapRoot(header.store, slot, root, device.key, recovery);
    saveHeader(meta, enrolled);
    checkBinding(target, header.store);
    for (const name of DATA_TREES) {
      if (!items[name]) continue;
      copyTree(join(data, name), join(target, name));
      matches(join(target, name), items[name]);
    }
    makeFolder(join(target, "state.json"));
    writePrivateExclusive(join(target, STATE), seal("state", "main", Buffer.from(JSON.stringify(db))));
    writePrivateExclusive(join(target, VAULT), encryptVault(JSON.stringify({ credentials: {}, blobs: {} }), key));
    verifyProfile(target, key, true);
    activate(meta, enrolled, root, storageId());
    authenticateActive(target, enrolled, root);
    writePrivateExclusive(join(meta, "complete"), "2");
    return header.store;
  } finally {
    installProfileKeys(null);
    release?.();
  }
}
