import { message } from "../../../shared/messages.ts";
import { commitConnectionWithdrawal, reportConnectionHealth, reconcileAccountGrants, saveConnectionDiscoveryPermissions } from "../connection-permissions.ts";
import { publishesSensitiveChange, sensitiveLabel, type SensitiveScope } from "../../../shared/sensitive-changes.ts";
import { changeAllowedWithoutReview, sensitiveDecision, standingGrant } from "../../../shared/standing-grants.ts";
// Encrypted local credential store & state synchronization for direct (non-Composio) connectors:
// IMAP/SMTP, CalDAV, iCloud, Proton Mail (via Bridge) and Yahoo Mail.
//
// Passwords and Bridge credentials stay encrypted inside vault.enc (backed by OS Keychain) and are
// NEVER written to state.json, logs, SSE events, or system prompts.

import path from "node:path";
import type { ActionKind, ConnectedAccount, DirectAppId } from "../../../shared/types.ts";
import { brandCopy } from "../../../shared/brand.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { publishExtensions } from "../../core/plugins.ts";
import type { ApprovalRequest, Review } from "../../core/tools.ts";
import { emit, save, user } from "../../store/db.ts";
import { askFirstNote, runConnection } from "../../schedules/connectors.ts";
import { applyWebCommit } from "../../store/web-permissions.ts";
import type { WebPolicyCommit } from "../../security/web-policy-ops.ts";
import { disclosesPrivateContext, reviewsSearchText, sourceForAccount } from "../access.ts";
import { changeNeedsReadReview } from "../read-policy.ts";
import { buildReadDisclosure } from "../review-card.ts";
import { formatAccountLabel, summarizeAccounts } from "../composio/status.ts";

import { isDirectApp } from "../../../shared/types/connections.ts";
export { isDirectApp };

export interface DirectAccountSecret {
  id: string;
  app: DirectAppId;
  mailProvider?: import("../../../shared/direct-servers.ts").MailProvider;
  calendarProvider?: import("../../../shared/calendar-providers.ts").CalendarProvider;
  calendarUsername?: string;
  macCalendar?: { title: string; source: string };
  caldavUrl?: string;
  /** Email address or Apple/Yahoo/Proton account identifier. */
  email?: string;
  /** App-specific password or Proton Mail Bridge password. */
  password?: string;
  /** Public IMAP hostname or local Proton Bridge address. */
  imapHost?: string;
  /** Public IMAP uses TLS on 993. Proton Bridge defaults to 1143. */
  imapPort?: number;
  /** Public PEM certificate exported by the local Proton Bridge. */
  bridgeCertificate?: string;
  /** Public SMTP hostname or local Proton Bridge address. */
  smtpHost?: string;
  /** Public SMTP uses TLS on 465 or STARTTLS on 587. Proton Bridge defaults to 1025. */
  smtpPort?: number;
  /** Resolved synced folder path for icloud-drive. */
  folderPath?: string;
  /** Optional user label/alias (e.g. "Work", "Personal"). */
  alias?: string;
  connectedAt: number;
}

const ACCOUNT_TYPE: Record<DirectAppId, string> = {
  "icloud-mail": "Direct IMAP/SMTP",
  "icloud-calendar": "Direct CalDAV",
  "icloud-drive": "Synced local folder (sandboxed)",
  "proton-mail": "Proton Mail Bridge (local)",
  "yahoo-mail": "Direct IMAP/SMTP",
  "imap-mail": "Direct IMAP/SMTP",
  "caldav-calendar": "Direct CalDAV",
  "mac-calendar": "Apple Calendar",
  dropbox: "Dropbox sign-in",
};

/** Non-secret metadata mirror when running under the outside Vault Broker (stored passwords are never returned to the runtime; newly entered enrollment passwords pass through the runtime once to reach the broker). */
let brokerDirectCache: DirectAccountSecret[] = [];
let accountRefresh = 0;
let directBrokerVaultLocked = false;

