import type { Connection } from "./types.ts";

export const COMPOSIO_ACCOUNT_ID_RE = /^ca_[a-zA-Z0-9_-]{1,64}$/;

export type AttachmentStorageApp = "gmail" | "outlook" | "google-drive";

const STORAGE_HANDLE_PREFIX: Record<AttachmentStorageApp, string> = {
  gmail: "gmail_",
  outlook: "outlook_",
  "google-drive": "googledrive_",
};
const BUILTIN_HANDLE_SHAPE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const ALL_CAPS_TOOL_SLUG_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

export function isAttachmentStorageApp(app: string): app is AttachmentStorageApp {
  return app === "gmail" || app === "outlook" || app === "google-drive";
}

/** Matches either a canonical `ca_*` connected-account ID or a toolkit-scoped built-in handle (e.g. `gmail_*`). */
export function isVerifiedStorageAccountId(id: string | undefined, app?: AttachmentStorageApp): id is string {
  if (typeof id !== "string" || !id || id !== id.trim()) return false;
  if (COMPOSIO_ACCOUNT_ID_RE.test(id)) return true;
  if (!BUILTIN_HANDLE_SHAPE_RE.test(id) || ALL_CAPS_TOOL_SLUG_RE.test(id)) return false;
  const lower = id.toLowerCase();
  const prefixes = app ? [STORAGE_HANDLE_PREFIX[app]] : Object.values(STORAGE_HANDLE_PREFIX);
  return prefixes.some(prefix => lower.startsWith(prefix) && lower.length > prefix.length);
}

export function verifiedStorageAccount(
  id: string | undefined,
  connectedAt: number | undefined,
  app?: AttachmentStorageApp,
) {
  return isVerifiedStorageAccountId(id, app) && !!connectedAt && Number.isSafeInteger(connectedAt) && connectedAt > 0;
}

type StorageRule = NonNullable<Connection["attachmentStorage"]>[number];
export const sameStorage = (a: StorageRule, b: StorageRule) =>
  a.accountId === b.accountId && a.connectedAt === b.connectedAt && a.policy === b.policy;

export function liveAttachmentStorage(conn: Connection, raw: unknown): StorageRule[] {
  if (!Array.isArray(raw) || !isAttachmentStorageApp(conn.app)) return [];
  const app = conn.app;
  return (conn.accounts ?? []).flatMap(account => {
    const accountId = account.composioId, connectedAt = account.connectedAt;
    if (account.status !== "active" || !accountId || !connectedAt || !verifiedStorageAccount(accountId, connectedAt, app)) return [];
    const matches = raw.filter(g => g?.accountId === accountId && g.connectedAt === connectedAt);
    if (!matches.length) return [];
    const policy = matches.length === 1 && matches[0].policy === "allow" ? "allow" : "block";
    return [{ accountId, connectedAt, policy }];
  });
}
