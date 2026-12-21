import { randomBytes, randomUUID } from "node:crypto";
import { McpClient, StreamableHttpTransport, type AuthProvider } from "@earendil-works/pi-mcp";
import {
  OAuthCallbackServer, OAuthError, exchangeAuthorizationCode, refreshAuthorization, registerClient,
  startAuthorization, waitForLoopbackSignIn, type AuthorizationServerMetadata, type OAuthTokens,
} from "@earendil-works/pi-mcp/oauth";
import { BRAND, brandCopy } from "../../shared/brand.ts";
import {
  openBudgetResult, validateOpenBudgetRequest, validateOpenBudgetTool,
} from "../connectors/openbudget-operations.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import { buildSafeMcpFetch } from "../security/mcp-http.ts";
import { listMcpToolsBounded } from "../security/mcp-tools.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { OPENBUDGET_VAULT_KEY } from "../store/vault-paths.ts";
import { APP_VERSION } from "../version.ts";
import { authorizeProviderSend, providerAuthority, withCredentialCheck } from "./provider-authority.ts";

// Pin the resource and endpoints from /.well-known/oauth-protected-resource/mcp and
// /.well-known/oauth-authorization-server. Never follow a challenge to a different issuer or scope.
const ORIGIN = "https://api.openbudget.sh";
const AUTH = ORIGIN + "/api/openbudget/auth/mcp";
const READ = "openbudget:read";
const SCOPES = READ + " offline_access";
const metadata: AuthorizationServerMetadata = {
  issuer: ORIGIN, authorization_endpoint: AUTH + "/authorize", registration_endpoint: AUTH + "/register",
  token_endpoint: AUTH + "/token", token_endpoint_auth_methods_supported: ["none"],
  code_challenge_methods_supported: ["S256"], response_types_supported: ["code"],
};

interface Grant {
  enrollment: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope: string;
}

function readOnly(scope: unknown) {
  if (typeof scope !== "string") return false;
  const values = scope.trim().split(/\s+/);
  return values.includes(READ) && values.every(value => value === READ || value === "offline_access");
}

function readGrant(tokens: OAuthTokens, clientId: string, enrollment: string): Grant {
  // RFC 6749 allows the token response to omit scope if it matches the request.
  const scope = tokens.scope ?? SCOPES;
  if (tokens.token_type.toLowerCase() !== "bearer" || !readOnly(scope) ||
      !tokens.access_token.trim() || (tokens.expires_in !== undefined && tokens.expires_in <= 0)) {
    throw new Error("OpenBudget did not issue a read-only token.");
  }
  return {
    enrollment, clientId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, scope,
    expiresAt: tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000,
  };
}

const reconnect = () => new Error("Reconnect OpenBudget and try again.");

export class BrokerOpenBudget {
  private readonly send: typeof fetch;
  private readonly runRefresh = createAsyncQueue();
  private pending?: { controller: AbortController; done: Promise<{ ok: true }> };
  private lifetime = new AbortController();

  constructor(private readonly vault: EncryptedVaultStore, dataDir?: string) {
    this.send = buildSafeMcpFetch(ORIGIN, dataDir);
  }

  private load(): Grant | undefined {
    const grant = this.vault.readBlob<Grant>(OPENBUDGET_VAULT_KEY);
    if (this.vault.locked || !grant || !readOnly(grant.scope) ||
        typeof grant.clientId !== "string" || !grant.clientId ||
        typeof grant.enrollment !== "string" || !grant.enrollment ||
        typeof grant.accessToken !== "string" || !grant.accessToken ||
        (grant.refreshToken !== undefined && typeof grant.refreshToken !== "string") ||
        (grant.expiresAt !== undefined && (!Number.isFinite(grant.expiresAt) ||
          (grant.expiresAt <= Date.now() && !grant.refreshToken)))) return undefined;
    return grant;
  }

  status(): { signedIn: boolean; enrollment?: string } {
    // A locked vault says nothing about the sign-in. Never report it as signed out.
    if (this.vault.locked) throw new Error("The credential vault is locked.");
    const grant = this.load();
    return grant ? { signedIn: true, enrollment: grant.enrollment } : { signedIn: false };
  }

  async close() {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    await this.pending?.done.catch(() => undefined);
  }

  async disconnect() {
    const closing = this.close();
    try { this.vault.eraseBlobs([OPENBUDGET_VAULT_KEY]); } finally { await closing; }
    return { ok: true };
  }

  private enrolledFetch(check: () => void, signal: AbortSignal): typeof fetch {
    return (input, init) => withCredentialCheck(check, () => this.send(input, {
      ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
    }));
  }

  async start(emitEvent: (event: unknown) => void, signal: AbortSignal) {
    this.pending?.controller.abort();
    const controller = new AbortController();
    const deadline = AbortSignal.any([signal, this.lifetime.signal, controller.signal, AbortSignal.timeout(5 * 60_000)]);
    const done = this.signIn(emitEvent, deadline);
    this.pending = { controller, done };
    try {
      return await done;
    } catch {
      // OAuth errors may echo a code or other sensitive fields.
      throw new Error(deadline.aborted ? "OpenBudget sign-in was cancelled." : "OpenBudget sign-in failed. Please try again.");
    } finally {
      if (this.pending?.controller === controller) this.pending = undefined;
    }
  }

