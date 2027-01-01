import { createHash, randomBytes, randomUUID } from "node:crypto";
import { waitForLoopbackSignIn } from "@earendil-works/pi-mcp/oauth";
import { isMicrosoftMail, MICROSOFT_MAIL_PERMISSIONS as permissions, MICROSOFT_MAIL_SCOPE as scope, resolveDirectServers } from "../../shared/direct-servers.ts";
import { normalizeRecipientEmail } from "../../shared/mail-address.ts";
import { asRecord } from "../../shared/record.ts";
import { cleanAlias } from "../../shared/format.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { buildSafeMcpFetch } from "../security/mcp-http.ts";
import type { MailTransportAccount } from "./direct-mail-transport.ts";
import { authorizeProviderSend } from "./provider-authority.ts";
import { listenForSignIn, signInDeadline, untilSaved } from "./sign-in-listener.ts";
import { endedSignIn, renewalProblem, SignInEnded } from "./token-renewal.ts";

const login = "https://login.microsoftonline.com";
const error = () => new Error("Could not verify Outlook mail. Check Microsoft sign-in, IMAP access and SMTP AUTH.");
const invalidated = () => new Error("The Microsoft sign-in changed. Start again.");
type MicrosoftProvider = "outlook" | "microsoft365";
export interface MailTokens { clientId: string; refreshToken: string; accessToken: string; expiresAt: number }
type Mailbox = { email: string; mailProvider: MicrosoftProvider; alias?: string; microsoft: MailTokens };

function endpoint(provider: MicrosoftProvider) {
  if (!isMicrosoftMail(provider)) throw error();
  return login + (provider === "outlook" ? "/consumers" : "/organizations") + "/oauth2/v2.0/";
}

/** Only an application registration provisioned by the distribution can enable this flow. */
function configuredClient() {
  const id = process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID;
  return id && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) ? id : undefined;
}

export class MicrosoftMail {
  private pending?: AbortController;
  private staged?: { id: string; mailbox: Mailbox; deadline: AbortSignal };

  constructor(private readonly dataDir: string, private readonly testingFetch?: typeof fetch) {}

  available() { return Boolean(configuredClient()); }

  cancel() {
    this.pending?.abort();
    this.pending = undefined;
    this.staged = undefined;
  }

  take(id: unknown): Mailbox {
    const row = this.staged;
    if (!row || row.id !== id || row.deadline.aborted || row.mailbox.microsoft.clientId !== configuredClient()) throw invalidated();
    this.staged = undefined;
    return row.mailbox;
  }

