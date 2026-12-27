// Vault Broker adapter for Telebee (`https://api.telebee.ai`).
// Supports OAuth 2.1 + PKCE S256 + DCR over MCP (primary) and REST API key fallback (`X-Api-Key`).
// All network calls use pinned HTTPS origin with `redirect: "error"`.
// Outbound calls, edits, and live inbound lookup replies always route through `TransactionReview` / `ctx.replyReview`.

import { randomBytes, randomUUID } from "node:crypto";
import { McpClient, StreamableHttpTransport, type AuthProvider } from "@earendil-works/pi-mcp";
import {
  OAuthCallbackServer,
  OAuthError,
  exchangeAuthorizationCode,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  waitForLoopbackSignIn,
  type AuthorizationServerMetadata,
  type OAuthTokens,
} from "@earendil-works/pi-mcp/oauth";
import { BRAND, brandCopy } from "../../shared/brand.ts";
import type {
  TelebeeBrokerStatus,
  TelebeeInboundLookupEvent,
  TelebeeInboundPollBatch,
} from "../../shared/telebee.ts";
import { asRecord } from "../../shared/record.ts";
import {
  TELEBEE_DEFAULT_GUIDE_REVISION,
  validateTelebeeRequest,
  type TelebeeOperation,
} from "../connectors/telebee-operations.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import { buildSafeMcpFetch } from "../security/mcp-http.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { TELEBEE_INBOUND_STATE_KEY, TELEBEE_VAULT_KEY } from "../store/vault-paths.ts";
import { APP_VERSION } from "../version.ts";
import {
  TELEBEE_GUIDE_INDEX_URL,
  TELEBEE_MCP_URL,
  TELEBEE_ORIGIN,
  TELEBEE_SCOPES,
  extractInboundEntitlement,
  extractMcpPayload,
  isGuideRevisionMismatch,
  normalizeLookupEvent,
  parseCallList,
  parseGuideRevision,
  readRestJson,
  throwTelebeeHttpError,
  toMcpToolCall,
  toRestRoute,
} from "./telebee-transport.ts";
import { authorizeProviderSend, providerAuthority, withCredentialCheck } from "./provider-authority.ts";

const OAUTH_ISSUER = TELEBEE_ORIGIN + "/";
const OAUTH_METADATA: AuthorizationServerMetadata = {
  issuer: OAUTH_ISSUER,
  authorization_endpoint: TELEBEE_ORIGIN + "/authorize",
  token_endpoint: TELEBEE_ORIGIN + "/token",
  registration_endpoint: TELEBEE_ORIGIN + "/register",
  revocation_endpoint: TELEBEE_ORIGIN + "/revoke",
  token_endpoint_auth_methods_supported: ["none"],
  code_challenge_methods_supported: ["S256"],
  response_types_supported: ["code"],
};

const API_KEY_RE = /^(?:telebee|clawcall)_sk_[A-Za-z0-9_-]{8,200}$/;
const MAX_SEEN_CALL_IDS = 2000;
const MAX_TICKETS = 64;
const TICKET_TTL_MS = 150_000;
const MAX_REPLY_CHARS = 1000;

type StoredOAuthGrant = {
  mode: "oauth";
  enrollment: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope: string;
  inboundCapable: boolean;
  reservedNumber?: string;
  answeringNumbers?: string[];
};

type StoredApiKeyGrant = {
  mode: "api-key";
  enrollment: string;
  apiKey: string;
  keyPrefix: string;
  inboundCapable: boolean;
  reservedNumber?: string;
  answeringNumbers?: string[];
};

type StoredGrant = StoredOAuthGrant | StoredApiKeyGrant;

interface InboundCursorState {
  lastCursorIso?: string;
  seenCallIds: string[];
}

interface LookupTicket {
  enrollment: string;
  callId: string;
  requestId: string;
  expiresAt: number;
}

function hasValidScopes(scope: unknown): boolean {
  if (typeof scope !== "string") return false;
  const parts = scope.trim().split(/\s+/).filter(Boolean);
  return parts.length > 0 && parts.every((s) => s === "calls:read" || s === "calls:write" || s === "offline_access");
}

