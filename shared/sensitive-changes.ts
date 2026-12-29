// Each listed permission is a specific, versioned promise. New effects start with no grants.
import { SENSITIVE_CHANGES } from "./connector-policy-tables.mjs";
import { labelsForLocale } from "./messages.ts";
import { normalizeRecipientEmail, parseSafeRecipients } from "./mail-address.ts";
import type { ActionKind, AppId } from "./types/policy-primitives.ts";

interface Change {
  apps: readonly AppId[];
  kind: ActionKind;
  targeted: boolean;
  /** True when the permission must always name a specific target (never whole-account `target: null`). */
  targetRequired?: true;
  publishes?: true;
}

export const sensitiveChanges = SENSITIVE_CHANGES satisfies Record<string, Change>;

export type SensitiveChange = keyof typeof sensitiveChanges;
export interface SensitiveScope {
  effect: SensitiveChange;
  target: string | null;
  /** Optional trusted server-authored label safe to read aloud in voice mode (never raw model-supplied IDs, `F261`). */
  spokenTarget?: string | null;
}
export function supportedChanges(app: AppId): SensitiveChange[] {
  return (Object.keys(sensitiveChanges) as SensitiveChange[]).filter(key => (sensitiveChanges[key].apps as readonly AppId[]).includes(app));
}
export function supportsWholeAccount(effect: SensitiveChange): boolean {
  return !("targetRequired" in sensitiveChanges[effect] && sensitiveChanges[effect].targetRequired);
}
export function validSensitiveScope(app: AppId, scope: unknown): scope is SensitiveScope {
  if (!scope || typeof scope !== "object" || !("effect" in scope) || typeof scope.effect !== "string" ||
      !Object.hasOwn(sensitiveChanges, scope.effect) || !("target" in scope)) return false;
  const effect = scope.effect as SensitiveChange;
  if (!supportedChanges(app).includes(effect)) return false;
  if (scope.target === null) return supportsWholeAccount(effect);
  if (!sensitiveChanges[effect].targeted || typeof scope.target !== "string" ||
      scope.target.length > 2048 || !scope.target.trim() || /[\p{Cc}\p{Cf}]/u.test(scope.target)) return false;
  if (effect === "sendMail") return normalizeRecipientEmail(scope.target) === scope.target;
  return true;
}
/** Resolves normalized per-recipient `sendMail` scopes across To/CC/BCC fields. Returns [] if any recipient is missing or invalid. */
export function recipientSendScopes(fields: readonly unknown[]): SensitiveScope[] {
  const recipients = new Set<string>();
  try {
    for (const raw of fields) {
      if (raw === undefined || raw === null || raw === "") continue;
      for (const mailbox of parseSafeRecipients(raw, "recipients", false)) {
        const normalized = normalizeRecipientEmail(mailbox.address);
        if (!normalized) return [];
        recipients.add(normalized);
        if (recipients.size > 100) return [];
      }
    }
  } catch {
    return [];
  }
  if (!recipients.size) return [];
  return [...recipients].sort().map(target => ({ effect: "sendMail" as const, target }));
}
export function sensitiveEffectLabel(effect: SensitiveChange, locale: string) {
  return labelsForLocale(locale)[`connector.sensitive.${effect}`];
}
export function sensitiveLabel(scope: SensitiveScope, locale: string) {
  const text = sensitiveEffectLabel(scope.effect, locale);
  if (scope.target === null) return text;
  // The Mac names an event by a fingerprint, which nobody can read. The card's full request still shows it.
  const event = (scope.effect === "calendarUpdate" || scope.effect === "calendarDelete") && /^[0-9a-f]{64}$/.test(scope.target);
  return text + " · " + (event ? labelsForLocale(locale)["connector.sensitive.thisEvent"] : scope.target);
}

export function publishesSensitiveChange(scopes: readonly SensitiveScope[] | undefined) {
  return scopes?.some(scope => "publishes" in sensitiveChanges[scope.effect]) === true;
}
