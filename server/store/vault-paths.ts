// Where the vault lives on disk.
//
// The encrypted vault and its key file sit in one folder of their own inside the data folder,
// `broker-private`. The sandboxed runtime works in the data folder but is denied that one folder
// as a whole. Top-level files in `dataDir` are never adopted into `broker-private`, so a
// compromised runtime can never plant files in `dataDir` to influence the broker vault.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { brokerDirectory, privateDir } from "./private.ts";
import { RETIRED_PLUGIN_BLOBS } from "./retired-plugins.ts";

export const VAULT_DIR_NAME = "broker-private";
export const TELEGRAM_VAULT_KEY = "telegram:bot";
export const SLACK_CHANNEL_VAULT_KEY = "slack-channel:bot";
export const OPENBUDGET_VAULT_KEY = "openbudget:oauth";
export const CLAWCALL_VAULT_KEY = "clawcall:auth";
export const CLAWCALL_INBOUND_STATE_KEY = "clawcall:inbound-state";
/** Signed "Always allow" choices for account changes. */
export const CHANGE_GRANTS_KEY = "policy:changes:v1";
export const VAULT_FILES = ["vault.enc", "vault.key", "vault.key.dpapi", "pending-removals.json"] as const;
export const VAULT_TEMP_FILES = ["vault.key.tmp", "vault.enc.tmp", "vault.enc.rollback", "vault.enc.rollback.retired"] as const;
export const VAULT_PRIVATE_FILES = [...VAULT_FILES] as const;
export const VAULT_ALL_FILES = [...VAULT_PRIVATE_FILES, ...VAULT_TEMP_FILES] as const;

/**
 * Shared keep-keys reset policy (F282): blobs and credential prefixes ALWAYS removed during a
 * reset (both UI "Start over" without "forget keys" and CLI `reset-data --keep-keys`).
 * Preserves model API keys/OAuth tokens, plugin keys (ElevenLabs/Garmin/Oura), and Claude CLI
 * credentials while wiping connector sign-ins (Composio, Telegram, OpenBudget, direct mail/calendar), MCP tokens/endpoints,
 * browser sessions, Claude link state, device ID, and broker policies.
 */
export const KEEP_KEYS_RESET_BLOBS = [
  "runtime:device-id",
  "runtime:sessions",
  "hosted-browser:cookies:v1",
  "hosted-browser:storage:v1",
  "hosted-browser:logins:v1",
  "claude-code:linked",
  "composio:oauth",
  OPENBUDGET_VAULT_KEY,
  TELEGRAM_VAULT_KEY,
  SLACK_CHANNEL_VAULT_KEY,
  CLAWCALL_VAULT_KEY,
  CLAWCALL_INBOUND_STATE_KEY,
  ...RETIRED_PLUGIN_BLOBS,
  "direct:accounts",
  "policy:web-rules:v1",
  "policy:web-scopes:v1",
  "policy:web-disclosure:v1",
  "policy:web-disclosure:v2",
  "policy:dispatch:v1",
  "policy:dispatch:v2",
  CHANGE_GRANTS_KEY,
  "policy:web-connector-exceptions:v1",
  "policy:web-installed-apps:v1",
  "policy:host-meta:v1",
] as const;

export const KEEP_KEYS_CLEAR_CREDENTIAL_PREFIXES = ["mcp:", "mcp_endpoint:", "mcp_env:"] as const;

/**
 * The vault folder for `dataDir`, created 0700 (outside the runtime sandbox's reach).
 */
export function vaultDir(dataDir: string): string {
  const dir = join(dataDir, VAULT_DIR_NAME);
  if (!existsSync(dataDir)) privateDir(dataDir);
  brokerDirectory(dir);
  return dir;
}

/**
 * Path of a vault file (`vault.enc`, `vault.key`, `vault.key.dpapi`) for `dataDir`. Only a path:
 * nothing is created or touched, so the sandboxed runtime, which is denied the folder, can name it
 * without touching it. Whoever opens the vault calls `vaultDir` first.
 */
export function vaultFile(dataDir: string, name: (typeof VAULT_FILES)[number]): string {
  return join(dataDir, VAULT_DIR_NAME, name);
}