function readOAuthGrant(
  tokens: OAuthTokens,
  clientId: string,
  enrollment: string,
  entitlement: { inboundCapable: boolean; reservedNumber?: string; answeringNumbers?: string[] } = { inboundCapable: false },
): StoredOAuthGrant {
  const scope = tokens.scope ?? TELEBEE_SCOPES;
  if (
    tokens.token_type.toLowerCase() !== "bearer" ||
    !hasValidScopes(scope) ||
    !tokens.access_token.trim() ||
    (tokens.expires_in !== undefined && tokens.expires_in <= 0)
  ) {
    throw new Error("Telebee did not issue a valid access token.");
  }
  return {
    mode: "oauth",
    enrollment,
    clientId,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    scope,
    expiresAt: tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000,
    ...entitlement,
  };
}

const reconnect = () => new Error("Reconnect Telebee in Skills & Plugins and try again.");

export class BrokerTelebee {
  private readonly send: typeof fetch;
  private readonly runRefresh = createAsyncQueue();
  private readonly tickets = new Map<string, LookupTicket>();
  private guideRevision = TELEBEE_DEFAULT_GUIDE_REVISION;
  private pending?: { controller: AbortController; done: Promise<TelebeeBrokerStatus> };
  private lifetime = new AbortController();

  constructor(
    private readonly vault: EncryptedVaultStore,
    dataDir?: string,
    fetchOverride?: typeof fetch,
  ) {
    this.send = fetchOverride ?? buildSafeMcpFetch(TELEBEE_ORIGIN, dataDir);
  }

  private load(): StoredGrant | undefined {
    if (this.vault.locked) return undefined;
    const raw = this.vault.readBlob<StoredGrant>(TELEBEE_VAULT_KEY);
    if (!raw || typeof raw !== "object" || typeof raw.enrollment !== "string" || !raw.enrollment) return undefined;
    if (raw.mode === "api-key") {
      if (typeof raw.apiKey !== "string" || !API_KEY_RE.test(raw.apiKey)) return undefined;
      return raw;
    }
    if (raw.mode === "oauth") {
      if (
        !hasValidScopes(raw.scope) ||
        typeof raw.clientId !== "string" || !raw.clientId ||
        typeof raw.accessToken !== "string" || !raw.accessToken ||
        (raw.refreshToken !== undefined && typeof raw.refreshToken !== "string") ||
        (raw.expiresAt !== undefined && (!Number.isFinite(raw.expiresAt) || (raw.expiresAt <= Date.now() && !raw.refreshToken)))
      ) {
        return undefined;
      }
      return raw;
    }
    return undefined;
  }

  status(): TelebeeBrokerStatus {
    if (this.vault.locked) throw new Error("The credential vault is locked.");
    const grant = this.load();
    if (!grant) return { signedIn: false };
    return {
      signedIn: true,
      enrollment: grant.enrollment,
      authMode: grant.mode,
      ...(grant.mode === "api-key" ? { keyPrefix: grant.keyPrefix } : {}),
      inboundCapable: grant.inboundCapable === true,
      ...(grant.reservedNumber ? { reservedNumber: grant.reservedNumber } : {}),
      ...(grant.answeringNumbers?.length ? { answeringNumbers: grant.answeringNumbers } : {}),
    };
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.tickets.clear();
    await this.pending?.done.catch(() => undefined);
  }

  private enrolledFetch(check: () => void, signal: AbortSignal): typeof fetch {
    return (input, init) =>
      withCredentialCheck(check, () =>
        this.send(input, {
          ...init,
          redirect: "error",
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }),
      );
  }

  async start(emitEvent: (event: unknown) => void, signal: AbortSignal): Promise<TelebeeBrokerStatus> {
    this.pending?.controller.abort();
    const controller = new AbortController();
    const deadline = AbortSignal.any([signal, this.lifetime.signal, controller.signal, AbortSignal.timeout(5 * 60_000)]);
    const done = this.signInOAuth(emitEvent, deadline);
    this.pending = { controller, done };
    try {
      return await done;
    } catch {
      throw new Error(deadline.aborted ? "Telebee sign-in was cancelled." : "Telebee sign-in failed. Please try again.");
    } finally {
      if (this.pending?.controller === controller) this.pending = undefined;
    }
  }