/** Refreshes non-secret direct account metadata from the outside Vault Broker. Returns false when the vault is locked. */
export async function syncDirectAccountsFromBroker(): Promise<boolean> {
  const refresh = ++accountRefresh;
  type Metadata = Pick<DirectAccountSecret, "id" | "app" | "email" | "folderPath" | "caldavUrl" | "calendarProvider" | "macCalendar" | "alias" | "connectedAt">;
  let rows: Metadata[];
  try {
    rows = await getBrokerClient().call<Metadata[]>("direct.listAccounts");
  } catch (err) {
    if (err instanceof Error && /vault is locked/i.test(err.message)) {
      directBrokerVaultLocked = true;
      return false;
    }
    throw err;
  }
  if (refresh !== accountRefresh) return true;
  directBrokerVaultLocked = false;
  brokerDirectCache = rows.map((r) => ({
    id: r.id,
    app: r.app,
    ...(r.email ? { email: r.email } : {}),
    ...(r.macCalendar ? { macCalendar: r.macCalendar } : {}),
    ...(r.caldavUrl ? { caldavUrl: r.caldavUrl } : {}),
    ...(r.calendarProvider ? { calendarProvider: r.calendarProvider } : {}),
    ...(r.folderPath ? { folderPath: r.folderPath } : {}),
    ...(r.alias ? { alias: r.alias } : {}),
    connectedAt: r.connectedAt,
  }));
  return true;
}

function readAllSecrets(): DirectAccountSecret[] {
  return brokerDirectCache;
}

export function listDirectSecrets(app?: DirectAppId): DirectAccountSecret[] {
  const all = readAllSecrets();
  return app ? all.filter((s) => s.app === app) : all;
}

export function secretLabel(secret: DirectAccountSecret): string {
  if (secret.macCalendar) return secret.macCalendar.title + " (" + secret.macCalendar.source + ")";
  if (secret.email) return secret.email;
  if (secret.folderPath) {
    const base = path.basename(secret.folderPath);
    return base === "com~apple~CloudDocs" ? "iCloud Drive" : base || secret.folderPath;
  }
  return secret.id;
}

export function secretDisplayLabel(secret: DirectAccountSecret): string {
  return formatAccountLabel({ label: secretLabel(secret), alias: secret.alias });
}

function toPublicAccount(secret: DirectAccountSecret): ConnectedAccount {
  return {
    id: secret.id,
    label: secretLabel(secret),
    ...(secret.alias ? { alias: secret.alias } : {}),
    status: "active",
    connectedAt: secret.connectedAt,
  };
}

/** Syncs non-secret direct connection metadata from vault.enc onto state.connections. */
export function syncDirectConnections(userId: string, onlyApp?: DirectAppId): void {
  if (directBrokerVaultLocked) return;
  const state = user(userId);
  const allSecrets = readAllSecrets();
  let changed = false;

  let permissionsChanged = false;
  for (const conn of state.connections) {
    if (!isDirectApp(conn.app) || conn.uninstalled) continue;
    if (onlyApp && conn.app !== onlyApp) continue;
    const prevState = conn.state;
    const prevStanding = conn.standing.length;
    const prevClock = conn.accountReadClock;
    const secrets = allSecrets.filter((s) => s.app === conn.app);
    const accounts = secrets.map(toPublicAccount);
    reconcileAccountGrants(conn, accounts);
    if (secrets[0]) {
      conn.webProtectionInstalled = true;
      conn.live = true;
      reportConnectionHealth(conn, "ready");
      conn.accounts = accounts;
      conn.account = summarizeAccounts(accounts);
      conn.accountType = ACCOUNT_TYPE[conn.app];
      conn.attention = undefined;
      conn.connectedAt ??= secrets[0].connectedAt;
      changed = true;
    } else if (conn.state !== "needs-setup" || conn.accounts?.length || conn.account) {
      conn.live = false;
      reportConnectionHealth(conn, "needs-setup");
      conn.accounts = undefined;
      conn.account = undefined;
      conn.accountType = undefined;
      conn.attention = undefined;
      conn.connectedAt = undefined;
      changed = true;
    }
    if (conn.state !== prevState || conn.standing.length !== prevStanding || conn.accountReadClock !== prevClock) {
      permissionsChanged = true;
      changed = true;
    }
  }

  if (changed) {
    emit(userId, { type: "connections", connections: state.connections });
    publishExtensions(userId);
    if (permissionsChanged) saveConnectionDiscoveryPermissions();
    else save();
  }
}

