// Only the broker can issue or consume these upper bounds. Runtime consent may narrow them.
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { browserAddress, type BrowserSiteUse } from "../../shared/browser-navigation.ts";
import { isBrowserSiteUse, type BrowserUse } from "../security/browser-use.ts";
import { isOcrRequest } from "../../shared/online-ocr.ts";
import { isRecord } from "../../shared/record.ts";
import { appForSlug } from "../connectors/composio/toolkits.ts";
import type { AccountChanges } from "../../shared/account-changes.ts";
import { ChangeGrants } from "./change-grants.ts";
import type { DispatchPermission, DispatchPermissions, DispatchChoice, ReadReceipt } from "../../shared/dispatch-permissions.ts";
import { OPENBUDGET_READS, openBudgetPolicyKey, validateOpenBudgetRequest } from "../connectors/openbudget-operations.ts";
import { OPENBUDGET_VAULT_KEY } from "../store/vault-paths.ts";
import { randomUUID } from "node:crypto";
import { ModelConsent, modelIdentity } from "./model-consent.ts";
import { type BudgetKey, budgetScope, matchesTurn, type SignedTurn, SITE_ENROLLMENT, siteScope, wholeModel } from "./known-scopes.ts";
import { apart, EVERYWHERE, pageChoice, pageOf, pageRead, PAGES, type Reach, SCHEDULES } from "./page-reads.ts";
import { ReadScopes, digest, type ReadScope, type Scope } from "./read-scopes.ts";
import { RefusedPermissions } from "./refused-permissions.ts";
import { visibleScope } from "./visible-scope.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import type { HostPermissions } from "./host-permissions.ts";
import { AUXILIARY_PURPOSES, PERMISSION_DECLINED, PERSON_REQUIRED, TaskPermissionRequired, type AuxiliaryPurpose, type BrokerFrame } from "./protocol.ts";
import { authorizeProviderSend, type ProviderCheckChannel, withProviderAuthority } from "./provider-authority.ts";

const key = "policy:dispatch:v2";
const legacy = "policy:dispatch:v1";
type Entry = { target?: ReadReceipt; digest: string; scopeId: string; permission: DispatchPermission };
type Resolution = DispatchChoice | "covered";
type Review = { digest: string; accepted?: ReadonlySet<string>; target?: ReadReceipt; permission: DispatchPermission; finish: (choice: Resolution) => void; done: Promise<void> };
export type PermissionUI = { changed: (permission: DispatchPermission | null) => void; reviewForTest?: (p: DispatchPermission) => Promise<DispatchChoice> };
type GrantOptions = { alternatives?: Scope[]; intent?: string; target?: ReadReceipt; description?: string; detail?: () => string;
  /** What Always allow saves. The default is this scope, everywhere the person lets the connector run. */
  remember?: { scope?: Scope; reach?: Reach } };
type SitePage = { scopeId: string; sessionActions: boolean };
type Request = { method: string; chatId?: string; task?: string; purpose?: AuxiliaryPurpose; unattended: boolean; revision: number; checks: (() => void)[]; offer?: AccountChanges };

const taskRow = (row: Entry) => !!row.permission.task || apart(row.permission.reach) !== null;

const siteEntry = (origin: string, use: BrowserSiteUse): Entry => {
  const scope = siteScope(origin, use);
  return { target: { app: "browser", origin, permission: use }, digest: digest([scope, null, SITE_ENROLLMENT]),
    scopeId: digest([scope, null]), permission: visibleScope(scope) };
};
function bounded(set: Set<string>, value: string) {
  if (set.size >= 128) set.delete(set.values().next().value ?? "");
  set.add(value);
}

export class BrokerGrants {
  private requests = new AsyncLocalStorage<Request>();
  private revision = 0;
  private providerRevisions = new Map<string, number>();
  private pending: Promise<void> = Promise.resolve();

  // Short-lived, single-use choices from a signed Send or read card. Never store prompt or financial data.
  private intents = new Map<string, { provider: string; valid: () => boolean }>();
  private review?: Review;
  readonly reads: ReadScopes;
  readonly models: ModelConsent;
  readonly changes: ChangeGrants;
  private turns = new Map<string, SignedTurn>();
  private chatReads = new Map<string, { app: string; scopeId: string; provider: string }>();
  // Signed "for this session" choices. A choice made before the browser opens belongs to the chat until its first use.
  private sessions = new Set<string>();
  private openingSessions = new Set<string>();
  private chatTyping = new Set<string>();
  private refused = new RefusedPermissions<ReadReceipt | undefined>();
  constructor(private vault: EncryptedVaultStore, private host: Pick<HostPermissions, "revision">, private ui: PermissionUI) {
    this.reads = new ReadScopes(vault);
    this.models = new ModelConsent(vault);
    this.changes = new ChangeGrants(vault, this.reads);
  }

