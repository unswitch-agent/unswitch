import { withCredentialCheck } from "./provider-authority.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import { parseTokenResponseBody } from "./garmin-token.ts";
import { createHash, randomBytes } from "node:crypto";
import { BRAND, ownPorts } from "../../shared/brand.ts";
import { isLoopbackHost } from "../../shared/http-target.ts";
import { SIGN_IN_WAIT_MS } from "../../shared/sign-in.ts";
import { EncryptedVaultStore } from "../store/credentials.ts";
import { APP_VERSION } from "../version.ts";
import { sameSecret } from "./protocol.ts";
import { assertPinnedOrigin, PINNED_ORIGINS, checkedBrokerPath, fixedOriginFetch, GARMIN_ALLOWED_PREFIXES } from "../security/http-gateway.ts";
import { maskSecretTail } from "../security/secret-patterns.ts";
import { boundedBody } from "../connectors/bounded-http.ts";

const MAX_OURA_PENDING_STATES = 32;
const MAX_ELEVENLABS_STREAM_BYTES = 32 * 1024 * 1024;
const ELEVENLABS_ALLOWED_HEADERS = new Set(["content-type", "accept"]);
interface StoredOuraAuth {
  enrollment?: string;
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  email?: string;
  authMode?: "oauth" | "token";
}
// A token refresh preserves the original enrollment. Reconnecting always issues a new one.
export function ouraEnrollment(auth?: StoredOuraAuth) {
  if (!auth?.accessToken && !auth?.refreshToken) return null;
  return auth.enrollment ?? createHash("sha256").update(JSON.stringify([auth.clientId, auth.refreshToken, auth.accessToken])).digest("hex");
}
/** A sign-in that was started. It is forgotten once it is done or no longer matters. */
type OuraSignIn = { expiresAt: number; failed?: true };
interface StoredGarminAuth {
  apiKey: string;
  region: "global" | "cn";
}

export const GARMIN_SECRET_ID = "garmin-personal-api";
const GARMIN_AUTH_KEY = "garmin:auth";
import { OURA_VAULT_KEY } from "../store/credentials.ts";

const maskTail = maskSecretTail;

export interface ProviderProxiesOptions {
  /** Test-only DI override for ElevenLabs base URL (never read from process.env). */
  elevenLabsBaseUrl?: string;
  /** Outbound HTTPS transport (isolated egress worker in production, or test fixture in NODE_ENV=test). */
  fetch?: typeof fetch;
}

export class ProviderProxies {
  private readonly elevenLabsBaseUrl?: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(private readonly vault: EncryptedVaultStore, opts: ProviderProxiesOptions = {}) {
    if (opts.elevenLabsBaseUrl !== undefined && process.env.NODE_ENV !== "test") {
      throw new Error("ProviderProxies elevenLabsBaseUrl override is available only when NODE_ENV is test.");
    }
    this.elevenLabsBaseUrl = opts.elevenLabsBaseUrl;
    this.fetchImpl = opts.fetch;
  }
  // Garmin 24h JWT cache (inside broker, keyed by region + credential generation)
  private garminGeneration = 0;
  private garminJwtCache: { region: "global" | "cn"; generation: number; token: string; expiresAt: number } | null = null;

  // Oura PKCE pending states, generation counter & serialized refresh lock (inside broker)
  private ouraPendingStates = new Map<string, { codeVerifier: string; redirectUri: string; expiresAt: number; generation: number; clientId: string; clientSecret: string; signIn: OuraSignIn }>();
  /** The last sign-in, until it is done. The page waits for this one, because an older connection keeps working meanwhile. */
  private ouraSignIn?: OuraSignIn;
  private readonly withOuraRefreshLock = createAsyncQueue();
  private ouraGeneration = 0;

