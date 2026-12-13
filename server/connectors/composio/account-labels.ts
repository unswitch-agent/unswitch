import { message } from "../../../shared/messages.ts";
import type { ConnectedAccount, Connection } from "../../../shared/types.ts";
import { formatAccountLabel } from "../../../shared/format.ts";
import { isBuiltInToolkitHandle } from "./toolkits.ts";

export { formatAccountLabel };

export const DEFAULT_ACCOUNT_LABEL = "Connected through Composio";

export function opaqueAccountLabel(label: string, providerId?: string): boolean {
  return (
    label === DEFAULT_ACCOUNT_LABEL ||
    /^ca_[\w-]+$/i.test(label) ||
    isBuiltInToolkitHandle(label) ||
    (label === providerId && !label.includes("@"))
  );
}

export function summarizeAccounts(accounts: ConnectedAccount[] | undefined): string | undefined {
  const active = (accounts ?? []).filter(a => a.status === "active");
  return active.length ? active.map(formatAccountLabel).join(", ") : undefined;
}

/** Assign display names after matching provider identities. Keep each number through reordered syncs. */
export function refreshAccountLabels(conn: Connection, locale: string): void {
  if (conn.connector !== "composio") return;
  if (!conn.accounts?.length && conn.account && opaqueAccountLabel(conn.account)) {
    // A summary-only legacy account has no verified provider selector.
    conn.accounts = [{ id: `default:${conn.app}`, label: DEFAULT_ACCOUNT_LABEL,
      status: conn.state === "needs-attention" ? "needs-attention" : "active", connectedAt: conn.connectedAt }];
  }
  if (!conn.accounts?.length) return;
  let highest = conn.accounts.reduce((max, a) => Math.max(max, a.fallbackNumber ?? 0), 0);
  for (const account of conn.accounts) {
    if (!account.fallbackNumber && !opaqueAccountLabel(account.label, account.composioId)) continue;
    const number = account.fallbackNumber ??= ++highest;
    const suffix = number === 1 ? "" : ` ${number}`;
    account.label = message(locale, "connector.account.fallback", { app: conn.name, suffix });
  }
  conn.account = summarizeAccounts(conn.accounts) ||
    conn.accounts.filter(a => a.status === "needs-attention").map(formatAccountLabel).join(", ") || undefined;
}
