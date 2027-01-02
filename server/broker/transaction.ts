import { createHash } from "node:crypto";
import { isRecord } from "../../shared/record.ts";
import { browserAddress } from "../../shared/browser-navigation.ts";
import { browserUse, type BrowserElementRef } from "../security/browser-use.ts";
import { showInvisible } from "../connectors/review-card.ts";
import { isForPage } from "../connectors/direct/mac-calendar-protocol.ts";
import { SHOP_READ_OPERATIONS, validateShopRequest } from "../connectors/shop-operations.ts";
import { telebeeActionLabel, isTelebeeReadOperation, validateTelebeeRequest } from "../connectors/telebee-operations.ts";
import { PageChanges } from "./page-changes.ts";
import { parseTelebeeSettingsRoute } from "./telebee-transport.ts";
import { TELEBEE_VAULT_KEY } from "../store/vault-paths.ts";
import { DYNAMIC_CATALOG_SLUGS, VERIFIED_SEARCH_READS_LIST } from "../../shared/connector-policy-tables.mjs";
import { isCatalogOperation, isCatalogRead, isComposioControlSlug, unsupportedDelivery } from "../connectors/composio/operations.ts";
import { plannedCalls } from "../connectors/composio/dispatch.ts";
import { credentialFinding, isJwtOnlyUrlFinding, safeUrlDisplay } from "../disclosure/precheck.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import type { HostPermissions } from "./host-permissions.ts";
import { ouraEnrollment } from "./provider-proxies.ts";
import { composioGrantIdentity, digest } from "./read-scopes.ts";
import type { AccountChanges } from "../../shared/account-changes.ts";
import { directChange } from "./change-grants.ts";
import type { EventReview } from "../../shared/event-review.ts";
import { EventReviews, isCalendar } from "./event-review.ts";
import { READ_CHARS } from "./hosted-event-review.ts";
import { AzureSetups } from "./azure-setup.ts";
import { OwnServers } from "./own-servers.ts";
import { BrokerGrants } from "./grants.ts";
import { PreparedConnectorRequests } from "./connector-requests.ts";
import { authorizeProviderSend } from "./provider-authority.ts";
import { EVERYWHERE } from "./page-reads.ts";
import { PERSON_REQUIRED } from "./protocol.ts";
import type { PermissionUI } from "./review-audience.ts";

/** Only application content belongs here. Never pass provider authentication fields to a prompt. */
export function checkApplicationData(value: unknown, vault?: EncryptedVaultStore) {
  const finding = credentialFinding(value, vault && (text => vault.checkManagedContent(text)));
  if (finding === "credential") throw new Error("Remove the credential before sending. Saved trust cannot authorize sharing it.");
  if (finding) throw new Error("Cannot safely inspect the outgoing content. Reduce it before sending.");
}

const SPEECH = { provider: "ElevenLabs", purpose: "Speech synthesis", category: "Text" };

// The standard JPEG compression tables (ITU T.81, tables K.5 and K.6) contain these bytes in
// order. As text they read as a bot token, so a scan refused nearly every photo.
const JPEG_TABLE_TEXT = Buffer.from("56789:CDEFGHIJSTUVWXYZcdefghijstuvwxyz", "latin1");

function withoutJpegTables(bytes: Buffer) {
  let at = bytes.indexOf(JPEG_TABLE_TEXT);
  if (at < 0) return bytes;
  const copy = Buffer.from(bytes);
  for (; at >= 0; at = copy.indexOf(JPEG_TABLE_TEXT, at)) copy.fill(0, at, at + JPEG_TABLE_TEXT.length);
  return copy;
}

/** Keep the decoder bounded and inspect across transport chunk boundaries. */
export function checkAttachment(content: Buffer, vault?: EncryptedVaultStore) {
  const bytes = withoutJpegTables(content);
  const block = 256 * 1024;
  for (let i = 0; i < bytes.length; i += block) {
    const text = bytes.subarray(Math.max(0, i - 8192), i + block).toString("utf8");
    checkApplicationData(text, vault);
  }
}

/** How long the exact request may be when the card also says what it changes. A person has to read any other one whole. */
const LISTED_CHARS = 48_000;