export async function upsertDirectSecretAsync(
  userId: string,
  entry: Omit<DirectAccountSecret, "id" | "connectedAt"> & { id?: string },
): Promise<DirectAccountSecret> {
  const saved = await getBrokerClient().call<{
    id: string;
    app: DirectAppId;
    email?: string;
    folderPath?: string;
    alias?: string;
    connectedAt: number;
  }>("direct.upsertAccount", {
    ...entry,
    ...(entry.app === "icloud-drive"
      ? { folderMode: user(userId).connections.find((c) => c.app === entry.app)?.access === "read" ? "read" : "write" }
      : {}),
  });
  await syncDirectAccountsFromBroker();
  syncDirectConnections(userId, entry.app);
  return {
    id: saved.id,
    app: saved.app,
    ...(saved.email ? { email: saved.email } : {}),
    ...(saved.folderPath ? { folderPath: saved.folderPath } : {}),
    ...(saved.alias ? { alias: saved.alias } : {}),
    connectedAt: saved.connectedAt,
  };
}

export async function setDirectAccountAliasAsync(
  userId: string,
  app: DirectAppId,
  accountId: string,
  rawAlias: string,
): Promise<boolean> {
  const { updated } = await getBrokerClient().call<{ updated: boolean }>("direct.setAlias", {
    app,
    accountId,
    alias: rawAlias,
  });
  if (updated) {
    await syncDirectAccountsFromBroker();
    syncDirectConnections(userId, app);
  }
  return updated;
}

export async function removeDirectAccountAsync(userId: string, app: DirectAppId, accountId: string): Promise<boolean> {
  let removed = false;
  try {
    const res = await getBrokerClient().call<{ removed: boolean }>("direct.removeAccount", { app, accountId });
    removed = res.removed;
    return removed;
  } finally {
    if (await syncDirectAccountsFromBroker().catch(() => false)) {
      syncDirectConnections(userId, app);
      if (removed && listDirectSecrets(app).length === 0) {
        const state = user(userId);
        const conn = state.connections.find((c) => c.app === app);
        if (conn && !conn.uninstalled) {
          commitConnectionWithdrawal(conn, "disconnect");
          emit(userId, { type: "connections", connections: state.connections });
          publishExtensions(userId);
        }
      }
    }
  }
}

export async function removeAllDirectAccountsAsync(userId: string, app: DirectAppId, uninstallToken?: string): Promise<void> {
  try {
    const res = await getBrokerClient().call<{ ok: boolean; removed: number; webCommit?: WebPolicyCommit }>("direct.removeAll", {
      app,
      ...(uninstallToken ? { uninstallToken } : {}),
    });
    if (res?.webCommit) applyWebCommit(userId, res.webCommit);
  } finally {
    if (await syncDirectAccountsFromBroker().catch(() => false)) {
      syncDirectConnections(userId, app);
    }
  }
}

export async function clearAllDirectSecretsAsync(): Promise<void> {
  accountRefresh++;
  brokerDirectCache = [];
  await getBrokerClient().call("direct.clearAll");
}

/** Resolves one or more matching accounts for a direct tool call. */
export function resolveDirectAccounts(
  app: DirectAppId,
  appName: string,
  accountRef: unknown,
  opts: { requireSingle?: boolean } = {},
): DirectAccountSecret[] {
  const secrets = listDirectSecrets(app);
  if (!secrets.length) throw new Error(`${appName} is not connected yet.`);

  const ref = typeof accountRef === "string" ? accountRef.trim() : "";
  if (ref) {
    const needle = ref.toLowerCase();
    const matches = secrets.filter(
      (s) =>
        s.id.toLowerCase() === needle ||
        s.alias?.toLowerCase() === needle ||
        s.email?.toLowerCase() === needle ||
        secretLabel(s).toLowerCase() === needle ||
        secretDisplayLabel(s).toLowerCase() === needle,
    );
    if (matches.length === 0) {
      const available = secrets.map(secretDisplayLabel).join(", ");
      throw new Error(`No connected ${appName} account matched “${ref}”. Available accounts: ${available}.`);
    }
    const matched = matches[0];
    if (matches.length !== 1 || !matched) {
      const available = matches.map((s) => `${secretDisplayLabel(s)} (${s.id})`).join(", ");
      throw new Error(`Multiple ${appName} accounts matched “${ref}” (${available}). Pass the exact account ID.`);
    }
    return [matched];
  }

  if (secrets.length === 1) return secrets;
  if (opts.requireSingle) {
    const available = secrets.map(secretDisplayLabel).join(", ");
    throw new Error(`Multiple ${appName} accounts are connected (${available}). Pass the account parameter to specify which one to use.`);
  }
  return secrets;
}

