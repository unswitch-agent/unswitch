#!/usr/bin/env -S npx tsx
/**
 * Wipes local user data so the assistant starts cleanly at state zero (first-run setup).
 *
 * Safety guarantees:
 * - Refuses dangerous roots (/, ~, CWD/repo root, /tmp, /var, /etc, /Users, /Applications,
 *   /Library, ~/Documents, ~/Desktop, ~/Downloads, etc.) even with --yes.
 * - For non-default --data-dir paths, requires a recognized Unswitch data marker before deleting.
 * - Removes ONLY a strict allowlist of Unswitch-owned entries — never arbitrary directory contents.
 *
 * Usage:
 *   npm run reset-data
 *   npm run reset-data -- --dry-run          Preview what would be deleted without changing anything
 *   npm run reset-data -- --keep-keys        Keep model API keys, model sign-ins, Claude CLI sign-in, and plugin keys (still wipes connector sign-ins, MCP tokens, sessions & policies)
 *   npm run reset-data -- --include-models   Also delete cached local chat, voice, search and disclosure models
 *   npm run reset-data -- --mac-app          Target the installed macOS profile
 *   npm run reset-data -- --data-dir <path>  Target a custom data directory
 *   npm run reset-data -- --yes              Skip interactive prompt (for automated scripts/CI)
 */

import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isStateBackup } from "../server/store/private.ts";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import "../server/env.ts";
import { APP_ROOT, realTarget } from "../server/files/paths.ts";
import { defaultDataDir } from "../server/store/db.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { clearRuntimeLogs, listRuntimeLogs } from "../server/store/private.ts";
import { VAULT_ALL_FILES, VAULT_DIR_NAME, VAULT_FILES } from "../server/store/vault-paths.ts";
import { keyringCoordinates, selectKeyringDriver, type KeyringDriver } from "../server/store/keyring/index.ts";
import { brandCopy, envName } from "../shared/brand.ts";

interface Options {
  dataDir: string;
  isDefaultTarget: boolean;
  keepKeys: boolean;
  includeModels: boolean;
  dryRun: boolean;
  yes: boolean;
  help: boolean;
}

// The vault (and its pending-removals erasure journal) lives in `broker-private`.
const KEY_FILES = new Set<string>(VAULT_FILES);
const MODEL_ENTRIES = new Set(["models"]);
const BROKER_MODEL_ENTRIES = new Set(["reviewer-models", "local-models"]);
const BROKER_SIGNING_ENTRIES = new Set(["signing"]);

/** Marker files proving a custom `--data-dir` is actually an Unswitch data directory. */
const UNSWITCH_MARKERS = [VAULT_DIR_NAME, ...VAULT_FILES.filter((f) => f !== "pending-removals.json"), ".unswitch-data"];

function hasUnswitchStateFile(dir: string): boolean {
  const file = join(dir, "state.json");
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return false;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      version?: unknown;
      users?: { local?: { setup?: unknown; settings?: unknown } };
    };
    return (
      (parsed?.version === 1 || parsed?.version === 2) &&
      Boolean(parsed?.users?.local?.setup && typeof parsed.users.local.setup === "object") &&
      Boolean(parsed?.users?.local?.settings && typeof parsed.users.local.settings === "object")
    );
  } catch {
    return false;
  }
}

/** Strict allowlist of entries owned by Unswitch inside its data directory. */
const OWNED_ENTRIES = new Set([
  "state.json",
  VAULT_DIR_NAME,
  "broker",
  ...VAULT_ALL_FILES,
  "runtime-port",
  "device-id",
  ".unswitch-data",
  "notes",
  "artifacts",
  "audio",
  "chat-files",
  "chats",
  "docks",
  "child-work",
  "mcp-home",
  "skills",
  "memory-index",
  "context-archive",
  "fastforward",
  "agent-desktop",
  "bin",
  "claude-code",
  "run",
  "models",
  "windows-acls.json",
]);

/** Matches static owned names plus timestamped corrupt/temp state backups created by `server/store/db.ts`. */
export function isOwnedResetEntry(name: string): boolean {
  return OWNED_ENTRIES.has(name) || isStateBackup(name);
}

function dangerousRoots(): Set<string> {
  const home = realTarget(homedir());
  const candidates = [
    "/",
    home,
    dirname(home),
    realTarget(process.cwd()),
    APP_ROOT,
    "/tmp",
    "/private/tmp",
    "/var",
    "/private/var",
    "/etc",
    "/private/etc",
    "/Users",
    "/home",
    "/Applications",
    "/Library",
    join(home, "Documents"),
    join(home, "Desktop"),
    join(home, "Downloads"),
    join(home, "Library"),
    join(home, "Library", "Application Support"),
  ];
  return new Set(candidates.map((p) => realTarget(p)));
}

/**
 * Validates that `dataDir` is safe to reset. Throws a descriptive error for dangerous roots
 * or custom directories that lack a recognized Unswitch data marker.
 */
