// How the vault describes a permission to a person. The enrolled account behind it never leaves the broker.
import { randomUUID } from "node:crypto";
import type { DispatchPermission } from "../../shared/dispatch-permissions.ts";
import { isRecord } from "../../shared/record.ts";
import { showInvisible } from "../connectors/review-card.ts";
import { digest, type Scope } from "./read-scopes.ts";

// Keep authentication handles out of the public API and distinguish accounts of the same provider.
function accountLabel(account: unknown): string {
  if (Array.isArray(account)) return account.map(accountLabel).join(", ");
  if (!isRecord(account)) return "";
  if (typeof account.fingerprint === "string") {
    return [account.app, "#" + account.fingerprint.slice(0, 10), account.selector].filter(Boolean).join(" · ");
  }
  const label = account.owner ?? account.operation ?? account.app;
  const id = account.account ?? account.id;
  return [label, id === "Provider default" ? id : id && "#" + digest(id).slice(0, 10), account.selector].filter(Boolean).join(" · ");
}

export function visibleScope(scope: Scope, task?: string, operation?: string): DispatchPermission {
  const visible = (s: string) => showInvisible(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    ch => "⟨U+" + ch.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0") + "⟩");
  const account = [accountLabel(scope.account), operation].filter(Boolean).join(" · ");
  const permission = {
    id: randomUUID(), provider: visible(scope.provider), category: visible(scope.category), purpose: visible(scope.purpose),
    ...(scope.model ? { model: visible(scope.model) } : {}), ...(account ? { account: visible(account) } : {}),
    ...(task ? { task: task.split(".")[0] } : {}),
  };
  if (JSON.stringify(permission).length > 3000) throw new Error("Permission scope too large. Split this request.");
  return permission;
}
