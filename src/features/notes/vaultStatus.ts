import type { NotesWorkspace } from "@shared/types";

export const vaultIssueHints = {
  permission: "notes.vaultPermissionHint",
  unavailable: "notes.vaultUnavailableHint",
  timeout: "notes.vaultTimeoutHint",
  sandbox: "folders.sandboxBlockedTitle",
} as const satisfies Record<NonNullable<NotesWorkspace["vaultIssue"]>, string>;