export function touchDirectUsed(userId: string, app: DirectAppId): void {
  const conn = user(userId).connections.find((c) => c.app === app);
  if (conn) {
    conn.lastUsedAt = Date.now();
    save();
  }
}

/** Resolve the same accounts as the direct reader. A bulk mailbox lookup can touch several. */
export function directAccountReads(app: DirectAppId, operation: string, args: Record<string, unknown>, selection: "all" | "first" | "single") {
  const accounts = resolveDirectAccounts(app, app, args.account, { requireSingle: selection === "single" });
  return (selection === "first" ? accounts.slice(0, 1) : accounts).map(account => ({
    app, accountId: account.id, connectedAt: account.connectedAt, label: secretDisplayLabel(account), operation, args,
  }));
}

/** A change can also inspect account data while locating or editing its target. */
export function directChangeReads(userId: string, app: DirectAppId, operation: string, args: Record<string, unknown>) {
  const conn = user(userId).connections.find((c) => c.app === app);
  if (!conn || conn.uninstalled || conn.state !== "ready" || conn.access === "read") return [];
  return changeNeedsReadReview(conn) ? directAccountReads(app, operation, args, "single") : [];
}

/** Source identifiers touched by a direct connector call (account-qualified for cross-account isolation). */
export function directSources(app: DirectAppId, accountRef?: unknown, selection: "all" | "first" | "single" = "all"): string[] {
  try {
    const accounts = resolveDirectAccounts(app, app, accountRef, { requireSingle: selection === "single" });
    const list = selection === "first" ? accounts.slice(0, 1) : accounts;
    return list.map((a) => sourceForAccount(app, a.id));
  } catch {
    return [app];
  }
}

export function checkedDirectConnection(userId: string, app: DirectAppId, change: boolean) {
  const conn = user(userId).connections.find(c => c.app === app);
  const appName = conn?.name ?? app;
  const brandName = brandCopy().name;
  if (!conn || conn.uninstalled || (conn.state !== "ready" && conn.state !== "disabled")) {
    return { outcome: "refuse" as const, reason: `${appName} is not connected yet in ${brandName}. The user can connect it under Connections.` };
  }
  if (conn.state === "disabled") {
    return { outcome: "refuse" as const, reason: `${appName} is turned off in ${brandName}. The user can turn it back on under Connections.` };
  }
  if (change && conn.access === "read") {
    return { outcome: "refuse" as const, reason: `${appName} is set to read only in ${brandName}, so nothing was changed there. The user can change that under Connections.` };
  }
  return { outcome: "allow" as const, conn };
}

