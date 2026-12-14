import type { AppId } from "../../../shared/types.ts";
import type { Review } from "../../core/tools.ts";
import { user } from "../../store/db.ts";
import { appForSlug, VERIFIED_SEARCH_READS, type JudgeOptions, type PlannedCall } from "../access.ts";
import { formatAccountLabel } from "./account-labels.ts";
import { accountSelectorRefusal, activeAccounts, hasMixedAccountStatus } from "./account-routing.ts";
import { sheetAccountRefusal } from "./sheet-account-history.ts";

function matchingActiveAccounts(userId: string, app: AppId | undefined, rawAccount: string | undefined) {
  const conn = user(userId).connections.find(c => c.app === app);
  return { hasAccounts: activeAccounts(conn).length > 0, matches: rawAccount ? activeAccounts(conn, rawAccount) : [] };
}

export function findConnectedAccount(userId: string, app: AppId | undefined, rawAccount: string | undefined) {
  const { matches } = matchingActiveAccounts(userId, app, rawAccount);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Resolves a canonical active account ID for cross-account source scoping (even when only one account is connected). */
export function resolveSourceAccountId(userId: string, app: AppId | undefined, rawAccount: string | undefined): string | undefined {
  if (!app) return undefined;
  const conn = user(userId).connections.find((c) => c.app === app);
  const active = activeAccounts(conn);
  if (!active.length) return rawAccount?.trim() || undefined;
  if (!rawAccount) return active.length === 1 && !hasMixedAccountStatus(conn) ? active[0]?.composioId : undefined;
  const matched = findConnectedAccount(userId, app, rawAccount);
  return matched ? (matched.composioId || matched.id) : undefined;
}

/** Formats an account identifier for human review cards and activity rows. */
export function resolveAccountLabel(userId: string, app: AppId | undefined, rawAccount: string | undefined): string | undefined {
  const matched = findConnectedAccount(userId, app, resolveSourceAccountId(userId, app, rawAccount));
  return matched?.composioId ? formatAccountLabel(matched) : rawAccount ?? (app ? "Composio default account" : undefined);
}

export function refuseInvalidAccountSelectors(userId: string, calls: PlannedCall[], opts: JudgeOptions): Review | undefined {
  const state = user(userId);
  for (const call of calls) {
    if (VERIFIED_SEARCH_READS.has(call.slug.toUpperCase()) && call.account) {
      return { outcome: "refuse", retryable: true, reason: "Search tools do not accept an account selector." };
    }
    const app = appForSlug(call.slug, state.knownComposioToolkits);
    if (app && !call.account) {
      const conn = state.connections.find((c) => c.app === app);
      if (conn?.app === "google-sheets" && opts.chatId) {
        const refusal = sheetAccountRefusal(state, opts.chatId, call, conn);
        if (refusal) return refusal;
      }
      if (activeAccounts(conn).length > 1 || hasMixedAccountStatus(conn)) {
        const refusal = accountSelectorRefusal("missing", conn);
        return { outcome: "refuse", reason: refusal.reason, ...(refusal.retryable ? { retryable: true } : {}) };
      }
    }
    if (app && call.account) {
      const conn = state.connections.find((c) => c.app === app);
      const { hasAccounts, matches } = matchingActiveAccounts(userId, app, call.account);
      if (!hasAccounts && [...(opts.privateSources ?? [])].length) {
        return { outcome: "refuse", reason: "This account identifier could not be verified. Refresh Connections and confirm the intended account." };
      }
      if (hasAccounts && (matches.length !== 1 || (hasMixedAccountStatus(conn) && !matches[0]?.composioId))) {
        const refusal = matches.length > 1
          ? accountSelectorRefusal("ambiguous", conn, matches)
          : accountSelectorRefusal("unmatched", conn);
        return { outcome: "refuse", reason: refusal.reason, ...(refusal.retryable ? { retryable: true } : {}) };
      }
    }
  }
  return undefined;
}