/** Show all significant fields or stop. Escape control characters even on a foreground terminal. */
export function transactionPreview(operation: string, data: unknown, limit = READ_CHARS) {
  checkApplicationData(data);
  const visible = showInvisible(JSON.stringify(data)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    ch => "⟨U+" + ch.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0") + "⟩");
  if (visible.length > limit) throw new Error("The operation is too large for review. Split it into smaller requests.");
  return operation + "\n\n" + visible;
}

/** Shows a file by its size and fingerprint, once its bytes have been checked. */
function fileSummary(contentBase64: string, expected: unknown, vault: EncryptedVaultStore) {
  const bytes = Buffer.from(contentBase64, "base64");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== expected) throw new Error("Attachment content changed.");
  checkAttachment(bytes, vault);
  return { bytes: bytes.length, sha256 };
}

function withoutFiles(params: Record<string, unknown>, vault: EncryptedVaultStore) {
  if (params.app === "dropbox" && typeof params.data === "string") {
    const { data: _data, ...request } = params;
    return { ...request, ...fileSummary(params.data, params.sha256, vault) };
  }
  const args = params.args;
  if (!isRecord(args) || !Array.isArray(args.attachments)) return params;
  const attachments = args.attachments.map(entry => {
    if (!isRecord(entry) || typeof entry.contentBase64 !== "string") throw new Error("Invalid attachment.");
    return { filename: entry.filename, contentType: entry.contentType, ...fileSummary(entry.contentBase64, entry.sha256, vault) };
  });
  return { ...params, args: { ...args, attachments } };
}

/** The broker owns the request throughout the prompt. No confirmation token goes back to the controller. */
export class TransactionReview {
  readonly grants: BrokerGrants;
  readonly azure: AzureSetups;
  readonly servers: OwnServers;
  constructor(private readonly host: Pick<HostPermissions, "confirmTransaction" | "revision">, private readonly vault: EncryptedVaultStore, ui: PermissionUI) {
    this.grants = new BrokerGrants(vault, host, ui);
    this.azure = new AzureSetups(vault);
    this.servers = new OwnServers(vault);
  }

  inspect(data: unknown) {
    checkApplicationData(data, this.vault);
  }

