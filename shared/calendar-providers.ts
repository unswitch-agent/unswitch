import { inferMailProvider, isMicrosoftMail } from "./direct-servers.ts";
import { normalizeRecipientEmail } from "./mail-address.ts";

const providers = ["google", "outlook", "icloud", "fastmail", "yahoo", "nextcloud", "custom"] as const;
export type CalendarProvider = (typeof providers)[number];

export const GOOGLE_CALENDAR_SCOPE = "openid email https://www.googleapis.com/auth/calendar";
const googleHost = "apidata.googleusercontent.com";

export const CALENDAR_PROVIDER_HELP = {
  fastmail: "https://app.fastmail.com/settings/security/devicekeys",
  yahoo: "https://login.yahoo.com/account/security",
  icloud: "https://account.apple.com/",
} as const;

const fixedServers = {
  fastmail: "https://caldav.fastmail.com/",
  yahoo: "https://caldav.calendar.yahoo.com/",
} as const;

export function isCalendarProvider(value: unknown): value is CalendarProvider {
  return providers.some(provider => provider === value);
}

/** Suggest only known providers. A custom domain never becomes a server address. */
export function inferCalendarProvider(email: string): CalendarProvider {
  const parts = email.trim().toLowerCase().split("@");
  const domain = parts[1];
  if (parts.length !== 2 || !parts[0] || !domain) return "custom";
  const mail = inferMailProvider(email);
  if (mail === "gmail") return "google";
  if (isMicrosoftMail(mail)) return "outlook";
  return calendarDomain(domain);
}

function calendarDomain(domain: string): CalendarProvider {
  if (["icloud.com", "me.com", "mac.com"].includes(domain)) return "icloud";
  if (/^fastmail\.(?:com|fm|net|org|com\.au|co\.uk|ca|cn|de|es|fr|im|in|jp|mx|nl|se|to|tw|uk|us)$/.test(domain)) return "fastmail";
  if (/^yahoo\.(?:com|ca|co\.uk|com\.au|com\.br|com\.mx|de|es|fr|in|it)$/.test(domain) ||
      domain === "ymail.com" || domain === "rocketmail.com") return "yahoo";
  return "custom";
}

// Match a provider's own host suffix, never a similar label on an independent site.
const unsupportedServer = /(?:^|\.)(?:googleusercontent\.com|gmail\.com|googlemail\.com|office\.com|live\.com|msn\.com|cloud\.microsoft)$/;
const regionalServer = /(?:^|\.)(?:google|googleapis|microsoft|microsoftonline|onmicrosoft|office365|outlook|hotmail)\.(?:com|(?:co\.|com\.)?[a-z]{2})$/;

/** Check paths before URL normalization can erase traversal. DNS and IP pinning run in the broker. */
export function parseCalendarAddress(raw: unknown, base?: string, allowGoogle = false): URL {
  const badAddress = () => new Error("Use the provider’s public HTTPS CalDAV address without credentials, a query or a fragment.");
  if (typeof raw !== "string" || !raw || raw.length > 2048 || /[\p{Cc}\p{Cf}\s\\?#]/u.test(raw) ||
      /^(?:\/\/|https:\/\/\/)|%(?:25|2f|5c|3f|23|0[0-9a-f]|1[0-9a-f]|7f)|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(raw) ||
      /%(?![0-9a-f]{2})/i.test(raw) || (!/^https:\/\/[^/]+/i.test(raw) && (!base || /^[^/]+:/.test(raw)))) throw badAddress();
  let url: URL;
  try { url = new URL(raw, base); } catch { throw badAddress(); }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hostname.endsWith(".") ||
      !url.hostname.includes(".") || /^https:\/\/[^/]*@/i.test(raw)) throw badAddress();
  if (!(allowGoogle && url.hostname === googleHost) && (unsupportedServer.test(url.hostname) || regionalServer.test(url.hostname))) {
    throw new Error("This server does not support direct CalDAV sign-in with an app password.");
  }
  return url;
}

function calendarUser(email?: string): string {
  const account = normalizeRecipientEmail(email);
  if (!account || account.length > 254 || /[/%?#]/.test(account)) throw new Error("Enter the calendar account email address.");
  return account;
}

/** Google's documented primary calendar collection. This endpoint requires OAuth. */
export function googleCalendarUrl(email: string): string {
  return `https://${googleHost}/caldav/v2/${encodeURIComponent(calendarUser(email))}/events`;
}

/** DavMail replies with a literal @ and percent-encoded + for non-Apple clients. */
function davMailUrl(url: URL, email?: string): string {
  const account = calendarUser(email);
  const suffix = url.pathname.match(/\/users\/([^/]+)\/calendar\/?$/);
  if (suffix?.[1]) {
    if (decodeURIComponent(suffix[1]).toLowerCase() !== account) throw new Error("Check the calendar address for this account.");
    url.pathname = url.pathname.slice(0, suffix.index);
  }
  if (/\/users(?:\/|$)/.test(url.pathname)) throw new Error("Enter the DavMail site or the matching calendar address.");
  const user = encodeURIComponent(account).replaceAll("%40", "@");
  url.pathname = url.pathname.replace(/\/+$/, "") + `/users/${user}/calendar/`;
  return parseCalendarAddress(url.href).href;
}

/** The client previews the same destination the server validates before setup and the broker validates before use. */
export function resolveCalendarUrl(provider: CalendarProvider, input?: string, email?: string): string {
  if (provider === "google") {
    const fixed = googleCalendarUrl(email ?? "");
    if (input && input !== fixed) throw new Error("The server does not match the calendar provider.");
    return fixed;
  }
  if (provider === "fastmail" || provider === "yahoo") {
    const fixed = fixedServers[provider];
    if (input && parseCalendarAddress(input).href !== fixed) throw new Error("The server does not match the calendar provider.");
    return fixed;
  }
  if (provider !== "nextcloud" && provider !== "outlook" && provider !== "custom") throw new Error("Use the dedicated connection for this provider.");
  const url = parseCalendarAddress(input);
  const host = url.hostname;
  if (host.length > 253 || !/[a-z]$/.test(host) || /\.(?:localhost|local|internal|lan|home|arpa|onion)$/.test(host) ||
      host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error("Enter a public calendar hostname.");
  }
  if (/(?:^|\.)apple\.com$/.test(host) ||
      host.split(".").some((_, i, labels) => calendarDomain(labels.slice(i).join(".")) !== "custom")) {
    throw new Error("Choose the matching calendar provider to use this server.");
  }
  if (provider === "outlook") return davMailUrl(url, email);
  if (provider === "nextcloud") {
    // Retain the installation folder when pasting a calendar page or the DAV endpoint itself.
    const suffix = url.pathname.search(/\/(?:index\.php|apps\/(?:calendar|dashboard|files)|remote\.php\/dav)(?:\/|$)/);
    const site = suffix < 0 ? url.pathname : url.pathname.slice(0, suffix);
    url.pathname = site.replace(/\/+$/, "") + "/remote.php/dav/";
  }
  return url.href;
}
