// Broker-backed settings & OAuth 2.0 client for the Oura Ring plugin.
// All Oura OAuth secrets, PKCE verifiers, single-use refresh-token rotation, and authenticated
// API requests live exclusively inside the outside Vault Broker (`server/broker/provider-proxies.ts`).

import { getBrokerClient } from "../../server/broker/client.ts";
import { healthReadPolicy, revokeHealthAccess, scheduledHealthReadPolicy } from "../../server/connectors/health-consent.ts";
import type { PluginContext } from "../../server/core/plugins.ts";
import { PORT } from "../../server/security/gate.ts";
import {
  buildOuraAuthorizeUrl,
  normalizeOuraSecret,
  OURA_DEVELOPER_PORTAL_URL,
  OuraApiError,
  ouraReadUrl,
  parseOuraError,
  sanitizeOuraErrorText,
} from "./api.ts";
import type { OuraAuthMode, OuraStatus } from "./types.ts";

interface BrokerOuraStatus {
  connected: boolean;
  authMode?: OuraAuthMode;
  hasClientCredentials: boolean;
  clientId?: string;
  email?: string;
  tokenHint?: string;
  expiresAt?: number;
  hasRefreshToken: boolean;
  signIn: OuraStatus["signIn"];
}

const EMPTY_STATUS: BrokerOuraStatus = {
  connected: false,
  hasClientCredentials: false,
  hasRefreshToken: false,
  signIn: "idle",
};

let brokerOuraCache: BrokerOuraStatus = { ...EMPTY_STATUS };
let ouraCacheGeneration = 0;

function setBrokerOuraCache(next: BrokerOuraStatus): void {
  ouraCacheGeneration++;
  brokerOuraCache = next;
}

export function ouraRedirectUri(): string {
  return `http://localhost:${PORT}/oauth/oura/callback`;
}

/** Refreshes non-secret Oura connection metadata from the outside Vault Broker. */
export async function syncOuraStatusFromBroker(): Promise<void> {
  const gen = ouraCacheGeneration;
  let next: BrokerOuraStatus;
  try {
    next = await getBrokerClient()
      .call<BrokerOuraStatus>("http.oura", { action: "status" })
      .catch(() => ({ ...EMPTY_STATUS }));
  } catch {
    next = { ...EMPTY_STATUS };
  }
  if (gen !== ouraCacheGeneration) return;
  brokerOuraCache = next;
}

export async function clearOuraVault(): Promise<void> {
  setBrokerOuraCache({ ...EMPTY_STATUS });
  try {
    await getBrokerClient().call("http.oura", { action: "reset" }).catch(() => undefined);
  } catch {
    // Broker unavailable.
  }
}

export function hasOuraConnection(): boolean {
  return brokerOuraCache.connected;
}

export function ouraStatus(ctx: PluginContext): OuraStatus {
  return {
    connected: brokerOuraCache.connected,
    authMode: brokerOuraCache.authMode,
    hasClientCredentials: brokerOuraCache.hasClientCredentials,
    clientId: brokerOuraCache.clientId,
    email: brokerOuraCache.email,
    tokenHint: brokerOuraCache.tokenHint,
    expiresAt: brokerOuraCache.expiresAt,
    hasRefreshToken: brokerOuraCache.hasRefreshToken,
    signIn: brokerOuraCache.signIn,
    redirectUri: ouraRedirectUri(),
    developerPortalUrl: OURA_DEVELOPER_PORTAL_URL,
    lastCheckedAt: ctx.getSetting<number>("lastCheckedAt"),
    readPolicy: healthReadPolicy(ctx.userId, "oura"),
    scheduledReadPolicy: scheduledHealthReadPolicy(ctx.userId, "oura"),
  };
}

export async function ouraStatusAsync(ctx: PluginContext): Promise<OuraStatus> {
  await syncOuraStatusFromBroker();
  return ouraStatus(ctx);
}