  private async signIn(emitEvent: (event: unknown) => void, signal: AbortSignal): Promise<{ ok: true }> {
    const enrolled = this.vault.bindBlobEnrollment(OPENBUDGET_VAULT_KEY);
    const check = () => {
      signal.throwIfAborted();
      enrolled();
      if (this.vault.locked) throw new Error("The credential vault is locked.");
    };
    check();
    const send = this.enrolledFetch(check, signal);
    const name = brandCopy().name;
    const callback = await OAuthCallbackServer.listen({
      host: "127.0.0.1", path: "/openbudget/callback",
      renderPage: page => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
        <title>OpenBudget · ${name}</title><body style="font:1rem/1.5 system-ui;display:grid;place-items:center;min-height:90vh">
        <main><h1>OpenBudget</h1><p>${page.ok ? `You can close this tab and return to ${name}.` :
          `Sign-in failed. Return to ${name} and try again.`}</p></main></body>`,
    });
    try {
      const redirectUrl = callback.redirectUrl;
      const registered = await registerClient(ORIGIN, {
        metadata, scope: SCOPES, fetch: send, signal,
        clientMetadata: {
          client_name: name, redirect_uris: [redirectUrl], token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        },
      });
      if ((registered.token_endpoint_auth_method ?? "none") !== "none" ||
          (registered.scope !== undefined && !readOnly(registered.scope)) ||
          (registered.redirect_uris.length && !registered.redirect_uris.includes(redirectUrl))) throw reconnect();
      const clientInformation = { client_id: registered.client_id };
      const state = randomBytes(32).toString("base64url");
      const { authorizationUrl, codeVerifier } = await startAuthorization(ORIGIN, {
        metadata, clientInformation, redirectUrl, resource: ORIGIN, state, scope: SCOPES,
      });
      check();
      emitEvent({ status: "waiting", url: authorizationUrl.href });
      const response = await waitForLoopbackSignIn({
        callback, signal,
        authorization: { kind: "redirect", authorizationUrl: authorizationUrl.href, state, redirectUrl, scope: SCOPES },
      });
      check();
      if (response.state !== state || (response.iss !== undefined && response.iss !== ORIGIN)) throw reconnect();
      emitEvent({ status: "finishing" });
      const tokens = await exchangeAuthorizationCode(ORIGIN, {
        metadata, clientInformation, redirectUrl, resource: ORIGIN, code: response.code, codeVerifier, fetch: send, signal,
      });
      check();
      // Preserve the prior grant until a replacement succeeds, then expire all prior writers and reads.
      this.vault.writeBlob(OPENBUDGET_VAULT_KEY, readGrant(tokens, registered.client_id, randomUUID()));
      this.vault.invalidateBlobEnrollment(OPENBUDGET_VAULT_KEY);
      return { ok: true };
    } finally {
      await callback.close().catch(() => undefined);
    }
  }

  private authProvider(load: () => Grant, send: typeof fetch, signal: AbortSignal): AuthProvider {
    // Serialize rotating refresh tokens. All refreshes, even before the first request, use broker egress.
    const refresh = (rejectedToken: string) => this.runRefresh(async () => {
      const grant = load();
      if (grant.accessToken !== rejectedToken) return grant.accessToken;
      if (!grant.refreshToken) {
        this.vault.eraseBlobs([OPENBUDGET_VAULT_KEY]);
        throw reconnect();
      }
      const tokens = await refreshAuthorization(ORIGIN, {
        metadata, resource: ORIGIN, clientInformation: { client_id: grant.clientId },
        refreshToken: grant.refreshToken, fetch: send, signal,
      }).catch(error => {
        load();
        if (error instanceof OAuthError && error.code === "invalid_grant") {
          this.vault.eraseBlobs([OPENBUDGET_VAULT_KEY]);
        }
        throw reconnect();
      });
      load();
      const next = readGrant(tokens, grant.clientId, grant.enrollment);
      this.vault.writeBlob(OPENBUDGET_VAULT_KEY, next);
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

  async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal, enrollment: string): Promise<string> {
    const request = validateOpenBudgetRequest(name, args);
    if (!providerAuthority()) throw new Error("OpenBudget reads require provider permission.");
    const enrolled = this.vault.bindBlobEnrollment(OPENBUDGET_VAULT_KEY);
    const deadline = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(120_000)]);
    const load = () => {
      deadline.throwIfAborted();
      enrolled();
      const grant = this.load();
      if (!grant || grant.enrollment !== enrollment) throw reconnect();
      return grant;
    };
    load();
    await authorizeProviderSend();
    const send = this.enrolledFetch(load, deadline);
    const authProvider = this.authProvider(load, send, deadline);
    // Bind one MCP session to exactly one approved operation and credential enrollment.
    const client = new McpClient({ name: BRAND.id, version: APP_VERSION, requestTimeoutMs: 90_000 });
    const failure = () => {
      load();
      throw new Error("OpenBudget could not complete this read. Check the connection and retry.");
    };
    let result;
    try {
      await client.connect(new StreamableHttpTransport({
        url: ORIGIN + "/mcp", authProvider, fetch: send, openGetStream: false,
      })).catch(failure);
      const tools = await listMcpToolsBounded(client, { signal: deadline, maxTools: 128 }).catch(failure);
      const wire = validateOpenBudgetTool(request, tools);
      await authorizeProviderSend();
      load();
      result = await client.callTool(request.name, wire, { signal: deadline }).catch(failure);
    } finally {
      await client.close().catch(() => undefined);
    }
    // A pending read may have outlived the permission or the signed-in account.
    await authorizeProviderSend();
    load();
    return openBudgetResult(request.name, result);
  }
}
