// Only the broker can issue or consume these upper bounds. Runtime consent may narrow them.
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../shared/record.ts";
import type { DispatchPermission, DispatchPermissions, DispatchChoice, ReadReceipt } from "../../shared/dispatch-permissions.ts";
import { OPENBUDGET_READS, openBudgetPolicyKey, validateOpenBudgetRequest } from "../connectors/openbudget-operations.ts";
import { OPENBUDGET_VAULT_KEY } from "../store/vault-paths.ts";
import { showInvisible } from "../connectors/review-card.ts";
import { randomUUID } from "node:crypto";
import { ReadScopes, digest, type ReadScope, type Scope } from "./read-scopes.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import type { HostPermissions } from "./host-permissions.ts";
import { AUXILIARY_PURPOSES, type AuxiliaryPurpose, type BrokerFrame } from "./protocol.ts";
import { authorizeProviderSend, type ProviderCheckChannel, withProviderAuthority } from "./provider-authority.ts";

const key = "policy:dispatch:v2";
const legacy = "policy:dispatch:v1";
type Entry = { target?: ReadReceipt; digest: string; scopeId: string; permission: DispatchPermission };
type Resolution = DispatchChoice | "covered";
type Review = { digest: string; target?: ReadReceipt; permission: DispatchPermission; finish: (choice: Resolution) => void; done: Promise<void> };
export type PermissionUI = { changed: (permission: DispatchPermission | null) => void; reviewForTest?: (p: DispatchPermission) => Promise<DispatchChoice> };
type GrantOptions = { alternatives?: Scope[]; intent?: string; target?: ReadReceipt; description?: string };
type Request = { method: string; chatId?: string; task?: string; purpose?: AuxiliaryPurpose; unattended: boolean; revision: number; checks: (() => void)[] };
type BudgetKey = ReturnType<typeof openBudgetPolicyKey>;
const budgetScope = (key: BudgetKey) => ({
  provider: "OpenBudget", purpose: "Read", category: key === "readPolicy" ? "Bank records" : "Investment records",
});
// Keep authentication handles out of the public API and distinguish accounts of the same provider.
function accountLabel(account: unknown): string {
  if (Array.isArray(account)) return account.map(accountLabel).join(", ");
  if (!isRecord(account)) return "";
  if (typeof account.fingerprint === "string") {
    return [account.app, "#" + account.fingerprint.slice(0, 10), account.selector].filter(Boolean).join(" · ");
  }
  const label = account.owner ?? account.operation ?? account.app;
  const id = account.account ?? account.id;
  return [label, id === "Provider default" ? id : id && "#" + digest(id).slice(0, 10)].filter(Boolean).join(" · ");
}

