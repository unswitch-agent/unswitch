import { withCredentialCheck, authorizeProviderSend } from "./provider-authority.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import { isCatalogRead, isComposioControlSlug, unsupportedDelivery } from "../connectors/composio/operations.ts";
import { needsOffloadResolution, resolveBrokerOffload } from "./composio-offload.ts";
import { attachmentTransport, downloadListedFile, fileRoute } from "./attachment-download.ts";
import { ListedFiles } from "../connectors/composio/listed-files.ts";
import { batchResults } from "../connectors/composio/batch-result.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { randomUUID } from "node:crypto";
import { composioGrantIdentity } from "./read-scopes.ts";
import { checkAttachment } from "./transaction.ts";
import { FileTransfers } from "./file-transfers.ts";
import { exposedComposioTools, extractComposioError, plannedCalls } from "../connectors/composio/dispatch.ts";
import { CONNECT_URL, createComposioFetch, startComposioSignIn, finishComposioSignIn } from "../connectors/composio/transport.ts";
import { McpClient, StreamableHttpTransport, type Tool, toLlmContent } from "@earendil-works/pi-mcp";
import {
  createMcpAuthProvider,
  McpOAuthAuthorizationRequiredError,
  type McpOAuthServerStore,
  type McpOAuthSettings,
  type McpOAuthState,
  type McpSignInRedirect,
  type OAuthCallback,
  responseFromRedirectUrl,
  waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { returnAddress } from "./model-sign-in.ts";
import { listenForSignIn, signInDeadline } from "./sign-in-listener.ts";
import { COMPOSIO_RETURN_PATH, signInPage } from "./sign-in-return.ts";
import type { TailscaleHttpsManager } from "./tailscale.ts";
import { asRecord } from "../../shared/record.ts";
import { BRAND, brandCopy } from "../../shared/brand.ts";
import type { SignInState } from "../../shared/types.ts";
import { hasRealError } from "../connectors/composio/tool-response.ts";
import { parseJson } from "../connectors/review-card.ts";
import { EncryptedVaultStore } from "../store/credentials.ts";
import { APP_VERSION } from "../version.ts";

function isStructuredBatchError(structured: unknown): boolean {
  const root = asRecord(structured);
  if (!root) return false;
  const data = asRecord(root.data);
  const results = Array.isArray(data?.results)
    ? data.results
    : Array.isArray(root.results)
      ? root.results
      : undefined;
  if (!results?.length) return false;
  const errorCount = data?.error_count ?? root.error_count;
  const hasErrorCount = typeof errorCount === "number" && Number.isFinite(errorCount) && errorCount > 0;
  const hasFailingRow = results.some((item) => {
    const row = asRecord(item);
    if (!row) return true;
    const resp = asRecord(row.response);
    return row.successful === false || hasRealError(row.error) || resp?.successful === false || hasRealError(resp?.error);
  });
  return root.successful === false || hasRealError(root.error) || hasRealError(data?.error) || hasErrorCount || hasFailingRow;
}

const containsStorageLink = (value: string) =>
  /(?:x-amz-(?:credential|signature)=|\.r2\.cloudflarestorage\.com\/|["']s3url["']\s*:)/i.test(value);

const COMPOSIO_VAULT_KEY = "composio:oauth";

const COMPOSIO_SETTINGS: McpOAuthSettings = { clientRegistration: "dcr" };

type Ask = (prompt: unknown, signal: AbortSignal) => Promise<string>;

/** Asks again after an address from anywhere else, so a slip does not end the sign-in. */
async function pastedReturn(ask: Ask, authorization: McpSignInRedirect, signal: AbortSignal): Promise<OAuthCallback> {
  for (let rejected = false; ; rejected = true) {
    // It can hold a code, so it is never logged.
    const address = returnAddress((await ask({ rejected }, signal)).trim(), authorization.redirectUrl, authorization.state);
    // Throws when the person refused, which ends the sign-in.
    if (address) return responseFromRedirectUrl(address, authorization);
  }
}

export class BrokerComposio {
  private readonly send: typeof fetch;
  private readonly files = new ListedFiles();
  private readonly sendAttachment: typeof fetch;
  constructor(private readonly vault: EncryptedVaultStore, dataDir?: string, attachmentFetch?: typeof fetch,
    private readonly tailscale?: Pick<TailscaleHttpsManager, "activeOrigin" | "signInReturn">, signInFetch?: typeof fetch) {
    this.send = signInFetch && process.env.NODE_ENV === "test" ? signInFetch : createComposioFetch(dataDir);
    this.sendAttachment = attachmentFetch && process.env.NODE_ENV === "test"
      ? attachmentFetch
      : attachmentTransport(dataDir ?? DATA_DIR);
  }
  // Composio MCP client (inside broker)
  private composioClient: McpClient | null = null;
  private composioConnecting: Promise<McpClient> | null = null;
  private remoteToolsCache: Tool[] | null = null;
  private readonly runComposioRefresh = createAsyncQueue();

  async close() {
    this.files.clear();
    this.remoteToolsCache = null;
    const previous = this.composioClient;
    this.composioClient = null;
    await previous?.close().catch(() => undefined);
  }

  private loadComposioState(): McpOAuthState | undefined {
    return structuredClone(this.vault.readBlob<McpOAuthState>(COMPOSIO_VAULT_KEY));
  }

  private enrolledFetch(check: () => void): typeof fetch {
    return (input, init) => withCredentialCheck(check, () => this.send(input, init));
  }

  private composioStore(signIn = false): McpOAuthServerStore {
    const check = this.vault.bindBlobEnrollment(COMPOSIO_VAULT_KEY);
    return {
      load: () => { check(); return this.loadComposioState(); },
      save: (state: McpOAuthState) => {
        check();
        const brokerEnrollment = signIn ? randomUUID() : composioGrantIdentity(this.vault) ?? randomUUID();
        this.vault.writeBlob(COMPOSIO_VAULT_KEY, { ...state, brokerEnrollment });
      },
      withRefreshLock: this.runComposioRefresh,
    };
  }

  composioStatus() {
    const state = this.loadComposioState();
    return {
      signedIn: Boolean(state?.tokens?.access_token),
      stillSignedIn: Boolean(state?.tokens?.refresh_token && state.clientInformation),
      expiresAt: state?.tokens?.access_token ? (state.tokensExpireAt ?? null) : undefined,
    };
  }

  private async getComposioClient(): Promise<McpClient> {
    if (!this.composioStatus().signedIn) {
      await this.close().catch(() => undefined);
      throw new Error("Sign in to Composio first, under Connections.");
    }
    if (this.composioClient?.connectionState === "connected") return this.composioClient;
    if (this.composioConnecting) return this.composioConnecting;
    const check = this.vault.bindBlobEnrollment(COMPOSIO_VAULT_KEY);
    const connecting = (async () => {
      const authProvider = createMcpAuthProvider({
        serverUrl: CONNECT_URL,
        store: this.composioStore(),
        clientName: brandCopy().name,
        settings: () => COMPOSIO_SETTINGS,
        onChallenge: () => undefined,
      });
      const next = new McpClient({ name: BRAND.id, version: APP_VERSION, requestTimeoutMs: 120_000 });
      await next.connect(new StreamableHttpTransport({ url: CONNECT_URL, authProvider, fetch: this.enrolledFetch(check), openGetStream: false }));
      try { check(); } catch (error) { await next.close(); throw error; }
      next.onClose(() => {
        if (this.composioClient === next) this.composioClient = null;
      });
      this.composioClient = next;
      return next;
    })();
    this.composioConnecting = connecting;
    try {
      return await connecting;
    } finally {
      if (this.composioConnecting === connecting) this.composioConnecting = null;
    }
  }

  async composioListTools(signal?: AbortSignal): Promise<Tool[]> {
    const check = this.vault.bindBlobEnrollment(COMPOSIO_VAULT_KEY);
    const client = await this.getComposioClient();
    await authorizeProviderSend();
    return withCredentialCheck(check, () => client.listTools({ signal }));
  }

  private async getRemoteReaderTools(signal: AbortSignal): Promise<Tool[]> {
    if (this.remoteToolsCache) return this.remoteToolsCache;
    try {
      const all = await this.composioListTools(signal);
      const bash = all.find((t) => t.name === "COMPOSIO_REMOTE_BASH_TOOL");
      const wb = all.find((t) => t.name === "COMPOSIO_REMOTE_WORKBENCH");
      const filtered = [bash, wb].filter((t): t is Tool => Boolean(t));
      if (filtered.length) this.remoteToolsCache = filtered;
      return filtered;
    } catch (err) {
      if (signal.aborted) throw err;
      const msg = err instanceof Error ? err.message : "";
      if (/consent|revoked|signed in|credentials|not authorized|expired/i.test(msg)) throw err;
      return [];
    }
  }

  async readAttachment(params: Record<string, unknown>, signal: AbortSignal) {
    const check = this.vault.bindBlobEnrollment(COMPOSIO_VAULT_KEY);
    return withCredentialCheck(check, () => downloadListedFile({
      files: this.files, send: this.sendAttachment, call: this.callProvider.bind(this),
    }, params, signal));
  }

  async composioCallTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    if (!exposedComposioTools.has(name)) throw new Error("Unsupported Composio tool.");
    let batchCalls: ReturnType<typeof plannedCalls> | undefined;
    let normalizedTools: Record<string, unknown>[] | undefined;
    if (name === "COMPOSIO_MULTI_EXECUTE_TOOL") {
      batchCalls = plannedCalls(args);
      for (const { slug, args: fields } of batchCalls) {
        if (isComposioControlSlug(slug)) throw new Error("Unsupported nested Composio tool.");
        const reason = unsupportedDelivery(slug, fields);
        if (reason) throw new Error(reason);
      }
      const original = args.tools as Record<string, unknown>[];
      const session = args.session_id;
      if (session !== undefined && (typeof session !== "string" || !/^[\w-]{1,180}$/.test(session))) throw new Error("Invalid provider session.");
      normalizedTools = batchCalls.map((c, i) => ({
        tool_slug: c.slug, arguments: c.args,
        ...(c.account ? { [original[i]?.connected_account_id === undefined ? "account" : "connected_account_id"]: c.account } : {}),
      }));
      args = {
        ...(session ? { session_id: session } : {}), sync_response_to_workbench: false,
        tools: normalizedTools,
      };
    }
    let res = await this.callProvider(name, args, signal);
    if (
      name === "COMPOSIO_MULTI_EXECUTE_TOOL" &&
      batchCalls &&
      normalizedTools &&
      batchCalls.length > 0 &&
      batchCalls.every((c) => isCatalogRead(c.slug)) &&
      needsOffloadResolution(res.structured)
    ) {
      res = await resolveBrokerOffload(
        batchCalls,
        normalizedTools,
        res,
        {
          getRemoteTools: (s) => this.getRemoteReaderTools(s),
          callProvider: (toolName, toolArgs, s) => this.callProvider(toolName, toolArgs, s),
        },
        signal,
      );
    }
    // Only the dedicated file reader may consume presigned storage responses, including
    // unexpected file fields on failed, mixed or newly introduced provider operations.
    if (batchCalls && (containsStorageLink(res.text) || containsStorageLink(JSON.stringify(res.structured) ?? "")))
      throw new Error("The provider returned a private file link. Use the built-in file reader instead.");
    if (batchCalls && normalizedTools) {
      const steps = batchResults(batchCalls, res.structured);
      for (const [i, call] of batchCalls.entries()) {
        const data = steps[i]?.data;
        if (data && call.account) this.files.observe(fileRoute(call.account,
          normalizedTools[i]?.connected_account_id === undefined ? "account" : "connected_account_id"), call, data);
      }
    }
    return res;
  }

  fileTransfers() { return new FileTransfers(this.callProvider.bind(this), () => this.vault.bindBlobEnrollment(COMPOSIO_VAULT_KEY), bytes => checkAttachment(bytes, this.vault)); }

  private async callProvider(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    const check = this.vault.bindBlobEnrollment(COMPOSIO_VAULT_KEY);
    const client = await this.getComposioClient();
    await authorizeProviderSend();
    const result = await withCredentialCheck(check, () => client.callTool(name, args, { signal })).catch(err => {
      if (containsStorageLink(err instanceof Error ? err.message : String(err))) throw new Error("The provider could not retrieve the file.");
      throw err;
    });
    const text = toLlmContent(result)
      .map((c) => (c.type === "text" ? c.text : "[image]"))
      .join("\n");
    const structured = result.structuredContent ?? parseJson(text);
    if (result.isError) {
      if (name === "COMPOSIO_MULTI_EXECUTE_TOOL" && isStructuredBatchError(structured)) {
        return { text: text || JSON.stringify(structured), structured };
      }
      if (containsStorageLink(text) || containsStorageLink(JSON.stringify(structured) ?? ""))
        throw new Error("The provider could not retrieve the file.");
      const summary = extractComposioError(text || (structured ? JSON.stringify(structured) : ""), 400);
      throw new Error(summary || "Composio could not do that.");
    }
    return { text, structured };
  }

  async composioRenew() {
    const store = this.composioStore();
    const send = this.enrolledFetch(this.vault.bindBlobEnrollment(COMPOSIO_VAULT_KEY));
    const state = this.loadComposioState();
    const token = state?.tokens?.access_token;
    if (!token || state?.tokensExpireAt === undefined || state.tokensExpireAt - 2 * 60_000 > Date.now()) return { ok: true };
    const authProvider = createMcpAuthProvider({
      serverUrl: CONNECT_URL,
      store,
      clientName: brandCopy().name,
      settings: () => COMPOSIO_SETTINGS,
      onChallenge: () => undefined,
    });
    try {
      await authProvider.onUnauthorized?.({
        response: new Response(null, { status: 401 }),
        serverUrl: new URL(CONNECT_URL),
        fetch: send,
        token,
      });
    } catch (err) {
      if (err instanceof McpOAuthAuthorizationRequiredError) {
        throw new Error(this.composioStatus().stillSignedIn ? "network_retry" : "sign_in_expired");
      }
      throw err;
    }
    return { ok: true };
  }

  /** A paired device's browser cannot reach a loopback callback, so it returns over Tailscale. */
  private async signInCallback(store: McpOAuthServerStore, remote: boolean) {
    const origin = remote ? this.tailscale?.activeOrigin() : undefined;
    if (this.tailscale && origin) {
      const { signInReturn } = this.tailscale;
      return {
        redirectUrl: origin + COMPOSIO_RETURN_PATH,
        wait: (authorization: McpSignInRedirect, signal: AbortSignal) => signInReturn.wait(authorization, signal),
        close: async () => undefined,
      };
    }
    // The same port again keeps the client that Composio already knows.
    const client = (await store.load())?.clientInformation;
    const known = (client && "redirect_uris" in client ? client.redirect_uris ?? [] : []).map(url => new URL(url)).find(url => url.hostname === "127.0.0.1");
    const callback = await listenForSignIn({ renderPage: page => signInPage(page.ok) }, Number(known?.port) || undefined);
    return {
      redirectUrl: callback.redirectUrl,
      wait: (authorization: McpSignInRedirect, signal: AbortSignal) => waitForLoopbackSignIn({ callback, authorization, signal }),
      close: () => callback.close().catch(() => undefined),
    };
  }

  /** `ask` is present when a paired device started this, so the person can paste the address instead. */
  async composioStartSignIn(emitEvent: (ev: unknown) => void, signal: AbortSignal, ask?: Ask) {
    // Keep any existing live session intact until the new sign-in completes, while still aborting
    // if an explicit sign-out invalidates the blob enrollment while sign-in is in flight.
    const check = this.vault.bindBlobEnrollment(COMPOSIO_VAULT_KEY);
    const store = this.composioStore(true);
    const callback = await this.signInCallback(store, Boolean(ask));
    const deadline = signInDeadline(signal);
    const answered = new AbortController();
    try {
      const options = { serverUrl: CONNECT_URL, store, settings: COMPOSIO_SETTINGS, clientName: brandCopy().name, redirectUrl: callback.redirectUrl, signal: deadline, fetch: this.enrolledFetch(check) };
      const started = await startComposioSignIn(options);
      if (started.kind === "redirect") {
        emitEvent({ status: "waiting", url: started.authorizationUrl } satisfies Partial<SignInState>);
        const waiting = AbortSignal.any([deadline, answered.signal]);
        const response = await Promise.race([
          callback.wait(started, waiting),
          ...(ask ? [pastedReturn(ask, started, waiting)] : []),
        ]);
        answered.abort();
        emitEvent({ status: "finishing" } satisfies Partial<SignInState>);
        await finishComposioSignIn({ ...options, authorization: started, response });
      }
    } catch (error) {
      // The library calls this a cancelled sign-in, but the person only took too long.
      throw deadline.aborted && !signal.aborted ? new Error("Composio sign-in timed out") : error;
    } finally {
      answered.abort();
      await callback.close();
    }
    check();
    this.composioConnecting = null;
    await this.close();
    return { ok: true };
  }

  async composioSignOut() {
    this.composioConnecting = null;
    const closing = this.close();
    try { this.vault.eraseBlobs([COMPOSIO_VAULT_KEY]); } finally { await closing; }
    return { ok: true };
  }
}