export async function startOuraOAuthFlowAsync(
  ctx: PluginContext,
  input: { clientId?: string; clientSecret?: string },
): Promise<{ ok: true; authorizeUrl: string; state: string; redirectUri: string; status: OuraStatus } | { ok: false; problem: string }> {
  const clientId = input.clientId ? normalizeOuraSecret(input.clientId) : undefined;
  const clientSecret = input.clientSecret ? normalizeOuraSecret(input.clientSecret) : undefined;
  if (clientId !== undefined && clientId.length < 6) {
    return { ok: false, problem: "Enter your Oura OAuth Client ID from developer.ouraring.com/applications." };
  }
  if (clientSecret !== undefined && clientSecret.length < 8) {
    return { ok: false, problem: "Enter your Oura OAuth Client Secret from developer.ouraring.com/applications." };
  }
  const redirectUri = ouraRedirectUri();
  try {
    const res = await getBrokerClient().call<{
      state: string;
      codeChallenge: string;
      clientId: string;
      redirectUri: string;
      status: BrokerOuraStatus;
    }>("http.oura", { action: "startOAuth", clientId, clientSecret, redirectUri });
    setBrokerOuraCache(res.status);
    const authorizeUrl = buildOuraAuthorizeUrl({
      clientId: res.clientId,
      redirectUri: res.redirectUri,
      state: res.state,
      codeChallenge: res.codeChallenge,
    });
    return { ok: true, authorizeUrl, state: res.state, redirectUri: res.redirectUri, status: ouraStatus(ctx) };
  } catch (err) {
    return { ok: false, problem: err instanceof Error ? err.message : "Enter your Oura OAuth Client ID and Client Secret." };
  }
}

/** Completes the browser OAuth 2.0 callback after strictly verifying the single-use `state` nonce in the broker. */
export async function completeOuraOAuthCallback(
  ctx: PluginContext,
  params: { code?: string; state?: string; error?: string; errorDescription?: string },
): Promise<{ ok: true; email?: string } | { ok: false; problem: string }> {
  if (params.error) {
    const check = await getBrokerClient()
      .call<{ valid: boolean }>("http.oura", { action: "checkState", state: params.state ?? "" })
      .catch(() => ({ valid: false }));
    if (!check.valid) {
      return { ok: false, problem: "This Oura sign-in link has expired or was already used. Start sign-in again from Skills & Plugins → Oura Ring." };
    }
    const desc = sanitizeOuraErrorText(params.errorDescription ?? "");
    return {
      ok: false,
      problem: desc ? `Oura declined authorization: ${desc}` : `Oura declined authorization (${sanitizeOuraErrorText(params.error)}).`,
    };
  }
  const code = params.code?.trim();
  if (!code) return { ok: false, problem: "Oura redirected without an authorization code." };
  const res = await getBrokerClient().call<
    { ok: true; email?: string; status: BrokerOuraStatus } | { ok: false; problem: string }
  >("http.oura", { action: "completeOAuth", state: params.state ?? "", code });
  if (!res.ok) return { ok: false, problem: res.problem };
  setBrokerOuraCache(res.status);
  revokeHealthAccess(ctx.userId, "oura");
  ctx.setSetting("lastCheckedAt", Date.now());
  ctx.notifyCatalogChanged();
  return { ok: true, email: res.email };
}

/** Optional fallback: verifies and stores a manually pasted OAuth2 Bearer access token in the broker vault. */
export async function saveOuraManualToken(
  ctx: PluginContext,
  rawToken: string,
): Promise<{ ok: true; status: OuraStatus } | { ok: false; problem: string }> {
  const accessToken = normalizeOuraSecret(rawToken);
  if (accessToken.length < 16) {
    return { ok: false, problem: "That Oura access token looks too short. Paste a valid OAuth 2.0 Bearer access token." };
  }
  let res: { ok: true; status: BrokerOuraStatus } | { ok: false; problem: string };
  try {
    res = await getBrokerClient().call<
      { ok: true; status: BrokerOuraStatus } | { ok: false; problem: string }
    >("http.oura", { action: "saveToken", token: accessToken });
  } catch (err) {
    return {
      ok: false,
      problem: err instanceof Error ? err.message : "Could not save the Oura access token. Check your connection and try again.",
    };
  }
  if (!res.ok) return { ok: false, problem: res.problem };
  setBrokerOuraCache(res.status);
  revokeHealthAccess(ctx.userId, "oura");
  ctx.setSetting("lastCheckedAt", Date.now());
  ctx.notifyCatalogChanged();
  return { ok: true, status: ouraStatus(ctx) };
}

