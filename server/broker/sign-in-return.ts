// Where a sign-in started on a paired phone or computer comes back to. `127.0.0.1` would be that device,
// so the provider returns to this computer's Tailscale address and the broker's HTTPS proxy answers there.
import { McpSignInCancelledError, type McpSignInRedirect, type OAuthCallback, responseFromRedirectUrl } from "@earendil-works/pi-mcp/oauth";
import { brandCopy } from "../../shared/brand.ts";

export const COMPOSIO_RETURN_PATH = "/oauth/composio/callback";

type Authorization = Pick<McpSignInRedirect, "state" | "redirectUrl">;

export function signInPage(ok: boolean, provider = "Composio") {
  const name = brandCopy().name;
  const title = ok ? `Signed in to ${provider}` : "Sign-in did not finish";
  const next = ok ? `You can close this tab and go back to ${name}.` : `Close this tab and try again from ${name}.`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><title>${name}</title><main><h1>${title}</h1><p>${next}</p></main></html>`;
}

/**
 * The browser arrives from the provider's site, so its session cookie is absent. Only the one-time
 * `state` of a sign-in that is still waiting is accepted, once. Nothing here reaches the runtime.
 */
export class SignInReturn {
  private readonly waiting = new Map<string, { accept: (url: URL) => boolean }>();

  wait(authorization: Authorization, signal: AbortSignal): Promise<OAuthCallback> {
    return new Promise((resolve, reject) => {
      const stop = () => {
        this.waiting.delete(authorization.state);
        reject(new McpSignInCancelledError());
      };
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      const accept = (url: URL) => {
        this.waiting.delete(authorization.state);
        signal.removeEventListener("abort", stop);
        try {
          resolve(responseFromRedirectUrl(url.href, authorization));
          return true;
        } catch (error) {
          reject(error);
          return false;
        }
      };
      this.waiting.set(authorization.state, { accept });
    });
  }

  /** Undefined for any other path or method, which the proxy then refuses as usual. */
  answer(method: string | undefined, url: URL): { status: 200 | 403; page: string } | undefined {
    if (method !== "GET" || url.pathname !== COMPOSIO_RETURN_PATH) return undefined;
    const signIn = this.waiting.get(url.searchParams.get("state") ?? "");
    const ok = signIn ? signIn.accept(url) : false;
    return { status: ok ? 200 : 403, page: signInPage(ok) };
  }
}
