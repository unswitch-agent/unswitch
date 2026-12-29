import { commitPermissionChange } from "../security/permission-change.ts";
import { readBrokerRecord, writeBrokerRecord } from "./broker-records.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { isBrokerActive } from "../broker/active.ts";
import { DATA_DIR } from "./data-dir.ts";
import { decryptVault, encryptVault, type KeyringStatus, resolveMasterKey } from "./keyring/index.ts";
import { maskSecretTail } from "../security/secret-patterns.ts";
import { privateDir, recoverPermissionFile, scrubLogMessage, stagePermissionFile, writePrivate } from "./private.ts";
import { decodeHttpSecret, decodeStdioSecret } from "../connectors/mcp-secrets.ts";
import { secretEndpointUrl } from "../connectors/mcp-endpoint.ts";
import { KEEP_KEYS_CLEAR_CREDENTIAL_PREFIXES, KEEP_KEYS_RESET_BLOBS, TELEBEE_VAULT_KEY, vaultDir, vaultFile } from "./vault-paths.ts";
import { RETIRED_PLUGIN_BLOBS } from "./retired-plugins.ts";

let brokerVaultCache: { locked: boolean; keyring: KeyringStatus } | null = null;

/** Populated at runtime startup from the outside Vault Broker so the sandboxed runtime never touches vault.enc. */
export function setBrokerVaultStatus(status: { locked: boolean; keyring: KeyringStatus } | null): void {
  brokerVaultCache = status;
}

export const BROWSER_SESSIONS_KEY = "runtime:sessions";
export const DIRECT_VAULT_KEY = "direct:accounts";
export const OURA_VAULT_KEY = "oura:oauth";

interface VaultPayload {
  credentials: Record<string, Credential>;
  blobs: Record<string, unknown>;
  /** Durable per-credential UUID generations rotated on every write/replacement and deleted on erasure. */
  generations?: Record<string, string>;
}

// Provider SDK credential lookup is restricted to its explicitly supplied store.
export const vaultOnlyAuthContext = { env: async () => undefined, fileExists: async () => false };

/**
 * Encrypted local vault for model keys, OAuth credentials, plugin secrets, Composio tokens, and
 * custom MCP auth tokens. Encrypted with AES-256-GCM using a 256-bit master key held in the OS
 * secret store (macOS Keychain, Linux Secret Service, Windows DPAPI, or UNSWITCH_MASTER_KEY).
 * Initialized lazily on first access so pure imports have zero disk or keyring side effects.
 *
 * Fail-closed: if `vault.enc` exists and the master key cannot be loaded or cannot decrypt it,
 * the vault enters locked mode and refuses every write so stored credentials are never wiped.
 */
export class EncryptedVaultStore implements CredentialStore {
  private readonly vaultFile: string;
  private readonly removalsFile: string;
  private readonly removals = { credentials: new Set<string>(), blobs: new Set<string>() };
  private readonly writerGenerations = new Map<string, object>();
  private readonly credentialStreams = new Map<string, AbortController>();
  private readonly rowRemovals = new Map<string, Set<string>>();
  private removeOuraTokens = false;
  private masterKey: Buffer | null = null;
  private status: KeyringStatus | null = null;
  private payload: VaultPayload = { credentials: {}, blobs: {} };
  private initialized = false;
  private vaultLocked = false;
  private lockReason = "";
  private brokerOwned = false;
  private chain: Promise<unknown> = Promise.resolve();

  private readonly enrollments = new Map<string, string>();
  private readonly enrolling = new AsyncLocalStorage<{ id: string; token: string }>();

  beginEnrollment(id: string): string {
    const token = randomUUID();
    this.enrollments.set(id, token);
    return token;
  }

