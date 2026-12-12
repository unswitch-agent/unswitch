import type { Connection } from "./types.ts";

export const COMPOSIO_ACCOUNT_ID_RE = /^ca_[a-zA-Z0-9_-]{1,64}$/;

export function verifiedStorageAccount(id: string | undefined, connectedAt: number | undefined) {
  return !!id && COMPOSIO_ACCOUNT_ID_RE.test(id) && !!connectedAt && Number.isSafeInteger(connectedAt) && connectedAt > 0;
}

type StorageRule = NonNullable<Connection["attachmentStorage"]>[number];
export const sameStorage = (a: StorageRule, b: StorageRule) =>
  a.accountId === b.accountId && a.connectedAt === b.connectedAt && a.policy === b.policy;

export function liveAttachmentStorage(conn: Connection, raw: unknown): StorageRule[] {
  if (!Array.isArray(raw) || !["gmail", "outlook", "google-drive"].includes(conn.app)) return [];
  return (conn.accounts ?? []).flatMap(account => {
    const accountId = account.composioId, connectedAt = account.connectedAt;
    if (account.status !== "active" || !accountId || !connectedAt || !verifiedStorageAccount(accountId, connectedAt)) return [];
    const matches = raw.filter(g => g?.accountId === accountId && g.connectedAt === connectedAt);
    if (!matches.length) return [];
    const policy = matches.length === 1 && matches[0].policy === "allow" ? "allow" : "block";
    return [{ accountId, connectedAt, policy }];
  });
}
