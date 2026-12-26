// Only the offline host command can restore. A backup proves authenticity, but
// it cannot prove that no permission has been revoked in the meantime.
import { join } from "node:path";
import type { ChatFiles } from "./chat-logs.ts";
import { freshUserState, type UserState } from "./db.ts";
import { encryptVault } from "./keyring/index.ts";
import { writePrivateExclusive } from "./private.ts";
import { readPreferences } from "./preferences.ts";
import { newDestination, openSnapshot } from "./profile-backup.ts";
import { effective, verifyProfile } from "./profile-copy.ts";
import { copyTree, DATA_TREES, makeFolder, matches, PROFILE, readOwned, STATE, VAULT } from "./profile-files.ts";
import { type KeySource, storageId, wrapRoot } from "./profile-keys.ts";
import { activate, authenticateActive, installProfileKeys } from "./profile-migration.ts";
import { checkBinding, lockProfile, saveHeader } from "./profile.ts";
import { seal, subkey, unseal } from "./sealed.ts";
import { restoredToday } from "../today/restore.ts";

/** The messages of a chat are in a file of their own, except in a backup made by an earlier release. */
type SavedState = UserState & { chatFiles?: ChatFiles };

function reviewedState(original: SavedState): SavedState {
  const clean: SavedState = freshUserState();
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
  clean.chatFiles = original.chatFiles;
  clean.messages = original.messages;
  clean.transcripts = original.transcripts ?? {};
  clean.disclosureEvidence = original.disclosureEvidence;
  clean.scheduleEvidence = original.scheduleEvidence;
  clean.tiles = original.tiles;
  clean.tileEvidence = original.tileEvidence;
  // The panels are in files of their own, and only this list says that they exist.
  clean.docks = original.docks;
  // What the Calendar page read from an account stays behind: the restored profile has no permission for it yet.
  if (original.pages?.tasksNote) clean.pages = { tasksNote: original.pages.tasksNote };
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
  if (original.today) clean.today = restoredToday(original.today);
  // Phase 1: Restore learned procedures disabled pending re-review; drop transient candidates/observations.
  if (original.learning) {
    clean.learning = {
      procedures: (original.learning.procedures ?? []).map((p) => ({
        ...p,
        status: p.status === "archived" ? "archived" : "disabled",
        needsReview: true,
      })),
      candidates: [],
      dismissals: [],
      observations: [],
    };
  }
  // Phase 2: Quarantine restored jobs & hold active occurrences until credentials and effects are reconciled.
  if (original.jobs) {
    const pendingEffectsByRun = new Set(
      (original.jobs.effects ?? [])
        .filter((e) => e.state === "pending" || e.state === "uncertain")
        .map((e) => e.runId),
    );
    clean.jobs = {
      definitions: (original.jobs.definitions ?? []).map((d) => ({
        ...d,
        enabled: false,
        quarantined: true,
      })),
      occurrences: (original.jobs.occurrences ?? []).map((o) => {
        const terminal = o.state === "completed" || o.state === "cancelled" || o.state === "expired" || o.state === "failed";
        if (terminal) return { ...o, quarantined: true };
        return {
          ...o,
          state: pendingEffectsByRun.has(o.runId) ? "uncertain" : "paused",
          leaseGeneration: o.leaseGeneration + 1,
          quarantined: true,
          waitingSince: o.waitingSince ?? Date.now(),
          activeSince: undefined,
        };
      }),
      steps: original.jobs.steps ?? {},
      checkpoints: original.jobs.checkpoints ?? {},
      reviews: (original.jobs.reviews ?? []).map((r) =>
        r.state === "pending" ? { ...r, state: "expired" } : r,
      ),
      effects: original.jobs.effects ?? [],
      events: original.jobs.events ?? [],
      handledRequests: {},
      nextEventSeq: original.jobs.nextEventSeq ?? 1,
    };
  }
  // Phase 3: Restore triggers disabled and paused pending permission re-check.
  if (original.triggers) {
    clean.triggers = {
      definitions: (original.triggers.definitions ?? []).map((t) => ({
        ...t,
        enabled: false,
        paused: true,
        pausedReason: "restored-from-backup",
      })),
      cursors: original.triggers.cursors ?? {},
      matches: original.triggers.matches ?? [],
    };
  }
  Object.assign(clean.settings, readPreferences(original.settings));
  clean.settings.locale = original.settings.locale ?? clean.settings.locale;
  clean.settings.startLayout = original.settings.startLayout;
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
      users: Record<string, SavedState>;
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
