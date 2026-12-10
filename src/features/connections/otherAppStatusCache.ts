import type { OtherAppStatusResult } from "@shared/types";
import { useApp } from "@/lib/store";

/**
 * Merges live Composio "Other apps" statuses into store state while preserving
 * previously observed account lists/counts when a follow-up active check omits details.
 */
export function mergeOtherAppStatuses(updates: Record<string, OtherAppStatusResult>): void {
  if (!Object.keys(updates).length) return;
  const prev = useApp.getState().otherAppStatuses ?? {};
  let next: Record<string, OtherAppStatusResult> | null = null;
  for (const [id, res] of Object.entries(updates)) {
    if (res.status === "unknown") continue;
    const existing = prev[id];
    const nextAccounts = res.accounts?.length
      ? res.accounts
      : res.status === "active" && existing?.status === "active"
        ? existing.accounts
        : undefined;
    const nextCount = nextAccounts?.length
      ? Math.max(res.accountCount ?? 0, nextAccounts.length)
      : res.accountCount ?? (res.status === "active" && existing?.status === "active" ? existing.accountCount : undefined);
    const nextEntry: OtherAppStatusResult = {
      id,
      connected: res.status === "active",
      status: res.status,
      ...(nextCount !== undefined ? { accountCount: nextCount } : {}),
      ...(nextAccounts?.length ? { accounts: nextAccounts } : {}),
    };
    if (
      existing &&
      existing.status === nextEntry.status &&
      existing.connected === nextEntry.connected &&
      existing.accountCount === nextEntry.accountCount &&
      (existing.accounts?.join(",") ?? "") === (nextEntry.accounts?.join(",") ?? "")
    ) {
      continue;
    }
    if (!next) next = { ...prev };
    next[id] = nextEntry;
  }
  if (next) useApp.getState().set({ otherAppStatuses: next });
}
