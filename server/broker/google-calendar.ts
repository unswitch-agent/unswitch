import { createHash, randomBytes, randomUUID } from "node:crypto";
import { waitForLoopbackSignIn } from "@earendil-works/pi-mcp/oauth";
import { GOOGLE_CALENDAR_SCOPE as scope, googleCalendarUrl } from "../../shared/calendar-providers.ts";
import { cleanAlias } from "../../shared/format.ts";
import { normalizeRecipientEmail } from "../../shared/mail-address.ts";
import { asRecord } from "../../shared/record.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { googleCalendarRegistration } from "../env.ts";
import { buildSafeMcpFetch } from "../security/mcp-http.ts";
import { authorizeProviderSend } from "./provider-authority.ts";
import { listenForSignIn, signInDeadline, untilSaved } from "./sign-in-listener.ts";
import { endedSignIn, renewalProblem, SignInEnded } from "./token-renewal.ts";

const issuer = "https://accounts.google.com";
const tokenUrl = "https://oauth2.googleapis.com/token";
const identityUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const failed = () => new Error("Could not verify Google Calendar. Check the selected Google account and calendar access.");

export interface GoogleCalendarTokens { clientId: string; refreshToken: string; accessToken: string; expiresAt: number }
type CalendarAccount = { email: string; alias?: string; google: GoogleCalendarTokens };
type Registration = { clientId: string; clientSecret: string };

function configuredClient(): Registration | undefined {
  const app = googleCalendarRegistration();
  if (app && /^\d+(?:-[A-Za-z0-9_-]+)?\.apps\.googleusercontent\.com$/.test(app.clientId) &&
      /^[!-~]{1,1024}$/.test(app.clientSecret)) return app;
}

function checkScopes(raw: unknown) {
  if (typeof raw !== "string") throw failed();
  // Google can expand the OpenID email alias in its token response.
  const granted = new Set(raw.trim().split(/\s+/).map(value =>
    value === "https://www.googleapis.com/auth/userinfo.email" ? "email" : value));
  const requested = scope.split(" ");
  if (granted.size !== requested.length || requested.some(value => !granted.has(value))) throw new SignInEnded();
}

/** Only the broker handles exchange, identity verification, CalDAV verification and renewal. */
export class GoogleCalendar {
  private pending?: AbortController;
  private staged?: { id: string; account: CalendarAccount; deadline: AbortSignal };

  constructor(private readonly dataDir: string, private readonly testingFetch?: typeof fetch) {}

  available() { return Boolean(configuredClient()); }

  cancel() {
    this.pending?.abort();
    this.pending = undefined;
    this.staged = undefined;
  }

  take(id: unknown): CalendarAccount {
    const row = this.staged;
    if (!row || row.id !== id || row.deadline.aborted || row.account.google.clientId !== configuredClient()?.clientId) throw failed();
    this.staged = undefined;
    return row.account;
  }