  async browser(url: string, action: unknown, signal: AbortSignal,
    page: { scopeId: string; sessionActions: boolean; refs: ReadonlyMap<string, BrowserElementRef> }) {
    if (!isRecord(action)) throw new Error("Invalid browser operation.");
    if (action.op === "open") {
      const finding = credentialFinding(action.url, text => this.vault.checkManagedContent(text));
      if (!finding) return;
      if (finding === "credential" && typeof action.url === "string" && isJwtOnlyUrlFinding(action.url)) {
        await this.confirm(
          "Open signed link in browser",
          { origin: new URL(action.url).origin, url: safeUrlDisplay(action.url), token: "JWT redacted" },
          signal,
          this.grants.unattended,
        );
        return;
      }
      if (finding === "credential") throw new Error("Remove the credential before sending. Saved trust cannot authorize sharing it.");
      throw new Error("Cannot safely inspect the outgoing content. Reduce it before sending.");
    }
    if (["snapshot", "scroll", "navigate"].includes(String(action.op))) return;
    let operation = action;
    if (action.op === "upload" && Array.isArray(action.files)) {
      operation = { ...action, files: action.files.map(file => {
        if (!isRecord(file) || typeof file.data !== "string") throw new Error("Invalid upload.");
        const content = Buffer.from(file.data, "base64");
        checkAttachment(content, this.vault);
        return { name: file.name, mime: file.mime, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
      }) };
    }
    const origin = browserAddress(new URL(url).origin)?.origin;
    const use = origin ? browserUse(action, origin, page.refs) : undefined;
    this.inspect(operation);
    if (origin && use && await this.grants.site(origin, use, page, () => transactionPreview("Browser interaction", { url, operation }), signal)) return;
    await this.confirm("Browser interaction", { url, operation }, signal, this.grants.unattended);
  }

  /** Whether ElevenLabs gets text in chats without a question to the person first. This never asks. */
  speechAllowed(): boolean {
    const enrollment = this.vault.credentialIdentity("elevenlabs");
    if (this.vault.locked || !enrollment) return false;
    const ids = [null, EVERYWHERE].map(reach => digest([SPEECH, reach, enrollment]));
    return this.grants.entries().some(row => ids.includes(row.digest));
  }

  private permit(scope: Parameters<BrokerGrants["require"]>[0], enrollment: () => unknown, signal: AbortSignal) {
    this.inspect(scope);
    return this.grants.require(scope, enrollment, signal);
  }

  async model(provider: string, model: string, context: unknown, signal: AbortSignal, operation: "chat" | "completion") {
    this.inspect(context);
    const encoded = JSON.stringify(context) ?? "";
    const category = [
      "conversation text",
      ...(/"role":"toolResult"|"tools":\[\{/.test(encoded) ? ["tools and results"] : []),
      ...(/"type":"(?:image|file|audio|video)"/.test(encoded) ? ["attachments"] : []),
    ].join(", ");
    // The broker selects the operation. A declared auxiliary purpose can only narrow its scope.
    const purpose = operation === "chat" ? "Conversation" : "Completion · " + (this.grants.purpose ?? "general");
    const scope = { provider, model, purpose, category };
    this.inspect(scope);
    await this.grants.modelRequest(scope, context, signal);
  }

  private connectorRequests = new WeakMap<Set<string>, PreparedConnectorRequests>();
  /** Changes the person just made on the Inbox or Calendar page, each good for one matching request. */
  readonly pages = new PageChanges();
  readonly events = new EventReviews();
  private telebeeSettingsIntents = new Map<string, { expires: number; valid: () => boolean }[]>();

  clearTelebeeSettings() {
    this.telebeeSettingsIntents.clear();
  }

  /** Binds a signed Telebee Settings UI request to one short-lived, exact-payload broker dispatch. */
  authorizeTelebeeSettings(
    method: string,
    pathname: string,
    body: unknown,
    emptyBody: boolean,
    live: () => boolean,
  ): (() => void) | undefined {
    const parsed = parseTelebeeSettingsRoute(method, pathname, body, emptyBody);
    if (!parsed) return undefined;
    const enrolled = this.vault.readBlob<{ enrollment?: string }>(TELEBEE_VAULT_KEY)?.enrollment;
    if (!enrolled) return undefined;
    const revision = this.host.revision;
    const key = digest(["telebee-settings", enrolled, parsed.name, parsed.args]);
    const valid = () =>
      live() &&
      !this.vault.locked &&
      revision === this.host.revision &&
      enrolled === this.vault.readBlob<{ enrollment?: string }>(TELEBEE_VAULT_KEY)?.enrollment;
    return () => {
      if (!valid()) return;
      const now = Date.now();
      for (const [k, list] of this.telebeeSettingsIntents) {
        const fresh = list.filter(entry => entry.expires > now);
        if (fresh.length === 0) this.telebeeSettingsIntents.delete(k);
        else if (fresh.length !== list.length) this.telebeeSettingsIntents.set(k, fresh);
      }
      const existing = this.telebeeSettingsIntents.get(key) ?? [];
      if (!this.telebeeSettingsIntents.has(key) && this.telebeeSettingsIntents.size >= 32) {
        const oldest = this.telebeeSettingsIntents.keys().next().value;
        if (oldest !== undefined) this.telebeeSettingsIntents.delete(oldest);
      }
      this.telebeeSettingsIntents.set(key, [...existing, { expires: now + 30_000, valid }].slice(-8));
    };
  }

  private consumeTelebeeSettings(request: { name: string; args: Record<string, unknown> }, enrolled: string | undefined): boolean {
    if (!this.grants.settingsContext || !enrolled || this.vault.locked) return false;
    const key = digest(["telebee-settings", enrolled, request.name, request.args]);
    const list = this.telebeeSettingsIntents.get(key);
    if (!list || list.length === 0) return false;
    const now = Date.now();
    let matched: { expires: number; valid: () => boolean } | undefined;
    while (list.length > 0) {
      const entry = list.shift()!;
      if (entry.expires > now && entry.valid()) {
        matched = entry;
        break;
      }
    }
    if (list.length === 0) this.telebeeSettingsIntents.delete(key);
    if (!matched) return false;
    this.grants.bindOnce(matched.expires);
    return true;
  }

  reset() {
    this.connectorRequests = new WeakMap();
    this.telebeeSettingsIntents.clear();
    this.pages.clear();
    this.events.clear();
    this.grants.invalidate();
  }

  async resolve(method: string, params: Record<string, unknown>, ctx: {
    ownedChildren: Set<string>; abort: AbortController; unattended: boolean;
    replyReview?: (target: unknown, text: string) => Promise<void>;
    preparedId?: string; directReview?: (effect: string, owner: string | undefined, payload: Record<string, unknown>, account?: string) => Promise<void>;
  }) {
    if (method === "connector.prepare" || method === "connector.dispatch" || method === "connector.discard") {
      let requests = this.connectorRequests.get(ctx.ownedChildren);
      if (!requests) this.connectorRequests.set(ctx.ownedChildren, (requests = new PreparedConnectorRequests()));
      if (method === "connector.prepare") return { result: requests.stage(params.method, params.payload, this.grants.binding()) };
      if (typeof params.id !== "string" || Object.keys(params).length !== 1) throw new Error("Invalid connector authorization.");
      if (method === "connector.discard") { requests.discard(params.id); return { result: true }; }
      const prepared = requests.consume(params.id, this.grants.binding());
      ctx.preparedId = params.id;
      method = prepared.method;
      params = prepared.params;
      await this.connector(method, params, ctx.abort.signal, ctx.unattended, prepared.expires);
      ctx.abort.signal.throwIfAborted();
      ctx.directReview = (effect, owner, payload, account) => this.direct(effect, payload, owner, ctx.abort.signal, ctx.unattended, prepared.expires, account);
      ctx.replyReview = (target, text) => this.confirm(prepared.method, { target, text }, ctx.abort.signal, ctx.unattended, prepared.expires);
    } else throw new Error("Unknown connector operation.");

    return { method, params };
  }

  async confirm(operation: string, value: unknown, signal: AbortSignal, unattended: boolean, expires?: number): Promise<void> {
    await this.review(operation, value, signal, unattended, expires);
  }

  /** A click on a page stands for one exact change. A chat, a task or a plugin can never use it. */
  private async clicked(take: () => number | undefined): Promise<boolean> {
    if (!this.grants.settingsContext || this.vault.locked) return false;
    const expires = take();
    if (expires === undefined) return false;
    this.grants.bindOnce(expires);
    await authorizeProviderSend();
    return true;
  }

  /** One picture of a message the person asked to see. */
  picture(url: unknown) {
    if (!this.grants.fromWindow || this.vault.locked || this.pages.picture(url) === undefined) throw new Error("Choose the pictures to show again.");
  }

  /** Resolves to true when saved choices covered the change, so nobody was asked. */
  private async review(operation: string, value: unknown, signal: AbortSignal, unattended: boolean, expires = Date.now() + 90_000, changes?: AccountChanges[],
    describe?: () => EventReview | undefined) {
    const alone = unattended || this.grants.unattended;
    if (alone && !changes) throw new Error(PERSON_REQUIRED);
    this.inspect(value);
    const revision = this.host.revision;
    this.grants.bindOnce(expires);
    const current = () => {
      signal.throwIfAborted();
      this.grants.check();
      if (this.vault.locked || revision !== this.host.revision || Date.now() >= expires)
        throw new Error("Host authorization expired or changed.");
    };
    current();
    const deadline = AbortSignal.timeout(Math.max(0, expires - Date.now()));
    const covered = this.grants.coversChange(changes);
    if (!covered && alone) this.grants.refuseChange();
    if (!covered) {
      const event = describe?.();
      await this.host.confirmTransaction(transactionPreview(operation, value, event && LISTED_CHARS), AbortSignal.any([signal, deadline]), event);
    }
    current();
    await authorizeProviderSend();
    current();
    return covered;
  }

  private composioEnrollment() {
    const enrollment = this.vault.readBlob("composio:oauth");
    const current = this.vault.bindBlobEnrollment("composio:oauth");
    return () => {
      current();
      if (enrollment !== this.vault.readBlob("composio:oauth")) throw new Error("The Composio account changed.");
    };
  }

  /** Explicit read exceptions only. A mixed batch is reviewed as one operation. */
  async connector(method: string, params: Record<string, unknown>, signal: AbortSignal, unattended: boolean, expires: number) {
    const approve = (label: string, data: unknown, changes?: AccountChanges[], describe?: () => EventReview | undefined) =>
      this.review(label, data, signal, unattended, expires, changes, describe);
    switch (method) {
      case "direct.mailOp":
      case "direct.caldavOp":
      case "direct.macCalendarOp":
      case "direct.dropboxOp":
        // DirectAccounts classifies the operation with the real enrolled owner before confirming.
        return;
      case "composio.callTool": {
        this.inspect(params);
        if (typeof params.name !== "string") throw new Error("Invalid Composio operation.");
        if (params.name === "COMPOSIO_MULTI_EXECUTE_TOOL") {
          if (!isRecord(params.args)) throw new Error("Invalid Composio batch.");
          const calls = plannedCalls(params.args);
          for (const call of calls) {
            if (isComposioControlSlug(call.slug)) throw new Error("Unsupported nested Composio tool.");
            const refusal = unsupportedDelivery(call.slug, call.args);
            if (refusal) throw new Error(refusal);
            if (!isCatalogOperation(call.slug) && !VERIFIED_SEARCH_READS_LIST.includes(call.slug) &&
                !Object.hasOwn(DYNAMIC_CATALOG_SLUGS, call.slug)) throw new Error("Unclassified Composio operation.");
          }
          const isRead = (call: { slug: string }) => isCatalogRead(call.slug) || VERIFIED_SEARCH_READS_LIST.includes(call.slug);
          const permitReads = async (reads: typeof calls) => {
            // One default-account lookup must not turn the entire batch into a
            // new permission. Validate all scopes before asking about any of them.
            const scoped = reads.map(call => {
              const read = this.grants.reads.composio(call);
              return { read, scope: read?.scope ?? this.grants.reads.operation(call), operation: call.slug };
            });
            const seen = new Set<string>();
            for (const { read, scope, operation } of scoped) {
              const key = digest(scope);
              if (seen.has(key)) continue;
              seen.add(key);
              if (read) await this.grants.accountRead(read, signal, [], operation);
              else await this.permit(scope, () => composioGrantIdentity(this.vault), signal);
            }
          };
          const reads = calls.filter(isRead);
          if (reads.length === calls.length) return permitReads(reads);
          const current = this.composioEnrollment();
          if (await this.clicked(() => this.pages.hosted(calls))) return current();
          const changes = this.grants.changes.hosted(calls.filter(call => !isRead(call)));
          const covered = await approve("Composio · change or unverified operation", { session: params.args.session_id, calls }, changes,
            () => this.events.describeHosted(calls, composioGrantIdentity(this.vault)));
          // Skipping the review of the whole batch must not also skip its reads.
          if (covered) await permitReads(reads);
          current();
        } else if (params.name === "COMPOSIO_MANAGE_CONNECTIONS") {
          const current = this.composioEnrollment();
          await approve("Composio · change connected accounts", params.args);
          current();
        } else if (!["COMPOSIO_GET_TOOL_SCHEMAS", "COMPOSIO_SEARCH_TOOLS", "COMPOSIO_WAIT_FOR_CONNECTIONS"].includes(params.name)) {
          throw new Error("Unsupported Composio tool.");
        }
        return;
      }
      case "composio.transferBegin": {
        const current = this.composioEnrollment();
        this.inspect(params.plan);
        if (await this.clicked(() => this.pages.files(params.plan))) return current();
        await approve("Upload files to Composio and deliver to the selected account", { session: params.session, plan: params.plan });
        current();
        return;
      }
      case "composio.transferStep":
        if (unattended) throw new Error("A file transfer requires an attended session.");
        return; // FileTransfers verifies the approved plan, chunks and one-use delivery.
      case "mcpHttp.op": {
        const id = String(params.serverId);
        const current = this.vault.bindCredentials(["mcp:" + id, "mcp_endpoint:" + id]);
        await approve("Custom MCP · unverified tool", params);
        if (!current()) throw new Error("The MCP account changed.");
        return;
      }
      case "telegram.reply":
      case "slackChannel.reply":
        return; // The adapter resolves the enrolled recipient and actual translated notice first.
      case "http.elevenlabs":
        this.inspect({ path: params.path, body: params.body });
        if (params.body && !params.apiKeyOverride) return this.permit(SPEECH,
          () => this.vault.credentialIdentity("elevenlabs"), signal);
        return;
      case "http.garmin":
      case "http.oura": {
        this.inspect(params.path);
        const read = this.grants.reads.health(method.slice(5));
        const previous = { provider: method, purpose: "Read",
          category: String(params.path ?? "").split("?")[0]?.replace(/\d{4}-\d{2}-\d{2}/g, "{date}") ?? "" };
        if (read && !params.apiKeyOverride && !params.verifyOnly) return this.grants.accountRead(read, signal, [previous]);
        return this.permit(previous,
          () => method === "http.garmin" ? this.vault.readBlob("garmin:auth") : ouraEnrollment(this.vault.readBlob("oura:oauth")), signal);
      }
      case "shop.callTool": {
        const request = validateShopRequest(params.name, params.args);
        if (SHOP_READ_OPERATIONS.some(op => op === request.name)) return this.inspect(request);
        await approve("Shop · cart or checkout change", request);
        return;
      }
      case "openbudget.callTool":
        this.inspect(params);
        return this.grants.budgetRead(params, signal);
      case "telebee.callTool": {
        const request = validateTelebeeRequest(params.name, params.args);
        this.inspect(request);
        const enrollment = this.vault.readBlob<{ enrollment?: string }>(TELEBEE_VAULT_KEY)?.enrollment;
        if (this.consumeTelebeeSettings(request, enrollment)) {
          await authorizeProviderSend();
          return;
        }
        if (isTelebeeReadOperation(request.name)) {
          return this.permit(
            { provider: "Telebee", purpose: "Read", category: "Call history and settings" },
            () => this.vault.readBlob<{ enrollment?: string }>(TELEBEE_VAULT_KEY)?.enrollment,
            signal,
          );
        }
        await approve("Telebee · " + telebeeActionLabel(request.name), request);
        return;
      }
      case "telebee.replyLookup":
        return; // The adapter verifies the single-use ticket and calls ctx.replyReview.
      case "telebee.pollInbound":
      case "telebee.trackInbound":
        return;
      case "composio.readAttachment":
        this.inspect(params);
        return this.permit({ provider: "Composio", purpose: "Read attachment", category: "Files", account: { app: params.app, id: params.account } },
          () => composioGrantIdentity(this.vault), signal);
      case "telegram.poll":
      case "direct.discoverCalDav":
        return;
      default:
        throw new Error("Unclassified broker operation.");
    }
  }

  async direct(effect: string, params: Record<string, unknown>, owner: string | undefined, signal: AbortSignal,
    unattended: boolean, expires: number, account?: string) {
    const data = { account: owner, request: withoutFiles(params, this.vault) }, forPage = isRecord(params.mac) && isForPage(params.mac);
    if (effect === "read") {
      // Notes and guests of the Mac's calendar are for the person who opened the event, never for a chat or a task.
      if (forPage && this.grants.page !== "calendar") throw new Error("Only the Calendar page can show this.");
      this.inspect(data);
      const read = this.grants.reads.direct(String(params.app), digest(params.accountId), params.connectedAt);
      if (!read) throw new Error("The account changed. Review the request again.");
      const previous = { provider: String(params.app), purpose: "Read", category: String(params.op ?? params.method),
        account: { owner, id: params.accountId, connectedAt: params.connectedAt } };
      return this.grants.accountRead(read, signal, [previous], previous.category);
    }
    this.inspect(data);
    if (await this.clicked(() => this.pages.direct(effect, data.request, owner))) return;
    if (forPage) throw new Error("Only a click on the Calendar page can change this.");
    const change = directChange(effect, params);
    await this.review("Account operation · " + effect, data, signal, unattended, expires, change && [change],
      isCalendar(params) ? () => this.events.describe(params, owner, account) : undefined);
  }
}
