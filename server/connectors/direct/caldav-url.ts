// Pure iCloud CalDAV URL & ETag validators shared between runtime and broker (`F273`).

export const ICLOUD_CALDAV_BASE = "https://caldav.icloud.com/";

const ICLOUD_CALDAV_HOST_RE = /^(?:[a-z0-9-]+\.)?(?:p\d+-)?caldav\.icloud\.com$/;

/** Validates that a CalDAV URL is strictly HTTPS on Apple iCloud CalDAV hosts before sending Basic Auth credentials. */
export function assertSafeICloudUrl(rawUrl: string, baseUrl = ICLOUD_CALDAV_BASE): string {
  const resolved = new URL(rawUrl, baseUrl);
  if (resolved.protocol !== "https:") {
    throw new Error("iCloud Calendar rejected a non-HTTPS server address.");
  }
  if (resolved.username || resolved.password) {
    throw new Error("iCloud Calendar rejected embedded credentials in the server address.");
  }
  if (resolved.port && resolved.port !== "443") {
    throw new Error(`iCloud Calendar refused unexpected port "${resolved.port}".`);
  }
  const host = resolved.hostname.toLowerCase().replace(/\.+$/, "");
  if (!ICLOUD_CALDAV_HOST_RE.test(host)) {
    throw new Error(`iCloud Calendar refused unexpected host "${host}".`);
  }
  return resolved.href;
}

/**
 * A single event's address: an `.ics` resource, with nothing appended. A calendar itself is a
 * folder address (it ends in "/"), and deleting that would delete every event in it.
 */
export function assertICloudEventUrl(rawUrl: string): string {
  const href = assertSafeICloudUrl(rawUrl);
  const url = new URL(href);
  if (url.search || url.hash || url.username || url.password) throw new Error("That is not the address of a single calendar event.");
  const last = url.pathname.split("/").pop() ?? "";
  if (!/^[^/]+\.ics$/i.test(last)) throw new Error("That is not the address of a single calendar event. Only an event listed by this app can be deleted.");
  return href;
}

export const isStrongEventTag = (tag: unknown): tag is string => typeof tag === "string" && /^"[^"\r\n]+"$/.test(tag);
