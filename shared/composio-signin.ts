import type { AppId } from "./types.ts";

/** Shared by Composio result parsing and browser sign-in navigation. */
export const GOOGLE_OAUTH_APPS = new Set<AppId>([
  "gmail",
  "google-calendar",
  "google-docs",
  "google-sheets",
  "google-slides",
  "google-drive",
  "google-meet",
]);
const MICROSOFT_OAUTH_APPS = new Set<AppId>(["outlook", "onedrive", "microsoft-teams"]);

const toolkitKey = (value: string) => value.toLowerCase().replace(/[-_]/g, "");

// The Connect link is opaque. It must come from the requested toolkit's
// redirect field. Never interpret an arbitrary Composio page as an auth link.
export function isComposioSignInUrl(url: URL, fromRedirectKey: boolean, toolkit?: string): boolean {
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
      !["connect.composio.dev", "backend.composio.dev", "backend-eu.composio.dev", "app.composio.dev"].includes(url.hostname)) return false;
  for (const [key, value] of url.searchParams) {
    if (["toolkit", "toolkitslug", "app", "appname", "provider"].includes(toolkitKey(key)) &&
        (!toolkit || toolkitKey(value) !== toolkitKey(toolkit))) return false;
    if (/redirect|return|callback|next|continue|url|destination/i.test(key)) return false;
  }
  if (url.hostname === "app.composio.dev" && !url.pathname.startsWith("/link/")) return false;
  if (/^\/(?:api\/v\d+(?:\.\d+)?\/)?(?:link|s|l|c|r|u)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return true;
  if (!fromRedirectKey || !toolkit) return false;
  const legacy = /^\/oauth\/([a-z0-9_-]+)\/?$/i.exec(url.pathname);
  return legacy ? toolkitKey(legacy[1]!) === toolkitKey(toolkit) : /^\/use\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
}

export function matchDirectProviderOAuth(url: URL, hintedApp?: AppId): { ok: true; app?: AppId } | undefined {
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return undefined;
  if (!url.searchParams.get("client_id") || url.searchParams.getAll("client_id").length !== 1 ||
      url.searchParams.getAll("redirect_uri").length !== 1) return undefined;
  const callbackRaw = url.searchParams.get("redirect_uri");
  if (!callbackRaw) return undefined;
  let callback: URL;
  try {
    callback = new URL(callbackRaw);
  } catch {
    return undefined;
  }
  if (!["https://backend.composio.dev", "https://backend-eu.composio.dev"].includes(callback.origin) ||
      callback.username || callback.password || callback.hash || callback.search ||
      !/^\/(?:api\/v1\/auth-apps\/add|api\/v3(?:\.\d+)?\/toolkits\/auth\/callback|(?:oauth\/)?callback)\/?$/.test(callback.pathname)) {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  if (host === "zoom.us" && !url.port && path === "/oauth/authorize" && url.searchParams.get("response_type") === "code") {
    return !hintedApp || hintedApp === "zoom" ? { ok: true, app: "zoom" } : undefined;
  }
  if (host === "api.notion.com" && path === "/v1/oauth/authorize") {
    return !hintedApp || hintedApp === "notion" ? { ok: true, app: "notion" } : undefined;
  }
  if (host === "accounts.google.com" && /^\/o\/oauth2\/(?:v2\/)?auth$/i.test(path)) {
    if (hintedApp && !GOOGLE_OAUTH_APPS.has(hintedApp)) return undefined;
    const scopes = url.searchParams.getAll("scope").flatMap(scope => scope.split(/\s+/));
    if (hintedApp === "google-calendar" && scopes.length &&
        !scopes.some(s => /^https:\/\/www\.googleapis\.com\/auth\/calendar(?:\.|$)/.test(s))) return undefined;
    return { ok: true, app: hintedApp };
  }
  if (
    (host === "login.microsoftonline.com" && /^\/[^/]+\/oauth2\/(?:v2\.0\/)?authorize$/i.test(path)) ||
    (host === "login.live.com" && /^\/oauth20_authorize\.srf$/i.test(path))
  ) {
    if (hintedApp && !MICROSOFT_OAUTH_APPS.has(hintedApp)) return undefined;
    return { ok: true, app: hintedApp };
  }
  if ((host === "slack.com" || host.endsWith(".slack.com")) && /^\/oauth\/(?:v2\/)?authorize$/i.test(path)) {
    return !hintedApp || hintedApp === "slack" ? { ok: true, app: "slack" } : undefined;
  }
  return undefined;
}
