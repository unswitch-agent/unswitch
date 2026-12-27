// Removes what a stop at the wrong moment or an earlier release leaves in a profile. The caller holds the profile
// lock. Only exact names are removed, never through a link.
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { syncPrivateDirectory } from "./private.ts";
import { ensureFolder, present, PROFILE, readOwned, STATE } from "./profile-files.ts";
import { effective } from "./profile-verify.ts";
import { unseal } from "./sealed.ts";

/** The end of the name writePrivate gives a file until it is complete. */
const TEMPORARY = /\.tmp-\d+-[0-9a-f]{12}$/;
/** Folders where a backup reads every file by its name, and the names Unswitch uses there. */
const NAMED_FOLDERS: [string, RegExp][] = [
  ["chat-files", /^art_[0-9a-f]{16}$/],
  ["audio", /^\w+\.(?:wav|mp3)$/],
  ["docks", /^dock_[0-9a-f]{16}$/],
  ["context-archive", /^[0-9a-f]{64}(?:-[0-9a-f]{64})?\.enc$/],
];

function removeFiles(folder: string, unwanted: (name: string) => boolean) {
  try {
    if (!present(folder)) return;
    ensureFolder(folder);
    const names = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && unwanted(entry.name));
    for (const { name } of names) unlinkSync(join(folder, name));
    if (names.length) syncPrivateDirectory(folder);
  } catch {
    // Unused files do no harm to a start. A backup still reports a name it does not know.
  }
}

/**
 * Unfinished files, which would fail every backup. One can also be the second name of a finished file.
 * Like removeOrphanedFiles, only for a profile that no runtime uses yet, or the file could still be needed.
 */
export function removeTemporaryFiles(dir: string) {
  for (const [folder, name] of NAMED_FOLDERS)
    removeFiles(join(dir, folder), (file) => TEMPORARY.test(file) && name.test(file.replace(TEMPORARY, "")));
}

/** Files of artifacts that no user has anymore. The entry of a deleted artifact is saved before its file is removed. */
export function removeOrphanedFiles(dir: string) {
  const file = join(dir, STATE);
  // A restrictive copy that is still waiting can name other files.
  if (effective(dir, STATE) !== file) return;
  const savedAt = lstatSync(file).mtimeMs;
  const { users } = JSON.parse(unseal("state", "main", readOwned(file)).toString()) as { users: Record<string, { artifacts?: ({ id?: string } | null)[] }> };
  const states = Object.values(users);
  const named = new Set<string | undefined>();
  for (const { artifacts } of states) {
    if (!Array.isArray(artifacts)) return;
    for (const artifact of artifacts) named.add(artifact?.id);
  }
  if (!states.length) return;
  for (const [folder, name] of [["chat-files", /^(art_[0-9a-f]{16})$/], ["audio", /^(art_[0-9a-f]{16})\.(?:wav|mp3)$/]] as const) {
    removeFiles(join(dir, folder), (file) => {
      const id = name.exec(file)?.[1];
      // A file newer than the state may still be waiting for its entry to be saved.
      return id !== undefined && !named.has(id) && lstatSync(join(dir, folder, file)).mtimeMs < savedAt;
    });
  }
}

/** The encrypted copies releases up to 0.1.22 made of logs from before encryption. Throws if one cannot be removed. */
export function removeSealedLogs(dir: string) {
  const profile = join(dir, PROFILE);
  const logs = join(profile, "logs");
  if (!present(profile) || !present(logs)) return;
  for (const folder of [join(dir, "broker-private"), profile, logs]) ensureFolder(folder);
  for (const name of readdirSync(logs)) {
    if (/^runtime\.log(?:\.\d+)?-[0-9a-f]{64}\.enc$/.test(name.replace(TEMPORARY, ""))) unlinkSync(join(logs, name));
  }
  if (!readdirSync(logs).length) rmdirSync(logs);
  syncPrivateDirectory(profile);
}