export function validateResetTarget(dataDir: string, opts: { isDefaultTarget?: boolean } = {}): string {
  const resolved = realTarget(dataDir);
  if (dangerousRoots().has(resolved)) {
    throw new Error(`Refusing to reset dangerous root directory: ${resolved}`);
  }
  const macAppDir = realTarget(join(homedir(), "Library", "Application Support", brandCopy().name));
  const defaultDir = realTarget(process.env[envName("DATA_DIR")]?.trim() || defaultDataDir());
  const knownDefault = opts.isDefaultTarget || resolved === defaultDir || resolved === macAppDir;

  if (!knownDefault && existsSync(resolved)) {
    const hasMarker = UNSWITCH_MARKERS.some((m) => existsSync(join(resolved, m))) || hasUnswitchStateFile(resolved);
    if (!hasMarker) {
      throw new Error(
        `Refusing to reset "${resolved}": it does not look like an ${brandCopy().name} data folder (missing ${UNSWITCH_MARKERS.join(" / ")} or valid state.json).`,
      );
    }
  }
  return resolved;
}

function printHelp(): void {
  console.log(`Usage: npm run reset-data -- [options]

Resets local ${brandCopy().name} user data back to state zero for fresh testing.
Always asks for confirmation before deleting unless --yes is passed.

Options:
  --dry-run          Show what would be removed without deleting anything
  --keep-keys        Preserve saved model API keys, model sign-ins, Claude CLI sign-in, plugin keys, and OS keyring entry (still clears connector sign-ins, MCP tokens, sessions & broker policies)
  --include-models   Also remove downloaded local chat, voice, search and disclosure models
  --mac-app          Target ~/Library/Application Support/${brandCopy().name}
  --data-dir <path>  Target a specific data directory (default: $${envName("DATA_DIR")} or ${defaultDataDir()})
  --yes              Skip interactive confirmation prompt
  -h, --help         Show this help message`);
}

