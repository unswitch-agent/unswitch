// What a Save click on a stopped automatic run hands to the vault.
import type { AccountChanges } from "./account-changes.ts";
import type { DispatchPermission } from "./dispatch-permissions.ts";
import type { PluginReadPolicyKey } from "./consent-registry.ts";
import type { ReadAccess, ScheduleApproval } from "./types.ts";

export type StopEvidence =
  | { refused: DispatchPermission }
  | { readAccess: ReadAccess }
  | { changeAccess: AccountChanges }
  | { budgetRead: PluginReadPolicyKey }
  | Record<string, never>;

/**
 * The browser signs this and the runtime compares it with the stop on screen, so both keep the same choice.
 * A saved choice that only one of them knew would stop the next run again. An empty result means that the
 * runtime alone enforces the permission. A new offer kind does not compile until it says which one it is.
 */
export function stopEvidence({ refused, remember: offer, readAccess, changeAccess }: ScheduleApproval): StopEvidence {
  if (refused) return { refused };
  switch (offer?.kind) {
    case "account-read-auto":
      // The files worker owns iCloud Drive's folder, so the vault never reviews it.
      return readAccess && offer.app !== "icloud-drive" ? { readAccess } : {};
    case "standing":
    case "sensitive":
      return changeAccess && offer.app !== "icloud-drive" ? { changeAccess } : {};
    case "health-read-auto":
      return { readAccess: { app: offer.target.provider, duration: "chat", ...(offer.target.scheduled ? { scheduled: true } : {}) } };
    case "plugin-read-auto":
      // The other plugins with a read policy never run on a schedule.
      return offer.target.pluginId === "openbudget" ? { budgetRead: offer.target.policyKey } : {};
    // The vault's own choice covers a whole model, whatever the content. A run that got this far already has it.
    case "model-disclosure":
    // The vault reviews this again where it happens, and names what it still needs.
    case "attachment-storage":
    // Only the runtime checks these.
    case "disclosure-trust":
    case "folder-write":
    // A run nobody watches cannot save these.
    case "browser-site":
    case "web-scope":
    case "other-app-chat":
    case undefined:
      return {};
    default:
      return offer satisfies never;
  }
}
