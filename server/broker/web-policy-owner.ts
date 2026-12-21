// Broker-owned Web Policies, connector web protection, and web approval staging/sending.
// Keeps authoritative web egress policy inside the outside Vault Broker process.

import type { TransactionReview } from "./transaction.ts";
import { WebApprovals } from "../egress/approval.ts";
import { dispatchPublic } from "../egress/dispatch.ts";
import { webAction, webReviewPayload, type WebAction } from "../egress/request.ts";
import { credentialFinding, containsPrivateIdentifier, deterministicDisclosureCheck } from "../disclosure/precheck.ts";
import type { DisclosureReviewer } from "../disclosure/service.ts";
import { evaluateWebRules, matchingWebRules, webRuleURL } from "../security/web-policy-eval.ts";
import {
  applyWebDisclosureChange,
  applyWebScopeChange,
  evaluateWebAction,
  sameWebPermission,
  webPolicyEdit,
  webScopes,
  type WebPolicyCommit,
  type WebPolicyState,
} from "../security/web-policy-ops.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import {
  WEB_PERMISSION_KINDS,
  type AppId,
  type BuiltInConnectorId,
  type DisclosurePolicy,
  type WebPermission,
} from "../../shared/types.ts";
import { connectorWebTargets, type WebRule } from "../../shared/web-policy.ts";
import type { DirectAccounts } from "./direct-accounts.ts";

const webRulesKey = "policy:web-rules:v1";
const webScopesKey = "policy:web-scopes:v1";
const webDisclosureKey = "policy:web-disclosure:v2";
const webConnectorExceptionsKey = "policy:web-connector-exceptions:v1";
const webInstalledAppsKey = "policy:web-installed-apps:v1";

export class BrokerWebPolicyOwner {
  private webRevision = 0;
  // Only live grants have entries. Recreating an identical grant always creates a new identity.
  private grantIds = new Map<string, number>();
  private nextGrantId = 0;
  private readonly trustRevisions = new Map<BuiltInConnectorId, number>();
  readonly webApprovals = new WebApprovals();
  readonly installedApps = new Set<AppId>();
  private installedAppsLoaded = false;
  private webPolicyReady = false;
  private installedProtectionPending = false;

  constructor(
    private readonly dataDir: string,
    private readonly vault: EncryptedVaultStore,
    private readonly direct: DirectAccounts,
    private readonly reviewer: DisclosureReviewer,
    private readonly onReset: () => void,
  ) {}

  ensureInstalledAppsLoaded(): void {
    if (this.installedAppsLoaded || this.vault.locked) return;
    const persisted = this.vault.readBlob<unknown>(webInstalledAppsKey);
    if (Array.isArray(persisted)) {
      for (const app of persisted) {
        if (typeof app === "string" && Object.hasOwn(connectorWebTargets, app)) {
          this.installedApps.add(app as AppId);
        }
      }
    }
    this.installedAppsLoaded = true;
  }

  protectInstalled(apps: unknown): void {
    if (!Array.isArray(apps) || apps.length > Object.keys(connectorWebTargets).length) {
      throw new Error("Invalid connector protection list.");
    }
    this.ensureInstalledAppsLoaded();
    let added = false;
    for (const app of apps) {
      if (typeof app !== "string" || !Object.hasOwn(connectorWebTargets, app)) {
        throw new Error("Unknown connector.");
      }
      if (!this.installedApps.has(app as AppId)) {
        this.installedApps.add(app as AppId);
        added = true;
      }
    }
    if (!this.vault.locked && (added || this.installedProtectionPending)) {
      this.installedProtectionPending = true;
      const next = { [webInstalledAppsKey]: [...this.installedApps] };
      this.vault.commitPolicyBlobs(next, next);
      this.installedProtectionPending = false;
    }
  }

  unprotectInstalled(app: AppId): void {
    this.ensureInstalledAppsLoaded();
    if (!this.installedApps.has(app)) return;
    if (this.vault.locked) throw new Error("Unlock the vault before changing connector protection.");
    const remaining = [...this.installedApps].filter((id) => id !== app);
    const exceptions = this.webState().removedConnectorWebRules.filter((id) => !id.startsWith(app + ":"));
    this.vault.commitPolicyBlobs(
      { [webInstalledAppsKey]: remaining, [webConnectorExceptionsKey]: exceptions },
      { [webConnectorExceptionsKey]: exceptions },
    );
    this.installedApps.delete(app);
  }