  async run<T>(frame: Extract<BrokerFrame, { type: "req" }>, permissions: ProviderCheckChannel, signal: AbortSignal, work: () => Promise<T>) {
    const { task, authority, method } = frame;
    // Nobody asked for what a page reads, so a page can never raise a question. It shows what is missing instead.
    const unattended = frame.unattended === true || !!pageOf(task);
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

  /** Whether this is saved for chats with the credential that is stored now. It never asks. */
  saved(scope: Scope, enrollment: unknown): boolean {
    if (this.vault.locked || !enrollment) return false;
    const ids = [null, EVERYWHERE].map(reach => digest([scope, reach, enrollment]));
    return this.entries().some(row => ids.includes(row.digest));
  }

  snapshot(): DispatchPermissions {
    if (this.vault.locked) throw new Error("Unlock the vault to see saved permissions.");
    return { pending: this.review?.permission ?? null, saved: [
      ...this.entries().map(({ permission, target }) => {
        // Hosted rows name Composio as their provider. The list groups them under the app they belong to.
        const app = target?.app ?? (permission.provider === "Composio" ? appForSlug(permission.account?.split(" · ")[0] ?? "") : undefined);
        return app ? { ...permission, app } : permission;
      }), ...this.changes.list()] };
  }

  private readReceipt(entry: Pick<Review, "permission" | "digest" | "target" | "accepted">): ReadReceipt | undefined {
    if (entry.permission.task && !entry.accepted) return;
    if (apart(entry.permission.reach)) return;
    if (entry.permission.provider !== "OpenBudget") return entry.target;
    const enrollment = this.budgetEnrollment();
    if (!enrollment) return;
    for (const policyKey of ["readPolicy", "investmentReadPolicy"] as const) {
      const rows = [null, EVERYWHERE].map(reach => digest([budgetScope(policyKey), reach, enrollment]));
      if (rows.some(id => id === entry.digest || entry.accepted?.has(id))) return { app: "openbudget", policyKey, enrollment };
    }
  }

  // Executed only by the signed-action gate. A stale card, changed scope or repeated decision has no effect.
  async decide(body: unknown): Promise<{ permissionUpdated: boolean; readReceipt?: ReadReceipt }> {
    if (this.vault.locked || !isRecord(body)) return { permissionUpdated: false };
    const { action } = body;
    // The app and account name are added for display. Every stored field must match.
    const { app: _app, accountName: _name, ...permission } = isRecord(body.permission) ? body.permission : {};
    if (action === "revoke") {
      const change = this.changes.revoke(permission);
      if (change) return { permissionUpdated: true, readReceipt: change.receipt };
      const entries = this.entries();
      const entry = entries.find(row => isDeepStrictEqual(row.permission, permission));
      if (!entry) return { permissionUpdated: false };
      if (entry.permission.model && !entry.permission.task) this.models.clear(entry.permission.provider);
      for (const [id, intent] of this.intents) if (intent.provider === entry.permission.provider) this.intents.delete(id);
      for (const [id, chat] of this.chatReads) if (chat.scopeId === entry.scopeId) this.chatReads.delete(id);
      this.remove(entries.filter(row => row !== entry));
      return { permissionUpdated: true, readReceipt: this.readReceipt(entry) };
    }
    const active = this.review;
    if (!active || !isDeepStrictEqual(active.permission, permission) || (active.permission.onceOnly && !active.permission.changes && action === "always") ||
        (action !== "once" && action !== "always" && action !== "deny")) return { permissionUpdated: false };
    active.finish(action);
    if (action !== "deny") await active.done;
    return { permissionUpdated: true, readReceipt: action === "always" ? this.readReceipt(active) : undefined };
  }

  private ask(permission: DispatchPermission, signal: AbortSignal, done: Promise<void>, id: string, target?: ReadReceipt, accepted?: ReadonlySet<string>): Promise<Resolution> {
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
      this.review = { permission, finish, done, digest: id, target, accepted };
      deadline.addEventListener("abort", cancel, { once: true });
      this.ui.changed(permission);
    });
  }

  /** True once saved choices cover every change in this request. A scheduled task uses only the ones saved for schedules.
   * Today keeps its own confirmed goals, and anything else outside a chat is reviewed each time. */
  coversChange(needed: AccountChanges[] | undefined) {
    const request = this.requests.getStore();
    if (!request || pageOf(request.task) || (request.task ? request.task.startsWith("today.") : !request.chatId || request.unattended)) return false;
    const schedules = request.task !== undefined;
    const check = this.changes.covered(needed, schedules);
    if (check) request.checks.push(check);
    else request.offer = this.changes.offer(needed, schedules);
    return !!check;
  }

  /** An automatic run stops with the choice a live card would offer. Without one, a person has to review the change. */
  refuseChange(): never {
    const request = this.requests.getStore();
    if (!request?.offer) throw new Error(PERSON_REQUIRED);
    const refusal = this.changes.refusal(request.offer, () => request.revision === this.revision, () => this.ui.changed(this.review?.permission ?? null));
    throw new TaskPermissionRequired(this.refused.add(digest(["change", request.offer]), refusal));
  }

  // Exact actions share the signed inline queue. Only a change the broker classified itself can offer to be remembered.
  async reviewOnce(message: string, signal: AbortSignal) {
    const request = this.requests.getStore();
    if (!request || request.unattended || this.vault.locked) throw new Error("This operation requires a person.");
    const { offer } = request;
    delete request.offer;
    const card: DispatchPermission = {
      ...(offer ? { changes: { app: offer.app, list: offer.changes }, ...(offer.schedules ? { reach: EVERYWHERE } : {}) } : {}),
      id: randomUUID(), onceOnly: true, provider: "Unswitch", purpose: "Review", category: message,
      ...(request.chatId ? { chatId: request.chatId } : {}),
      ...(request.task ? { task: request.task.split(".")[0] } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(card)) > 15000) throw new Error("The request is too large for review.");
    const operation: Promise<void> = this.pending.then(async () => {
      signal.throwIfAborted();
      this.check(request);
      const choice = this.vault.locked ? "deny" : await this.ask(card, signal, operation, card.id, offer);
      if (choice !== "once" && !(choice === "always" && offer)) throw new Error(PERMISSION_DECLINED);
      signal.throwIfAborted();
      this.check(request);
      if (this.vault.locked) throw new Error("Permission expired.");
      if (choice === "always" && offer) {
        this.changes.save(offer);
        this.ui.changed(null);
      }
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
  get page() { return pageOf(this.requests.getStore()?.task); }
  /** Asked for from a window, and not by a chat, a task or anything that runs alone. */
  get fromWindow() { const r = this.requests.getStore(); return Boolean(r && !r.chatId && !r.task && !r.unattended); }
  get settingsContext() { return this.fromWindow && this.requests.getStore()?.method === "connector.dispatch"; }

  invalidate() {
    this.intents.clear();
    this.turns.clear();
    this.chatReads.clear();
    this.sessions.clear();
    this.openingSessions.clear();
    this.chatTyping.clear();
    this.refused.clear();
    this.revision++;
    this.review?.finish("deny");
  }

  /** `keepPages`: a check of the connections can change which account is the default one. A page's row names its account exactly. */
  revoke(provider?: string, { keepPages = false } = {}) {
    this.models.clear(provider);
    if (!provider) this.changes.clear();
    else if (provider === "Composio") this.changes.clear(provider);
    for (const [chat, turn] of this.turns) if (!provider || turn.provider === provider) this.turns.delete(chat);
    if (provider) {
      for (const [id, grant] of this.chatReads) if (grant.provider === provider) this.chatReads.delete(id);
      for (const [id, intent] of this.intents) if (intent.provider === provider) this.intents.delete(id);
      this.providerRevisions.set(provider, (this.providerRevisions.get(provider) ?? 0) + 1);
      if (this.review?.permission.provider === provider) this.review.finish("deny");
      const entries = this.entries();
      const retained = entries.filter(row => row.permission.provider !== provider || (keepPages && row.permission.reach === PAGES));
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
    const reach = apart(permission.reach);
    const saved = { digest: id, scopeId: digest([scope, reach]), permission, target };
    // A wider choice replaces the narrower ones it covers. Revoking it must not bring them back.
    this.saveEntries([saved], row => scope.model
      ? row.permission.provider === permission.provider && row.permission.model === permission.model
      : reach === null && !!row.permission.task && row.scopeId === digest([scope, row.permission.task]));
    return saved;
  }

  private once(id: string, provider: string, live: () => boolean) {
    const expires = Date.now() + 5 * 60_000;
    const revision = this.host.revision;
    if (this.intents.size >= 128) this.intents.delete(this.intents.keys().next().value ?? "");
    this.intents.set(id, { provider, valid: () => Date.now() < expires && revision === this.host.revision && live() });
  }

  // A signed Test click covers one broker-constructed readiness probe, never a general completion.
  verification(provider: string, body: unknown, live: () => boolean) {
    if (!isRecord(body) || body.key || typeof body.modelId !== "string" || !body.modelId) return;
    const enrolled = modelIdentity(this.vault, provider);
    const key = digest(["verify", provider, body.modelId, enrolled]);
    // A private Claude profile keeps the same identity across login/logout.
    const generation = this.providerRevisions.get(provider);
    const current = () => generation === this.providerRevisions.get(provider) && live() && enrolled === modelIdentity(this.vault, provider);
    return () => { if (enrolled && current()) this.once(key, provider, current); };
  }

  consumeVerification(provider: string, model: string) {
    const request = this.requests.getStore();
    const method = provider === "claude-code" ? "spawn.start" : "llm.completeSimple";
    if (!request || request.method !== method || request.task || request.unattended || request.purpose || request.chatId) return false;
    const enrolled = modelIdentity(this.vault, provider);
    const key = digest(["verify", provider, model, enrolled]);
    const probe = this.intents.get(key);
    this.intents.delete(key);
    if (!probe?.valid() || !enrolled) return false;
    request.checks.push(() => { if (!probe.valid()) throw new Error("Model verification expired."); });
    return true;
  }

  /** Called only after verifying the paired browser's signature over the route and complete body. */
  sentMessage(chatId: string, body: unknown, live: () => boolean) {
    const intentKey = "message:" + chatId;
    this.turns.delete(chatId);
    this.intents.delete(intentKey);
    if (!isRecord(body) || !isRecord(body.destination) || typeof body.text !== "string" || !body.text.trim()) return;
    const { provider, id } = body.destination;
    if (typeof provider !== "string" || !provider || typeof id !== "string" || !id) return;
    const enrollment = modelIdentity(this.vault, provider);
    if (!enrollment) return;
    const text = body.text.trim();
    if (body.attachments !== undefined && !Array.isArray(body.attachments)) return;
    const attachments = body.attachments?.length ?? 0;
    const hash = digest([provider, id, enrollment, text]);
    if (this.turns.size >= 128) this.turns.delete(this.turns.keys().next().value ?? "");
    this.turns.set(chatId, { hash, length: text.length, attachments, provider, live });
    if (!attachments) this.once(intentKey, provider, live);
  }

  private imageIntent = (chat: string, provider: string) => digest(["image", chat, provider, modelIdentity(this.vault, provider)]);

  /** One signed approval of one displayed image. Repeat access needs the saved image choice. */
  imageDecision(body: unknown, chat: string, live: () => boolean) {
    if (!isRecord(body) || body.decision !== "approve" || body.always === true || !isRecord(body.modelConsent) ||
        body.modelConsent.scope !== "images" || typeof body.modelConsent.provider !== "string") return;
    const { provider } = body.modelConsent;
    const id = this.imageIntent(chat, provider);
    return () => {
      if (!live() || this.vault.locked || !modelIdentity(this.vault, provider) || id !== this.imageIntent(chat, provider)) {
        throw new Error("Model permission changed.");
      }
      this.once(id, provider, live);
    };
  }

  async modelRequest(scope: Scope, context: unknown, signal: AbortSignal) {
    const request = this.requests.getStore();
    if (pageOf(request?.task)) throw new Error(PERSON_REQUIRED); // What a page shows stays on this computer.
    const enrollment = () => modelIdentity(this.vault, scope.provider);
    let intent: string | undefined;
    if (request?.method === "llm.completeSimple" && request.purpose === "online-ocr" && !request.task && !request.unattended &&
        !this.vault.locked && isOcrRequest(context)) {
      const images = this.models.images(scope.provider);
      if (images) {
        request.checks.push(() => {
          signal.throwIfAborted();
          if (this.vault.locked || this.models.images(scope.provider) !== images) throw new Error("The model or sharing permissions changed.");
        });
        this.check(request);
        return;
      }
      if (request.chatId) intent = this.imageIntent(request.chatId, scope.provider);
    }
    // Settings choices belong to the provider. They cover every request to it: any of its models, in chats,
    // Today, goals, schedules and background work. Images for text recognition keep their own choice, and automatic
    // work that names no task is never allowed.
    const standing = request && request.purpose !== "online-ocr" && (request.task || !request.unattended) && !this.vault.locked
      ? this.models.complete(scope.provider) : undefined;
    if (request && standing) {
      request.checks.push(() => {
        signal.throwIfAborted();
        if (this.vault.locked || this.models.complete(scope.provider) !== standing) throw new Error("The model or sharing permissions changed.");
      });
      if (request.chatId) this.intents.delete("message:" + request.chatId);
      this.check(request);
      return;
    }
    if (scope.purpose === "Conversation" && request?.chatId && !request.task && !request.unattended && request.method === "llm.streamSimple") {
      const chat = request.chatId;
      const key = "message:" + chat;
      const turn = this.turns.get(chat);
      const messages: unknown[] = isRecord(context) && Array.isArray(context.messages) ? context.messages : [];
      const user = messages.findLast(m => isRecord(m) && m.role === "user");
      const matches = turn && matchesTurn(turn, scope, enrollment(), user);
      if (matches && scope.category === "conversation text" && user === messages.at(-1) &&
          isRecord(user) && typeof user.content === "string") intent = key;
      else this.intents.delete(key);
    }
    // A saved choice covering attachments or tools also covers a later request with fewer categories.
    const categories = scope.category.split(", ");
    const supersets = ["conversation text, tools and results", "conversation text, attachments", "conversation text, tools and results, attachments"]
      .filter(category => category !== scope.category && categories.every(item => category.split(", ").includes(item)))
      .map(category => ({ ...scope, category }));
    const whole = wholeModel(scope);
    await this.require(scope, () => this.vault.credentialIdentity(scope.provider), signal, { alternatives: [...supersets, whole], intent, remember: { scope: whole } });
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
    return this.bindBudget(policy, choice, live, intent);
  }

  private bindBudget(policy: BudgetKey, choice: "allow" | "each" | "once", live: () => boolean, intent?: string) {
    const scope = budgetScope(policy);
    const enrolled = this.budgetEnrollment();
    const version = this.providerRevisions.get(scope.provider);
    const revision = this.revision;
    return () => {
      if (!live() || this.vault.locked || !enrolled || enrolled !== this.budgetEnrollment() || revision !== this.revision ||
          version !== this.providerRevisions.get(scope.provider)) throw new Error("OpenBudget permission changed.");
      if (choice === "once" && intent) {
        this.once(intent, scope.provider, live);
        return;
      }
      if (choice === "each") {
        this.revokeBudgetScope(policy);
        return;
      }
      const id = digest([scope, EVERYWHERE, enrolled]);
      if (!this.entries().some(entry => entry.digest === id)) this.save(scope, id, { ...visibleScope(scope), reach: EVERYWHERE });
    };
  }

  private revokeBudgetScope(policy: BudgetKey) {
    const scope = budgetScope(policy);
    this.providerRevisions.set(scope.provider, (this.providerRevisions.get(scope.provider) ?? 0) + 1);
    for (const [id, intent] of this.intents) if (intent.provider === scope.provider) this.intents.delete(id);
    if (this.review?.permission.provider === scope.provider) this.review.finish("deny");
    this.remove(this.entries().filter(({ permission }) => permission.provider !== scope.provider || permission.reach === SCHEDULES ||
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
  private bindRead(read: Pick<ReadScope, "scope" | "enrollment"> & { target?: ReadReceipt }, live: () => boolean, reach: Reach = EVERYWHERE): () => Entry {
    const { target, scope, enrollment } = read;
    const revision = this.revision;
    const generation = this.providerRevisions.get(scope.provider);
    const id = digest([scope, reach, enrollment()]);
    return () => {
      if (!live() || this.vault.locked || revision !== this.revision || generation !== this.providerRevisions.get(scope.provider) ||
          !enrollment() || id !== digest([scope, reach, enrollment()])) throw new Error("Read permission changed.");
      return { target, digest: id, scopeId: digest([scope, apart(reach)]), permission: { ...visibleScope(scope), ...(reach === PAGES ? {} : { accountReads: true }), reach } };
    };
  }

  private saveEntries(entries: Entry[], covers: (row: Entry) => boolean = () => false) {
    // Retire covered operation-level choices. They must not reappear as
    // fallback authorizations when the account-wide grant is later revoked.
    const scopes = entries.flatMap(entry => entry.target && !taskRow(entry) ? this.reads.card(entry.target)?.scope ?? [] : []);
    const forTask = ({ scopeId, permission: { task } }: Entry) => !!task && scopes.some(scope => scopeId === digest([scope, task]));
    const retained = this.entries().filter(entry => !covers(entry) && !forTask(entry)).filter(entry => entry.target || taskRow(entry) ||
      !scopes.some(scope => scope.provider === entry.permission.provider && entry.permission.purpose === "Read" &&
        entry.scopeId === digest([{ ...scope, category: entry.permission.category }, null])));
    const merged = new Map(retained.map(entry => [entry.scopeId, entry]));
    for (const entry of entries) {
      if (merged.get(entry.scopeId)?.digest !== entry.digest) merged.set(entry.scopeId, entry);
    }
    if (merged.size > 512) throw new Error("Remove a saved permission in Settings before adding another.");
    this.vault.commitPolicyBlobs({ [key]: [...merged.values()], [legacy]: [] }, {});
    const pending = this.review;
    if (pending && entries.some(e => e.digest === pending.digest || pending.accepted?.has(e.digest))) pending.finish("covered");
    else this.ui.changed(pending?.permission ?? null);
  }

  readDecision(body: unknown, chat: string, live: () => boolean) {
    if (!isRecord(body) || body.decision !== "approve" || !isRecord(body.readAccess) ||
        (body.always === true && body.via !== "click")) return;
    const read = this.reads.card(body.readAccess);
    if (!read) return;
    const { duration, scheduled } = body.readAccess;
    if (scheduled === true && body.always !== true) return;
    const resolve = this.bindRead(read, live, scheduled === true ? SCHEDULES : EVERYWHERE);
    return () => {
      const entry = resolve();
      const id = digest([chat, digest([read.scope, null, read.enrollment()])]);
      if (body.always === true) {
        this.chatReads.delete(id);
        this.saveEntries([entry]);
      } else if (duration === "chat") {
        if (this.chatReads.size >= 512) this.chatReads.delete(this.chatReads.keys().next().value ?? "");
        this.chatReads.set(id, { app: read.target.app, scopeId: entry.scopeId, provider: read.scope.provider });
      } else this.once(id, read.scope.provider, live);
    };
  }

  /** Save permission on a stopped automatic run. The signed body names exactly what that card showed. */
  stopDecision(body: unknown, live: () => boolean): (() => ReadReceipt | undefined) | undefined {
    if (!isRecord(body) || body.via !== "click") return;
    if (body.refused !== undefined) return this.refused.choice(body.refused, live);
    const save = body.changeAccess !== undefined ? this.changes.card({ decision: "approve", always: true, via: "click", changeAccess: body.changeAccess }, live)
      : body.budgetRead === "readPolicy" || body.budgetRead === "investmentReadPolicy" ? this.bindBudget(body.budgetRead, "allow", live)
      : this.readDecision({ decision: "approve", always: true, via: "click", readAccess: body.readAccess }, "", live);
    return save && (() => { save(); return undefined; });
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
      const matches = (entry: Entry) => !taskRow(entry) && (scopeId ? entry.scopeId === scopeId :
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

  /** A signed choice under Scheduled task access. It never changes what chats may do. */
  scheduledSettings(app: string, policy: unknown, accounts: unknown, live: () => boolean) {
    if (!["allow", "ask", "inherit"].includes(String(policy))) return;
    const budget = app === "openbudget";
    const reads = policy !== "allow" ? [] : !budget ? this.reads.settings(app, accounts) : !this.budgetEnrollment() ? []
      : (["readPolicy", "investmentReadPolicy"] as const).map(key => ({ scope: budgetScope(key), enrollment: this.budgetEnrollment }));
    const bindings = reads.map(read => this.bindRead(read, live, SCHEDULES));
    return () => {
      if (!live()) throw new Error("Read permission changed.");
      if (bindings.length) return this.saveEntries(bindings.map(resolve => resolve()));
      const current = this.entries();
      const retained = current.filter(({ permission, target }) => permission.reach !== SCHEDULES ||
        (budget ? permission.provider !== "OpenBudget" : target?.app !== app));
      if (retained.length !== current.length) this.remove(retained);
    };
  }

  /** A signed "Show it here", or its opposite. It covers one page and the accounts it names, never a chat or a schedule. */
  pageSettings(page: string, body: unknown, live: () => boolean) {
    const choice = pageChoice(page, body, account => this.reads.card(account));
    if (!choice) return;
    const bindings = choice.show ? choice.reads.map(read => this.bindRead(read, live, PAGES)) : [];
    const hidden = new Set(choice.show ? [] : choice.reads.map(({ scope }) => digest([scope, PAGES])));
    return () => {
      if (!live()) throw new Error("Read permission changed.");
      if (choice.show) return this.saveEntries(bindings.map(resolve => resolve()));
      this.remove(this.entries().filter(entry => !hidden.has(entry.scopeId)));
    };
  }

  accountRead(read: ReadScope, signal: AbortSignal, alternatives: Scope[] = [], operation?: string) {
    const { page } = this, shown = page && pageRead(page, read, operation);
    if (page) {
      if (!shown) throw new Error("A page can't read this.");
      return this.require(shown.scope, shown.enrollment, signal, { target: shown.target });
    }
    return this.require(read.scope, read.enrollment, signal, { alternatives, target: read.target, description: operation,
      // Garmin and Oura keep separate choices for chats and schedules.
      ...(this.reads.health(read.target.app) && this.requests.getStore()?.task ? { remember: { reach: SCHEDULES } } : {}) });
  }

  /** Bind a signed browser card to the exact site it named. Sensitive controls are reviewed one by one and never reach this. */
  browserDecision(body: unknown, chat: string, live: () => boolean) {
    if (!isRecord(body) || body.decision !== "approve" || !isRecord(body.browserConsent)) return;
    const { origin, permission, scopeId } = body.browserConsent;
    if (typeof origin !== "string" || browserAddress(origin)?.origin !== origin) return;
    const click = body.via === "click";
    if (body.always === true && !click) return;
    const session = click && isRecord(body.browserSession) && body.browserSession.actions === true;
    const typing = click && body.browserChatTyping === true;
    const use = isBrowserSiteUse(permission) ? permission : undefined;
    if (!use && !session && !typing) return;
    const revision = this.revision;
    return () => {
      if (!live() || this.vault.locked || revision !== this.revision) throw new Error("Browser permission changed.");
      if (session) bounded(typeof scopeId === "string" ? this.sessions : this.openingSessions, typeof scopeId === "string" ? scopeId : chat);
      if (typing) bounded(this.chatTyping, chat);
      if (use && body.always === true) this.saveEntries([siteEntry(origin, use)]);
      else if (use) this.once(digest([chat, siteScope(origin, use)]), origin, live);
    };
  }

  /** Settings switches and the panel's session switch carry the same signed evidence as a card. */
  browserSettings(pathname: string, body: unknown, live: () => boolean) {
    if (!isRecord(body) || typeof body.enabled !== "boolean") return;
    const enabled = body.enabled;
    let change: (() => void) | undefined;
    if (pathname === "/api/settings/browser-sites") {
      const { origin, permission } = body;
      if (typeof origin !== "string" || browserAddress(origin)?.origin !== origin || !isBrowserSiteUse(permission)) return;
      const entry = siteEntry(origin, permission);
      change = () => {
        if (enabled) this.saveEntries([entry]);
        else this.removeSite(entry);
      };
    } else if (pathname === "/api/settings/browser-chat-typing" && typeof body.chatId === "string") {
      const chat = body.chatId;
      change = () => { if (enabled) bounded(this.chatTyping, chat); else this.chatTyping.delete(chat); };
    } else if (pathname === "/api/plugins/browser/session-permission" && body.kind === "actions" && typeof body.scopeId === "string") {
      const id = body.scopeId;
      change = () => { if (enabled) bounded(this.sessions, id); else this.sessions.delete(id); };
    }
    const apply = change;
    return apply && (() => {
      if (!live() || (enabled && this.vault.locked)) throw new Error("Browser permission changed.");
      apply();
    });
  }

  private removeSite(entry: Entry) {
    const { provider } = entry.permission;
    for (const [id, intent] of this.intents) if (intent.provider === provider) this.intents.delete(id);
    if (this.review?.digest === entry.digest) this.review.finish("deny");
    const current = this.entries();
    const retained = current.filter(row => row.digest !== entry.digest);
    if (retained.length !== current.length) this.remove(retained);
  }

  /** Allow one page action, once its kind is known to be one that a site choice may cover. */
  async site(origin: string, { use, savable }: BrowserUse, page: SitePage, detail: () => string, signal: AbortSignal) {
    const request = this.requests.getStore();
    if (!request || this.vault.locked) throw new Error("Broker permission unavailable.");
    const chat = request.chatId;
    if (chat && !request.task && !request.unattended && use !== "uploads") {
      if (page.sessionActions && this.openingSessions.delete(chat)) bounded(this.sessions, page.scopeId);
      const covered = () => (page.sessionActions && this.sessions.has(page.scopeId)) || (use === "typing" && this.chatTyping.has(chat));
      if (covered()) {
        request.checks.push(() => { if (this.vault.locked || !covered()) throw new Error("Browser permission changed."); });
        this.check();
        return true;
      }
    }
    if (!savable) return false;
    const scope = siteScope(origin, use);
    await this.require(scope, () => SITE_ENROLLMENT, signal, {
      alternatives: use === "typing" ? [siteScope(origin, "actions")] : [],
      intent: digest([chat, scope]), target: { app: "browser", origin, permission: use }, detail,
    });
    return true;
  }

  async require(scope: Scope, enrollment: () => unknown, signal: AbortSignal, options: GrantOptions = {}) {
    const { alternatives = [], target, description } = options;
    let { intent } = options;
    const request = this.requests.getStore();
    if (!request || this.vault.locked) throw new Error("Broker permission unavailable.");
    const { task, unattended } = request;
    const page = pageOf(task);
    if (unattended && !task) throw new Error(PERSON_REQUIRED);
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
    if (target && target.app !== "browser" && request.chatId && !task && !unattended) {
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
    const website = target?.app === "browser";
    const reach = website ? undefined : options.remember?.reach ?? EVERYWHERE;
    const kept = options.remember?.scope ?? scope;
    const reaches = page ? [PAGES] : website ? [task ?? null] : task ? [task, SCHEDULES, EVERYWHERE] : [null, EVERYWHERE];
    const accepted = new Set([scope, ...alternatives].flatMap(item => reaches.map(kind => digest([item, kind, enrollment()]))));
    const lookup = () => this.entries().find(row => accepted.has(row.digest));
    let saved = lookup();
    if (!saved) {
      // A site needs a person watching, so no saved choice could let an automatic run use it.
      if (unattended && (website || page)) throw new Error(PERSON_REQUIRED);
      const permission: DispatchPermission = { ...visibleScope(scope, task, description),
        ...(target && !website ? { accountReads: true } : {}), ...(reach ? { reach } : {}) };
      const keep = () => {
        const { id: rowId, accountReads } = permission;
        const row = { ...visibleScope(kept), id: rowId, ...(accountReads ? { accountReads } : {}), ...(reach ? { reach } : {}) };
        return lookup() ?? this.save(kept, digest([kept, reach ?? null, enrollment()]), row, target);
      };
      // An automatic run stops with the same offer a live card would make.
      if (unattended) throw new TaskPermissionRequired(this.refused.add(digest([id, description]), { permission,
        current: () => !this.vault.locked && request.revision === this.revision && providerRevision === this.providerRevisions.get(scope.provider) && id === current(),
        save: () => { keep(); return this.readReceipt({ permission, digest: id, target, accepted }); } }));
      // Concurrent calls may reuse a committed grant, never another request's one-time decision.
      const operation: Promise<void> = this.pending.then(async () => {
        verify();
        saved = lookup();
        if (saved) return;
        const card = { ...permission, ...(options.detail ? { detail: options.detail() } : {}), ...(request.chatId ? { chatId: request.chatId } : {}) };
        const choice = await this.ask(card, signal, operation, id, target, accepted);
        if (choice === "deny") throw new Error(PERMISSION_DECLINED);
        await authorizeProviderSend();
        verify();
        if (choice === "once") return;
        if (choice === "covered") {
          saved = lookup();
          if (!saved) throw new Error("Broker permission revoked.");
          return;
        }
        if (choice !== "always") throw new Error("Invalid permission decision.");
        saved = keep();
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
