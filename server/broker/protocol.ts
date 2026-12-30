import type { ClaudeInvocation } from "./claude-invocation.ts";
import type { CredentialPlace } from "../disclosure/credential-place.ts";
import type { LocalRefusal } from "../models/local-refusals.ts";
import { sameSecret } from "../security/same-secret.ts";
import type { DispatchPermission } from "../../shared/dispatch-permissions.ts";

export { sameSecret };

// Wire protocol & host-pinning policy for the Vault Broker & Sandbox Supervisor.
//
// Security invariant:
// - ZERO methods on this protocol return raw secrets, API keys, passwords, OAuth tokens, or master keys.
// - Every HTTP proxy credential ID is pinned to an immutable allowlist of destination origins/hosts.
// - All traffic runs over one private channel: a socket pair the broker creates and hands to the
//   runtime as an inherited descriptor when it starts it. There is no listening socket, no socket
//   file and no token, so there is nothing for any other process to find or connect to.

export const BROKER_ROLE_ENV = "UNSWITCH_ROLE";
/** The descriptor the runtime inherits its end of the broker channel on (the first one after stdio). */
export const BROKER_CHANNEL_FD = 3;

export const MAX_BROKER_FRAME_BYTES = 64 * 1024 * 1024;
/** Stable, path-free failure sent by spawn.start before the guest is running. */
export const WORK_VOLUME_UNAVAILABLE = "Could not verify encrypted child storage.";

/** Stable refusals for an automatic run. The first can be saved for the task. The second always needs a person.
 * The first stays private, so nothing can refuse a permission that can be saved without naming it. */
const TASK_PERMISSION_REQUIRED = "Run this task manually to approve this permission first.";
export const PERSON_REQUIRED = "This operation requires a person to approve it.";
export const PERMISSION_DECLINED = "Permission declined or expired.";

/** The only way to refuse a permission that can be saved. It always names the choice that would have covered the request. */
export class TaskPermissionRequired extends Error {
  constructor(readonly permission: DispatchPermission) { super(TASK_PERMISSION_REQUIRED); }
}

/** `permission` is the choice the vault can still save. An adapter that replaced the error lost it. */
export type TaskRefusal = { by: "person" } | { by: "permission"; permission?: DispatchPermission };
export function taskRefusal(error: Error): TaskRefusal | undefined {
  if (error instanceof TaskPermissionRequired) return { by: "permission", permission: error.permission };
  if (error.message === TASK_PERMISSION_REQUIRED) return { by: "permission" };
  if (error.message === PERSON_REQUIRED) return { by: "person" };
}

/** Fixed broker wording, never server text. A connector must not report these as a failed connection. */
export function isPermissionRefusal(error: unknown): error is Error {
  return error instanceof Error && [TASK_PERMISSION_REQUIRED, PERSON_REQUIRED, PERMISSION_DECLINED].includes(error.message);
}

/** Non-secret runtime flags that may be read/written via `vault.getFlag` / `vault.setFlag`. */
export const ALLOWED_VAULT_FLAGS = new Set(["claude-code:linked"]);

export const AUXILIARY_PURPOSES = ["local-comparison", "local-review", "schedule-draft", "skill-draft", "compaction", "memory", "online-ocr", "desktop-intent"] as const;
export type AuxiliaryPurpose = typeof AUXILIARY_PURPOSES[number];

/** Why the vault process stopped a request a child made to its model provider. Never the text that matched. */
export interface BlockedRequest {
  kind: Extract<LocalRefusal, "secret_blocked" | "content_unchecked">;
  place?: CredentialPlace;
}

export type BrokerFrame =
  | { type: "req"; id: number; method: string; params?: Record<string, unknown>; authority?: string; unattended?: boolean; task?: string; chatId?: string; purpose?: AuxiliaryPurpose }
  | { type: "authority_check"; authority: string; nonce: string }
  | { type: "authority_result"; nonce: string; allowed: boolean }
  | { type: "abort"; id: number }
  | { type: "answer"; id: number; answer: string }
  | { type: "event"; id: number; event: unknown }
  | { type: "res"; id: number; ok: true; result?: unknown }
  | { type: "res"; id: number; ok: false; error: string; refused?: DispatchPermission }
  | { type: "child_data"; childId: string; stream: "stdout" | "stderr"; b64: string }
  | { type: "child_exit"; childId: string; code: number | null; signal: string | null; error?: string; blocked?: BlockedRequest }
  | { type: "child_stdin"; childId: string; b64?: string; eof?: boolean }
  | { type: "child_kill"; childId: string; signal?: string }
  | { type: "host_event"; event: "fastforward_hotkey" | "hardware_escape" | "observation_activity" | "permissions_changed"; payload?: Record<string, unknown> }
  | { type: "lan_proxy_config"; config: { httpsPort: number; proxySecret: string; hostname: string } | null }
  | { type: "shutdown" };

/**
 * Wire request sent by the sandboxed runtime to `spawn.start`.
 * Contains ONLY untrusted parameters the runtime asks for; broker-owned paths, deny lists,
 * environments, and private directories live exclusively on `ApprovedSpawn` in `spawn-policy.ts`.
 */
export type SandboxSpawnRequest =
  | { kind: "native-observer"; action: "run" | "status" | "accessibility" | "screen-recording" | "input-monitoring" | "setup-prompts" }
  | { kind: "run-guest" }
  | { kind: "document-worker" }
  | {
      kind: "file-worker";
      grants: { path: string; mode: "read" | "write" }[];
      configJson: string;
      /** Broker-verified built-in Notes workspace (`<DATA_DIR>/notes`), isolated from shared folders. */
      builtinNotes?: boolean;
    }
  | {
      kind: "stdio-mcp";
      serverId?: string;
      command: string;
      args: string[];
    }
  | {
      kind: "claude-code";
      invocation: ClaudeInvocation;
    }
  | {
      kind: "ml-worker";
      workerPath: string;
      configJson: string;
      cacheDir: string;
      extraWriteDirs?: string[];
    }
  | {
      kind: "computer-use";
      args: string[];
      desktopScope?: string;
      /** Single-use broker-issued token confirming one committing desktop action. */
      commitToken?: string;
      /** When paired with a valid `commitToken`, auto-approves further commit pauses for this app in this chat session. */
      allowSessionCommit?: boolean;
      env?: { AGENT_DESKTOP_SESSION?: string };
    };