  invalidateGarmin() { this.garminGeneration++; this.garminJwtCache = null; }
  async clearGarmin() {
    this.invalidateGarmin();
    await this.vault.eraseCredentials([GARMIN_SECRET_ID], [GARMIN_AUTH_KEY]);
  }
  clear() { this.invalidateGarmin(); this.ouraGeneration++; this.ouraPendingStates.clear(); this.ouraSignIn = undefined; }

  private readGarminAuth(): StoredGarminAuth | null {
    const saved = this.vault.readBlob<StoredGarminAuth>(GARMIN_AUTH_KEY);
    if (saved && typeof saved.apiKey === "string" && saved.apiKey.trim() && (saved.region === "global" || saved.region === "cn")) {
      return { apiKey: saved.apiKey.trim(), region: saved.region };
    }
    return null;
  }

  async handleGarminProxy(params: Record<string, unknown>, callerSignal: AbortSignal) {
    const action = typeof params.action === "string" ? params.action : "fetch";
    if (action === "status") {
      const saved = await this.readGarminAuth();
      return {
        connected: Boolean(saved),
        region: saved?.region,
        keyHint: maskTail(saved?.apiKey),
      };
    }
    if (action === "disconnect") {
      await this.clearGarmin();
      return { ok: true, connected: false };
    }

    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(30_000)]);
    const region: "global" | "cn" = params.region === "cn" ? "cn" : "global";
    const allowedOrigins = PINNED_ORIGINS[region === "cn" ? "garmin-cn" : "garmin-global"];
    const origin = allowedOrigins[0] ?? "";
    const generation = this.garminGeneration;
    const current = () => {
      if (generation !== this.garminGeneration) throw new Error("The Garmin connection changed.");
    };
    const send = fixedOriginFetch(allowedOrigins, this.fetchImpl);
    const request: typeof send = (...args) => withCredentialCheck(current, () => send(...args));
    const reqPath = String(params.path ?? "");
    const targetUrl = params.verifyOnly
      ? undefined
      : checkedBrokerPath(reqPath, origin, allowedOrigins, GARMIN_ALLOWED_PREFIXES, "Garmin");

    const rawApiKeyOverride =
      typeof params.apiKeyOverride === "string" && params.apiKeyOverride.trim()
        ? params.apiKeyOverride.trim()
        : undefined;
    const hasOverride = rawApiKeyOverride !== undefined;
    let apiKey: string;
    if (hasOverride) {
      apiKey = rawApiKeyOverride;
    } else {
      const saved = await this.readGarminAuth();
      if (!saved) throw new Error("Garmin Personal API Key is not configured.");
      if (saved.region !== region) {
        throw new Error(
          `Your saved Garmin Personal API Key is bound to the ${saved.region === "cn" ? "China" : "Global"} region. Re-enter your Personal API Key to switch regions.`,
        );
      }
      apiKey = saved.apiKey;
    }

    const exchangeToken = async (): Promise<{ ok: true; token: string; expiresAt: number } | { ok: false; status: number; message: string }> => {
      const tokenUrl = assertPinnedOrigin(
        `${origin}/personalapitoken-service/personal-api/personal-api-key/token`,
        PINNED_ORIGINS[region === "cn" ? "garmin-cn" : "garmin-global"],
      );
      const res = await request(tokenUrl, {
        method: "POST",
        headers: { Authorization: `ApiKey ${apiKey}`, Accept: "text/plain, application/json" },
        redirect: "error",
        signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        const message =
          res.status === 401 || res.status === 403
            ? `Garmin Connect rejected that Personal API Key (HTTP ${res.status}). Check that you copied the full key for the selected region.`
            : `Garmin token exchange failed (HTTP ${res.status}).`;
        return { ok: false, status: res.status, message };
      }
      const raw = ((await boundedBody(res)).toString("utf8")).trim();
      const parsed = parseTokenResponseBody(raw);
      if (!parsed) throw new Error("Garmin Connect responded without a valid access token.");
      const { token, expiresAt } = parsed;
      current();
      if (!hasOverride) {
        this.garminJwtCache = { region, generation, token, expiresAt };
      }
      return { ok: true, token, expiresAt };
    };

    const forceRefresh = params.forceRefresh === true;
    let jwt: { token: string; expiresAt: number };
    if (
      !hasOverride &&
      !forceRefresh &&
      this.garminJwtCache &&
      this.garminJwtCache.region === region &&
      this.garminJwtCache.generation === generation &&
      this.garminJwtCache.expiresAt - 10 * 60_000 > Date.now()
    ) {
      jwt = this.garminJwtCache;
    } else {
      const exchanged = await exchangeToken();
      if (!exchanged.ok) {
        if (params.verifyOnly) throw Object.assign(new Error(exchanged.message), { status: exchanged.status });
        return { status: exchanged.status, ok: false, body: "" };
      }
      jwt = exchanged;
    }

    if (params.verifyOnly) {
      current();
      if (params.saveIfOk && hasOverride) {
        const nextGeneration = ++this.garminGeneration;
        this.vault.writeBlob(GARMIN_AUTH_KEY, { apiKey, region } satisfies StoredGarminAuth);
        this.garminJwtCache = { region, generation: nextGeneration, token: jwt.token, expiresAt: jwt.expiresAt };
        await this.vault.delete(GARMIN_SECRET_ID);
      }
      return { ok: true, region, tokenExpiresAt: jwt.expiresAt, keyHint: maskTail(apiKey) };
    }

    let res = await request(targetUrl!, {
      method: "GET",
      headers: { Authorization: `Bearer ${jwt.token}`, Accept: "application/json" },
      redirect: "error",
      signal,
    });
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined);
      this.garminJwtCache = null;
      const exchanged = await exchangeToken();
      if (!exchanged.ok) return { status: exchanged.status, ok: false, body: "" };
      jwt = exchanged;
      res = await request(targetUrl!, {
        method: "GET",
        headers: { Authorization: `Bearer ${jwt.token}`, Accept: "application/json" },
        redirect: "error",
        signal,
      });
    }
    return { status: res.status, ok: res.ok, body: (await boundedBody(res)).toString("utf8"), tokenExpiresAt: jwt.expiresAt };
  }

  // Serialized via `withOuraRefreshLock = createAsyncQueue()` above.

  async handleOuraProxy(params: Record<string, unknown>, callerSignal: AbortSignal) {
    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(30_000)]);
    let generation = this.ouraGeneration;
    const send = fixedOriginFetch(PINNED_ORIGINS.oura, this.fetchImpl);
    const request: typeof send = (...args) => withCredentialCheck(() => {
      if (generation !== this.ouraGeneration) throw new Error("The Oura connection changed. Try again.");
    }, () => send(...args));
    const action = String(params.action ?? "fetch");
    const readAuth = (): StoredOuraAuth => this.vault.readBlob<StoredOuraAuth>(OURA_VAULT_KEY) ?? {};
    const writeAuth = (next: StoredOuraAuth) => this.vault.writeBlob(OURA_VAULT_KEY, next);
    const statusPayload = () => {
      const a = readAuth();
      const connected = Boolean(a.accessToken || (a.refreshToken && a.clientId && a.clientSecret));
      return {
        connected,
        authMode: connected ? (a.authMode ?? (a.refreshToken ? "oauth" : "token")) : undefined,
        hasClientCredentials: Boolean(a.clientId && a.clientSecret),
        clientId: a.clientId,
        email: a.email,
        tokenHint: maskTail(a.accessToken),
        expiresAt: a.expiresAt,
        hasRefreshToken: Boolean(a.refreshToken),
        signIn: !this.ouraSignIn ? "idle" : this.ouraSignIn.failed || this.ouraSignIn.expiresAt <= Date.now() ? "failed" : "waiting",
      };
    };

    const ouraOrigin = PINNED_ORIGINS.oura[0] ?? "";
    const verifyTokenLive = async (token: string): Promise<{ ok: true; email?: string } | { ok: false; problem: string }> => {
      const infoUrl = assertPinnedOrigin(`${ouraOrigin}/v2/usercollection/personal_info`, PINNED_ORIGINS.oura);
      const res = await request(infoUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": `${BRAND.id}/${APP_VERSION}` },
        redirect: "error",
        signal,
      });
      if (res.ok) {
        let json: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse((await boundedBody(res)).toString("utf8") || "{}") as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
        } catch {
          // Malformed JSON from personal_info; treat token as valid without email.
        }
        const email = typeof json.email === "string" && json.email.trim() ? json.email.trim() : undefined;
        return { ok: true, email };
      }
      if (res.status === 403) {
        await res.body?.cancel().catch(() => undefined);
        const today = new Date().toISOString().slice(0, 10);
        const probeUrl = assertPinnedOrigin(
          `${ouraOrigin}/v2/usercollection/daily_readiness?start_date=${today}&end_date=${today}`,
          PINNED_ORIGINS.oura,
        );
        const probeRes = await request(probeUrl, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": `${BRAND.id}/${APP_VERSION}` },
          redirect: "error",
          signal,
        });
        await probeRes.body?.cancel().catch(() => undefined);
        if (probeRes.ok) return { ok: true };
        return { ok: false, problem: `Oura rejected the access token (${probeRes.status}).` };
      }
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, problem: `Oura rejected the access token (${res.status}).` };
    };

    const ensureFreshOuraToken = async (failedToken?: string): Promise<string> =>
      this.withOuraRefreshLock(async () => {
        const gen = this.ouraGeneration;
        const a = readAuth();
        if (failedToken && a.accessToken && a.accessToken !== failedToken) return a.accessToken;
        const needsRefresh =
          Boolean(failedToken) ||
          !a.accessToken ||
          (typeof a.expiresAt === "number" && a.expiresAt - 5 * 60_000 <= Date.now());
        if (!needsRefresh && a.accessToken) return a.accessToken;
        if (a.refreshToken && a.clientId && a.clientSecret) {
          const tokenUrl = assertPinnedOrigin(`${ouraOrigin}/oauth/token`, PINNED_ORIGINS.oura);
          const refreshBody = new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: a.refreshToken,
            client_id: a.clientId,
            client_secret: a.clientSecret,
          }).toString();
          const refRes = await request(tokenUrl, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": `${BRAND.id}/${APP_VERSION}` },
            body: refreshBody,
            redirect: "error",
            signal,
          });
          if (!refRes.ok) {
            await refRes.body?.cancel().catch(() => undefined);
            // RFC 6749 §5.2 token-endpoint rejections (400 invalid_grant, 401, 403) are fatal auth failures,
            // never soft per-metric scope notes; normalize them to 401 so multi-endpoint tools surface re-auth.
            const authStatus = refRes.status === 400 || refRes.status === 401 || refRes.status === 403 ? 401 : refRes.status;
            throw Object.assign(new Error("Could not refresh the Oura session."), { status: authStatus });
          }
          let refJson: { access_token?: string; refresh_token?: string; expires_in?: number };
          try {
            refJson = JSON.parse((await boundedBody(refRes)).toString("utf8")) as { access_token?: string; refresh_token?: string; expires_in?: number };
          } catch {
            throw Object.assign(new Error("Oura returned an unreadable token refresh response."), { status: 502 });
          }
          if (!refJson.access_token) throw new Error("Oura refresh did not return an access token.");
          const current = readAuth();
          if (this.ouraGeneration !== gen || current.refreshToken !== a.refreshToken) {
            throw new Error("Oura Ring was disconnected or reconnected while its session was being refreshed.");
          }
          writeAuth({
            ...current,
            enrollment: ouraEnrollment(current) ?? undefined,
            authMode: "oauth",
            accessToken: refJson.access_token,
            refreshToken: refJson.refresh_token ?? a.refreshToken,
            expiresAt: refJson.expires_in ? Date.now() + refJson.expires_in * 1000 : undefined,
          });
          return refJson.access_token;
        }
        if (!failedToken && a.accessToken) return a.accessToken;
        throw Object.assign(new Error("Your Oura access token has expired and no refresh token is saved."), { status: 401 });
      });

    if (action === "status") {
      return statusPayload();
    }
    if (action === "disconnect" || action === "clearCredentials" || action === "reset") {
      this.ouraGeneration++;
      this.ouraPendingStates.clear();
      this.ouraSignIn = undefined;
      if (action === "disconnect") this.vault.eraseOuraTokens();
      else await this.vault.eraseCredentials([], [OURA_VAULT_KEY]);
      // Drain any older refresh before confirming a completed disconnect.
      if (action !== "reset") await this.withOuraRefreshLock(async () => {});
      return statusPayload();
    }
    if (action === "saveToken") {
      const gen = this.ouraGeneration;
      const token = String(params.token ?? "").trim();
      const verified = await verifyTokenLive(token);
      if (!verified.ok) return { ok: false, problem: verified.problem };
      return this.withOuraRefreshLock(async () => {
        if (this.ouraGeneration !== gen) {
          return { ok: false, problem: "Oura Ring was disconnected while verifying the token." };
        }
        const a = readAuth();
        this.ouraGeneration++;
        this.ouraPendingStates.clear();
        this.ouraSignIn = undefined;
        writeAuth({
          ...a,
          enrollment: randomBytes(16).toString("hex"),
          accessToken: token,
          refreshToken: undefined,
          expiresAt: undefined,
          authMode: "token",
          email: verified.email,
        });
        return { ok: true, status: statusPayload() };
      });
    }
    if (action === "test") {
      const gen = this.ouraGeneration;
      const a = readAuth();
      if (!a.accessToken && !(a.refreshToken && a.clientId && a.clientSecret)) {
        return { ok: false, problem: "Oura Ring is not connected yet." };
      }
      const token = await ensureFreshOuraToken();
      const verified = await verifyTokenLive(token);
      if (!verified.ok) return { ok: false, problem: verified.problem };
      await this.withOuraRefreshLock(async () => {
        if (this.ouraGeneration !== gen) return;
        const cur = readAuth();
        if (verified.email && verified.email !== cur.email) writeAuth({ ...cur, email: verified.email });
      });
      return { ok: true, status: statusPayload() };
    }
    if (action === "startOAuth") {
      const clientId = typeof params.clientId === "string" && params.clientId.trim() ? params.clientId.trim() : readAuth().clientId;
      const clientSecret = typeof params.clientSecret === "string" && params.clientSecret.trim() ? params.clientSecret.trim() : readAuth().clientSecret;
      const redirectUri = String(params.redirectUri ?? "");
      if (!clientId || !clientSecret) throw new Error("Missing Oura Client ID or Client Secret.");
      let parsedRedirect: URL;
      try {
        parsedRedirect = new URL(redirectUri);
      } catch {
        throw new Error("Invalid Oura OAuth redirect URI.");
      }
      const redirectPort = parsedRedirect.port ? Number(parsedRedirect.port) : 80;
      if (
        parsedRedirect.protocol !== "http:" ||
        parsedRedirect.username ||
        parsedRedirect.password ||
        !isLoopbackHost(parsedRedirect.hostname) ||
        !ownPorts(process.env, { includeDevInProd: false }).includes(redirectPort) ||
        parsedRedirect.pathname !== "/oauth/oura/callback" ||
        parsedRedirect.search !== "" ||
        parsedRedirect.hash !== ""
      ) {
        throw new Error("Oura OAuth redirect URI must point to this local application's Oura callback.");
      }
      // A refresh that is under way finishes first. Its refresh token works once, so dropping the answer would end the saved connection.
      await this.withOuraRefreshLock(async () => {
        if (generation !== this.ouraGeneration) throw new Error("Oura setup changed. Try again.");
        generation = ++this.ouraGeneration;
        this.ouraPendingStates.clear();
        const saved = readAuth();
        // A saved refresh token only works with the credentials it came from. New ones are saved with their own tokens.
        if (!saved.accessToken && !saved.refreshToken) writeAuth({ ...saved, clientId, clientSecret });
      });
      const now = Date.now();
      for (const [k, v] of this.ouraPendingStates) {
        if (v.expiresAt <= now) this.ouraPendingStates.delete(k);
      }
      while (this.ouraPendingStates.size >= MAX_OURA_PENDING_STATES) {
        const oldest = this.ouraPendingStates.keys().next().value;
        if (!oldest) break;
        this.ouraPendingStates.delete(oldest);
      }
      const state = randomBytes(32).toString("hex");
      const codeVerifier = randomBytes(32).toString("base64url");
      const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
      const signIn: OuraSignIn = this.ouraSignIn = { expiresAt: now + SIGN_IN_WAIT_MS };
      this.ouraPendingStates.set(state, { codeVerifier, clientId, clientSecret, generation, redirectUri: parsedRedirect.href, expiresAt: signIn.expiresAt, signIn });
      return { state, codeChallenge, clientId, redirectUri: parsedRedirect.href, status: statusPayload() };
    }
    const consumeOuraState = (candidate: string) => {
      const now = Date.now();
      let matchedKey: string | undefined;
      for (const [k, v] of this.ouraPendingStates) {
        if (v.expiresAt <= now) {
          this.ouraPendingStates.delete(k);
          continue;
        }
        if (sameSecret(k, candidate)) matchedKey = k;
      }
      if (!matchedKey) return undefined;
      const entry = this.ouraPendingStates.get(matchedKey);
      this.ouraPendingStates.delete(matchedKey);
      return entry;
    };
    if (action === "checkState") {
      const declined = consumeOuraState(String(params.state ?? ""));
      if (declined) declined.signIn.failed = true;
      return { valid: Boolean(declined) };
    }
    if (action === "completeOAuth") {
      const gen = this.ouraGeneration;
      const state = String(params.state ?? "");
      const code = String(params.code ?? "");
      const pending = consumeOuraState(state);
      if (!pending || pending.generation !== gen || pending.expiresAt <= Date.now()) {
        return { ok: false, problem: "This Oura sign-in link has expired or was already used. Start sign-in again from Skills & Plugins → Oura Ring." };
      }
      try {
        const tokenUrl = assertPinnedOrigin(`${ouraOrigin}/oauth/token`, PINNED_ORIGINS.oura);
        const body = new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: pending.redirectUri,
          client_id: pending.clientId,
          client_secret: pending.clientSecret,
          code_verifier: pending.codeVerifier,
        }).toString();
        const res = await request(tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": `${BRAND.id}/${APP_VERSION}` },
          body,
          redirect: "error",
          signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return { ok: false, problem: `Oura token exchange failed (${res.status}).` };
        }
        let json: { access_token?: string; refresh_token?: string; expires_in?: number };
        try {
          json = JSON.parse((await boundedBody(res)).toString("utf8")) as { access_token?: string; refresh_token?: string; expires_in?: number };
        } catch (err) {
          if (err instanceof Error && /exceeds the size limit/i.test(err.message)) {
            return { ok: false, problem: "Oura Cloud returned a response that was too large to read." };
          }
          return { ok: false, problem: "Oura returned an unreadable token response." };
        }
        if (!json.access_token) return { ok: false, problem: "Oura did not return an access token." };
        const verified = await verifyTokenLive(json.access_token);
        if (!verified.ok) return { ok: false, problem: verified.problem };
        return await this.withOuraRefreshLock(async () => {
          if (this.ouraGeneration !== gen) {
            return { ok: false, problem: "Oura Ring was disconnected while completing sign-in." };
          }
          const latest = readAuth();
          this.ouraGeneration++;
          this.ouraSignIn = undefined;
          writeAuth({
            ...latest,
            clientId: pending.clientId,
            clientSecret: pending.clientSecret,
            enrollment: randomBytes(16).toString("hex"),
            accessToken: json.access_token,
            refreshToken: json.refresh_token,
            expiresAt: json.expires_in ? Date.now() + json.expires_in * 1000 : undefined,
            authMode: "oauth",
            email: verified.email,
          });
          return { ok: true, email: verified.email, status: statusPayload() };
        });
      } finally {
        if (this.ouraSignIn === pending.signIn) pending.signIn.failed = true;
      }
    }

    // Default: host-pinned GET fetch against PINNED_ORIGINS.oura /v2/*
    const reqPath = String(params.path ?? "");
    const targetUrl = checkedBrokerPath(reqPath, ouraOrigin, PINNED_ORIGINS.oura, ["/v2/"], "Oura");
    const tokenFailure = (error: unknown) => {
      signal.throwIfAborted();
      const status = error instanceof Error && "status" in error ? Number(error.status) : 401;
      return { status, ok: false as const, body: "", error: error instanceof Error ? error.message : undefined };
    };
    let token: string;
    try { token = await ensureFreshOuraToken(); }
    catch (error) { return tokenFailure(error); }
    const doFetch = (t: string) =>
      request(targetUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${t}`, Accept: "application/json", "User-Agent": `${BRAND.id}/${APP_VERSION}` },
        redirect: "error",
        signal,
      });

    let res = await doFetch(token);
    if (res.status === 401) {
      const a = readAuth();
      if (a.refreshToken && a.clientId && a.clientSecret) {
        await res.body?.cancel().catch(() => undefined);
        try { token = await ensureFreshOuraToken(token); }
        catch (error) { return tokenFailure(error); }
        res = await doFetch(token);
      }
    }
    return { status: res.status, ok: res.ok, body: (await boundedBody(res)).toString("utf8") };
  }

  async handleElevenLabsProxy(
    params: Record<string, unknown>,
    emitEvent: (ev: unknown) => void,
    signal: AbortSignal,
  ) {
    const rawTimeout = typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) ? params.timeoutMs : 45_000;
    const timeoutMs = Math.min(Math.max(Math.round(rawTimeout), 5_000), 300_000);
    signal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    if (typeof params.body === "string" && Buffer.byteLength(params.body) > 256 * 1024) throw new Error("Speech request is too large.");
    let baseRoot = `${PINNED_ORIGINS.elevenlabs[0]}/v1`;
    let allowedOrigins: readonly string[] = PINNED_ORIGINS.elevenlabs;
    if (this.elevenLabsBaseUrl) {
      let parsedOverride: URL;
      try {
        parsedOverride = new URL(this.elevenLabsBaseUrl);
      } catch {
        throw new Error("Invalid ElevenLabs override URL.");
      }
      const testMock = parsedOverride.protocol === "https:" && parsedOverride.hostname.endsWith(".invalid");
      if (isLoopbackHost(parsedOverride.hostname) || testMock || PINNED_ORIGINS.elevenlabs.includes(parsedOverride.origin)) {
        baseRoot = this.elevenLabsBaseUrl.replace(/\/+$/, "");
        allowedOrigins = [parsedOverride.origin];
      } else {
        throw new Error(`Broker refused unpinned ElevenLabs override origin ${parsedOverride.origin}.`);
      }
    }

    const enrollment = this.vault.bindCredentials(["elevenlabs"]);
    const rawOverride = typeof params.apiKeyOverride === "string" && params.apiKeyOverride.trim() ? params.apiKeyOverride.trim() : undefined;
    const key = rawOverride ?? await this.vault.readSecret("elevenlabs");
    if (!key) throw new Error("ElevenLabs API key is not configured.");

    const reqPath = String(params.path ?? "");
    if (!reqPath.startsWith("/")) {
      throw new Error("ElevenLabs path must start with '/'.");
    }
    const request = fixedOriginFetch(allowedOrigins, this.fetchImpl);
    const parsedBase = new URL(baseRoot);
    const basePathname = parsedBase.pathname.replace(/\/+$/, "");
    const targetUrl = checkedBrokerPath(`${basePathname}${reqPath}`, parsedBase.origin, allowedOrigins, [basePathname ? `${basePathname}/` : "/"], "ElevenLabs");
    const method = String(params.method ?? "GET").toUpperCase();
    const relPath = basePathname ? targetUrl.pathname.slice(basePathname.length) : targetUrl.pathname;
    const allowedRoute =
      (method === "GET" && relPath === "/voices") ||
      (method === "POST" && /^\/text-to-speech\/[A-Za-z0-9_-]{1,128}(\/stream)?$/.test(relPath)) ||
      (method === "POST" && (relPath === "/text-to-dialogue" || relPath === "/music"));
    if (!allowedRoute) {
      throw new Error(`Broker refused disallowed ElevenLabs endpoint: ${method} ${relPath}`);
    }
    if (rawOverride && method === "POST") {
      // An unsaved key override is only permitted for short text-to-speech verification probes, never dialogue/music or arbitrary speech content.
      if (!/^\/text-to-speech\/[A-Za-z0-9_-]{1,128}$/.test(relPath)) {
        throw new Error("ElevenLabs key overrides are limited to short verification checks.");
      }
      let probeText = "";
      try {
        const parsed = typeof params.body === "string" ? JSON.parse(params.body) as { text?: unknown } : null;
        probeText = typeof parsed?.text === "string" ? parsed.text : "";
      } catch {
        throw new Error("Invalid ElevenLabs verification payload.");
      }
      if (!probeText || probeText.length > 16 || params.stream === true) {
        throw new Error("ElevenLabs key overrides are limited to short verification checks.");
      }
    }

    const safeHeaders: Record<string, string> = {};
    if (params.headers && typeof params.headers === "object" && !Array.isArray(params.headers)) {
      for (const [k, v] of Object.entries(params.headers as Record<string, unknown>)) {
        if (typeof v !== "string") continue;
        const lower = k.toLowerCase();
        if (ELEVENLABS_ALLOWED_HEADERS.has(lower) && !/[\r\n]/.test(v)) {
          safeHeaders[lower] = v;
        }
      }
    }
    // Always set credentials and user-agent last so caller headers can never override them.
    safeHeaders["xi-api-key"] = key;
    safeHeaders["user-agent"] = `${BRAND.id}-voice/1`;

    const checkCredential = () => {
      if (!enrollment() || (params.enrollment !== undefined && params.enrollment !== this.vault.credentialIdentity("elevenlabs")))
        throw new Error("The ElevenLabs credential changed.");
    };
    const res = await withCredentialCheck(checkCredential, () => request(targetUrl, {
      method,
      headers: safeHeaders,
      body: method === "POST" && typeof params.body === "string" ? params.body : undefined,
      redirect: "error",
      signal,
    }));

    if (params.stream === true && res.ok && res.body) {
      emitEvent({ kind: "meta", status: res.status, contentType: res.headers.get("content-type") ?? "application/octet-stream" });
      const reader = res.body.getReader();
      let streamedBytes = 0;
      let finished = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            finished = true;
            break;
          }
          streamedBytes += value.byteLength;
          if (streamedBytes > MAX_ELEVENLABS_STREAM_BYTES) {
            throw new Error("ElevenLabs audio stream exceeded the 32 MiB limit.");
          }
          emitEvent({ kind: "chunk", b64: Buffer.from(value).toString("base64") });
        }
      } finally {
        if (!finished) await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      return { status: res.status, ok: true };
    }

    const buf = await boundedBody(res, 16 * 1024 * 1024);
    return {
      status: res.status,
      ok: res.ok,
      contentType: res.headers.get("content-type") ?? "",
      retryAfter: res.headers.get("retry-after")?.slice(0, 128),
      bodyB64: buf.toString("base64"),
    };
  }
}
