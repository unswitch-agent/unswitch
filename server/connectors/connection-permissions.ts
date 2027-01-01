import { defaultAppReadPolicy } from "../store/seed.ts";
import { emit, LOCAL_USER, savePermissions, user, type UserState } from "../store/db.ts";
import { scheduledReadChoice, setScheduledReadChoice } from "../schedules/connectors.ts";
import type { AppId, ConnectedAccount, Connection, ConnectionState } from "../../shared/types.ts";
import { liveAttachmentStorage, sameStorage } from "../../shared/attachment-storage.ts";
import { liveAccountReadGrants, sameAccountRead, sameStandingGrant } from "../../shared/standing-grants.ts";
import { invalidatePendingSends, permissionRevision } from "../security/permission-revision.ts";
import { commitPermission } from "../store/permission-commit.ts";

/** Bind live and scheduled reviews to the same policy and account enrollments. */
export function connectionPolicyBinding(c: Connection) {
  return [c.app, permissionRevision(c), c.state, c.userDisabled, c.access, c.disconnected, c.uninstalled,
    c.standing, c.attachmentStorage, c.disclosurePolicy, c.readPolicy, c.readPolicyRevision, c.accountReadGrants,
    c.accounts?.map(a => [a.id, a.composioId, a.connectedAt, a.readRevision, a.status, a.alias, a.label])];
}

/** Always allow is saved for each hosted account, so the page has to name the ones that are connected now. Others have none to name. */
export function namesConnectedAccounts(conn: Connection, named: unknown): boolean {
  const active = conn.accounts?.flatMap(a => a.status === "active" && a.composioId ? [a.composioId] : []) ?? [];
  const ids: unknown = named ?? [];
  return Array.isArray(ids) && ids.length === active.length && active.every(id => ids.includes(id));
}

export function connectionIsOff(conn: Connection): boolean {
  return Boolean(conn.userDisabled || conn.uninstalled || conn.disconnected || conn.state === "disabled");
}

/** Provider discovery can report account health. Only the explicit Settings switch changes userDisabled. */
export function reportConnectionHealth(conn: Connection, health: Exclude<ConnectionState, "disabled">) {
  // Adopt the legacy combined setting before replacing the health value.
  if (conn.state === "disabled") conn.userDisabled = true;
  conn.state = conn.userDisabled && health === "ready" ? "disabled" : health;
}

export function setConnectionEnabled(conn: Connection, enabled: boolean) {
  if (!enabled && conn.state !== "disabled") {
    conn.readPolicyRevision = (conn.readPolicyRevision ?? 0) + 1;
    invalidatePendingSends(conn);
  }
  const next: Partial<Connection> = { userDisabled: !enabled, recoveryHold: undefined, state: enabled ? "ready" : "disabled" };
  commitPermission(conn, next, enabled ? {} : next);
}

/** Only explicit enrollment may restore an installation withdrawn by the user. */
export function installConnection(conn: Connection, state?: UserState) {
  if (state) resolveRetainedHostedConnector(state, conn, false);
  if (!conn.uninstalled && !conn.disconnected && conn.webProtectionInstalled) return;
  commitPermission(conn, { uninstalled: false, disconnected: undefined, webProtectionInstalled: true });
}

type Policy = Pick<Connection, "access" | "readPolicy" | "accountReadGrants" | "disclosurePolicy" | "standing" | "attachmentStorage">;

const ACCESS_ORDER = ["read", "ask", "write"] as const;
const READ_ORDER = ["each", "chat", "allow"] as const;

/** True when a connector is installed and actively connected, so policy increases may be saved. */
export function canWidenConnectionPolicy(conn: Connection): boolean {
  return !conn.uninstalled && !conn.disconnected && conn.live !== false && conn.state !== "needs-setup";
}

/** True when `patch` widens any permission on `conn` (access, read policy, disclosure trust, or added standing grants). */
export function isPolicyIncrease(conn: Connection, patch: Partial<Policy>): boolean {
  if (patch.access !== undefined && ACCESS_ORDER.indexOf(patch.access) > ACCESS_ORDER.indexOf(conn.access ?? "ask")) return true;
  if (patch.readPolicy !== undefined && READ_ORDER.indexOf(patch.readPolicy) > READ_ORDER.indexOf(conn.readPolicy ?? "allow")) return true;
  if (patch.accountReadGrants?.some(g => !conn.accountReadGrants?.some(old => sameAccountRead(old, g)))) return true;
  if (patch.disclosurePolicy === "trust" && conn.disclosurePolicy !== "trust") return true;
  if (patch.attachmentStorage && (
    patch.attachmentStorage.some(g => g.policy === "allow" && !conn.attachmentStorage?.some(old => sameStorage(old, g))) ||
    conn.attachmentStorage?.some(g => g.policy === "block" && !patch.attachmentStorage?.some(next => sameStorage(next, g)))
  )) return true;
  if (patch.standing !== undefined && patch.standing.some(g => !conn.standing.some(old => sameStandingGrant(old, g)))) return true;
  return false;
}

