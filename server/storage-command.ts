// Offline, operator-only entry point. No RPC or web route accepts a recovery code.
import { join } from "node:path";
import { readdirSync, realpathSync, rmdirSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { envName } from "../shared/brand.ts";
import { hostOptions } from "./broker/storage-setup.ts";
import { WinHostBridge } from "./broker/win-host-bridge.ts";
import { isInheritedPipe, takeLauncherSecret, takeStdinMasterKey } from "./security/secret-pipe.ts";
import { DATA_DIR } from "./store/data-dir.ts";
import {
  ACTIVE,
  BINDING,
  CHATS_FORMAT,
  ensureFolder,
  inventory,
  matches,
  present,
  PROFILE,
  readOwned,
  rejectVaultOverlap,
  retireTree,
} from "./store/profile-files.ts";
import { restoreSnapshot, verifySnapshot } from "./store/profile-restore.ts";
import { assertDetached, askRecovery, loadHeader, lockProfile, unlockProfile } from "./store/profile.ts";
import { isSealedStateCopy, syncPrivateDirectory } from "./store/private.ts";

async function purge(dir: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Interactive confirmation required.");
  ensureFolder(dir);
  rejectVaultOverlap(dir);
  dir = realpathSync.native(dir);
  rejectVaultOverlap(dir);
  ensureFolder(join(dir, "broker-private"));
  const meta = join(dir, PROFILE);
  ensureFolder(meta);
  const release = lockProfile(dir);
  try {
    const inspect = () => {
      rejectVaultOverlap(dir);
      assertDetached(dir);
      const id = loadHeader(meta).store;
      if (readOwned(join(dir, BINDING)).toString() !== id) throw new Error("Conflicting profile identity.");
      if (!present(join(meta, "complete")) || present(join(meta, "pending")) || !present(join(meta, "active"))) {
        throw new Error("Migration unfinished.");
      }
      const guard = join(dir, "state.json");
      ensureFolder(guard);
      if (readdirSync(guard).length || readdirSync(dir).some((name) => name.startsWith("state.json."))) {
        throw new Error("Conflicting legacy data.");
      }
      return id;
    };
    const id = inspect();
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const entered = await terminal.question(
        "Permanently delete this profile and its internal backups? Separate backups and system keys will remain.\nType " +
          id +
          " to confirm: ",
      );
      if (entered !== id) throw new Error("Incorrect profile ID.");
    } finally {
      terminal.close();
    }
    // Only paths reserved by the encrypted format. Never recurse over the
    // installation, the data root, external grants or the owner's skills.
    const files = inventory(dir, [...new Set([
      ...ACTIVE, ...readdirSync(dir).filter(isSealedStateCopy), "state.json", CHATS_FORMAT, PROFILE, BINDING,
    ])]);
    if (inspect() !== id) throw new Error("Profile changed during confirmation.");
    for (const [name, expected] of Object.entries(files)) {
      const path = join(dir, name);
      matches(path, expected, true);
      if (name === "state.json") rmdirSync(path);
      else retireTree(path);
    }
    syncPrivateDirectory(join(dir, "broker-private"));
    syncPrivateDirectory(dir);
  } finally {
    release();
  }
}

async function main(win?: WinHostBridge) {
  const [action, first, second, ...extra] = process.argv.slice(2);
  if (action === "purge" && !first && !win) {
    await purge(DATA_DIR);
    console.log("Encrypted profile removed. External files and system keys preserved.");
    return;
  }
  if (
    extra.length ||
    !action ||
    !(
      (action === "recover" && !first) ||
      ((action === "backup" || action === "verify" || action === "renew") && first && !second) ||
      (action === "restore" && first && second)
    )
  ) {
    console.error(
      "Usage: unswitch storage backup NEW_DIR | verify BACKUP | restore BACKUP NEW_DIR | recover | renew NEW_BACKUP | purge",
    );
    process.exitCode = 2;
    return;
  }
  const expectsKey = process.env[envName("MASTER_KEY_STDIN")] === "1";
  const stdinKey = takeStdinMasterKey();
  if (expectsKey && !stdinKey) throw new Error("Invalid master key pipe.");
  const options = hostOptions(DATA_DIR, stdinKey, win);
  if (action === "verify" || action === "restore") {
    const recovery = await askRecovery(options, false);
    const source = realpathSync.native(first!);
    if (action === "verify") {
      console.log("Verified encrypted backup for store " + verifySnapshot(source, recovery) + ".");
    } else {
      await restoreSnapshot(source, second!, recovery, options.keys);
      console.log(
        "Restored into a new profile. Keep the original backup. Pair again and review connections, permissions and schedules before use.",
      );
    }
    return;
  }
  const profile = await unlockProfile(DATA_DIR, { ...options, action, destination: first });
  profile.close();
  console.log(
    action === "recover"
      ? "Device key added. Previous keys were preserved."
      : action === "renew"
        ? "New code and backup verified. Keep the old code with older backups."
        : "Encrypted backup verified.",
  );
}

async function run() {
  const flag = envName("WIN_HOST_BRIDGE");
  if (process.env[flag] !== "1") return main();
  delete process.env[flag];
  const secret = takeLauncherSecret();
  if (!secret || !isInheritedPipe(0) || !isInheritedPipe(1))
    throw new Error("Windows host authentication is required.");
  const win = new WinHostBridge({ secret, input: process.stdin, output: process.stdout });
  try {
    await main(win);
  } finally {
    win.close();
    process.stdin.pause();
  }
}

run().catch(() => {
  console.error(
    "Storage operation stopped. Check the paths, free space, device key and recovery code. Stop Unswitch before maintenance. Preserve all copies.",
  );
  process.exitCode = 78;
});
