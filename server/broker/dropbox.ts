import { createHash, randomBytes, randomUUID } from "node:crypto";
import { waitForLoopbackSignIn } from "@earendil-works/pi-mcp/oauth";
import { DROPBOX_SCOPE } from "../../shared/dropbox.ts";
import { cleanAlias } from "../../shared/format.ts";
import { normalizeRecipientEmail } from "../../shared/mail-address.ts";
import { asRecord } from "../../shared/record.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { DROPBOX_PORTS, DROPBOX_PORTS_BUSY } from "../connectors/direct/dropbox-protocol.ts";
import { buildSafeMcpFetch } from "../security/mcp-http.ts";
import { dropboxRoots, type DropboxRoots } from "./dropbox-api.ts";
import { authorizeProviderSend } from "./provider-authority.ts";
import { openSignInPort, signInDeadline, untilSaved } from "./sign-in-listener.ts";
import { endedSignIn, renewalProblem, SignInEnded } from "./token-renewal.ts";

const issuer = "https://www.dropbox.com";
const api = "https://api.dropboxapi.com";
const tokenUrl = api + "/oauth2/token";
const identityUrl = api + "/2/users/get_current_account";
const scope = DROPBOX_SCOPE;
const failed = () => new Error("Could not connect Dropbox. Check the selected account and allow the requested access.");

/** Dropbox turned the code down, so another one may still work. */
class CodeRefused extends Error {}

class PortsBusy extends Error {
  constructor() { super(DROPBOX_PORTS_BUSY); }
}

interface Tokens { clientId: string; accountId: string; refreshToken: string; accessToken: string; expiresAt: number }
export type DropboxTokens = Tokens & DropboxRoots;
type DropboxAccount = { email: string; alias?: string; dropbox: DropboxTokens };

/** Only an app key provisioned by the distribution can enable this flow. */
function configuredClient() {
  const id = process.env.UNSWITCH_DROPBOX_CLIENT_ID;
  return id && /^[a-z\d]{15}$/.test(id) ? id : undefined;
}