export function commitConnectionPolicy(conn: Connection, patch: Partial<Policy>) {
  const next = { access: conn.access, readPolicy: conn.readPolicy, disclosurePolicy: conn.disclosurePolicy, standing: conn.standing, attachmentStorage: conn.attachmentStorage, ...patch };
  const restrictions: Partial<Policy> = {
    standing: conn.standing.filter(g => next.standing.some(n => sameStandingGrant(g, n))),
  };
  if (ACCESS_ORDER.indexOf(next.access ?? "ask") <= ACCESS_ORDER.indexOf(conn.access ?? "ask")) restrictions.access = next.access;
  if (READ_ORDER.indexOf(next.readPolicy ?? "allow") <= READ_ORDER.indexOf(conn.readPolicy ?? "allow")) restrictions.readPolicy = next.readPolicy;
  if (next.disclosurePolicy !== "trust") restrictions.disclosurePolicy = next.disclosurePolicy;
  if (next.readPolicy !== conn.readPolicy) {
    conn.readPolicyRevision = (conn.readPolicyRevision ?? 0) + 1;
    if (conn.accountReadGrants?.length) next.accountReadGrants = [];
  }
  if (next.accountReadGrants) {
    const retained = (conn.accountReadGrants ?? []).filter(g => next.accountReadGrants?.some(n => sameAccountRead(g, n)));
    restrictions.accountReadGrants = retained;
    // Invalidate queued calls without erasing separate chat grants on other accounts.
    if (retained.length < (conn.accountReadGrants?.length ?? 0)) invalidatePendingSends(conn);
  }
  if (patch.attachmentStorage) {
    const retained = (conn.attachmentStorage ?? []).filter(g => g.policy === "block" || patch.attachmentStorage?.some(n => sameStorage(n, g)));
    restrictions.attachmentStorage = [...retained, ...patch.attachmentStorage.filter(g => g.policy === "block" && !retained.some(r => sameStorage(r, g)))];
    invalidatePendingSends(conn);
  }
  if (next.access !== conn.access || next.disclosurePolicy !== conn.disclosurePolicy ||
      JSON.stringify(next.standing) !== JSON.stringify(conn.standing)) invalidatePendingSends(conn);
  commitPermission(conn, next, restrictions);
}

/** Called before the HTTP listener opens. A fresh runtime file or missing connector row cannot establish consent for retained accounts. */
export async function recoverAccountPolicy(
  state: UserState,
  retained: { direct: string[]; hosted: boolean; hostedApps?: string[]; locked: boolean },
  signOut: () => Promise<void>,
) {
  if (state.checkRetainedAccounts) {
    for (const conn of state.connections) {
      if (retained.locked || retained.direct.includes(conn.app) || (retained.hosted && conn.connector === "composio")) {
        conn.userDisabled = true;
        if (conn.state === "ready") conn.state = "disabled";
      }
    }
    // Keep the recovery marker until both owners have committed. A crash can safely retry either step.
    savePermissions();
    if (retained.locked) return;
    if (retained.hosted) await signOut();
    commitPermission(state, { checkRetainedAccounts: undefined, checkRetainedConnectors: undefined });
    return;
  }
  const missing = state.checkRetainedConnectors;
  if (!missing?.length) return;
  const unresolved: AppId[] = [];
  const changes = new Map<Connection, Partial<Connection>>();
  for (const app of missing) {
    const conn = state.connections.find(c => c.app === app);
    if (!conn) continue;
    const known = retained.locked ? undefined : conn.connector === "direct"
      ? retained.direct.includes(app) : retained.hosted ? retained.hostedApps?.includes(app) : false;
    if (known === undefined) unresolved.push(app);
    const change = recoveryDecision(conn, known);
    if (change) changes.set(conn, change);
  }
  if (changes.size || unresolved.length !== missing.length) commitRecovery(state, unresolved, changes);
}

// Apply restrictions to the original row immediately. Releasing a tentative hold is a staged increase.
function recoveryDecision(conn: Connection, retained: boolean | undefined): Partial<Connection> | undefined {
  if (retained === false) {
    if (!conn.recoveryHold) return;
    return { userDisabled: false, recoveryHold: undefined, state: conn.state === "disabled" ? "needs-setup" : conn.state };
  }
  if (retained === undefined && connectionIsOff(conn)) return;
  conn.recoveryHold = retained ? undefined : true;
  conn.userDisabled = true;
  if (conn.state === "ready") conn.state = "disabled";
  return { recoveryHold: conn.recoveryHold };
}