  private async signInOAuth(emitEvent: (event: unknown) => void, signal: AbortSignal): Promise<TelebeeBrokerStatus> {
    const enrolled = this.vault.bindBlobEnrollment(TELEBEE_VAULT_KEY);
    const check = () => {
      signal.throwIfAborted();
      enrolled();
      if (this.vault.locked) throw new Error("The credential vault is locked.");
    };
    check();
    const send = this.enrolledFetch(check, signal);
    const name = brandCopy().name;
    const callback = await OAuthCallbackServer.listen({
      host: "127.0.0.1",
      path: "/telebee/callback",
      renderPage: (page) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
        <title>Telebee · ${name}</title><body style="font:1rem/1.5 system-ui;display:grid;place-items:center;min-height:90vh">
        <main><h1>Telebee</h1><p>${page.ok ? `You can close this tab and return to ${name}.` :
          `Sign-in failed. Return to ${name} and try again.`}</p></main></body>`,
    });
    try {
      const redirectUrl = callback.redirectUrl;
      const registered = await registerClient(TELEBEE_ORIGIN, {
        metadata: OAUTH_METADATA,
        scope: TELEBEE_SCOPES,
        fetch: send,
        signal,
        clientMetadata: {
          client_name: name,
          redirect_uris: [redirectUrl],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
      });
      if (
        (registered.token_endpoint_auth_method ?? "none") !== "none" ||
        (registered.scope !== undefined && !hasValidScopes(registered.scope)) ||
        (registered.redirect_uris.length && !registered.redirect_uris.includes(redirectUrl))
      ) {
        throw reconnect();
      }
      const clientInformation = { client_id: registered.client_id };
      const state = randomBytes(32).toString("base64url");
      const { authorizationUrl, codeVerifier } = await startAuthorization(TELEBEE_ORIGIN, {
        metadata: OAUTH_METADATA,
        clientInformation,
        redirectUrl,
        resource: TELEBEE_MCP_URL,
        state,
        scope: TELEBEE_SCOPES,
      });
      check();
      emitEvent({ status: "waiting", url: authorizationUrl.href });
      const response = await waitForLoopbackSignIn({
        callback,
        signal,
        authorization: { kind: "redirect", authorizationUrl: authorizationUrl.href, state, redirectUrl, scope: TELEBEE_SCOPES },
      });
      check();
      if (response.state !== state || (response.iss !== undefined && response.iss !== OAUTH_ISSUER)) {
        throw reconnect();
      }
      emitEvent({ status: "finishing" });
      const tokens = await exchangeAuthorizationCode(TELEBEE_ORIGIN, {
        metadata: OAUTH_METADATA,
        clientInformation,
        redirectUrl,
        resource: TELEBEE_MCP_URL,
        code: response.code,
        codeVerifier,
        fetch: send,
        signal,
      });
      check();
      const enrollment = randomUUID();
      const draft = readOAuthGrant(tokens, registered.client_id, enrollment);
      this.vault.writeBlob(TELEBEE_VAULT_KEY, draft);
      this.vault.eraseBlobs([TELEBEE_INBOUND_STATE_KEY]);
      this.vault.invalidateBlobEnrollment(TELEBEE_VAULT_KEY);
      this.tickets.clear();
      // Best-effort probe of inbound entitlement after saving the token.
      try {
        const settings = await this.invokeMcp(draft, "get_call_settings", {}, signal, () => {
          signal.throwIfAborted();
          if (this.vault.locked) throw new Error("The credential vault is locked.");
        });
        const ent = extractInboundEntitlement(settings);
        if (this.load()?.enrollment === enrollment) {
          this.vault.writeBlob(TELEBEE_VAULT_KEY, { ...draft, ...ent });
        }
      } catch {
        // Keep sign-in usable if preferences lookup fails temporarily.
      }
      return this.status();
    } finally {
      await callback.close().catch(() => undefined);
    }
  }

  async saveApiKey(rawKey: unknown, signal: AbortSignal): Promise<TelebeeBrokerStatus> {
    if (this.vault.locked) throw new Error("The credential vault is locked.");
    const apiKey = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!API_KEY_RE.test(apiKey)) {
      throw new Error("Enter a valid Telebee API key starting with telebee_sk_.");
    }
    const deadline = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(30_000)]);
    await authorizeProviderSend();
    const send = this.enrolledFetch(() => {
      deadline.throwIfAborted();
      if (this.vault.locked) throw new Error("The credential vault is locked.");
    }, deadline);
    const meRes = await send(TELEBEE_ORIGIN + "/me", {
      method: "GET",
      headers: { "X-Api-Key": apiKey },
    });
    const me = await readRestJson(meRes);
    if (!me.ok) throwTelebeeHttpError(me.status, me.body);

    let entitlement: { inboundCapable: boolean; reservedNumber?: string; answeringNumbers?: string[] } = { inboundCapable: false };
    try {
      const prefRes = await send(TELEBEE_ORIGIN + "/me/call-preferences", {
        method: "GET",
        headers: { "X-Api-Key": apiKey },
      });
      const pref = await readRestJson(prefRes);
      if (pref.ok) entitlement = extractInboundEntitlement(pref.body);
    } catch {
      // Non-inbound accounts may omit or fail preferences lookup.
    }

    const stored: StoredApiKeyGrant = {
      mode: "api-key",
      enrollment: randomUUID(),
      apiKey,
      keyPrefix: `${apiKey.slice(0, 16)}…`,
      ...entitlement,
    };
    this.vault.writeBlob(TELEBEE_VAULT_KEY, stored);
    this.vault.eraseBlobs([TELEBEE_INBOUND_STATE_KEY]);
    this.vault.invalidateBlobEnrollment(TELEBEE_VAULT_KEY);
    this.tickets.clear();
    return this.status();
  }

  async disconnect(): Promise<{ ok: true }> {
    const existing = this.load();
    const closing = this.close();
    try {
      if (existing?.mode === "oauth" && existing.refreshToken) {
        const body = new URLSearchParams({
          token: existing.refreshToken,
          token_type_hint: "refresh_token",
          client_id: existing.clientId,
        });
        await this.send(TELEBEE_ORIGIN + "/revoke", {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }
      if (!this.vault.locked) {
        this.vault.eraseBlobs([TELEBEE_VAULT_KEY, TELEBEE_INBOUND_STATE_KEY]);
      }
    } finally {
      await closing;
    }
    return { ok: true };
  }

  private authProvider(load: () => StoredOAuthGrant, send: typeof fetch, signal: AbortSignal): AuthProvider {
    const refresh = (rejectedToken: string) =>
      this.runRefresh(async () => {
        const grant = load();
        if (grant.accessToken !== rejectedToken) return grant.accessToken;
        if (!grant.refreshToken) {
          this.vault.eraseBlobs([TELEBEE_VAULT_KEY]);
          throw reconnect();
        }
        const tokens = await refreshAuthorization(TELEBEE_ORIGIN, {
          metadata: OAUTH_METADATA,
          resource: TELEBEE_MCP_URL,
          clientInformation: { client_id: grant.clientId },
          refreshToken: grant.refreshToken,
          fetch: send,
          signal,
        }).catch((err) => {
          load();
          if (err instanceof OAuthError && err.code === "invalid_grant") {
            this.vault.eraseBlobs([TELEBEE_VAULT_KEY]);
          }
          throw reconnect();
        });
        load();
        const next = readOAuthGrant(tokens, grant.clientId, grant.enrollment, {
          inboundCapable: grant.inboundCapable,
          ...(grant.reservedNumber ? { reservedNumber: grant.reservedNumber } : {}),
          ...(grant.answeringNumbers ? { answeringNumbers: grant.answeringNumbers } : {}),
        });
        this.vault.writeBlob(TELEBEE_VAULT_KEY, next);
        return next.accessToken;
      });
    return {
      async token() {
        const grant = load();
        if (grant.expiresAt !== undefined && grant.expiresAt <= Date.now() && grant.refreshToken) {
          return refresh(grant.accessToken);
        }
        return grant.accessToken;
      },
      async onUnauthorized({ token, response }) {
        if (!token || response.status !== 401) throw reconnect();
        await refresh(token);
      },
    };
  }

  private async invokeMcp(
    grant: StoredOAuthGrant,
    op: TelebeeOperation,
    args: Record<string, unknown>,
    signal: AbortSignal,
    check: () => void,
  ): Promise<unknown> {
    const send = this.enrolledFetch(check, signal);
    const loadOAuth = () => {
      check();
      const live = this.load();
      if (!live || live.mode !== "oauth" || live.enrollment !== grant.enrollment) throw reconnect();
      return live;
    };
    const authProvider = this.authProvider(loadOAuth, send, signal);
    const client = new McpClient({ name: BRAND.id, version: APP_VERSION, requestTimeoutMs: 90_000 });
    const wire = toMcpToolCall(op, args);
    try {
      await client.connect(
        new StreamableHttpTransport({ url: TELEBEE_MCP_URL, authProvider, fetch: send, openGetStream: false }),
      );
      await authorizeProviderSend();
      loadOAuth();
      const result = await client.callTool(wire.tool, wire.args, { signal });
      return extractMcpPayload(result);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private async refreshGuideRevision(signal: AbortSignal): Promise<boolean> {
    try {
      const res = await this.send(TELEBEE_GUIDE_INDEX_URL, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!res.ok) return false;
      const rev = parseGuideRevision(await res.text());
      if (!rev || rev === this.guideRevision) return false;
      this.guideRevision = rev;
      return true;
    } catch {
      return false;
    }
  }

  private async invokeRest(
    grant: StoredApiKeyGrant,
    op: TelebeeOperation,
    args: Record<string, unknown>,
    signal: AbortSignal,
    check: () => void,
    retriedGuide = false,
  ): Promise<unknown> {
    const route = toRestRoute(op, args);
    const send = this.enrolledFetch(check, signal);
    const headers: Record<string, string> = { "X-Api-Key": grant.apiKey };
    if (route.body !== undefined) headers["Content-Type"] = "application/json";
    // Telebee REST guide v1 retains the upstream X-ClawCall-Guide-Revision header name.
    if (route.needsGuideRevision) headers["X-ClawCall-Guide-Revision"] = this.guideRevision;
    await authorizeProviderSend();
    check();
    const res = await send(TELEBEE_ORIGIN + route.path, {
      method: route.method,
      headers,
      ...(route.body !== undefined ? { body: JSON.stringify(route.body) } : {}),
    });
    const parsed = await readRestJson(res);
    if (!parsed.ok) {
      if (!retriedGuide && route.needsGuideRevision && isGuideRevisionMismatch(parsed.status, parsed.body)) {
        const refreshed = await this.refreshGuideRevision(signal);
        if (refreshed) return this.invokeRest(grant, op, args, signal, check, true);
      }
      throwTelebeeHttpError(parsed.status, parsed.body);
    }
    return parsed.body;
  }

  private async execute(
    enrollment: unknown,
    op: TelebeeOperation,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!providerAuthority()) throw new Error("Telebee requires provider permission.");
    const enrolled = this.vault.bindBlobEnrollment(TELEBEE_VAULT_KEY);
    const deadline = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(90_000)]);
    const check = () => {
      deadline.throwIfAborted();
      enrolled();
      const live = this.load();
      if (!live || live.enrollment !== enrollment) throw reconnect();
      return live;
    };
    const grant = check();
    const result = grant.mode === "oauth"
      ? await this.invokeMcp(grant, op, args, deadline, check)
      : await this.invokeRest(grant, op, args, deadline, check);
    await authorizeProviderSend();
    check();
    return result;
  }

  async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal, enrollment: string): Promise<unknown> {
    const request = validateTelebeeRequest(name, args);
    const result = await this.execute(enrollment, request.name, request.args, signal);
    if (request.name === "get_call_settings") {
      const live = this.load();
      if (live && live.enrollment === enrollment) {
        const ent = extractInboundEntitlement(result);
        this.vault.writeBlob(TELEBEE_VAULT_KEY, { ...live, ...ent });
      }
    }
    return result;
  }

  async pollInbound(enrollment: unknown, signal: AbortSignal): Promise<TelebeeInboundPollBatch> {
    const grant = this.load();
    if (!grant || grant.enrollment !== enrollment) return { calls: [], problem: "auth" };
    if (!grant.inboundCapable) return { calls: [], problem: "entitlement" };
    const state = this.vault.readBlob<InboundCursorState>(TELEBEE_INBOUND_STATE_KEY);
    const seen = new Set(Array.isArray(state?.seenCallIds) ? state.seenCallIds : []);
    const cursorMs = state?.lastCursorIso ? Date.parse(state.lastCursorIso) : NaN;
    const sinceIso = Number.isFinite(cursorMs)
      ? new Date(Math.max(0, cursorMs - 60_000)).toISOString()
      : undefined;
    try {
      const raw = await this.execute(
        enrollment,
        "list_calls",
        { direction: "inbound", limit: 25, ...(sinceIso ? { since: sinceIso } : {}) },
        signal,
      );
      const all = parseCallList(raw);
      const fresh = all.filter((c) => !seen.has(c.id));
      let nextCursor = state?.lastCursorIso;
      for (const c of all) {
        seen.add(c.id);
        if (c.finalizedAt && (!nextCursor || Date.parse(c.finalizedAt) > Date.parse(nextCursor))) {
          nextCursor = c.finalizedAt;
        }
      }
      if (!nextCursor && all.length > 0) nextCursor = new Date().toISOString();
      const kept = [...seen].slice(-MAX_SEEN_CALL_IDS);
      if (this.load()?.enrollment === enrollment) {
        this.vault.writeBlob(TELEBEE_INBOUND_STATE_KEY, {
          ...(nextCursor ? { lastCursorIso: nextCursor } : {}),
          seenCallIds: kept,
        });
      }
      return { calls: fresh };
    } catch {
      return { calls: [], problem: "poll" };
    }
  }

  async trackInbound(
    enrollment: unknown,
    callId: unknown,
    signal: AbortSignal,
  ): Promise<TelebeeInboundLookupEvent> {
    const grant = this.load();
    if (!grant || grant.enrollment !== enrollment || !grant.inboundCapable) {
      return { event: "idle", activeCallIds: [] };
    }
    if (typeof callId !== "string" || !callId.trim()) {
      const raw = await this.execute(
        enrollment,
        "list_calls",
        { direction: "inbound", live: true, limit: 10 },
        signal,
      );
      const activeCallIds = parseCallList(raw).map((c) => c.id);
      return { event: "idle", activeCallIds };
    }
    const cleanId = callId.trim();
    const raw = await this.execute(enrollment, "track_call", { call_id: cleanId }, signal);
    const normalized = normalizeLookupEvent(cleanId, raw);
    if (normalized.event === "request" && normalized.requestId) {
      const now = Date.now();
      for (const [tok, entry] of this.tickets) {
        if (entry.expiresAt <= now) this.tickets.delete(tok);
        // A question that is handed out again must not push out the ticket its answer will use.
        else if (entry.enrollment === grant.enrollment && entry.callId === cleanId && entry.requestId === normalized.requestId) return { ...normalized, ticket: tok };
      }
      const ticket = `tbt_${randomBytes(12).toString("hex")}`;
      if (this.tickets.size >= MAX_TICKETS) {
        const oldest = this.tickets.keys().next().value;
        if (oldest) this.tickets.delete(oldest);
      }
      this.tickets.set(ticket, {
        enrollment: grant.enrollment,
        callId: cleanId,
        requestId: normalized.requestId,
        expiresAt: now + TICKET_TTL_MS,
      });
      return { ...normalized, ticket };
    }
    return normalized;
  }

  async replyLookup(
    enrollment: unknown,
    ticket: unknown,
    text: unknown,
    signal: AbortSignal,
    review: (target: unknown, replyText: string) => Promise<void>,
  ): Promise<{ ok: true }> {
    await authorizeProviderSend();
    const grant = this.load();
    if (!grant || grant.enrollment !== enrollment) throw reconnect();
    const tok = typeof ticket === "string" ? ticket : "";
    const entry = this.tickets.get(tok);
    if (!entry || entry.enrollment !== grant.enrollment || entry.expiresAt <= Date.now()) {
      throw new Error("Telebee lookup reply ticket is invalid or expired.");
    }
    this.tickets.delete(tok);
    const cleanText = typeof text === "string" ? text.trim().slice(0, MAX_REPLY_CHARS) : "";
    if (!cleanText) throw new Error("Reply text is empty.");
    await review({ callId: entry.callId, requestId: entry.requestId }, cleanText);
    const current = this.load();
    if (!current || current.enrollment !== grant.enrollment || Date.now() >= entry.expiresAt) {
      throw new Error("Telebee reply authorization expired.");
    }
    const raw = await this.execute(
      grant.enrollment,
      "reply_live_call",
      { call_id: entry.callId, request_id: entry.requestId, text: cleanText },
      signal,
    );
    const rec = asRecord(raw);
    if (rec?.error) throw new Error("Telebee rejected the live reply.");
    return { ok: true };
  }
}
