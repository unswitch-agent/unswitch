import { formatAccountLabel } from "@shared/format";
import type { AccessLevel, ActionKind, ConnectedAccount, Connection, ConnectionState } from "@shared/types";
import { AppIcon } from "@/design/icons";
import { StatusPill, type Tone } from "@/design/ui";
import { type MessageKey, t, useT } from "@/lib/i18n";

export function activeAccountsOf(conn: Connection): ConnectedAccount[] {
  if (conn.accounts?.length) return conn.accounts.filter((a) => a.status === "active");
  if (conn.state === "ready" && conn.account) {
    return [{ id: `default:${conn.app}`, label: conn.account, status: "active", connectedAt: conn.connectedAt }];
  }
  return [];
}

export function allAccountsOf(conn: Connection): ConnectedAccount[] {
  if (conn.accounts?.length) return conn.accounts;
  if (conn.state !== "needs-setup" && conn.account) {
    return [
      {
        id: `default:${conn.app}`,
        label: conn.account,
        status: conn.state === "needs-attention" ? "needs-attention" : "active",
        connectedAt: conn.connectedAt,
      },
    ];
  }
  return [];
}

export const displayAccount = formatAccountLabel;

/** Both fully expired and partially usable hosted connectors can have accounts to repair. */
export function unavailableHostedAccounts(conn: Connection): ConnectedAccount[] {
  return conn.connector === "composio" && (conn.state === "ready" || conn.state === "needs-attention")
    ? conn.accounts?.filter(a => a.status !== "active") ?? []
    : [];
}

export function UnavailableAccounts({ accounts }: { accounts: ConnectedAccount[] }) {
  const tr = useT();
  return (
    <ul className="min-w-0 space-y-1 text-sm [overflow-wrap:anywhere]">
      {accounts.map(account => (
        <li key={account.id}>
          <span className="font-medium">{displayAccount(account)}</span>
          {" · "}{tr(account.status === "inactive" ? "connections.accountInactive" : "connections.accountNeedsAttention")}
        </li>
      ))}
    </ul>
  );
}

export function ConnectedAccountsSummary({
  conn,
  accounts,
  variant,
}: {
  conn: Connection;
  accounts: ConnectedAccount[];
  variant: "existing" | "connected";
}) {
  const tr = useT();
  if (variant === "existing") {
    if (!accounts.length) return null;
    return (
      <div className="rounded-xl border border-line bg-sunken/70 px-3.5 py-3">
        <div className="flex items-center gap-2.5">
          <AppIcon app={conn.app} size="sm" />
          <p className="text-[0.8125rem] font-semibold text-ink">{tr("connectDialog.alreadyConnectedAccounts")}</p>
        </div>
        <ul className="mt-2 space-y-1 pl-1 text-sm text-ink-2">
          {accounts.map((a) => (
            <li key={a.id} className="[overflow-wrap:anywhere]">
              • {displayAccount(a)}
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (accounts.length > 1) {
    return (
      <div className="mt-3 w-full max-w-sm rounded-xl border border-line bg-sunken/70 px-3.5 py-2.5 text-left">
        <p className="text-xs font-semibold text-ink-3">{tr("connectDialog.connectedAccounts")}</p>
        <ul className="mt-1.5 space-y-1 text-sm text-ink">
          {accounts.map((a) => (
            <li key={a.id} className="[overflow-wrap:anywhere]">
              • {displayAccount(a)}
            </li>
          ))}
        </ul>
      </div>
    );
  }
  const connectedAs = accounts[0] ? displayAccount(accounts[0]) : conn.account;
  if (!connectedAs) return null;
  return (
    <p className="mt-1 text-sm text-ink-2 [overflow-wrap:anywhere]">
      {tr("connectDialog.connectedAs")} <span className="font-medium text-ink">{connectedAs}</span>
      {conn.accountType ? ` · ${conn.accountType}` : ""}
    </p>
  );
}

const STATE_PILL: Record<ConnectionState, { tone: Tone; labelKey: MessageKey }> = {
  ready: { tone: "ok", labelKey: "connections.state.ready" },
  "needs-setup": { tone: "neutral", labelKey: "connections.state.needsSetup" },
  disabled: { tone: "neutral", labelKey: "connections.state.disabled" },
  "needs-attention": { tone: "warn", labelKey: "connections.state.needsAttention" },
};

export function ConnectionPill({ conn }: { conn: Connection }) {
  const tr = useT();
  const { tone, labelKey } = STATE_PILL[unavailableHostedAccounts(conn).length ? "needs-attention" : conn.state];
  return <StatusPill tone={tone}>{tr(labelKey)}</StatusPill>;
}

const REVIEW_KEYS: Record<ActionKind, { titleKey: MessageKey; descKey: MessageKey }> = {
  send: { titleKey: "connections.review.send.title", descKey: "connections.review.send.desc" },
  share: { titleKey: "connections.review.share.title", descKey: "connections.review.share.desc" },
  invite: { titleKey: "connections.review.invite.title", descKey: "connections.review.invite.desc" },
  delete: { titleKey: "connections.review.delete.title", descKey: "connections.review.delete.desc" },
  write: { titleKey: "connections.review.write.title", descKey: "connections.review.write.desc" },
};

export function reviewCopy(kind: ActionKind): { title: string; description: string } {
  const entry = REVIEW_KEYS[kind];
  return { title: t(entry.titleKey), description: t(entry.descKey) };
}

export function accessOptions(): { value: AccessLevel; label: string; hint: string }[] {
  return [
    { value: "read", label: t("connections.access.read"), hint: t("connections.access.readHint") },
    { value: "ask", label: t("connections.access.ask"), hint: t("connections.access.askHint") },
    { value: "write", label: t("connections.access.write"), hint: t("connections.access.writeHint") },
  ];
}

const ACCESS_KEYS: Record<AccessLevel | "off", MessageKey> = {
  off: "connections.access.off",
  read: "connections.access.read",
  ask: "connections.access.ask",
  write: "connections.access.write",
};

export const accessLabel = (level: AccessLevel | "off") => t(ACCESS_KEYS[level]);