function commitRecovery(state: UserState, remaining: AppId[], changes: Map<Connection, Partial<Connection>>) {
  // Save the marker and every row in one transaction. Preserve the row objects held by live permission checks.
  const connections = state.connections;
  const nextConnections = connections.map(conn => changes.has(conn) ? { ...conn, ...changes.get(conn) } : conn);
  commitPermission(state, { connections: nextConnections, checkRetainedConnectors: remaining.length ? remaining : undefined });
  for (const [conn, patch] of changes) Object.assign(conn, patch);
  state.connections = connections;
}

/** Complete this connector only when the provider returned its own enrollment status. */
export function resolveRetainedHostedConnector(state: UserState, conn: Connection, hasRetainedAccount: boolean): boolean {
  const missing = state.checkRetainedConnectors;
  if (!missing?.includes(conn.app)) return false;
  const change = recoveryDecision(conn, hasRetainedAccount);
  commitRecovery(state, missing.filter(app => app !== conn.app), new Map(change ? [[conn, change]] : []));
  return true;
}

/** Reads and standing changes follow the exact account enrollment, including replacements with the same ID. */
export function reconcileAccountGrants(conn: Connection, accounts: ConnectedAccount[]) {
  const active = accounts.filter(a => a.status === "active");
  const same = (a: ConnectedAccount, id: string | undefined, joined: number | undefined) => a.id === id && a.connectedAt === joined;
  const previous = (conn.accounts ?? []).filter(a => a.status === "active");
  if (previous.some(old => !active.some(a => same(a, old.id, old.connectedAt)))) conn.accountReadClock = (conn.accountReadClock ?? 0) + 1;
  for (const account of active) {
    const old = previous.find(a => same(a, account.id, account.connectedAt));
    const revision = old ? old.readRevision : conn.accountReadClock;
    if (revision) account.readRevision = revision;
  }
  if (conn.attachmentStorage) conn.attachmentStorage = liveAttachmentStorage({ ...conn, accounts }, conn.attachmentStorage);
  if (conn.accountReadGrants) conn.accountReadGrants = liveAccountReadGrants({ ...conn, accounts }, conn.accountReadGrants);
  conn.standing = conn.standing.filter(g => active.some(a => same(a, g.accountId, g.connectedAt)));
}

export function withdrawConnection(conn: Connection, reason: "uninstall" | "disconnect" | "sign-out") {
  if (reason === "uninstall") {
    conn.uninstalled = true;
    conn.disconnected = undefined;
    conn.webProtectionInstalled = false;
  } else if (reason === "disconnect" && conn.connector !== "direct") conn.disconnected = true;
  reportConnectionHealth(conn, "needs-setup");
  conn.live = false;
  conn.access = reason === "sign-out" && conn.access === "read" ? "read" : "ask";
  if (reason !== "sign-out") conn.readPolicy = defaultAppReadPolicy(conn.app);
  conn.standing = [];
  conn.attachmentStorage = undefined;
  conn.accountReadGrants = undefined;
  conn.disclosurePolicy = undefined;
  conn.accounts = conn.account = conn.accountType = conn.attention = undefined;
  conn.connectedAt = conn.lastUsedAt = undefined;
  conn.readPolicyRevision = (conn.readPolicyRevision ?? 0) + 1;
  invalidatePendingSends(conn);
}

/** Withdraws a connection and persists the restricted state atomically through `commitPermission`. */
export function commitConnectionWithdrawal(conn: Connection, reason: "uninstall" | "disconnect" | "sign-out"): void {
  const draft: Connection = { ...conn };
  withdrawConnection(draft, reason);
  invalidatePendingSends(conn);
  const patch: Partial<Connection> = {
    uninstalled: draft.uninstalled,
    disconnected: draft.disconnected,
    webProtectionInstalled: draft.webProtectionInstalled,
    userDisabled: draft.userDisabled,
    state: draft.state,
    live: draft.live,
    access: draft.access,
    readPolicy: draft.readPolicy,
    standing: draft.standing,
    attachmentStorage: draft.attachmentStorage,
    accountReadGrants: draft.accountReadGrants,
    disclosurePolicy: draft.disclosurePolicy,
    accounts: draft.accounts,
    account: draft.account,
    accountType: draft.accountType,
    attention: draft.attention,
    connectedAt: draft.connectedAt,
    lastUsedAt: draft.lastUsedAt,
    readPolicyRevision: draft.readPolicyRevision,
  };
  commitPermission(conn, patch, patch);
  // The scheduled read choice was made for this account. The next one starts by following chat.
  const state = user(LOCAL_USER);
  if (state.connections.includes(conn) && scheduledReadChoice(state, conn.app) !== "inherit") {
    setScheduledReadChoice(state, conn.app, "inherit");
    emit(LOCAL_USER, { type: "settings", settings: state.settings });
  }
}

/** Persists a batch of discovered connection state/account changes made via `connection-permissions.ts` helpers. */
export function saveConnectionDiscoveryPermissions(): void {
  savePermissions();
}
