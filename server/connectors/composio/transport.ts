// Composio publishes separate MCP/discovery and OAuth registration/token origins.
import { McpOAuthProvider, authorizeMcp, type McpOAuthState, type McpSignInOptions, type McpSignInRedirect, type OAuthCallback } from "@earendil-works/pi-mcp/oauth";
import { buildSafeMcpFetch } from "../../security/mcp-http.ts";
import { CONNECT_URL } from "./constants.ts";

export { CONNECT_URL };

type SignInStore = McpSignInOptions["store"];

const mcpOrigin = new URL(CONNECT_URL).origin;
export function createComposioFetch(dataDir?: string): typeof fetch {
  const composioMcpFetch = buildSafeMcpFetch(mcpOrigin, dataDir);
  const oauthFetch = buildSafeMcpFetch("https://login.composio.dev", dataDir);
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === mcpOrigin) return composioMcpFetch(input, init);
    if (url.origin === "https://login.composio.dev") return oauthFetch(input, init);
    throw new Error("Composio requested an unexpected authorization server.");
  };
}
export const composioFetch: typeof fetch = createComposioFetch();

// Hold pending re-sign-in state in memory until finishComposioSignIn succeeds so starting a new
// sign-in never wipes existing live tokens if the user cancels or closes the browser tab.
const stagedSignIns = new WeakMap<SignInStore, { state: McpOAuthState | undefined }>();

function stagedStore(holder: { state: McpOAuthState | undefined }): SignInStore {
  return {
    async load() { return holder.state; },
    async save(next: McpOAuthState) { holder.state = next; },
    async withRefreshLock<T>(fn: () => Promise<T>) { return fn(); },
  };
}

function provider(options: McpSignInOptions, onRedirect: (url: URL) => void) {
  return new McpOAuthProvider({ serverUrl: CONNECT_URL, redirectUrl: options.redirectUrl, store: options.store,
    clientMetadata: { client_name: options.clientName }, onRedirect });
}

export async function startComposioSignIn(options: McpSignInOptions & { fetch?: typeof fetch }): Promise<McpSignInRedirect> {
  const send = options.fetch ?? composioFetch;
  return options.store.withRefreshLock(async () => {
    options.signal?.throwIfAborted();
    const saved = await options.store.load();
    const client = saved?.clientInformation;
    const reusable = client && "redirect_uris" in client && client.redirect_uris?.includes(options.redirectUrl);
    const holder: { state: McpOAuthState | undefined } = {
      state: { serverUrl: CONNECT_URL, ...(reusable ? { clientInformation: client } : {}) },
    };
    const stage = stagedStore(holder);
    let address: URL | undefined;
    const auth = provider({ ...options, store: stage }, url => { address = url; });
    await authorizeMcp(auth, { serverUrl: CONNECT_URL, skipRefresh: true, fetch: send, signal: options.signal });
    if (!address || address.origin !== mcpOrigin || address.username || address.password) throw new Error("Unexpected Composio sign-in address.");
    stagedSignIns.set(options.store, holder);
    return { kind: "redirect", state: await auth.state(), authorizationUrl: address.href,
      redirectUrl: address.searchParams.get("redirect_uri") ?? options.redirectUrl, scope: address.searchParams.get("scope") ?? undefined };
  });
}

export async function finishComposioSignIn(options: McpSignInOptions & { authorization: McpSignInRedirect; response: OAuthCallback; fetch?: typeof fetch }) {
  const send = options.fetch ?? composioFetch;
  await options.store.withRefreshLock(async () => {
    options.signal?.throwIfAborted();
    const { authorization, response } = options;
    const holder = stagedSignIns.get(options.store);
    const currentState = holder ? holder.state : await options.store.load();
    if (response.state !== authorization.state || currentState?.oauthState !== response.state) throw new Error("Composio sign-in expired.");
    const activeStore = holder ? stagedStore(holder) : options.store;
    await authorizeMcp(provider({ ...options, store: activeStore }, () => { throw new Error("Composio requested a new sign-in."); }), {
      serverUrl: CONNECT_URL, fetch: send, signal: options.signal, authorizationRedirectUrl: authorization.redirectUrl,
      authorizationCode: response.code, iss: response.iss, scope: authorization.scope,
    });
    if (holder) {
      stagedSignIns.delete(options.store);
      if (holder.state) await options.store.save(holder.state);
    }
  });
}
