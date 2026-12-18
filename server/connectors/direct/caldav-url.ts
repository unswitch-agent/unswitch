// CalDAV URL and ETag validators shared between runtime and broker (`F273`).

import { googleCalendarUrl, parseCalendarAddress } from "../../../shared/calendar-providers.ts";
import { assertPublicHostLiteral } from "../../security/ssrf.ts";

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

const googleOrigin = "https://apidata.googleusercontent.com";

/** Accept Google's primary collection only. Match escaped and literal @ in DAV server responses. */
export function googleCollection(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.startsWith(googleOrigin + "/")) return;
  const url = parseCalendarAddress(raw, undefined, true);
  const account = /^\/caldav\/v2\/([^/]+)\/events\/?$/.exec(url.pathname)?.[1];
  if (!account) throw new Error("Invalid Google calendar collection.");
  return googleCalendarUrl(decodeURIComponent(account));
}

function calDavAddress(raw: unknown, base?: string) {
  const url = parseCalendarAddress(raw, base);
  assertPublicHostLiteral(url);
  return url;
}

/** The entered service URL is the sole source of a custom CalDAV account's trusted origin. */
export function assertCalDavBase(raw: unknown): string {
  return googleCollection(raw) ?? calDavAddress(raw).href;
}

/** Apply the vault's origin even when resolving a relative address from a server response. */
export function assertCalDavUrl(base: unknown, raw: string, parent?: string): string {
  const google = googleCollection(base);
  if (google) {
    const url = parseCalendarAddress(raw, parent ?? google, true);
    const match = /^\/caldav\/v2\/([^/]+)\/events(\/[^/]+\.ics|\/?)$/.exec(url.pathname);
    if (!match?.[1] || url.origin !== googleOrigin || googleCalendarUrl(decodeURIComponent(match[1])) !== google) {
      throw new Error("The address is outside this Google calendar.");
    }
    return google + match[2];
  }
  const service = calDavAddress(base);
  const url = calDavAddress(raw, parent ?? service.href);
  if (url.origin !== service.origin) throw new Error("The calendar address is outside the connected server.");
  return url.href;
}

export function assertCalDavEventUrl(base: unknown, raw: string): string {
  const href = assertCalDavUrl(base, raw);
  if (!/\/[^/]+\.ics$/i.test(new URL(href).pathname)) {
    throw new Error("Only an individual calendar event can be changed.");
  }
  return href;
}