  private async request(url: typeof tokenUrl | typeof identityUrl, init: RequestInit, parent: AbortSignal) {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(30_000)]);
    const send = process.env.NODE_ENV === "test" && this.testingFetch ? this.testingFetch : buildSafeMcpFetch(new URL(url).origin, this.dataDir);
    await authorizeProviderSend();
    signal.throwIfAborted();
    const response = await send(url, { ...init, redirect: "error", signal });
    if (response.status !== 200 || response.redirected) {
      throw await endedSignIn(response) ? new SignInEnded() : failed();
    }
    const result = asRecord(JSON.parse((await boundedBody(response, 128 * 1024)).toString("utf8")));
    await authorizeProviderSend();
    signal.throwIfAborted();
    if (!result || result.error) throw failed();
    return result;
  }

  private async exchange(app: Registration, signal: AbortSignal,
    auth: { code: string; verifier: string; redirect: string } | { previous: GoogleCalendarTokens }): Promise<GoogleCalendarTokens> {
    const form = new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret });
    if ("code" in auth) {
      form.set("grant_type", "authorization_code");
      form.set("code", auth.code);
      form.set("code_verifier", auth.verifier);
      form.set("redirect_uri", auth.redirect);
    } else {
      form.set("grant_type", "refresh_token");
      form.set("refresh_token", auth.previous.refreshToken);
    }
    const started = Date.now();
    const tokens = await this.request(tokenUrl, { method: "POST", body: form }, signal);
    checkScopes(tokens.scope);
    const previous = "previous" in auth ? auth.previous.refreshToken : undefined;
    const refreshToken = tokens.refresh_token === undefined ? previous : tokens.refresh_token;
    const accessToken = tokens.access_token;
    const ttl = tokens.expires_in;
    if (typeof tokens.token_type !== "string" || tokens.token_type.toLowerCase() !== "bearer" ||
        typeof accessToken !== "string" || !/^[A-Za-z0-9._~+/-]{1,16384}=*$/.test(accessToken) ||
        typeof refreshToken !== "string" || !/^[!-~]{1,16384}$/.test(refreshToken) ||
        accessToken === refreshToken || accessToken === previous || accessToken === app.clientSecret ||
        typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 60 || ttl > 86400) throw failed();
    return { clientId: app.clientId, accessToken, refreshToken, expiresAt: started + ttl * 1000 };
  }

  async refresh(previous: GoogleCalendarTokens, signal?: AbortSignal) {
    try {
      const app = configuredClient();
      if (!app || previous.clientId !== app.clientId || !previous.refreshToken) throw new SignInEnded();
      return await this.exchange(app, signal ?? AbortSignal.timeout(30_000), { previous });
    } catch (error) {
      throw renewalProblem("Google Calendar", error);
    }
  }

  private async authorize(app: Registration, emit: (event: unknown) => void, signal: AbortSignal) {
    signal.throwIfAborted();
    const callback = await listenForSignIn({
      path: "/",
      renderPage: page => `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
        <title>Google Calendar</title><p>${page.ok ? "Return to Unswitch to finish connecting your calendar." : "Sign-in failed. Return to Unswitch."}</p>`,
    });
    try {
      const verifier = randomBytes(48).toString("base64url");
      const state = randomBytes(32).toString("base64url");
      const redirect = callback.redirectUrl;
      const url = new URL(issuer + "/o/oauth2/v2/auth");
      url.search = new URLSearchParams({ client_id: app.clientId, response_type: "code", redirect_uri: redirect,
        scope, state, prompt: "consent select_account", access_type: "offline", code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url") }).toString();
      signal.throwIfAborted();
      emit({ url: url.href });
      const result = await waitForLoopbackSignIn({ callback, signal,
        authorization: { kind: "redirect", authorizationUrl: url.href, redirectUrl: redirect, scope, state } });
      if (result.state !== state || !result.code || (result.iss !== undefined && result.iss !== issuer)) throw failed();
      return await this.exchange(app, signal, { code: result.code, verifier, redirect });
    } finally {
      await callback.close();
    }
  }

  async begin(params: Record<string, unknown>, emit: (event: unknown) => void, signal: AbortSignal,
    verify: (email: string, accessToken: string, signal: AbortSignal) => Promise<unknown>) {
    const app = configuredClient();
    const email = normalizeRecipientEmail(params.email);
    if (!app || !email || (params.alias !== undefined && typeof params.alias !== "string") ||
        Object.keys(params).some(key => key !== "email" && key !== "alias")) throw failed();
    googleCalendarUrl(email);
    const alias = cleanAlias(params.alias);
    this.cancel();
    const controller = new AbortController();
    this.pending = controller;
    const deadline = signInDeadline(signal, controller.signal);
    try {
      const google = await this.authorize(app, emit, deadline);
      // An account may have delegated access to another calendar. Check the signed-in
      // address with Google before using the selected address for a CalDAV request.
      const identity = await this.request(identityUrl, { method: "GET", headers: { Authorization: "Bearer " + google.accessToken } }, deadline);
      if (typeof identity.sub !== "string" || !identity.sub || identity.email_verified !== true ||
          normalizeRecipientEmail(identity.email) !== email) throw failed();
      await verify(email, google.accessToken, deadline);
      deadline.throwIfAborted();
      const id = randomUUID();
      const kept = untilSaved(deadline);
      this.staged = { id, account: { email, alias, google }, deadline: kept };
      kept.addEventListener("abort", () => {
        if (this.staged?.id === id) this.staged = undefined;
      }, { once: true });
      return { id };
    } catch {
      // Callback, token and provider failures can contain credentials or private addresses.
      throw failed();
    } finally {
      if (this.pending === controller) this.pending = undefined;
    }
  }
}
