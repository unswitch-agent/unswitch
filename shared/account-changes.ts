// What an "Always allow" choice for account changes says: one account, and the listed changes only.
import { CALENDAR_INVITE_SENSITIVE_ONLY_APPS, STANDING_GRANT_KINDS } from "./connector-policy-tables.mjs";
import { isRecord } from "./record.ts";
import { sensitiveChanges, validSensitiveScope, type SensitiveScope } from "./sensitive-changes.ts";
import { APP_IDS, type ActionKind, type AppId } from "./types/policy-primitives.ts";

export interface AccountChange { kind: ActionKind; sensitive?: Pick<SensitiveScope, "effect" | "target"> }
/** The account is an opaque digest. Provider handles never travel on a card. */
export interface AccountChanges {
  app: AppId; fingerprint: string; connectedAt?: number; changes: AccountChange[];
  /** Every change listed also covers enabled scheduled tasks, and the card said so. Without it, only the routine edits do. */
  schedules?: true;
}

/** A plain change with no permission of its own, such as marking mail as read. Chats and scheduled tasks share one choice for these. */
export const isRoutineEdit = (change: { kind: ActionKind; sensitive?: unknown }): boolean => change.kind === "write" && !change.sensitive;

const only = (value: Record<string, unknown>, ...keys: string[]) => Object.keys(value).every(key => keys.includes(key));

export function validAccountChange(app: AppId, value: unknown): value is AccountChange {
  if (!isRecord(value) || !only(value, "kind", "sensitive")) return false;
  const { kind, sensitive } = value;
  if (sensitive === undefined) return STANDING_GRANT_KINDS.some(standing => standing === kind) &&
    !(kind === "invite" && CALENDAR_INVITE_SENSITIVE_ONLY_APPS.includes(app));
  return isRecord(sensitive) && only(sensitive, "effect", "target") && validSensitiveScope(app, sensitive) && sensitiveChanges[sensitive.effect].kind === kind;
}

export function isAccountChanges(value: unknown): value is AccountChanges {
  if (!isRecord(value) || !only(value, "app", "fingerprint", "connectedAt", "changes", "schedules")) return false;
  const app = APP_IDS.find(id => id === value.app);
  return !!app && typeof value.fingerprint === "string" && /^[a-f0-9]{64}$/.test(value.fingerprint) &&
    (value.connectedAt === undefined || Number.isSafeInteger(value.connectedAt)) && (value.schedules === undefined || value.schedules === true) &&
    Array.isArray(value.changes) && value.changes.length > 0 && value.changes.length <= 100 && value.changes.every(change => validAccountChange(app, change));
}