function parseArgs(argv: string[]): Options {
  const defaultDir = resolve(process.env[envName("DATA_DIR")]?.trim() || defaultDataDir());
  const opts: Options = {
    dataDir: defaultDir,
    isDefaultTarget: true,
    keepKeys: false,
    includeModels: false,
    dryRun: false,
    yes: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--keep-keys") opts.keepKeys = true;
    else if (arg === "--include-models" || arg === "--all") opts.includeModels = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--yes" || arg === "-y") opts.yes = true;
    else if (arg === "--mac-app") {
      opts.dataDir = join(homedir(), "Library", "Application Support", brandCopy().name);
      opts.isDefaultTarget = true;
    } else if (arg === "--data-dir") {
      const next = argv[++i];
      if (!next) {
        console.error("Missing path after --data-dir.");
        process.exit(2);
      }
      opts.dataDir = resolve(next);
      opts.isDefaultTarget = false;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else {
      console.error(`Unknown option: ${arg}`);
      printHelp();
      process.exit(2);
    }
  }
  return opts;
}



function keyringInfo(dataDir: string): { service: string; account: string; driver: KeyringDriver | null } {
  const { service, account } = keyringCoordinates(dataDir);
  return { service, account, driver: selectKeyringDriver() };
}

export interface ResetPlan {
  dataDir: string;
  removeEntries: string[];
  keepEntries: string[];
  ignoredEntries: string[];
  clearKeyring: boolean;
}

export function buildResetPlan(
  opts: Pick<Options, "dataDir" | "keepKeys" | "includeModels"> & { isDefaultTarget?: boolean },
): ResetPlan {
  const safeDir = validateResetTarget(opts.dataDir, { isDefaultTarget: opts.isDefaultTarget });
  if (existsSync(join(safeDir,"broker-private","storage.binding")) || existsSync(join(safeDir,"broker-private","storage-v2")) || existsSync(join(safeDir,"state.enc"))) {
    throw new Error("Encrypted storage requires Reset in Settings or unswitch storage purge.");
  }
  const removeEntries: string[] = [];
  const keepEntries: string[] = [];
  const ignoredEntries: string[] = [];

  if (existsSync(safeDir)) {
    for (const name of readdirSync(safeDir).sort()) {
      if (!isOwnedResetEntry(name)) {
        ignoredEntries.push(name);
        continue;
      }
      if (opts.keepKeys && KEY_FILES.has(name)) {
        keepEntries.push(name);
        continue;
      }
      if (
        name === "broker-private" &&
        lstatSync(join(safeDir, name)).isDirectory() &&
        (opts.keepKeys || !opts.includeModels || existsSync(join(safeDir, name, "signing")))
      ) {
        for (const entry of readdirSync(join(safeDir, name), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const keepModel = !opts.includeModels && BROKER_MODEL_ENTRIES.has(entry.name);
          const keepKey = opts.keepKeys && entry.isFile() && KEY_FILES.has(entry.name);
          const keepSigning = BROKER_SIGNING_ENTRIES.has(entry.name);
          (keepModel || keepKey || keepSigning ? keepEntries : removeEntries).push(join(name, entry.name));
        }
        continue;
      }
      if (opts.keepKeys && name === "child-work" && lstatSync(join(safeDir, name)).isDirectory()) {
        for (const entry of readdirSync(join(safeDir, name), { withFileTypes: true })) {
          const relative = join(name, entry.name);
          if (entry.name !== "claude-config" || !entry.isDirectory()) { removeEntries.push(relative); continue; }
          for (const item of readdirSync(join(safeDir, relative), { withFileTypes: true })) {
            (item.isFile() && item.name === ".credentials.json" ? keepEntries : removeEntries).push(join(relative, item.name));
          }
        }
        continue;
      }
      if (!opts.includeModels && MODEL_ENTRIES.has(name)) {
        keepEntries.push(name);
        continue;
      }
      removeEntries.push(name);
    }
  }

  return {
    dataDir: safeDir,
    removeEntries,
    keepEntries,
    ignoredEntries,
    clearKeyring: !opts.keepKeys,
  };
}

/** Clears the broker-owned reset blobs and MCP credentials under `--keep-keys` (exported for tests, F95). */
export function clearKeepKeysBlobs(dataDir: string): boolean {
  if (!existsSync(join(dataDir, "broker-private", "vault.enc")) && !existsSync(join(dataDir, "vault.enc"))) {
    return false;
  }
  new EncryptedVaultStore(dataDir).clearKeepKeysState();
  return true;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return printHelp();

  const plan = buildResetPlan(opts);
  const ring = keyringInfo(plan.dataDir);
  const hasKeyringItem =
    plan.clearKeyring && ring.driver ? ring.driver.loadKey(ring.service, ring.account, plan.dataDir).status === "ok" : false;
  const runtimeLogs = opts.isDefaultTarget ? listRuntimeLogs() : [];

  console.log(`\n${brandCopy().name} — Reset to state zero\n`);
  console.log(`Target data folder: ${plan.dataDir}`);

  if (plan.removeEntries.length === 0 && !hasKeyringItem && runtimeLogs.length === 0) {
    console.log("\nNothing to remove — this installation is already at state zero.");
    return;
  }

  console.log("\nWill be permanently deleted:");
  for (const name of plan.removeEntries) console.log(`  - ${join(plan.dataDir, name)}`);
  if (hasKeyringItem && ring.driver) console.log(`  - ${ring.driver.label} entry (${ring.service} / ${ring.account})`);
  for (const logFile of runtimeLogs) console.log(`  - ${logFile} (truncated/removed)`);

  if (plan.keepEntries.length) {
    console.log("\nWill be preserved:");
    for (const name of plan.keepEntries) {
      const isModel = MODEL_ENTRIES.has(name) || [...BROKER_MODEL_ENTRIES].some(cache => name === join(VAULT_DIR_NAME, cache));
      const note = isModel ? " (pass --include-models to delete too)" : " (--keep-keys)";
      console.log(`  - ${join(plan.dataDir, name)}${note}`);
    }
  }

  if (plan.ignoredEntries.length) {
    console.log("\nUnrecognized entries left untouched:");
    for (const name of plan.ignoredEntries) console.log(`  - ${join(plan.dataDir, name)}`);
  }

  console.log("\nNote: Stop the running app/dev server first so it does not write in-memory state back to disk.");

  if (opts.dryRun) {
    console.log("\nDry run complete. Nothing was deleted.");
    return;
  }

  if (!opts.yes) {
    if (!stdin.isTTY) {
      console.error("\nRefusing to wipe data without interactive confirmation. Run interactively or pass --yes.");
      process.exit(1);
    }
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await rl.question('\nType "reset" to permanently delete the items above (anything else cancels): ')).trim().toLowerCase();
      if (answer !== "reset") {
        console.log("Cancelled. No data was modified.");
        return;
      }
    } finally {
      rl.close();
    }
  }

  if (opts.keepKeys) {
    // Rotate device ID and wipe connector sign-ins, MCP tokens/endpoints, sessions, Claude link state, and broker policies even under --keep-keys (F282).
    clearKeepKeysBlobs(plan.dataDir);
  }
  for (const name of plan.removeEntries) {
    const target = join(plan.dataDir, name);
    for (let parent = dirname(target); parent !== plan.dataDir; parent = dirname(parent)) {
      if (!lstatSync(parent).isDirectory()) throw new Error("The data folder changed during reset. Start the reset again.");
    }
    rmSync(target, { recursive: true, force: true });
  }
  if (hasKeyringItem && ring.driver) {
    ring.driver.deleteKey(ring.service, ring.account, plan.dataDir);
  }
  if (opts.isDefaultTarget) clearRuntimeLogs();
  // Remove the empty data directory itself only if completely empty.
  if (existsSync(plan.dataDir) && readdirSync(plan.dataDir).length === 0) {
    rmSync(plan.dataDir, { recursive: true, force: true });
  }

  console.log("\nDone. User data has been reset to state zero.");
  console.log("Next time you start the app, open the new launch link printed in the terminal.");
}

const isDirect = process.argv[1] && resolve(process.argv[1]).endsWith("reset-data.ts");
if (isDirect) {
  main().catch((err) => {
    console.error("Reset failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