  async withEnrollment<T>(id: string, work: () => Promise<T>, token = this.beginEnrollment(id)): Promise<T> {
    try {
      return await this.enrolling.run({ id, token }, async () => {
        this.checkEnrollment(id);
        const result = await work();
        this.checkEnrollment(id);
        return result;
      });
    } finally {
      if (this.enrollments.get(id) === token) this.enrollments.delete(id);
    }
  }

  private checkEnrollment(id: string) {
    const attempt = this.enrolling.getStore();
    if (attempt?.id === id && this.enrollments.get(id) !== attempt.token) {
      throw new Error("The credential setup changed during verification. Try again.");
    }
  }

  /** Asserts that an in-flight setup/verification enrollment for `id` has not been superseded or revoked. */
  assertEnrolling(id: string): void {
    this.ensureInit();
    if (this.vaultLocked) throw new Error("The credential vault is locked.");
    this.checkEnrollment(id);
  }

  constructor(
    private readonly dataDir = DATA_DIR,
    private readonly keyringOptions?: Parameters<typeof resolveMasterKey>[1],
    private readonly profileKey?: ReturnType<typeof resolveMasterKey>,
  ) {
    this.removalsFile = vaultFile(dataDir, "pending-removals.json");
    this.vaultFile = vaultFile(dataDir, "vault.enc");
  }

  /** Marks this instance as the outside Vault Broker's own vault so in-process tests never read runtime cache. */
  markBrokerOwned(): this {
    this.brokerOwned = true;
    return this;
  }

  private ensureInit(): { key: Buffer | null; status: KeyringStatus } {
    if (!this.initialized) {
      vaultDir(this.dataDir);
      const vaultExists = existsSync(this.vaultFile);
      try {
        recoverPermissionFile(this.vaultFile);
        const resolved = this.profileKey ?? resolveMasterKey(this.dataDir, this.keyringOptions);
        if (this.profileKey && !existsSync(this.vaultFile)) throw new Error("The credential vault is missing.");
        this.masterKey = resolved.key;
        this.status = resolved.status;
        this.load(resolved.key);
        if (!this.vaultLocked && existsSync(this.removalsFile)) {
          const pending = JSON.parse(readBrokerRecord(this.removalsFile));
          for (const kind of ["credentials", "blobs"] as const) {
            if (!Array.isArray(pending[kind]) || pending[kind].some((id: unknown) => typeof id !== "string"))
              throw new Error("Invalid pending credential removal record.");
            for (const id of pending[kind]) {
              this.removals[kind].add(id);
              delete this.payload[kind][id];
              if (kind === "credentials") delete this.payload.generations?.[id];
            }
          }
          const direct = pending.directAccounts ?? [];
          if (!Array.isArray(direct) || direct.some(id => typeof id !== "string") ||
              (pending.ouraTokens !== undefined && typeof pending.ouraTokens !== "boolean")) {
            throw new Error("Invalid pending account removal record.");
          }
          const sessions = pending.browserSessions ?? [];
          if (!Array.isArray(sessions) || sessions.some(id => typeof id !== "string")) throw new Error("Invalid pending session removal record.");
          if (direct.length) this.rowRemovals.set(DIRECT_VAULT_KEY, new Set(direct));
          if (sessions.length) this.rowRemovals.set(BROWSER_SESSIONS_KEY, new Set(sessions));
          this.removeOuraTokens = pending.ouraTokens === true;
          this.maskPartialRemovals();
          // Reads stay disabled even while storage is unavailable. A later deletion can retry.
          try { this.finishRemovals(resolved.key); } catch { /* keep the journal and masked records */ }
        }
        // Only a successfully authenticated vault can retire obsolete sign-ins.
        if (!this.vaultLocked && RETIRED_PLUGIN_BLOBS.some(id => Object.hasOwn(this.payload.blobs, id))) {
          for (const id of RETIRED_PLUGIN_BLOBS) {
            this.removals.blobs.add(id);
            delete this.payload.blobs[id];
          }
          this.commitRemovals(resolved.key);
        }
        this.initialized = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Fail closed on keyring errors even before vault.enc exists so the vault reports locked cleanly without crashing startup.
        this.vaultLocked = true;
        this.revokeCredentialStreams();
        this.lockReason = msg;
        this.masterKey = null;
        this.payload = { credentials: {}, blobs: {} };
        this.status = {
          backend: process.platform === "darwin" ? "macos-keychain" : process.platform === "win32" ? "windows-dpapi" : "linux-secret-service",
          detail: `Vault locked (${msg})`,
        };
        this.initialized = true;
        console.error(
          vaultExists
            ? "[vault] locked to protect existing credentials:"
            : "[vault] keyring unavailable; vault locked:",
          scrubLogMessage(msg),
        );
      }
    }
    return { key: this.masterKey, status: this.status! };
  }

