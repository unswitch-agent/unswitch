// Removes what a stop at the wrong moment leaves in a profile. The caller holds the profile lock and the runtime is
// not running yet, so none of it can belong to a save or a backup that is still under way. Only exact names are
// removed, never through a link. Whatever cannot be removed stays for the next start.
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { syncPrivateDirectory } from "./private.ts";
import { ensureFolder, present, readOwned, STATE } from "./profile-files.ts";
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

/** Unfinished files, which would fail every backup. One can also be the second name of a finished file. */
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