  /** Exchange only at the selected Microsoft tenant. Never log or forward the token endpoint response. */
  private async exchange(provider: MicrosoftProvider, clientId: string, signal: AbortSignal,
    auth: { code: string; verifier: string; redirect: string } | { previous: MailTokens }): Promise<MailTokens> {
    const form = new URLSearchParams({ scope, client_id: clientId });
    const old = "previous" in auth ? auth.previous : undefined;
    if ("code" in auth) {
      form.set("grant_type", "authorization_code");
      form.set("code", auth.code);
      form.set("code_verifier", auth.verifier);
      form.set("redirect_uri", auth.redirect);
    } else {
      form.set("grant_type", "refresh_token");
      form.set("refresh_token", auth.previous.refreshToken);
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const send = process.env.NODE_ENV === "test" && this.testingFetch ? this.testingFetch : buildSafeMcpFetch(login, this.dataDir);
    await authorizeProviderSend();
    deadline.throwIfAborted();
    const started = Date.now();
    const reply = await send(endpoint(provider) + "token", { method: "POST", redirect: "error", body: form, signal: deadline });
    if (reply.status !== 200 || reply.redirected) {
      throw await endedSignIn(reply) ? new SignInEnded() : error();
    }
    const tokens = asRecord(JSON.parse((await boundedBody(reply, 128 * 1024)).toString("utf8")));
    if (!tokens || tokens.error || typeof tokens.scope !== "string" || typeof tokens.token_type !== "string" ||
        tokens.token_type.toLowerCase() !== "bearer") throw error();
    const granted = new Set(tokens.scope.split(/\s+/).map((value: string) =>
      value.replace(/^https:\/\/outlook\.(?:office365|office)\.com\//i, "").toLowerCase()));
    granted.delete("offline_access");
    if (granted.size !== permissions.length || permissions.some(p => !granted.has(p.toLowerCase()))) throw new SignInEnded();
    const accessToken = tokens.access_token;
    const refreshToken = tokens.refresh_token === undefined ? old?.refreshToken : tokens.refresh_token;
    const ttl = tokens.expires_in;
    if (typeof accessToken !== "string" || !/^[A-Za-z0-9._~+/-]{1,16384}=*$/.test(accessToken) ||
        typeof refreshToken !== "string" || !/^[!-~]{1,16384}$/.test(refreshToken) ||
        accessToken === refreshToken || accessToken === old?.refreshToken ||
        typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 60 || ttl > 86400) throw error();
    deadline.throwIfAborted();
    await authorizeProviderSend();
    return { clientId, accessToken, refreshToken, expiresAt: started + ttl * 1000 };
  }

  async refresh(provider: MicrosoftProvider, previous: MailTokens, signal?: AbortSignal) {
    try {
      if (!previous.refreshToken || !previous.clientId || previous.clientId !== configuredClient()) throw new SignInEnded();
      return await this.exchange(provider, previous.clientId, signal ?? AbortSignal.timeout(30_000), { previous });
    } catch (cause) {
      throw renewalProblem("Microsoft mail", cause);
    }
  }

  private async authorize(provider: MicrosoftProvider, clientId: string, emit: (event: unknown) => void, deadline: AbortSignal) {
    const callback = await listenForSignIn({
      redirectHost: "localhost", path: "/microsoft/mail",
      renderPage: page => `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
        <title>Mail sign-in</title><p>${page.ok ? "Return to Unswitch to finish connecting your mailbox." : "Sign-in failed. Return to Unswitch."}</p>`,
    });
    try {
      const verifier = randomBytes(48).toString("base64url");
      const state = randomBytes(32).toString("base64url");
      const redirect = callback.redirectUrl;
      const url = new URL(endpoint(provider) + "authorize");
      url.search = new URLSearchParams({ client_id: clientId, response_type: "code", response_mode: "query",
        redirect_uri: redirect, scope, state, prompt: "select_account", code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url") }).toString();
      deadline.throwIfAborted();
      emit({ url: url.href });
      const result = await waitForLoopbackSignIn({ callback, signal: deadline,
        authorization: { kind: "redirect", authorizationUrl: url.href, redirectUrl: redirect, scope, state } });
      if (result.state !== state || !result.code ||
          (result.iss !== undefined && !/^https:\/\/login\.microsoftonline\.com\/[a-f\d-]{36}\/v2\.0$/i.test(result.iss))) throw error();
      return await this.exchange(provider, clientId, deadline, { code: result.code, verifier, redirect });
    } finally {
      await callback.close();
    }
  }

  async begin(params: Record<string, unknown>, emit: (event: unknown) => void, signal: AbortSignal,
    verify: (secret: MailTransportAccount, signal: AbortSignal) => Promise<unknown>) {
    const clientId = configuredClient();
    const email = normalizeRecipientEmail(params.email);
    const mailProvider = params.mailProvider;
    if (!clientId || !email || email.length > 254 || !isMicrosoftMail(mailProvider)) throw error();
    const settings = resolveDirectServers({ mailProvider, email });
    const alias = cleanAlias(typeof params.alias === "string" ? params.alias : undefined);
    this.cancel();
    const controller = new AbortController();
    this.pending = controller;
    const deadline = signInDeadline(signal, controller.signal);
    try {
      const microsoft = await this.authorize(mailProvider, clientId, emit, deadline);
      deadline.throwIfAborted();
      // Authenticate the actual selected mailbox on both protocols before committing the enrollment.
      await verify({ ...settings, app: "imap-mail", id: "verify", email, connectedAt: Date.now(), accessToken: microsoft.accessToken }, deadline);
      deadline.throwIfAborted();
      const id = randomUUID();
      const kept = untilSaved(deadline);
      this.staged = { id, deadline: kept, mailbox: { email, mailProvider, alias, microsoft } };
      kept.addEventListener("abort", () => {
        if (this.staged?.id === id) this.staged = undefined;
      }, { once: true });
      return { id };
    } catch {
      throw error();
    } finally {
      if (this.pending === controller) this.pending = undefined;
    }
  }
}