  syncDirectInstalledApps(): void {
    if (this.vault.locked) return;
    try {
      const directApps = [...new Set(this.direct.directListPublicAccounts().map((a) => a.app))].filter((app) =>
        Object.hasOwn(connectorWebTargets, app),
      );
      if (directApps.length) this.protectInstalled(directApps);
    } catch {
      // Ignore unavailable direct account store.
    }
  }

  collectDisclosureTokens(runtimeTokens: unknown): string[] {
    const out = new Set<string>();
    if (!this.vault.locked) {
      try {
        for (const acc of this.direct.directListPublicAccounts()) {
          if (acc.email) out.add(acc.email);
        }
      } catch {
        // Ignore locked/unavailable direct account store.
      }
    }
    if (Array.isArray(runtimeTokens)) {
      for (const item of runtimeTokens) {
        if (out.size >= 128) break;
        if (typeof item === "string" && item.length >= 6 && item.length <= 256) out.add(item);
      }
    }
    return [...out];
  }

  private webServices() {
    this.ensureInstalledAppsLoaded();
    return [...this.installedApps].flatMap((app) =>
      connectorWebTargets[app].map((target) => ({ app, name: app, target })),
    ).concat(this.direct.directWebTargets());
  }

  evaluateWeb(action: WebAction) {
    if (!this.webPolicyReady || this.vault.locked) {
      return { outcome: "deny" as const, reason: "Web policy is unavailable." };
    }
    return evaluateWebAction(
      action,
      this.vault.readBlob<WebRule[]>(webRulesKey) ?? [],
      this.webServices(),
      this.vault.readBlob<string[]>(webConnectorExceptionsKey) ?? [],
      this.signedScopes(),
    );
  }

  webRule(request: { url: string; method: string }): string {
    if (!this.webPolicyReady || this.vault.locked) return "deny";
    return evaluateWebRules(
      request.url,
      request.method,
      this.vault.readBlob<WebRule[]>(webRulesKey) ?? [],
      this.webServices(),
      this.vault.readBlob<string[]>(webConnectorExceptionsKey) ?? [],
    ).decision;
  }

  /**
   * Full connector-aware Web Policy check for the hosted browser egress proxy.
   * Explicitly distinguishes `"deny"`, `"review"`, and `"allow"` alongside the current policy revision.
   */
  evaluateBrowserPolicy(
    rawUrl: string,
    method: string,
  ):
    | { decision: "allow" | "review"; revision: number }
    | { decision: "deny"; reason: string; source: "connector" | "user-rule" | "unavailable"; revision: number } {
    if (!this.webPolicyReady || this.vault.locked) {
      return {
        decision: "deny",
        reason: "Web policy is unavailable.",
        source: "unavailable",
        revision: this.webRevision,
      };
    }
    const evaluated = evaluateWebRules(
      rawUrl,
      method,
      this.vault.readBlob<WebRule[]>(webRulesKey) ?? [],
      this.webServices(),
      this.vault.readBlob<string[]>(webConnectorExceptionsKey) ?? [],
    );
    if (evaluated.decision === "deny") {
      return {
        decision: "deny",
        reason: evaluated.reason,
        source: evaluated.source,
        revision: this.webRevision,
      };
    }
    return { decision: evaluated.decision, revision: this.webRevision };
  }

  currentRevision(): number {
    return this.webRevision;
  }

  isWebPolicyReady(): boolean {
    return this.webPolicyReady && !this.vault.locked;
  }

  authorizeProvider(url: URL, method: string): void {
    if (!this.webPolicyReady || this.vault.locked) throw new Error("Web policy is unavailable.");
    const result = evaluateWebRules(url.href, method, this.vault.readBlob<WebRule[]>(webRulesKey) ?? [], [], []);
    if (result.decision === "deny") throw new Error(result.reason);
  }

  webDisclosure(): Partial<Record<BuiltInConnectorId, DisclosurePolicy>> | undefined {
    const raw = this.vault.readBlob<Partial<Record<BuiltInConnectorId, DisclosurePolicy>>>(webDisclosureKey);
    if (!raw || typeof raw !== "object") return undefined;
    const out: Partial<Record<BuiltInConnectorId, DisclosurePolicy>> = {};
    if (raw.web_search === "trust") out.web_search = "trust";
    if (raw.web_fetch === "trust") out.web_fetch = "trust";
    return Object.keys(out).length ? out : undefined;
  }

