import type { OtherApp } from "../../../shared/types.ts";

/** Builds a chat-scoped grant key bound to the Other app's current enrollment (`seenAt`) and optional account selector. */
export function otherAppChatGrantKey(other: Pick<OtherApp, "id" | "access" | "seenAt">, account?: string): string | undefined {
  if (other.access !== "ask" || !(other.seenAt > 0) || other.id === "composio_search") return undefined;
  const acct = account?.trim().toLowerCase() || null;
  return JSON.stringify(["other-app", other.id, acct, other.seenAt]);
}

export function parseOtherAppChatGrant(key: string): { id: string; account: string | null; seenAt: number } | undefined {
  try {
    const value = JSON.parse(key);
    if (
      Array.isArray(value) &&
      value.length === 4 &&
      value[0] === "other-app" &&
      typeof value[1] === "string" &&
      value[1].length > 0 &&
      (value[2] === null || typeof value[2] === "string") &&
      typeof value[3] === "number" &&
      Number.isFinite(value[3]) &&
      value[3] > 0
    ) {
      return { id: value[1], account: value[2], seenAt: value[3] };
    }
  } catch {
    // Ignore unrelated grant formats in chat.readGrants.
  }
  return undefined;
}
