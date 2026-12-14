import { createHmac } from "node:crypto";
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defaultRuntimeLogDirForBrand } from "../../shared/paths.mjs";
import { syncPrivateDirectory, writePrivateExclusive } from "./private.ts";
import { ensureFolder, makeFolder, present, PROFILE, readOwned } from "./profile-files.ts";
import { decryptRecord, encryptRecord, subkey } from "./sealed.ts";

/** Called while holding the verified profile lock. Current launchers write a
 * separate status-only file, so the legacy log is closed during migration. */
export function migrateRuntimeLogs(dir: string, root: Buffer, env: NodeJS.ProcessEnv = process.env, home = homedir()) {
  const logs = defaultRuntimeLogDirForBrand(undefined, process.platform, env, home);
  if (!present(logs)) return;
  const info = ensureFolder(logs);
  const custom =
    logs !== defaultRuntimeLogDirForBrand(undefined, process.platform, { ...env, UNSWITCH_LOG_DIR: undefined }, home);
  // Never treat a vault, or a symlink to an unrelated folder, as a log directory.
  for (let at = logs; at !== dirname(at); at = dirname(at)) {
    if (present(join(at, ".obsidian")) || lstatSync(at).isSymbolicLink()) return;
  }
  const target = join(dir, PROFILE, "logs");
  const key = subkey(root, "legacy-logs");
  try {
    for (const name of readdirSync(logs)) {
      if (!/^runtime\.log(?:\.\d+)?$/.test(name)) continue;
      const source = join(logs, name);
      const before = lstatSync(source);
      if (!before.isFile() || before.dev !== info.dev || before.nlink !== 1 || before.uid !== info.uid) continue;
      const clear = readOwned(source);
      // A generic filename alone cannot establish ownership in a custom folder.
      if (
        custom &&
        !/^\[launcher\] (?:starting (?:the )?runtime on port \d+|runtime verified up|the runtime is up and verified)$/m.test(
          clear.toString("utf8"),
        )
      )
        continue;
      if (!present(target)) makeFolder(target);
      ensureFolder(target);
      // The keyed name lets an interrupted migration verify its previous copy
      // without overwriting it or exposing a plaintext digest to observers.
      const id = name + "-" + createHmac("sha256", key).update(clear).digest("hex") + ".enc";
      const file = join(target, id);
      if (!present(file)) writePrivateExclusive(file, encryptRecord(key, "log", id, clear));
      if (!decryptRecord(key, "log", id, readOwned(file)).equals(clear)) throw new Error("Log verification failed.");
      const after = lstatSync(source);
      if (
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.ctimeMs !== before.ctimeMs ||
        !readOwned(source).equals(clear)
      )
        throw new Error("Log changed during migration. Both copies were preserved.");
      unlinkSync(source);
      syncPrivateDirectory(logs);
    }
  } finally {
    key.fill(0);
  }
}