  saveWebDisclosure(connector: BuiltInConnectorId, policy: DisclosurePolicy): boolean {
    const applied = applyWebDisclosureChange(this.webDisclosure(), connector, policy);
    this.commitWebPolicy({ webDisclosure: applied.next });
    return true;
  }

  webState() {
    return {
      webRules: this.vault.readBlob<WebRule[]>(webRulesKey) ?? [],
      webPermissions: this.signedScopes(),
      webDisclosure: this.webDisclosure(),
      removedConnectorWebRules: this.vault.readBlob<string[]>(webConnectorExceptionsKey) ?? [],
    };
  }

  signedScopes(): WebPermission[] {
    const raw = this.vault.readBlob<unknown[]>(webScopesKey) ?? [];
    const allowedKinds = new Set<string>(WEB_PERMISSION_KINDS);
    const out: WebPermission[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const p = item as { kind?: unknown; value?: unknown };
      if (typeof p.kind !== "string" || !allowedKinds.has(p.kind)) continue;
      if (p.kind === "searches") out.push({ kind: "searches" });
      else if (typeof p.value === "string" && p.value) {
        out.push({ kind: p.kind as "domain" | "page" | "query", value: p.value });
      }
    }
    return out;
  }

  saveScope(scope: WebPermission, allow: boolean): boolean {
    const applied = applyWebScopeChange(this.signedScopes(), scope, allow);
    if (!applied.ok) return false;
    this.commitWebPolicy({ webPermissions: applied.nextScopes });
    return true;
  }

  refreshWebGrants(): void {
    const state = this.webState();
    const grants = [
      ...state.webPermissions.map((p) => JSON.stringify([p.kind, "value" in p ? p.value : null])),
      ...state.webRules
        .filter((r) => r.decision === "allow")
        .map((r) => JSON.stringify([r.access, r.scope, r.target])),
    ];
    this.grantIds = new Map(grants.map((key) => [key, this.grantIds.get(key) ?? ++this.nextGrantId]));
  }

  webGrantBinding(action: WebAction, explicitReadOnly = false): number[][] {
    const ids: number[] = [];
    for (const scope of webScopes(action)) {
      const id = this.grantIds.get(JSON.stringify([scope.kind, "value" in scope ? scope.value : null]));
      if (id !== undefined) ids.push(id);
    }
    if (explicitReadOnly) return [ids];
    const rules = this.webState().webRules;
    return action.requests.map((req) => {
      const alternatives = [...ids];
      for (const rule of matchingWebRules(webRuleURL(req.url), req.method, rules)) {
        const id = this.grantIds.get(JSON.stringify([rule.access, rule.scope, rule.target]));
        if (id !== undefined) alternatives.push(id);
      }
      return alternatives;
    });
  }

  committedWebState(display?: WebPolicyCommit["display"]): WebPolicyCommit {
    this.refreshWebGrants();
    return { state: this.webState(), revision: ++this.webRevision, display };
  }

  commitWebPolicy(changes: WebPolicyState, resetInstalled = false): void {
    const current = this.webState();
    const next: Record<string, unknown> = {};
    const restrictions: Record<string, unknown> = {};
    if (changes.webPermissions) {
      next[webScopesKey] = changes.webPermissions;
      const scopes = changes.webPermissions;
      restrictions[webScopesKey] = current.webPermissions.filter((p) =>
        scopes.some((scope) => sameWebPermission(scope, p)),
      );
    }
    if (changes.webRules) {
      next[webRulesKey] = changes.webRules;
      const ruleKey = (r: WebRule) => JSON.stringify([r.access, r.scope, r.target, r.decision]);
      const previous = new Set(current.webRules.map(ruleKey));
      const kept = changes.webRules.filter((r) => r.decision === "deny" || previous.has(ruleKey(r)));
      const retained = new Set(kept.map(ruleKey));
      restrictions[webRulesKey] = [
        ...kept,
        ...current.webRules.filter((r) => r.decision === "deny" && !retained.has(ruleKey(r))),
      ];
    }
    if (changes.removedConnectorWebRules) {
      next[webConnectorExceptionsKey] = changes.removedConnectorWebRules;
      restrictions[webConnectorExceptionsKey] = current.removedConnectorWebRules.filter((id) =>
        changes.removedConnectorWebRules!.includes(id),
      );
    }
    if ("webDisclosure" in changes) {
      next[webDisclosureKey] = changes.webDisclosure;
      const kept: NonNullable<WebPolicyState["webDisclosure"]> = {};
      for (const id of ["web_search", "web_fetch"] as const) {
        if (changes.webDisclosure?.[id] === "trust" && current.webDisclosure?.[id] === "trust") kept[id] = "trust";
        if (changes.webDisclosure?.[id] !== current.webDisclosure?.[id]) {
          this.trustRevisions.set(id, (this.trustRevisions.get(id) ?? 0) + 1);
        }
      }
      restrictions[webDisclosureKey] = kept;
    }
    if (resetInstalled) next[webInstalledAppsKey] = undefined;
    try {
      this.vault.commitPolicyBlobs(next, restrictions);
    } finally {
      this.refreshWebGrants();
    }
  }

