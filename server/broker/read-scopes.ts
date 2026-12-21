// The broker derives both sides of a grant from the same enrollment. Never use
// a tool name, URL, alias, query, or UI label as the identity of an account.
import type { ReadReceipt } from "../../shared/dispatch-permissions.ts";
import { createHash } from "node:crypto";
import { isRecord } from "../../shared/record.ts";
import { APP_IDS, isDirectApp, type AppId } from "../../shared/types/policy-primitives.ts";
import { effectiveAccountScope, scopedProviderAccount } from "../connectors/composio/operations.ts";
import { appForSlug } from "../connectors/composio/toolkits.ts";
import { DIRECT_VAULT_KEY, type EncryptedVaultStore } from "../store/credentials.ts";
import { ouraEnrollment } from "./provider-proxies.ts";

export type Scope = { provider: string; purpose: string; category: string; account?: unknown; model?: string };
export type ReadScope = { scope: Scope; enrollment: () => unknown; target: ReadReceipt };
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// OAuth refresh may replace both tokens. Only a new sign-in may change this identity.
export function composioGrantIdentity(vault: EncryptedVaultStore) {
  const current = vault.readBlob<{ brokerEnrollment?: string }>("composio:oauth");
  return current && (current.brokerEnrollment ?? digest(current));
}

function read(target: ReadReceipt, provider: string, enrollment: () => unknown, account?: object): ReadScope {
  return { target, enrollment, scope: { provider, purpose: "Read", category: "Account data", ...(account ? { account } : {}) } };
}

export class ReadScopes {
  constructor(private vault: EncryptedVaultStore) {}

  direct(app: string, fingerprint: string, connectedAt: unknown) {
    if (!isDirectApp(app) || app === "icloud-drive" || !Number.isSafeInteger(connectedAt)) return;
    const current = () => this.vault.readBlob<{ app: string; id: string; email?: string; connectedAt: number }[]>(DIRECT_VAULT_KEY)
      ?.find(a => a.app === app && a.connectedAt === connectedAt && digest(a.id) === fingerprint);
    const row = current();
    if (!row) return;
    return read({ app, fingerprint, connectedAt: row.connectedAt }, app, () => current()?.connectedAt, { owner: row.email, id: row.id, connectedAt: row.connectedAt });
  }

  private hosted(app: AppId, fingerprint: string, mailbox: unknown) {
    if (isDirectApp(app) || !/^[0-9a-f]{64}$/.test(fingerprint) || !composioGrantIdentity(this.vault)) return;
    const selector = scopedProviderAccount(app) ? mailbox ?? "me" : undefined;
    if (selector !== undefined && (typeof selector !== "string" || !selector || selector.length > 1024)) return;
    return read({ app, fingerprint, providerScope: selector }, "Composio", () => composioGrantIdentity(this.vault), { app, fingerprint, selector });
  }

  composio(call: { slug: string; account?: string; args: Record<string, unknown> }) {
    const app = appForSlug(call.slug);
    if (!app || !call.account || /^(default|acct|alias):/.test(call.account)) return;
    return this.hosted(app, digest(call.account), effectiveAccountScope(app, call.args));
  }

  // Preserve the original single-operation identity for an unqualified read.
  // A non-default mailbox is a distinct destination even without an account ID.
  operation(call: { slug: string; account?: string; args: Record<string, unknown> }): Scope {
    const selector = effectiveAccountScope(appForSlug(call.slug), call.args);
    return { provider: "Composio", purpose: "Read", category: "Account data", account: [
      { operation: call.slug, account: call.account ?? "Provider default", ...(selector && selector !== "me" ? { selector } : {}) },
    ] };
  }

  health(app: string) {
    if (app !== "garmin" && app !== "oura") return;
    const enrollment = () => app === "garmin" ? this.vault.readBlob("garmin:auth") : ouraEnrollment(this.vault.readBlob("oura:oauth"));
    return enrollment() ? read({ app }, "http." + app, enrollment) : undefined;
  }

  card(target: unknown) {
    if (!isRecord(target)) return;
    const app = APP_IDS.find(id => id === target.app);
    if (!app) return typeof target.app === "string" ? this.health(target.app) : undefined;
    if (typeof target.fingerprint !== "string") return;
    return isDirectApp(app) ? this.direct(app, target.fingerprint, target.connectedAt)
      : this.hosted(app, target.fingerprint, target.providerScope);
  }

  settings(app: string, accounts: unknown) {
    const health = this.health(app);
    if (health) return [health];
    if (isDirectApp(app)) {
      const enrolled = this.vault.readBlob<{ app: string; id: string; connectedAt: number }[]>(DIRECT_VAULT_KEY) ?? [];
      return enrolled.filter(a => a.app === app).flatMap(a => this.direct(app, digest(a.id), a.connectedAt) ?? []);
    }
    const id = APP_IDS.find(name => name === app);
    if (!id || !Array.isArray(accounts)) return [];
    return accounts.flatMap(account => typeof account === "string" && account && !/^(default|acct|alias):/.test(account)
      ? this.hosted(id, digest(account), undefined) ?? [] : []);
  }
}
