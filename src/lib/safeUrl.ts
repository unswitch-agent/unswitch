import { isAnyLoopbackHost, isLoopbackHost } from "../../shared/http-target.ts";

/**
 * Only an external https address (never loopback or this app's own origin) is opened in another tab.
 * (Signing in to a model provider may pass `allowLocalHttp = true` for its local loopback callback.)
 * Anything else, such as a `javascript:` address, is refused (`F262`).
 */
export function safeExternalUrl(value: string | undefined | null, allowLocalHttp = false): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (globalThis.location?.origin && url.origin === globalThis.location.origin) return null;
  if (url.protocol === "https:") {
    if (!allowLocalHttp && isAnyLoopbackHost(url.hostname)) return null;
    return url.href;
  }
  if (allowLocalHttp && url.protocol === "http:" && isLoopbackHost(url.hostname)) return url.href;
  return null;
}

/**
 * Call only once the requested provider has returned a validated sign-in URL.
 * In Chrome app mode, even a temporary blank tab brings a different window
 * forward. Never take ownership of that window. Keep the link available in
 * the UI because browsers can block an async popup or return null for noopener.
 */
export function openSignInTab(url: string): void {
  if (!url || document.visibilityState === "hidden") return;
  try {
    window.open(url, "_blank", "noopener,noreferrer");
  } catch {
    // The manual link in the sign-in panel still works with popups disabled.
  }
}