  editWebPolicy(method: string, reqPath: string, raw: string) {
    const edit = webPolicyEdit(method, reqPath, raw, this.webState(), this.installedApps);
    if (!edit) return;
    if (!edit.ok) return { webError: edit.error };
    this.commitWebPolicy(edit.changes);
    return { webCommit: this.committedWebState(edit.display) };
  }

  resetWebPolicies(): void {
    this.onReset();
    this.webApprovals.clear();
    this.grantIds.clear();
    for (const id of ["web_search", "web_fetch"] as const) {
      this.trustRevisions.set(id, (this.trustRevisions.get(id) ?? 0) + 1);
    }
    if (this.vault.locked) throw new Error("Unlock the vault before resetting web permissions.");
    this.commitWebPolicy(
      { webRules: [], webPermissions: [], webDisclosure: undefined, removedConnectorWebRules: [] },
      true,
    );
    this.installedApps.clear();
    this.installedAppsLoaded = true;
  }

  handleProtectConnectors(params: Record<string, unknown>): boolean {
    if (params.apps !== undefined) this.protectInstalled(params.apps);
    this.syncDirectInstalledApps();
    return true;
  }

  handleInitialize(params: Record<string, unknown>) {
    if (this.vault.locked) throw new Error("Unlock the vault to use the web gateway.");
    const persisted = this.vault.readBlob<unknown>(webInstalledAppsKey);
    if (Array.isArray(persisted)) {
      this.ensureInstalledAppsLoaded();
    } else {
      this.installedAppsLoaded = true;
      // Seed initial installed connectors only once before broker-authoritative state is persisted.
      this.protectInstalled(params.apps);
      if (!this.vault.readBlob(webInstalledAppsKey)) {
        this.vault.writeBlob(webInstalledAppsKey, [...this.installedApps]);
      }
    }
    this.syncDirectInstalledApps();
    if (!this.vault.readBlob(webRulesKey)) this.vault.writeBlob(webRulesKey, []);
    this.refreshWebGrants();
    this.webPolicyReady = true;
    return this.webState();
  }

