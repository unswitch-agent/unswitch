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

/** Opens an empty tab during a click (so it is not blocked) that cannot reach back into this page. */
export function openBlankTab(): Window | null {
  const tab = window.open("", "_blank");
  try {
    if (tab) tab.opener = null;
  } catch {
    // Not every browser allows clearing this; the page still opens.
  }
  return tab;
}
