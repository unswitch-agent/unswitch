// Each listed permission is a specific, versioned promise. New effects start with no grants.
import { labelsForLocale } from "./messages.ts";
import { normalizeRecipientEmail, parseSafeRecipients } from "./mail-address.ts";
import type { ActionKind, AppId } from "./types/policy-primitives.ts";

const mail = ["gmail", "outlook", "icloud-mail", "yahoo-mail", "proton-mail", "imap-mail"] as const;
const directMail = ["icloud-mail", "yahoo-mail", "proton-mail", "imap-mail"] as const;
const calendars = ["google-calendar", "icloud-calendar", "caldav-calendar"] as const;
interface Change {
  apps: readonly AppId[];
  kind: ActionKind;
  targeted: boolean;
  /** True when the permission must always name a specific target (never whole-account `target: null`). */
  targetRequired?: true;
  publishes?: true;
}

export const sensitiveChanges = {
  calendarPublish: { publishes: true, apps: [...calendars, "mac-calendar"], kind: "share", targeted: true },
  calendarPublic: { publishes: true, apps: ["google-calendar"], kind: "share", targeted: true },
  calendarInvite: { publishes: true, apps: calendars, kind: "invite", targeted: true },
  calendarPresence: { publishes: true, apps: ["google-calendar"], kind: "write", targeted: true },
  calendarGuestEdit: { publishes: true, apps: ["google-calendar"], kind: "share", targeted: true },
  calendarUpdate: { publishes: true, apps: ["icloud-calendar", "caldav-calendar", "mac-calendar"], kind: "write", targeted: true },
  calendarDelete: { publishes: true, apps: ["icloud-calendar", "caldav-calendar", "mac-calendar"], kind: "delete", targeted: true },
  sendMail: { publishes: true, apps: mail, kind: "send", targeted: true, targetRequired: true },
  draft: { apps: ["gmail", "outlook"], kind: "write", targeted: false },
  folderDraft: { publishes: true, apps: directMail, kind: "write", targeted: true },
  moveMail: { publishes: true, apps: directMail, kind: "share", targeted: true },
  junkMail: { publishes: true, apps: directMail, kind: "delete", targeted: true },
  trashMail: { publishes: true, apps: directMail, kind: "delete", targeted: true },
  deleteMail: { apps: mail, kind: "delete", targeted: false },
  labelFilter: { apps: ["gmail"], kind: "write", targeted: false },
  shareRead: { publishes: true, apps: ["google-drive", "onedrive"], kind: "share", targeted: true },
  shareEdit: { publishes: true, apps: ["google-drive", "onedrive"], kind: "share", targeted: true },
  orgViewLink: { publishes: true, apps: ["onedrive"], kind: "share", targeted: true },
  orgEditLink: { publishes: true, apps: ["onedrive"], kind: "share", targeted: true },
  publicViewLink: { publishes: true, apps: ["onedrive"], kind: "share", targeted: true },
  publicEditLink: { publishes: true, apps: ["onedrive"], kind: "share", targeted: true },
  removeContent: { apps: ["google-docs", "google-slides"], kind: "delete", targeted: true },
  restorePage: { publishes: true, apps: ["notion"], kind: "share", targeted: true },
  archivePage: { apps: ["notion"], kind: "delete", targeted: true },
} as const satisfies Record<string, Change>;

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
  return scope.target === null ? text : text + " · " + scope.target;
}

export function publishesSensitiveChange(scopes: readonly SensitiveScope[] | undefined) {
  return scopes?.some(scope => "publishes" in sensitiveChanges[scope.effect]) === true;
}