/** Shared access-level and approval-card gate for direct connector tools. */
export function reviewDirectAction(
  userId: string,
  app: DirectAppId,
  kind: ActionKind | null,
  buildRequest?: () => ApprovalRequest,
  opts: {
    forceAsk?: boolean;
    /** This provider write carries user-authored content for disclosure review. */
    sendsContent?: boolean;
    /** True when the outgoing payload includes uninspectable binary bytes. */
    opaqueContent?: boolean;
    sensitive?: SensitiveScope[];
    privateDataRead?: boolean;
    privateSources?: Iterable<string>;
    searchArgs?: Record<string, unknown>;
    userRequestText?: string;
    accountId?: string;
    /** A scheduled run follows its own choice for this app, which can be stricter than chat. */
    scheduled?: boolean;
  } = {},
): Review {
  const checked = checkedDirectConnection(userId, app, !!kind);
  if (checked.outcome === "refuse") return checked;
  const conn = runConnection(user(userId), checked.conn, opts);
  const appName = conn.name;
  const targetSource = sourceForAccount(app, opts.accountId);

  const trustedDisclosure = conn.disclosurePolicy === "trust";

  if (!kind) {
    // Account selection stays local. Only the other arguments can go to this provider.
    const { account: _selection, ...outgoing } = opts.searchArgs ?? {};
    const generated = !trustedDisclosure && reviewsSearchText(targetSource, outgoing, opts.userRequestText);
    if (generated && [...(opts.privateSources ?? [])].some(source => source !== targetSource)) {
      const readCard = buildReadDisclosure({ app, targetName: appName, actionLabel: "Search this account",
        account: conn.accounts?.filter(a => a.status === "active" && (!opts.accountId || a.id === opts.accountId)).map(a => a.label).join(", ") || undefined, args: outgoing }, user(userId).settings.locale);
      return {
        outcome: "ask", directEffect: "read",
        request: {
          ...readCard,
          noAlways: false,
          disclosureTrustTarget: { kind: "connection", app, label: appName },
        },
      };
    }
    return { outcome: "allow", directEffect: "read", readOnly: true, sendsContent: generated };
  }

  const disclosure = !trustedDisclosure && disclosesPrivateContext(publishesSensitiveChange(opts.sensitive) ? "share" : kind, targetSource, opts.privateSources, Boolean(opts.privateDataRead));
  const sensitive = opts.sensitive && sensitiveDecision(conn, opts.accountId, opts.sensitive);
  const grant = sensitive ? undefined : standingGrant(conn, kind, opts.accountId);
  const actionAllowed = sensitive ? sensitive.allowed : changeAllowedWithoutReview(conn, kind, opts.accountId);
  if (!opts.forceAsk && !disclosure && actionAllowed) {
    // Fail-closed default: every direct write carries user/chat content for disclosure inspection
    // unless a caller explicitly opts out.
    return { outcome: "allow", directEffect: kind, sendsContent: opts.sendsContent ?? true, ...(opts.opaqueContent ? { opaqueContent: true } : {}) };
  }
  if (!buildRequest) return { outcome: "refuse", reason: "This action could not be prepared for review." };

  const request = buildRequest();
  if (opts.sensitive?.length) request.actionScopes = opts.sensitive;
  const locale = user(userId).settings.locale;
  if (!sensitive) request.fields.push(...askFirstNote(user(userId), app, locale, opts));
  for (const scope of opts.sensitive ?? []) request.fields.push({
    label: message(locale, "connector.review.sensitive"), value: sensitiveLabel(scope, locale),
  });
  const missing = !opts.forceAsk && !request.noAlways && sensitive?.missing.length ? sensitive.missing.map(g => ({ app, ...g })) : undefined;
  const offered = !grant || actionAllowed || opts.forceAsk || request.noAlways ? undefined : { app, ...grant };
  // An allowed change is checked before it leaves, so a card that can save this change must run the same check first.
  const sendsContent = opts.sendsContent ?? (missing || offered ? true : undefined);
  if (disclosure) {
    const grantableAction = sensitive ? sensitive.allowed || sensitive.missing.length > 0 : Boolean(actionAllowed || grant);
    const canTrustDisclosure = !opts.forceAsk && !request.noAlways && grantableAction;
    return {
      outcome: "ask", directEffect: kind, sendsContent, sensitiveGrants: missing, grant: offered, ...(opts.opaqueContent ? { opaqueContent: true } : {}),
      request: {
        ...request,
        noAlways: !canTrustDisclosure,
        ...(canTrustDisclosure
          ? { disclosureTrustTarget: { kind: "connection", app, label: appName } }
          : { oneTimeReason: "ungrantable-action" }),
        fields: [...request.fields, { label: message(locale, "connector.review.why"), value: message(locale, "connector.review.shareChat") }],
      },
    };
  }
  return {
    outcome: "ask", directEffect: kind,
    sendsContent,
    ...(opts.opaqueContent ? { opaqueContent: true } : {}),
    sensitiveGrants: missing,
    request: opts.forceAsk || (!grant && !sensitive?.missing.length) ? { ...request, noAlways: true, oneTimeReason: "ungrantable-action" } : request,
    grant: offered,
  };
}