/** Without a return address, Dropbox shows the code on its own page. */
function consent(clientId: string, back?: { redirect_uri: string; state: string }) {
  const verifier = randomBytes(48).toString("base64url");
  const url = new URL(issuer + "/oauth2/authorize");
  // Always show the approval page. Dropbox would otherwise reconnect the browser's current account unseen.
  url.search = new URLSearchParams({ client_id: clientId, response_type: "code", ...back,
    scope, token_access_type: "offline", force_reapprove: "true", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") }).toString();
  return { url, verifier };
}

function checkScopes(raw: unknown) {
  if (typeof raw !== "string") throw failed();
  const granted = new Set(raw.trim().split(/\s+/));
  const requested = scope.split(" ");
  if (granted.size !== requested.length || requested.some(value => !granted.has(value))) throw new SignInEnded();
}

async function listen() {
  for (const port of DROPBOX_PORTS) {
    try {
      return await openSignInPort({
        redirectHost: "localhost", path: "/dropbox/callback",
        renderPage: page => `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
          <title>Dropbox</title><p>${page.ok ? "Return to Unswitch to finish connecting Dropbox." : "Sign-in failed. Return to Unswitch."}</p>`,
      }, port);
    } catch (error) {
      // Windows can keep a port for itself and then refuses it with EACCES.
      if (!["EADDRINUSE", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  throw new PortsBusy();
}

/** Only the broker handles exchange, identity verification and renewal. The app key is public and has no secret here. */
export class Dropbox {
  private pending?: AbortController;
  private staged?: { id: string; account: DropboxAccount; deadline: AbortSignal };
  private codeEntry?: (code: string) => Promise<boolean>;

  constructor(private readonly dataDir: string, private readonly testingFetch?: typeof fetch) {}

  available() { return Boolean(configuredClient()); }

  cancel() {
    this.pending?.abort();
    this.pending = undefined;
    this.staged = undefined;
    this.codeEntry = undefined;
  }

  /** False leaves the sign-in open for another try. */
  async enterCode(raw: unknown): Promise<boolean> {
    const code = typeof raw === "string" ? raw.trim() : "";
    return /^[\w.~+=-]{8,512}$/.test(code) && this.codeEntry ? this.codeEntry(code) : false;
  }

  take(id: unknown): DropboxAccount {
    const row = this.staged;
    if (!row || row.id !== id || row.deadline.aborted || row.account.dropbox.clientId !== configuredClient()) throw failed();
    this.staged = undefined;
    return row.account;
  }

  /** Never log or forward a reply. Token replies hold credentials and account replies hold personal details. */
  private async request(url: typeof tokenUrl | typeof identityUrl, init: RequestInit, parent: AbortSignal, renewing = false) {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(30_000)]);
    const send = process.env.NODE_ENV === "test" && this.testingFetch ? this.testingFetch : buildSafeMcpFetch(api, this.dataDir);
    await authorizeProviderSend();
    signal.throwIfAborted();
    const response = await send(url, { ...init, method: "POST", redirect: "error", signal });
    if (response.status !== 200 || response.redirected) {
      if (await endedSignIn(response) && renewing) throw new SignInEnded();
      throw response.status === 400 && url === tokenUrl ? new CodeRefused() : failed();
    }
    const result = asRecord(JSON.parse((await boundedBody(response, 128 * 1024)).toString("utf8")));
    await authorizeProviderSend();
    signal.throwIfAborted();
    if (!result || result.error) throw failed();
    return result;
  }

  private async exchange(clientId: string, signal: AbortSignal,
    auth: { code: string; verifier: string; redirect?: string } | { previous: DropboxTokens }): Promise<Tokens> {
    const form = new URLSearchParams({ client_id: clientId });
    const previous = "previous" in auth ? auth.previous : undefined;
    if ("code" in auth) {
      form.set("grant_type", "authorization_code");
      form.set("code", auth.code);
      form.set("code_verifier", auth.verifier);
      if (auth.redirect) form.set("redirect_uri", auth.redirect);
    } else {
      form.set("grant_type", "refresh_token");
      form.set("refresh_token", auth.previous.refreshToken);
      // Dropbox names the granted scopes in a renewal only when the request does.
      form.set("scope", scope);
    }
    const started = Date.now();
    const tokens = await this.request(tokenUrl, { body: form }, signal, Boolean(previous));
    // RFC 6749 lets a renewal omit scopes that have not changed. A first exchange must state them.
    if (!previous || tokens.scope !== undefined) checkScopes(tokens.scope);
    const accountId = tokens.account_id === undefined ? previous?.accountId : tokens.account_id;
    const refreshToken = tokens.refresh_token === undefined ? previous?.refreshToken : tokens.refresh_token;
    const accessToken = tokens.access_token;
    const ttl = tokens.expires_in;
    if (typeof tokens.token_type !== "string" || tokens.token_type.toLowerCase() !== "bearer" ||
        // A link to a whole team has no account ID.
        typeof accountId !== "string" || !/^dbid:[\w-]{1,128}$/.test(accountId) ||
        (previous && accountId !== previous.accountId) ||
        typeof accessToken !== "string" || !/^[A-Za-z0-9._~+/-]{1,16384}=*$/.test(accessToken) ||
        typeof refreshToken !== "string" || !/^[!-~]{1,16384}$/.test(refreshToken) ||
        accessToken === refreshToken || accessToken === previous?.refreshToken ||
        typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 60 || ttl > 86400) throw failed();
    return { clientId, accountId, accessToken, refreshToken, expiresAt: started + ttl * 1000 };
  }

  async refresh(previous: DropboxTokens, signal?: AbortSignal): Promise<DropboxTokens> {
    try {
      if (!previous.refreshToken || !previous.clientId || previous.clientId !== configuredClient()) throw new SignInEnded();
      return { ...await this.exchange(previous.clientId, signal ?? AbortSignal.timeout(30_000), { previous }), root: previous.root, home: previous.home };
    } catch (error) {
      throw renewalProblem("Dropbox", error);
    }
  }

  /** On a paired phone or computer, `localhost` is that device, so the person pastes the code Dropbox shows.
   * PKCE makes a code from any other sign-in useless here. */
  private async authorizeElsewhere(clientId: string, emit: (event: unknown) => void, signal: AbortSignal) {
    signal.throwIfAborted();
    const { url, verifier } = consent(clientId);
    return new Promise<Tokens>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(failed()), { once: true });
      const enter = async (code: string) => {
        this.codeEntry = undefined;
        try {
          resolve(await this.exchange(clientId, signal, { code, verifier }));
        } catch (error) {
          if (error instanceof CodeRefused && !signal.aborted) {
            this.codeEntry = enter;
            return false;
          }
          reject(error);
        }
        return true;
      };
      this.codeEntry = enter;
      emit({ url: url.href });
    });
  }

  private async authorize(clientId: string, emit: (event: unknown) => void, signal: AbortSignal) {
    signal.throwIfAborted();
    const callback = await listen();
    try {
      const state = randomBytes(32).toString("base64url");
      const redirect = callback.redirectUrl;
      const { url, verifier } = consent(clientId, { redirect_uri: redirect, state });
      signal.throwIfAborted();
      emit({ url: url.href });
      const result = await waitForLoopbackSignIn({ callback, signal,
        authorization: { kind: "redirect", authorizationUrl: url.href, redirectUrl: redirect, scope, state } });
      if (result.state !== state || !result.code || (result.iss !== undefined && result.iss !== issuer)) throw failed();
      return await this.exchange(clientId, signal, { code: result.code, verifier, redirect });
    } finally {
      await callback.close();
    }
  }

  async begin(params: Record<string, unknown>, emit: (event: unknown) => void, signal: AbortSignal) {
    const clientId = configuredClient();
    if (!clientId || (params.alias !== undefined && typeof params.alias !== "string") ||
        (params.remote !== undefined && typeof params.remote !== "boolean") ||
        Object.keys(params).some(key => key !== "alias" && key !== "remote")) throw failed();
    const alias = cleanAlias(params.alias);
    this.cancel();
    const controller = new AbortController();
    this.pending = controller;
    const deadline = signInDeadline(signal, controller.signal);
    try {
      const tokens = await (params.remote ? this.authorizeElsewhere(clientId, emit, deadline) : this.authorize(clientId, emit, deadline));
      // The email only labels the account. Dropbox lets it change, so the account ID is the identity.
      const identity = await this.request(identityUrl, { headers: { Authorization: "Bearer " + tokens.accessToken } }, deadline);
      const email = normalizeRecipientEmail(identity.email);
      const roots = dropboxRoots(identity.root_info);
      if (identity.account_id !== tokens.accountId || identity.disabled !== false || !email || !roots) throw failed();
      const id = randomUUID();
      const kept = untilSaved(deadline);
      this.staged = { id, account: { email, alias, dropbox: { ...tokens, ...roots } }, deadline: kept };
      kept.addEventListener("abort", () => {
        if (this.staged?.id === id) this.staged = undefined;
      }, { once: true });
      return { id };
    } catch (error) {
      // Callback, token and provider failures can contain credentials or private addresses.
      throw error instanceof PortsBusy ? error : failed();
    } finally {
      if (this.pending === controller) this.pending = undefined;
    }
  }
}