/** Authenticated Oura API v2 GET routed through the broker (with automatic single-use refresh-token rotation). */
export async function ouraGet<T = unknown>(
  path: string,
  query: Record<string, string | number | undefined> = {},
  signal?: AbortSignal,
): Promise<T> {
  if (!hasOuraConnection()) {
    throw new Error(
      "Oura Ring is not connected yet. Open Skills & Plugins → Oura Ring to create an OAuth app at https://developer.ouraring.com/applications and connect your account.",
    );
  }
  const url = ouraReadUrl(path);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  let res: { status: number; ok: boolean; body: string; error?: string };
  try {
    res = await getBrokerClient().call<{ status: number; ok: boolean; body: string; error?: string }>(
      "http.oura",
      { action: "fetch", path: `${url.pathname}${url.search}` },
      { signal },
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : "Could not reach Oura.";
    if (/exceeds the size limit/i.test(msg)) {
      throw new OuraApiError("Oura Cloud returned a response that was too large to read.");
    }
    throw new OuraApiError(msg);
  }
  if (res.status === 204) return null as T;
  if (!res.ok) throw new OuraApiError(res.error ?? parseOuraError(res.body, res.status), res.status);
  if (!res.body.trim()) return null as T;
  try {
    return JSON.parse(res.body) as T;
  } catch {
    return res.body as unknown as T;
  }
}

const MAX_OURA_PAGES = 20;

/** Fetches all pages from an Oura Cloud API v2 collection endpoint following `next_token`. */
export async function ouraGetAllPages<T = unknown>(
  path: string,
  query: Record<string, string | number | undefined> = {},
  signal?: AbortSignal,
): Promise<{ data: T[]; truncated?: boolean }> {
  const items: T[] = [];
  const seenTokens = new Set<string>();
  let nextToken: string | undefined;

  for (let i = 0; i < MAX_OURA_PAGES; i++) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Request aborted.");
    }
    const page = await ouraGet<unknown>(
      path,
      nextToken ? { ...query, next_token: nextToken } : query,
      signal,
    );
    if (page === null || page === undefined) {
      return { data: items };
    }
    if (Array.isArray(page)) {
      items.push(...(page as T[]));
      return { data: items };
    }
    if (typeof page === "object") {
      const rec = page as Record<string, unknown>;
      if (Array.isArray(rec.data)) {
        items.push(...(rec.data as T[]));
      }
      const rawNext = typeof rec.next_token === "string" ? rec.next_token.trim() : "";
      if (!rawNext) {
        return { data: items };
      }
      if (seenTokens.has(rawNext)) {
        return { data: items, truncated: true };
      }
      seenTokens.add(rawNext);
      nextToken = rawNext;
      continue;
    }
    return { data: items };
  }

  return { data: items, truncated: true };
}

export async function testOuraConnection(
  ctx: PluginContext,
): Promise<{ ok: true; status: OuraStatus } | { ok: false; problem: string }> {
  try {
    const res = await getBrokerClient().call<
      { ok: true; status: BrokerOuraStatus } | { ok: false; problem: string }
    >("http.oura", { action: "test" });
    if (!res.ok) return { ok: false, problem: res.problem };
    setBrokerOuraCache(res.status);
    ctx.setSetting("lastCheckedAt", Date.now());
    return { ok: true, status: ouraStatus(ctx) };
  } catch (err) {
    return { ok: false, problem: err instanceof Error ? err.message : "Could not verify the Oura connection." };
  }
}

/** Disconnects Oura inside the broker under its refresh lock. */
export async function disconnectOura(ctx: PluginContext, clearClient = false): Promise<OuraStatus> {
  setBrokerOuraCache({
    ...EMPTY_STATUS,
    hasClientCredentials: clearClient ? false : brokerOuraCache.hasClientCredentials,
    clientId: clearClient ? undefined : brokerOuraCache.clientId,
  });
  const next = await getBrokerClient().call<BrokerOuraStatus>("http.oura", {
    action: clearClient ? "clearCredentials" : "disconnect",
  });
  setBrokerOuraCache(next);
  ctx.setSetting("lastCheckedAt", undefined);
  ctx.notifyCatalogChanged();
  return ouraStatus(ctx);
}
