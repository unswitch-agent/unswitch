import { CALENDAR_INVITE_SENSITIVE_ONLY_APPS, STANDING_GRANT_KINDS } from "./connector-policy-tables.mjs";
import { sensitiveChanges, supportsWholeAccount, validSensitiveScope, type SensitiveScope } from "./sensitive-changes.ts";
import type { AccountReadGrant, ActionKind, AppId, Connection, SensitiveGrant, StandingGrant } from "./types.ts";

/** Action-wide standing grant kinds. Sensitive changes always need their own explicit scope. */
export const isStandingGrantKind = (kind: ActionKind): boolean => STANDING_GRANT_KINDS.includes(kind);

function isCalendarInviteSensitiveOnly(app: AppId, kind: ActionKind): boolean {
  return kind === "invite" && CALENDAR_INVITE_SENSITIVE_ONLY_APPS.includes(app);
}

const PLACEHOLDER_ACCOUNT_ID = /^(?:default|acct|alias):/;

export function sameAccountRead(a: AccountReadGrant, b: AccountReadGrant): boolean {
  return a.accountId === b.accountId && a.connectedAt === b.connectedAt && a.providerScope === b.providerScope;
}

/** Match only the provider identity, never a local alias or an unresolved default. */
export function liveAccountReadGrants(conn: Connection, raw: unknown): AccountReadGrant[] {
  if (!Array.isArray(raw) || conn.uninstalled || conn.disconnected ||
      (conn.readPolicy !== "each" && conn.readPolicy !== "chat")) return [];
  const grants: AccountReadGrant[] = [];
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== "object") continue;
    const { accountId, connectedAt, providerScope } = candidate;
    if (typeof accountId !== "string" || !accountId || PLACEHOLDER_ACCOUNT_ID.test(accountId) ||
        !Number.isSafeInteger(connectedAt) || connectedAt <= 0 ||
        (providerScope !== undefined && (typeof providerScope !== "string" || !providerScope))) continue;
    const matches = conn.accounts?.filter(a => a.status === "active" && a.connectedAt === connectedAt &&
      (conn.connector === "direct" ? a.id : a.composioId) === accountId);
    if (matches?.length !== 1) continue;
    const grant = { accountId, connectedAt, ...(providerScope === undefined ? {} : { providerScope }) };
    if (!grants.some(g => sameAccountRead(g, grant))) grants.push(grant);
  }
  return grants;
}

export function standingGrant(conn: Connection | undefined, kind: ActionKind, selector?: string, sensitive?: SensitiveScope): StandingGrant | undefined {
  if (!conn || conn.state !== "ready" || conn.uninstalled || conn.disconnected || conn.access === "read") return;
  if (sensitive !== undefined) {
    if (!validSensitiveScope(conn.app, sensitive) || sensitiveChanges[sensitive.effect].kind !== kind) return;
  } else if (!isStandingGrantKind(kind) || isCalendarInviteSensitiveOnly(conn.app, kind) || conn.access !== "ask" || !conn.reviewActions.includes(kind)) {
    return;
  }
  const matches = conn.accounts?.filter(a => a.status === "active" && (!selector || a.id === selector || a.composioId === selector));
  const account = matches?.length === 1 ? matches[0] : undefined;
  if (!account) return;
  const { connectedAt } = account;
  // Require a verified provider account identity (direct account id or Composio connectedAccountId), never synthetic placeholders.
  const accountId = conn.connector === "direct" ? account.id : account.composioId;
  if (!accountId || PLACEHOLDER_ACCOUNT_ID.test(accountId)) return;
  if (!connectedAt || !Number.isSafeInteger(connectedAt) || connectedAt <= 0) return;
  return { kind, accountId, connectedAt, ...(sensitive ? { sensitive: { effect: sensitive.effect, target: sensitive.target } } : {}) };
}

export function sameStandingGrant(a: StandingGrant, b: StandingGrant): boolean {
  return a?.kind === b.kind && a.accountId === b.accountId && a.connectedAt === b.connectedAt &&
    a.sensitive?.effect === b.sensitive?.effect && a.sensitive?.target === b.sensitive?.target;
}

export function hasStandingGrant(conn: Connection | undefined, grant: StandingGrant | undefined): boolean {
  return !!grant && !!conn?.standing.some(saved => sameStandingGrant(saved, grant));
}

/** Broad write access covers ordinary edits. Invitations need their own explicit account grant. */
export function changeAllowedWithoutReview(conn: Connection, kind: ActionKind, account?: string): boolean {
  if (!isStandingGrantKind(kind)) return false;
  return (kind === "write" && conn.access === "write") || hasStandingGrant(conn, standingGrant(conn, kind, account));
}

export function liveStandingGrants(conn: Connection, values: unknown): StandingGrant[] {
  if (!Array.isArray(values)) return [];
  const live: StandingGrant[] = [];
  for (const value of values) {
    if (!value || typeof value !== "object" || typeof value.accountId !== "string" || !value.accountId) continue;
    const verified = standingGrant(conn, value.kind, value.accountId, value.sensitive);
    if (!verified || !sameStandingGrant(value, verified)) continue;
    if (!live.some(g => sameStandingGrant(g, verified))) live.push(verified);
  }
  return live;
}

/** An unresolved destination can never match a whole-account permission. */
export function sensitiveDecision(conn: Connection, account: string | undefined, scopes: readonly SensitiveScope[]) {
  const missing: SensitiveGrant[] = [];
  if (!scopes.length) return { allowed: false, missing };
  for (const scope of scopes) {
    const kind = sensitiveChanges[scope.effect].kind;
    const grant = standingGrant(conn, kind, account, scope);
    if (!grant || (sensitiveChanges[scope.effect].targeted && scope.target === null)) return { allowed: false, missing: [] };
    const wholeAccount = supportsWholeAccount(scope.effect) ? { ...grant, sensitive: { ...scope, target: null } } : undefined;
    if (hasStandingGrant(conn, grant) || (wholeAccount && hasStandingGrant(conn, wholeAccount))) continue;
    if (!missing.some(item => sameStandingGrant(item, grant))) {
      missing.push({ ...grant, sensitive: { effect: scope.effect, target: scope.target } });
    }
  }
  return { allowed: missing.length === 0, missing };
}