  /** Computes a purpose-separated HMAC-SHA256 using the vault master key without exposing the key itself. */
  hmacForPurpose(purpose: string, data: string): string | null {
    let key: Buffer | null = null;
    try {
      key = this.ensureInit().key;
    } catch {
      return null;
    }
    if (!key || this.vaultLocked) return null;
    const subkey = createHmac("sha256", key).update(`unswitch:purpose:${purpose}`).digest();
    return createHmac("sha256", subkey).update(data).digest("hex");
  }

  get keyring(): KeyringStatus {
    if (!this.brokerOwned && isBrokerActive()) {
      const fallbackBackend: KeyringStatus["backend"] =
        process.platform === "darwin" ? "macos-keychain"
          : process.platform === "win32" ? "windows-dpapi"
          : "linux-secret-service";
      return brokerVaultCache?.keyring ?? { backend: fallbackBackend, detail: "Managed by outside Vault Broker process." };
    }
    return this.ensureInit().status;
  }

  get locked(): boolean {
    if (!this.brokerOwned && isBrokerActive()) {
      return brokerVaultCache?.locked ?? true;
    }
    this.ensureInit();
    return this.vaultLocked;
  }

  private load(key: Buffer): void {
    const hadVaultFile = existsSync(this.vaultFile);
    if (hadVaultFile) {
      try {
        const raw = decryptVault(readFileSync(this.vaultFile, "utf8"), key);
        const parsed = JSON.parse(raw) as Partial<VaultPayload>;
        this.payload = {
          credentials: parsed.credentials && typeof parsed.credentials === "object" ? parsed.credentials : {},
          blobs: parsed.blobs && typeof parsed.blobs === "object" ? parsed.blobs : {},
          ...(parsed.generations && typeof parsed.generations === "object"
            ? {
                generations: Object.fromEntries(
                  Object.entries(parsed.generations).filter((entry): entry is [string, string] =>
                    typeof entry[1] === "string" && entry[1].length > 0),
                ),
              }
            : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("[vault] could not decrypt vault.enc; locking vault to prevent credential loss:", scrubLogMessage(msg));
        this.vaultLocked = true;
        this.revokeCredentialStreams();
        this.lockReason = `Could not decrypt vault.enc (${msg}).`;
        this.payload = { credentials: {}, blobs: {} };
        if (this.status) {
          this.status = { ...this.status, detail: `Vault locked: ${this.lockReason}` };
        }
        return;
      }
    }
    // Never adopt plaintext credentials.json from runtime-writable DATA_DIR.
  }

  private persistWith(key: Buffer, preserveCheckpoint = false): void {
    if (this.vaultLocked) {
      throw new Error(`Refusing to write to vault.enc while vault is locked: ${this.lockReason}`);
    }
    privateDir(this.dataDir);
    const encrypted = encryptVault(JSON.stringify(this.payload), key);
    if (!preserveCheckpoint) recoverPermissionFile(this.vaultFile);
    writePrivate(this.vaultFile, encrypted);
  }

  private persist(): void {
    const { key } = this.ensureInit();
    if (this.vaultLocked || !key) {
      throw new Error(`Refusing to write to vault.enc while vault is locked: ${this.lockReason}`);
    }
    this.persistWith(key);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
    this.ensureInit();
    return Object.hasOwn(this.payload.credentials, providerId) ? this.payload.credentials[providerId] : undefined;
  }

  async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    this.ensureInit();
    return Object.entries(this.payload.credentials).map(([providerId, c]) => ({ providerId, type: c.type }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    const checkWriter = this.bindWriter("credential:" + providerId);
    return this.enqueue(async () => {
      this.ensureInit();
      if (this.vaultLocked) throw new Error(`Vault is locked: ${this.lockReason}`);
      this.checkEnrollment(providerId);
      checkWriter();
      if (this.removals.credentials.has(providerId)) this.commitRemovals(this.masterKey!);
      const hadPrev = Object.hasOwn(this.payload.credentials, providerId);
      const prev = hadPrev ? this.payload.credentials[providerId] : undefined;
      const hadPrevGen = Boolean(this.payload.generations && Object.hasOwn(this.payload.generations, providerId));
      const prevGen = hadPrevGen ? this.payload.generations?.[providerId] : undefined;
      const next = await fn(structuredClone(prev));
      this.checkEnrollment(providerId);
      checkWriter();
      if (next !== undefined) {
        this.payload.credentials[providerId] = next;
        // Saved permissions belong to a sign-in. Renewing its token is the same sign-in, so it keeps the same identity.
        // So does adding a deployment beside a saved key: the same key still goes to the same Azure resource.
        const sameSignIn = (prev?.type === "oauth" && next.type === "oauth") ||
          (prev?.type === "api_key" && next.type === "api_key" && Boolean(prev.env && next.env) && prev.key === next.key);
        const renewed = sameSignIn && this.enrolling.getStore()?.id !== providerId;
        if (!renewed || !prevGen) (this.payload.generations ??= {})[providerId] = randomUUID();
        try {
          this.persist();
        } catch (error) {
          if (hadPrev) this.payload.credentials[providerId] = prev!;
          else delete this.payload.credentials[providerId];
          if (hadPrevGen && prevGen !== undefined && this.payload.generations) {
            this.payload.generations[providerId] = prevGen;
          } else {
            delete this.payload.generations?.[providerId];
          }
          throw error;
        }
        if (this.enrolling.getStore()?.id === providerId) {
          this.writerGenerations.delete("credential:" + providerId);
        }
        this.revokeCredentialStreams(providerId);
      }
      return this.payload.credentials[providerId];
    });
  }

  delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
    return this.eraseCredentials([providerId]);
  }

  /** Mask every representation together and persist the deletion intent before replacing the vault. */
  async eraseCredentials(credentials: string[], blobs: string[] = []): Promise<void> {
    for (const id of credentials) {
      this.enrollments.delete(id);
      this.writerGenerations.delete("credential:" + id);
      this.revokeCredentialStreams(id);
    }
    for (const id of blobs) this.invalidateBlobEnrollment(id);
    this.removeRecords(credentials, blobs);
  }

  private bindWriter(key: string) {
    const identity = this.writerGenerations.get(key) ?? {};
    this.writerGenerations.set(key, identity);
    return () => {
      if (this.writerGenerations.get(key) !== identity) throw new Error("The provider sign-in changed.");
    };
  }

  /** OAuth stores capture this at creation. Every erasure, including bulk reset, expires old writers and sends. */
  bindBlobEnrollment(id: string) { return this.bindWriter("blob:" + id); }

  /** Provider API calls capture this before dispatch. Any removal, replacement, or reset aborts in-flight sends. */
  bindCredentialEnrollment(id: string) {
    this.ensureInit();
    const checkWriter = this.bindWriter("credential:" + id);
    const existed = Object.hasOwn(this.payload.credentials, id);
    return () => {
      checkWriter();
      if (this.vaultLocked) throw new Error("The provider sign-in changed.");
      if (existed && !Object.hasOwn(this.payload.credentials, id)) {
        throw new Error("The provider sign-in changed.");
      }
    };
  }

  /** A persistent socket also needs immediate revocation while it is paused or waiting for input.
   * Bind before reading the secret. Even writing the same value starts a new record lifetime. */
  bindCredentialStream(id: string) {
    const check = this.bindCredentialEnrollment(id);
    const controller = this.credentialStreams.get(id) ?? new AbortController();
    this.credentialStreams.set(id, controller);
    return {
      signal: controller.signal,
      valid: () => {
        if (controller.signal.aborted || this.locked) return false;
        try { check(); return true; } catch { return false; }
      },
    };
  }

  private revokeCredentialStreams(id?: string): void {
    for (const [provider, controller] of this.credentialStreams) {
      if (id !== undefined && provider !== id) continue;
      this.credentialStreams.delete(provider);
      controller.abort();
    }
  }

  invalidateBlobEnrollment(id: string) { this.writerGenerations.delete("blob:" + id); }

  eraseBlobs(blobs: readonly string[]) {
    for (const id of blobs) this.invalidateBlobEnrollment(id);
    this.removeRecords([], blobs);
  }

  /**
   * Shared `--keep-keys` / non-forgetKeys reset helper (F282): erases connector sign-ins,
   * MCP tokens/endpoints, sessions, device ID, Claude link state, and broker policies while
   * retaining model API keys/OAuth tokens and plugin secrets.
   */
  clearKeepKeysState(): void {
    this.ensureInit();
    this.revokeCredentialStreams();
    const creds = Object.keys(this.payload.credentials).filter((id) =>
      KEEP_KEYS_CLEAR_CREDENTIAL_PREFIXES.some((prefix) => id.startsWith(prefix)),
    );
    for (const id of KEEP_KEYS_RESET_BLOBS) this.invalidateBlobEnrollment(id);
    this.removeRecords(creds, KEEP_KEYS_RESET_BLOBS);
  }

  private removeRecords(credentials: readonly string[], blobs: readonly string[]) {
    const { key } = this.ensureInit();
    if (!key || this.vaultLocked) throw new Error(`Vault is locked: ${this.lockReason}`);
    for (const [kind, ids] of [["credentials", credentials], ["blobs", blobs]] as const) {
      for (const id of ids) {
        if (!Object.hasOwn(this.payload[kind], id)) continue;
        this.removals[kind].add(id);
        delete this.payload[kind][id];
        if (kind === "credentials") delete this.payload.generations?.[id];
      }
    }
    this.commitRemovals(key);
  }

  /** The journal contains record identifiers and erase instructions only. */
  eraseDirectAccounts(ids: string[]): boolean {
    return this.eraseRows(DIRECT_VAULT_KEY, ids);
  }

  eraseRows(blob: typeof DIRECT_VAULT_KEY | typeof BROWSER_SESSIONS_KEY, ids: string[]): boolean {
    const { key } = this.ensureInit();
    if (!key || this.vaultLocked) throw new Error("The credential vault is locked.");
    const rows = this.readBlob<{ id: string }[]>(blob) ?? [];
    const pending = this.rowRemovals.get(blob) ?? new Set<string>();
    const removed = ids.filter(id => pending.has(id) || rows.some(row => row.id === id));
    for (const id of removed) pending.add(id);
    if (pending.size) this.rowRemovals.set(blob, pending);
    this.maskPartialRemovals();
    this.commitRemovals(key);
    return removed.length > 0;
  }

  eraseOuraTokens(): void {
    const { key } = this.ensureInit();
    if (!key || this.vaultLocked) throw new Error("The credential vault is locked.");
    this.removeOuraTokens = true;
    this.maskPartialRemovals();
    this.commitRemovals(key);
  }

  private maskPartialRemovals() {
    for (const [blob, ids] of this.rowRemovals) {
      const rows = this.payload.blobs[blob];
      if (!Array.isArray(rows)) continue;
      const remaining = rows.filter(row => !ids.has(row.id));
      if (remaining.length) this.payload.blobs[blob] = remaining;
      else delete this.payload.blobs[blob];
    }
    if (this.removeOuraTokens) {
      const auth = this.payload.blobs[OURA_VAULT_KEY] as { clientId?: string; clientSecret?: string } | undefined;
      if (auth?.clientId && auth.clientSecret) this.payload.blobs[OURA_VAULT_KEY] = { clientId: auth.clientId, clientSecret: auth.clientSecret };
      else delete this.payload.blobs[OURA_VAULT_KEY];
    }
  }

  private commitRemovals(key: Buffer) {
    if (!this.removals.credentials.size && !this.removals.blobs.size && !this.rowRemovals.size && !this.removeOuraTokens) return;
    writeBrokerRecord(this.removalsFile, JSON.stringify({ credentials: [...this.removals.credentials], blobs: [...this.removals.blobs],
      directAccounts: [...this.rowRemovals.get(DIRECT_VAULT_KEY) ?? []], browserSessions: [...this.rowRemovals.get(BROWSER_SESSIONS_KEY) ?? []], ouraTokens: this.removeOuraTokens }));
    this.finishRemovals(key);
  }

  private finishRemovals(key: Buffer): void {
    this.persistWith(key);
    rmSync(this.removalsFile, { force: true });
    this.removals.credentials.clear();
    this.removals.blobs.clear();
    this.rowRemovals.clear();
    this.removeOuraTokens = false;
  }

  /** Clears credentials in one atomic write while preserving browser sessions and broker-owned policies. */
  async forgetCredentials(): Promise<void> {
    this.enrollments.clear();
    this.writerGenerations.clear();
    this.revokeCredentialStreams();
    this.ensureInit();
    this.removeRecords(Object.keys(this.payload.credentials),
      Object.keys(this.payload.blobs).filter(id => id !== BROWSER_SESSIONS_KEY && !id.startsWith("policy:")));
  }

  /** A transport can reuse its headers only while the vault still holds the same enrolled records. */
  bindCredentials(ids: readonly string[]): () => boolean {
    this.ensureInit();
    const snapshot = ids.map(id => (Object.hasOwn(this.payload.credentials, id) ? this.payload.credentials[id] : undefined));
    return () => !this.vaultLocked && ids.every((id, i) => (Object.hasOwn(this.payload.credentials, id) ? this.payload.credentials[id] : undefined) === snapshot[i]);
  }

  /** Durable opaque lifetime of the saved record. Replacing even an identical key rotates the generation. */
  credentialIdentity(id: string): string | null {
    this.ensureInit();
    const record = Object.hasOwn(this.payload.credentials, id) ? this.payload.credentials[id] : undefined;
    if (this.vaultLocked || !record) return null;
    const stored = this.payload.generations && Object.hasOwn(this.payload.generations, id)
      ? this.payload.generations[id]
      : undefined;
    return typeof stored === "string" && stored ? stored : null;
  }

  /** Compare application data inside the vault. Never expose the matched credential or its name. */
  checkManagedContent(content: string) {
    this.ensureInit();
    if (this.vaultLocked) throw new Error("The credential vault is locked.");
    const refuse = (secret: string | undefined) => {
      if (secret && secret.length >= 8 && (content.includes(secret) || content.includes(JSON.stringify(secret).slice(1, -1)) ||
          content.includes(encodeURIComponent(secret)))) {
        throw new Error("Remove the managed credential before sharing this content.");
      }
    };
    const inspect = (value: unknown, field = "") => {
      if (typeof value === "string") {
        if (/^(?:key|password|access|refresh|token|access_?token|refresh_?token|client_?secret|botToken|appToken|apiKey)$/i.test(field)) refuse(value);
      } else if (value && typeof value === "object") {
        for (const [name, child] of Object.entries(value)) inspect(child, name);
      }
    };
    inspect(this.payload.credentials);
    // What an MCP server needs is saved as text together with the address or command it belongs to.
    for (const [id, saved] of Object.entries(this.payload.credentials)) {
      if (saved.type !== "api_key" || !saved.key) continue;
      if (id.startsWith("mcp:")) refuse(decodeHttpSecret(saved.key)?.token);
      else if (id.startsWith("mcp_env:")) Object.values(decodeStdioSecret(saved.key)?.env ?? {}).forEach(refuse);
      else if (id.startsWith("mcp_endpoint:")) refuse(secretEndpointUrl(saved.key));
    }
    for (const [name, blob] of Object.entries(this.payload.blobs)) {
      if (name.endsWith(":oauth") || name.endsWith(":bot") || name === "garmin:auth" || name === TELEBEE_VAULT_KEY || name === DIRECT_VAULT_KEY || name === "hosted-browser:logins:v1") inspect(blob);
    }
  }

  /** Convenience helper for reading an API key or bearer token secret. */
  async readSecret(id: string): Promise<string | undefined> {
    const stored = await this.read(id);
    return stored?.type === "api_key" && stored.key ? stored.key : undefined;
  }

  /** Convenience helper for saving an API key or bearer token secret, with any settings that belong to it. */
  async writeSecret(id: string, key: string, env?: Record<string, string>): Promise<void> {
    await this.modify(id, async () => ({ type: "api_key", key, ...(env ? { env } : {}) }));
  }

  /** Synchronous read of a structured encrypted blob (such as OAuth client/token state). */
  readBlob<T>(key: string): T | undefined {
    this.ensureInit();
    return Object.hasOwn(this.payload.blobs, key) ? (this.payload.blobs[key] as T) : undefined;
  }

  /** Apply related broker policy fields to one encrypted replacement. Failed grants are rolled back together. */
  commitPolicyBlobs(next: Record<string, unknown>, restrictions: Record<string, unknown>) {
    this.ensureInit();
    if (this.vaultLocked) throw new Error("The credential vault is locked.");
    for (const key of [...Object.keys(next), ...Object.keys(restrictions)]) {
      if (!key.startsWith("policy:")) throw new Error("Expected a broker policy record.");
    }
    commitPermissionChange(this.payload.blobs, next, restrictions, () => this.persistWith(this.masterKey!, true), () => {
      recoverPermissionFile(this.vaultFile);
      return stagePermissionFile(this.vaultFile, encryptVault(JSON.stringify(this.payload), this.masterKey!));
    });
  }

  /** Synchronous encrypted write of a structured blob into vault.enc. */
  writeBlob(key: string, value: unknown): void {
    this.ensureInit();
    if (this.vaultLocked) throw new Error(`Vault is locked: ${this.lockReason}`);
    if (this.removals.blobs.has(key) || this.rowRemovals.has(key) ||
        (key === OURA_VAULT_KEY && this.removeOuraTokens)) this.commitRemovals(this.masterKey!);
    const hadPrev = Object.hasOwn(this.payload.blobs, key);
    const prev = this.payload.blobs[key];
    this.payload.blobs[key] = value;
    try {
      this.persist();
    } catch (error) {
      if (hadPrev) this.payload.blobs[key] = prev;
      else delete this.payload.blobs[key];
      throw error;
    }
  }

  /** Last four characters of a stored key, for display only. */
  hint(providerId: string): string | undefined {
    this.ensureInit();
    const c = Object.hasOwn(this.payload.credentials, providerId) ? this.payload.credentials[providerId] : undefined;
    return c?.type === "api_key" ? maskSecretTail(c.key) : undefined;
  }
}

/** Shared encrypted credential store singleton (owned by store/ to avoid circular engine imports). */
export const credentials = new EncryptedVaultStore();

export const keyringStatus = (): KeyringStatus => credentials.keyring;