function visibleScope(scope: Scope, task?: string, operation?: string): DispatchPermission {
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

export class BrokerGrants {
  private requests = new AsyncLocalStorage<Request>();
  private revision = 0;
  private providerRevisions = new Map<string, number>();
  private pending: Promise<void> = Promise.resolve();

  // Short-lived, single-use choices from a signed Send or read card. Never store prompt or financial data.
  private intents = new Map<string, { provider: string; valid: () => boolean; message?: { hash: string; length: number } }>();
  private review?: Review;
  readonly reads: ReadScopes;
  private chatReads = new Map<string, { app: string; scopeId: string; provider: string }>();
  constructor(private vault: EncryptedVaultStore, private host: Pick<HostPermissions, "revision">, private ui: PermissionUI) {
    this.reads = new ReadScopes(vault);
  }

  async run<T>(frame: Extract<BrokerFrame, { type: "req" }>, permissions: ProviderCheckChannel, signal: AbortSignal, work: () => Promise<T>) {
    const { task, authority, method } = frame;
    const unattended = frame.unattended === true;
    if (task !== undefined && (typeof task !== "string" || !/^[\w-]{1,100}\.[a-f0-9]{64}$/.test(task))) {
      throw new Error("Invalid scheduled task binding.");
    }
    if (frame.purpose !== undefined && !AUXILIARY_PURPOSES.includes(frame.purpose)) throw new Error("Unknown model purpose.");
    const chatId = typeof frame.chatId === "string" && /^[\w-]{1,120}$/.test(frame.chatId) ? frame.chatId : undefined;
    const request: Request = { method, chatId, task, purpose: frame.purpose, unattended, revision: this.revision, checks: [] };
    const check = authority || method === "connector.dispatch" || method === "spawn.start" || method.startsWith("llm.") ? async () => {
      if (authority) await permissions.check(authority, signal);
      this.check(request);
    } : undefined;
    return this.requests.run(request, () => withProviderAuthority(check, work));
  }

  private entries(): Entry[] {
    const raw = this.vault.readBlob<Entry[]>(key);
    if (!Array.isArray(raw) || raw.length > 512) return [];
    return raw.filter(row => row && /^[a-f0-9]{64}$/.test(row.digest) && typeof row.permission?.id === "string" &&
      [row.permission.provider, row.permission.category, row.permission.purpose].every(v => typeof v === "string"));
  }

  snapshot(): DispatchPermissions {
    if (this.vault.locked) throw new Error("Unlock the vault to see saved permissions.");
    return { pending: this.review?.permission ?? null, saved: this.entries().map(row => row.permission) };
  }

  // Executed only by the signed-action gate. A stale card, changed scope or repeated decision has no effect.
  async decide(body: unknown): Promise<{ permissionUpdated: boolean; readReceipt?: ReadReceipt }> {
    if (this.vault.locked || !isRecord(body)) return { permissionUpdated: false };
    const { action, permission } = body;
    if (action === "revoke") {
      const entries = this.entries();
      const entry = entries.find(row => isDeepStrictEqual(row.permission, permission));
      if (!entry) return { permissionUpdated: false };
      for (const [id, intent] of this.intents) if (intent.provider === entry.permission.provider) this.intents.delete(id);
      for (const [id, chat] of this.chatReads) if (chat.scopeId === entry.scopeId) this.chatReads.delete(id);
      this.remove(entries.filter(row => row !== entry));
      return { permissionUpdated: true, readReceipt: entry.permission.task ? undefined : entry.target };
    }
    const active = this.review;
    if (!active || !isDeepStrictEqual(active.permission, permission) || (active.permission.onceOnly && action === "always") ||
        (action !== "once" && action !== "always" && action !== "deny")) return { permissionUpdated: false };
    active.finish(action);
    if (action !== "deny") await active.done;
    return { permissionUpdated: true, readReceipt: action === "always" && !active.permission.task ? active.target : undefined };
  }

  private ask(permission: DispatchPermission, signal: AbortSignal, done: Promise<void>, id: string, target?: ReadReceipt): Promise<Resolution> {
    if (this.ui.reviewForTest) return this.ui.reviewForTest(permission);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
    deadline.throwIfAborted();
    return new Promise(resolve => {
      const cancel = () => finish("deny");
      const finish = (choice: Resolution) => {
        deadline.removeEventListener("abort", cancel);
        this.review = undefined;
        resolve(choice);
        this.ui.changed(null);
      };
      this.review = { permission, finish, done, digest: id, target };
      deadline.addEventListener("abort", cancel, { once: true });
      this.ui.changed(permission);
    });
  }

  // Exact actions share the signed inline queue, but can never grant repeat access.
  async reviewOnce(message: string, signal: AbortSignal) {
    const request = this.requests.getStore();
    if (!request || request.unattended || this.vault.locked) throw new Error("This operation requires a person.");
    const card: DispatchPermission = {
      id: randomUUID(), onceOnly: true, provider: "Unswitch", purpose: "Review", category: message,
      ...(request.chatId ? { chatId: request.chatId } : {}),
      ...(request.task ? { task: request.task.split(".")[0] } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(card)) > 15000) throw new Error("The request is too large for review.");
    const operation: Promise<void> = this.pending.then(async () => {
      signal.throwIfAborted();
      this.check(request);
      if (this.vault.locked || await this.ask(card, signal, operation, card.id) !== "once") {
        throw new Error("Permission declined or expired.");
      }
      signal.throwIfAborted();
      this.check(request);
      if (this.vault.locked) throw new Error("Permission expired.");
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  private remove(entries: Entry[]) {
    const next = { [key]: entries, [legacy]: [] };
    this.vault.commitPolicyBlobs(next, next);
    this.ui.changed(this.review?.permission ?? null);
  }

  get purpose() { return this.requests.getStore()?.purpose; }
  get unattended() { return this.requests.getStore()?.unattended === true; }

  invalidate() {
    this.intents.clear();
    this.chatReads.clear();
    this.revision++;
    this.review?.finish("deny");
  }

  revoke(provider?: string) {
    if (provider) {
      for (const [id, grant] of this.chatReads) if (grant.provider === provider) this.chatReads.delete(id);
      for (const [id, intent] of this.intents) if (intent.provider === provider) this.intents.delete(id);
      this.providerRevisions.set(provider, (this.providerRevisions.get(provider) ?? 0) + 1);
      if (this.review?.permission.provider === provider) this.review.finish("deny");
      const entries = this.entries();
      const retained = entries.filter(row => row.permission.provider !== provider);
      if (retained.length !== entries.length) this.remove(retained);
      return;
    }
    this.invalidate();
    const editing = this.requests.getStore();
    if (editing && !editing.checks.length) editing.revision = this.revision;
    if (this.vault.readBlob(key) !== undefined || this.vault.readBlob(legacy) !== undefined) this.remove([]);
  }

  check(request = this.requests.getStore()) {
    if (!request) return;
    if (request.revision !== this.revision) throw new Error("Broker permissions changed. Review the request again.");
    for (const check of request.checks) check();
  }

  /** Freeze the permission generation along with the broker-owned operation at prepare time. */
  binding() {
    const { task, unattended } = this.requests.getStore() ?? {};
    return digest([this.revision, this.host.revision, task, unattended]);
  }

  bindOnce(expires: number) {
    const revision = this.host.revision;
    this.requests.getStore()?.checks.push(() => {
      if (this.vault.locked || revision !== this.host.revision || Date.now() >= expires)
        throw new Error("Host authorization expired or changed.");
    });
  }

  private save(scope: Scope, id: string, permission: DispatchPermission, target?: ReadReceipt) {
    const saved = { digest: id, scopeId: digest([scope, permission.task ?? null]), permission, target };
    this.saveEntries([saved]);
    return saved;
  }

  private once(id: string, provider: string, live: () => boolean, message?: { hash: string; length: number }) {
    const expires = Date.now() + 5 * 60_000;
    const revision = this.host.revision;
    if (this.intents.size >= 128) this.intents.delete(this.intents.keys().next().value ?? "");
    this.intents.set(id, { provider, message, valid: () => Date.now() < expires && revision === this.host.revision && live() });
  }

  /** Called only after verifying the paired browser's signature over the route and complete body. */
  sentMessage(chatId: string, body: unknown, live: () => boolean) {
    if (!isRecord(body) || !isRecord(body.destination) || typeof body.text !== "string" || !body.text.trim() ||
        (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length))) return;
    const { provider, id } = body.destination;
    if (typeof provider !== "string" || !provider || typeof id !== "string" || !id) return;
    const enrollment = this.vault.credentialIdentity(provider);
    if (!enrollment) return;
    const text = body.text.trim();
    const intentKey = "message:" + chatId;
    this.once(intentKey, provider, live, { hash: digest([provider, id, enrollment, text]), length: text.length });
  }

  async conversation(scope: Scope, context: unknown, signal: AbortSignal) {
    const request = this.requests.getStore();
    const enrollment = () => this.vault.credentialIdentity(scope.provider);
    let intent: string | undefined;
    if (request?.chatId && !request.task && !request.unattended && request.method === "llm.streamSimple") {
      const key = "message:" + request.chatId;
      const message = this.intents.get(key)?.message;
      const last = isRecord(context) && Array.isArray(context.messages) ? context.messages.at(-1) : undefined;
      const text = isRecord(last) && last.role === "user" && typeof last.content === "string" ? last.content : "";
      // turnPrompt may prepend a context block, separated from the actual user message by a blank line.
      if (message && scope.category === "conversation text" &&
          (text.length === message.length || text.slice(-message.length - 2, -message.length) === "\n\n") &&
          message.hash === digest([scope.provider, scope.model, enrollment(), text.slice(-message.length)])) intent = key;
      else this.intents.delete(key);
    }
    // A saved choice covering attachments or tools also covers a later request with fewer categories.
    const categories = scope.category.split(", ");
    const supersets = ["conversation text, tools and results", "conversation text, attachments", "conversation text, tools and results, attachments"]
      .filter(category => category !== scope.category && categories.every(item => category.split(", ").includes(item)))
      .map(category => ({ ...scope, category }));
    await this.require(scope, enrollment, signal, { alternatives: supersets, intent });
  }

  private budgetEnrollment = () => this.vault.readBlob<{ enrollment?: string }>(OPENBUDGET_VAULT_KEY)?.enrollment;

  /** Bind a validated Settings edit or displayed read decision to the current broker enrollment. */
  budgetDecision(body: unknown, chatId: string | undefined, live: () => boolean) {
    const enrolled = this.budgetEnrollment();
    if (!isRecord(body) || !enrolled) return;
    let policy: BudgetKey;
    let choice: "allow" | "each" | "once";
    let intent: string | undefined;
    if (chatId) {
      if (body.decision !== "approve" || !isRecord(body.openBudgetRead)) return;
      const { operation, arguments: args, policyKey } = body.openBudgetRead;
      const read = validateOpenBudgetRequest(operation, args);
      policy = openBudgetPolicyKey(read.name);
      if (policy !== policyKey || (body.always === true && body.via !== "click")) return;
      choice = body.always === true ? "allow" : "once";
      intent = digest([chatId, enrolled, read]);
    } else {
      const changes = Object.keys(body).filter(name => name !== "readVersion");
      const name = changes[0];
      if (changes.length !== 1 || (name !== "readPolicy" && name !== "investmentReadPolicy")) return;
      const action = body[name];
      if (action !== "each" && (action !== "allow" || typeof body.readVersion !== "string" || !body.readVersion)) return;
      policy = name;
      choice = action;
    }
    const scope = budgetScope(policy);
    const version = this.providerRevisions.get(scope.provider);
    const revision = this.revision;
    return () => {
      if (!live() || this.vault.locked || enrolled !== this.budgetEnrollment() || revision !== this.revision ||
          version !== this.providerRevisions.get(scope.provider)) throw new Error("OpenBudget permission changed.");
      if (choice === "once" && intent) {
        this.once(intent, scope.provider, live);
        return;
      }
      if (choice === "each") {
        this.revokeBudgetScope(policy);
        return;
      }
      const id = digest([scope, null, enrolled]);
      if (!this.entries().some(entry => entry.digest === id)) this.save(scope, id, visibleScope(scope));
    };
  }

  private revokeBudgetScope(policy: BudgetKey) {
    const scope = budgetScope(policy);
    this.providerRevisions.set(scope.provider, (this.providerRevisions.get(scope.provider) ?? 0) + 1);
    for (const [id, intent] of this.intents) if (intent.provider === scope.provider) this.intents.delete(id);
    if (this.review?.permission.provider === scope.provider) this.review.finish("deny");
    this.remove(this.entries().filter(({ permission }) => permission.provider !== scope.provider ||
      (permission.category !== scope.category && !(permission.category === "Financial records" &&
        OPENBUDGET_READS.some(read => permission.purpose === read && openBudgetPolicyKey(read) === policy)))));
  }

  async budgetRead(params: Record<string, unknown>, signal: AbortSignal) {
    const read = validateOpenBudgetRequest(params.name, params.args);
    if (!params.enrollment || params.enrollment !== this.budgetEnrollment()) throw new Error("OpenBudget account changed.");
    const scope = budgetScope(openBudgetPolicyKey(read.name));
    const legacyScope = { provider: "OpenBudget", purpose: read.name, category: "Financial records" };
    const chatId = this.requests.getStore()?.chatId;
    await this.require(scope, this.budgetEnrollment, signal, {
      alternatives: [legacyScope], intent: digest([chatId, params.enrollment, read]),
    });
  }

  // Only the paired browser can opt in. Resolve the signed target against the
  // vault at verification and again at commit, before the runtime resumes.
  private bindRead(read: ReadScope, live: () => boolean): () => Entry {
    const { target, scope, enrollment } = read;
    const revision = this.revision;
    const generation = this.providerRevisions.get(scope.provider);
    const id = digest([scope, null, enrollment()]);
    return () => {
      if (!live() || this.vault.locked || revision !== this.revision || generation !== this.providerRevisions.get(scope.provider) ||
          !enrollment() || id !== digest([scope, null, enrollment()])) throw new Error("Read permission changed.");
      return { target, digest: id, scopeId: digest([scope, null]), permission: { ...visibleScope(scope), accountReads: true } };
    };
  }

  private saveEntries(entries: Entry[]) {
    // Retire covered operation-level choices. They must not reappear as
    // fallback authorizations when the account-wide grant is later revoked.
    const scopes = entries.flatMap(entry => entry.target && !entry.permission.task ? this.reads.card(entry.target)?.scope ?? [] : []);
    const retained = this.entries().filter(entry => entry.target || entry.permission.task ||
      !scopes.some(scope => scope.provider === entry.permission.provider && entry.permission.purpose === "Read" &&
        entry.scopeId === digest([{ ...scope, category: entry.permission.category }, null])));
    const merged = new Map(retained.map(entry => [entry.scopeId, entry]));
    for (const entry of entries) {
      if (merged.get(entry.scopeId)?.digest !== entry.digest) merged.set(entry.scopeId, entry);
    }
    if (merged.size > 512) throw new Error("Remove a saved permission in Settings before adding another.");
    this.vault.commitPolicyBlobs({ [key]: [...merged.values()], [legacy]: [] }, {});
    const pending = this.review;
    if (pending && entries.some(e => e.digest === pending.digest)) pending.finish("covered");
    else this.ui.changed(pending?.permission ?? null);
  }

  readDecision(body: unknown, chat: string, live: () => boolean) {
    if (!isRecord(body) || body.decision !== "approve" || !isRecord(body.readAccess) ||
        (body.always === true && body.via !== "click")) return;
    const read = this.reads.card(body.readAccess);
    if (!read) return;
    const resolve = this.bindRead(read, live);
    const duration = body.readAccess.duration;
    return () => {
      const entry = resolve();
      const id = digest([chat, entry.digest]);
      if (body.always === true) {
        this.chatReads.delete(id);
        this.saveEntries([entry]);
      } else if (duration === "chat") {
        if (this.chatReads.size >= 512) this.chatReads.delete(this.chatReads.keys().next().value ?? "");
        this.chatReads.set(id, { app: read.target.app, scopeId: entry.scopeId, provider: read.scope.provider });
      } else this.once(id, read.scope.provider, live);
    };
  }

  revokeChatRead(chat: string, health?: string, grantKey?: unknown) {
    let read = health ? this.reads.health(health) : undefined;
    if (!health && typeof grantKey === "string") {
      let tuple: unknown;
      try { tuple = JSON.parse(grantKey); } catch { return; } // Non-account plugins have their own grant keys.
      if (!Array.isArray(tuple) || tuple[4] !== "chat" || typeof tuple[1] !== "string") return;
      read = this.reads.card({ app: tuple[0], fingerprint: digest(tuple[1]), connectedAt: tuple[2], providerScope: tuple[5] });
    }
    if (read) this.chatReads.delete(digest([chat, digest([read.scope, null, read.enrollment()])]));
  }

  readSettings(app: string, body: unknown, live: () => boolean) {
    if (!isRecord(body)) return;
    if (body.readPolicy === "allow") {
      if (body.revokeAccountRead !== undefined) throw new Error("Choose one read permission change.");
      const reads = this.reads.settings(app, body.readAccounts);
      if (!reads.length) return;
      const bindings = reads.map(read => this.bindRead(read, live));
      return () => this.saveEntries(bindings.map(resolve => resolve()));
    }
    const revoke = body.revokeAccountRead;
    const target = isRecord(revoke) && typeof revoke.accountId === "string"
      ? this.reads.card({ app, fingerprint: digest(revoke.accountId), connectedAt: revoke.connectedAt, providerScope: revoke.providerScope })
      : undefined;
    if (!target && body.readPolicy !== "each" && body.readPolicy !== "chat") return;
    const scopeId = target && digest([target.scope, null]);
    return () => {
      if (!live()) throw new Error("Read permission changed.");
      const matches = (entry: Entry) => !entry.permission.task && (scopeId ? entry.scopeId === scopeId :
        (entry.target?.app === app || (entry.permission.purpose === "Read" &&
          (entry.permission.provider === app || entry.permission.provider === "http." + app))));
      const pending = this.review;
      if (pending && pending.target?.app === app && !pending.permission.task &&
          (!target || pending.digest === digest([target.scope, null, target.enrollment()]))) pending.finish("deny");
      for (const [id, entry] of this.chatReads) if (entry.app === app && (!scopeId || scopeId === entry.scopeId)) this.chatReads.delete(id);
      const current = this.entries();
      const retained = current.filter(entry => !matches(entry));
      if (retained.length !== current.length) this.remove(retained);
    };
  }

  accountRead(read: ReadScope, signal: AbortSignal, alternatives: Scope[] = [], operation?: string) {
    return this.require(read.scope, read.enrollment, signal, { alternatives, target: read.target, description: operation });
  }

  async require(scope: Scope, enrollment: () => unknown, signal: AbortSignal, options: GrantOptions = {}) {
    const { alternatives = [], target, description } = options;
    let { intent } = options;
    const request = this.requests.getStore();
    if (!request || this.vault.locked) throw new Error("Broker permission unavailable.");
    const { task, unattended } = request;
    if (unattended && !task) throw new Error("This operation requires a person or a bound scheduled task permission.");
    const providerRevision = this.providerRevisions.get(scope.provider);
    const current = () => digest([scope, task ?? null, enrollment()]);
    const id = current();
    const hostRevision = this.host.revision;
    const verify = () => {
      signal.throwIfAborted();
      if (this.vault.locked || request.revision !== this.revision || hostRevision !== this.host.revision ||
          providerRevision !== this.providerRevisions.get(scope.provider) || id !== current()) {
        throw new Error("The enrolled account or broker permission changed.");
      }
    };
    verify();
    if (target && request.chatId && !task && !unattended) {
      const chatKey = digest([request.chatId, id]);
      const chatRead = this.chatReads.get(chatKey);
      if (chatRead) {
        request.checks.push(() => {
          verify();
          if (this.chatReads.get(chatKey) !== chatRead) throw new Error("Chat permission revoked.");
        });
        return;
      }
      intent = chatKey;
    }
    if (intent && request.chatId && !task && !unattended) {
      const once = this.intents.get(intent);
      this.intents.delete(intent);
      if (once?.valid()) {
        request.checks.push(() => {
          verify();
          if (!once.valid()) throw new Error("The signed request expired.");
        });
        return;
      }
    }
    const accepted = new Set([id, ...alternatives.map(alt => digest([alt, task ?? null, enrollment()]))]);
    const lookup = () => this.entries().find(row => accepted.has(row.digest));
    let saved = lookup();
    if (!saved) {
      if (unattended) throw new Error("Run this task manually to approve this permission first.");
      // Concurrent calls may reuse a committed grant, never another request's one-time decision.
      const operation: Promise<void> = this.pending.then(async () => {
        verify();
        saved = lookup();
        if (saved) return;
        const permission = visibleScope(scope, task, description);
        if (target) permission.accountReads = true;
        const card = request.chatId ? { ...permission, chatId: request.chatId } : permission;
        const choice = await this.ask(card, signal, operation, id, target);
        if (choice === "deny") throw new Error("Permission declined or expired.");
        await authorizeProviderSend();
        verify();
        if (choice === "once") return;
        if (choice === "covered") {
          saved = lookup();
          if (!saved) throw new Error("Broker permission revoked.");
          return;
        }
        if (choice !== "always") throw new Error("Invalid permission decision.");
        saved = lookup() ?? this.save(scope, id, permission, target);
      });
      this.pending = operation.catch(() => undefined);
      await operation;
    }
    const approvedId = saved?.permission.id;
    request.checks.push(() => {
      verify();
      if (approvedId && lookup()?.permission.id !== approvedId) throw new Error("Broker permission revoked.");
    });
    this.check();
  }
}