  async handleStage(params: Record<string, unknown>, signal: AbortSignal) {
    const action = webAction(params.operation, params.request);
    const evaluation = this.evaluateWeb(action);
    if (evaluation.outcome === "deny") throw new Error(evaluation.reason);
    const trustedDisclosure =
      (action.operation === "web_search" || action.operation === "web_fetch") &&
      this.webDisclosure()?.[action.operation] === "trust";
    const payload = webReviewPayload(action, params.intent, params.sources, params.recentPrivateResult);
    const input = JSON.stringify(payload);
    const extraPrivateTokens = trustedDisclosure ? [] : this.collectDisclosureTokens(params.privateTokens);
    const opaque = params.opaque === true || action.requests.some((r) => r.bodyBase64 !== undefined);
    const trustRevision =
      trustedDisclosure && action.operation !== "web_request"
        ? (this.trustRevisions.get(action.operation) ?? 0)
        : undefined;
    // The runtime can raise the risk for private evidence beyond this bounded broker sample.
    const risk = trustedDisclosure
      ? credentialFinding(payload.outgoing) ? ("high" as const) : opaque ? ("uncertain" as const) : ("low" as const)
      : params.sensitiveMatch === true || params.evidenceOverflow === true || params.incomplete === true
        ? ("high" as const)
        : await this.reviewer.assess(input, signal, {
            opaque,
            extraPrivateTokens,
            trustIntent: false,
            skipClassifier: false,
          });
    // Re-evaluate web policy after reviewer assessment so revocations during inference take effect immediately.
    const postEval = this.evaluateWeb(action);
    if (postEval.outcome === "deny") throw new Error(postEval.reason);
    // Only an explicit page or origin read grant can cover an ordinary GET
    // under elevated risk. Policy rules alone cannot waive privacy review.
    const url = action.operation === "web_fetch" ? new URL(action.requests[0]!.url) : undefined;
    const sensitive = risk !== "low" && (params.sensitiveMatch === true ||
      deterministicDisclosureCheck(payload, extraPrivateTokens, { trustIntent: false }) !== null ||
      Boolean(url && containsPrivateIdentifier(url)));
    const verifiedRead = !!url && !opaque && !credentialFinding(payload.outgoing) && risk !== "low" && !sensitive;
    const pageBinding = verifiedRead ? this.webGrantBinding(action, true) : undefined;
    const pageGranted = Boolean(pageBinding?.[0]?.length);
    const automatic =
      action.operation !== "web_request" &&
      (risk === "low" || pageGranted) &&
      postEval.outcome === "allow" &&
      params.needsReview !== true;
    // When the address or query itself is private, offer saving only the
    // public destination. This click approves the private transfer once.
    const privateOrigin = url && sensitive && (params.sensitiveOrigin === true ||
      containsPrivateIdentifier(new URL(url.origin)) ||
      deterministicDisclosureCheck({ ...payload, outgoing: url.origin }, extraPrivateTokens, { trustIntent: false }) !== null);
    const needsAccess = postEval.outcome === "review" || params.needsReview === true;
    const destinationOnly = needsAccess && !privateOrigin &&
      (sensitive || risk === "high") && !verifiedRead && action.operation !== "web_request"
      ? (url ? "domain" : "searches") : undefined;
    const allowDisclosureTrust = !opaque && !credentialFinding(payload.outgoing) && action.operation !== "web_request" && !needsAccess && !automatic && !verifiedRead;
    const allowPermanent = destinationOnly ?? (action.operation !== "web_request" && !allowDisclosureTrust &&
      !privateOrigin && (verifiedRead || risk !== "high"));
    return {
      ...this.webApprovals.stage(
        params.chat,
        action,
        automatic,
        allowPermanent,
        allowDisclosureTrust,
        trustRevision,
        automatic ? pageBinding ?? this.webGrantBinding(action) : undefined,
      ),
      risk,
      automatic,
      verifiedRead, destinationOnly, privateOrigin: Boolean(privateOrigin),
    };
  }

  async handleSend(params: Record<string, unknown>, signal: AbortSignal, transactions: TransactionReview, unattended: boolean) {
    const { request, automatic, action, trustRevision, grantBinding } = this.webApprovals.consume(
      params.id,
      params.chat,
      params.url,
    );
    const authorize = () => {
      if (
        trustRevision !== undefined &&
        (action.operation === "web_request" ||
          trustRevision !== (this.trustRevisions.get(action.operation) ?? 0) ||
          this.webDisclosure()?.[action.operation] !== "trust")
      ) {
        throw new Error("Web disclosure permission changed.");
      }
      if (this.webRule(request) === "deny") throw new Error("Web authorization changed.");
      if (automatic) {
        const stillCovered = this.webGrantBinding(action).every((ids, leg) =>
          ids.some((id) => grantBinding?.[leg]?.includes(id)),
        );
        if (!stillCovered || this.evaluateWeb(action).outcome !== "allow") {
          throw new Error("Web authorization changed.");
        }
      }
    };
    authorize();
    transactions.inspect(request);
    // WebApprovals.consume requires the signed hash of this exact request.
    // Custom HTTP is never automatic and never available to unattended work.
    if (action.operation === "web_request" && (automatic || unattended || transactions.grants.unattended)) {
      throw new Error("This operation requires a person.");
    }
    return dispatchPublic(
      this.dataDir,
      request,
      signal,
      authorize,
      action.operation === "web_search" ? 512 * 1024 : undefined,
      action.operation !== "web_fetch",
    );
  }
}
