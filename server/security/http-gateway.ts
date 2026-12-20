/** Shared 2 MiB cap for standard HTTP request/response payloads across broker and connectors. */
export const MAX_STANDARD_BODY_BYTES = 2 * 1024 * 1024;

/** Hardcoded allowed HTTPS origins for host-pinned credential injection inside the broker. */
export const PINNED_ORIGINS: Record<"garmin-global" | "garmin-cn" | "oura" | "elevenlabs", readonly string[]> = {
  "garmin-global": ["https://personal.connectapi.garmin.com"],
  "garmin-cn": ["https://personal.connectapi.garmin.cn"],
  oura: ["https://api.ouraring.com"],
  elevenlabs: ["https://api.elevenlabs.io"],
};

/** Hardcoded allowed WSS origins for broker-owned WebSocket sessions with vault credentials. */
export const PINNED_WS_ORIGINS: Record<"gemini-live", readonly string[]> = {
  "gemini-live": ["wss://generativelanguage.googleapis.com"],
};

export const SLACK_API_ORIGIN = "https://slack.com";

/**
 * Verifies that a Slack Socket Mode URL is strictly `wss:` on an official Slack WebSocket host
 * with no embedded credentials.
 */
export function assertPinnedSlackWsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Broker rejected malformed Slack Socket Mode URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Broker rejected Slack Socket Mode URL with embedded credentials.");
  }
  if (parsed.protocol !== "wss:") {
    throw new Error("Broker refused non-TLS Slack Socket Mode protocol.");
  }
  const host = parsed.hostname.toLowerCase();
  const allowed =
    host === "wss-primary.slack.com" ||
    host === "wss-backup.slack.com" ||
    host.endsWith(".slack-msgs.com");
  if (!allowed) {
    throw new Error("Broker refused unpinned Slack Socket Mode host.");
  }
  return parsed;
}

/**
 * Verifies that `targetUrl` matches one of the hardcoded allowed origins (exact scheme + host + port)
 * and contains no embedded userinfo credentials. Prevents a compromised runtime from redirecting
 * broker-held secrets to an attacker-controlled host.
 */
export function assertPinnedOrigin(targetUrl: string, allowedOrigins: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error("Broker rejected malformed target URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Broker rejected URL with embedded credentials.");
  }
  const normalizedAllowed = allowedOrigins.map((o) => new URL(o).origin);
  if (!normalizedAllowed.includes(parsed.origin)) {
    throw new Error(`Broker refused to send credentials to unpinned origin ${parsed.origin}.`);
  }
  return parsed;
}

/**
 * Verifies that `targetUrl` is a `wss:` URL matching one of the hardcoded allowed WSS origins
 * with no embedded credentials.
 */
export function assertPinnedWsOrigin(targetUrl: string, allowedOrigins: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error("Broker rejected malformed WebSocket URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Broker rejected WebSocket URL with embedded credentials.");
  }
  if (parsed.protocol !== "wss:") {
    throw new Error(`Broker refused non-TLS WebSocket protocol ${parsed.protocol}`);
  }
  const normalizedAllowed = allowedOrigins.map((o) => {
    const allowed = new URL(o);
    if (allowed.protocol !== "wss:") {
      throw new Error(`Invalid pinned WebSocket origin ${o}.`);
    }
    return allowed.origin;
  });
  if (!normalizedAllowed.includes(parsed.origin)) {
    throw new Error(`Broker refused to open WebSocket to unpinned origin ${parsed.origin}.`);
  }
  return parsed;
}

export const UNSAFE_BROKER_PATH_RE = /\\|\.\.|%2e|%2f|%5c|[\u0000-\u001f\u007f-\u009f]/i;
export const GARMIN_ALLOWED_PREFIXES = [
  "/activitylist-service/",
  "/activity-service/",
  "/usersummary-service/",
  "/sleep-service/",
  "/hrv-service/",
  "/wellness-service/",
  "/weight-service/",
  "/metrics-service/",
] as const;

export function checkedBrokerPath(
  rawPath: string,
  origin: string,
  allowedOrigins: readonly string[],
  allowedPrefixes: readonly string[],
  label: string,
): URL {
  if (!rawPath.startsWith("/")) {
    throw new Error(`${label} path must start with '/'.`);
  }
  if (rawPath.startsWith("//") || rawPath.includes("#") || UNSAFE_BROKER_PATH_RE.test(rawPath.split("?", 1)[0] ?? "") || /[\u0000-\u001f\u007f-\u009f]/.test(rawPath)) {
    throw new Error(`${label} path contains disallowed characters.`);
  }
  const url = assertPinnedOrigin(`${origin}${rawPath}`, allowedOrigins);
  if (!allowedPrefixes.some((prefix) => url.pathname.startsWith(prefix))) {
    throw new Error(`Broker refused disallowed ${label} path: ${url.pathname}`);
  }
  const rawPathname = rawPath.split(/[?#]/, 1)[0];
  if (url.pathname !== rawPathname) {
    throw new Error(`${label} path was rewritten by URL normalization.`);
  }
  return url;
}

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

/** Strips RFC 9110 §7.6.1 hop-by-hop headers (plus any tokens named in `Connection` and caller-supplied extras). */
export function stripHopByHopHeaders<V>(
  input: Record<string, V>,
  extraStrip: readonly string[] = [],
): Record<string, V> {
  const out: Record<string, V> = {};
  const strip = new Set<string>([...HOP_BY_HOP_HEADERS, ...extraStrip.map((h) => h.toLowerCase())]);
  for (const [k, v] of Object.entries(input)) {
    if (k.toLowerCase() === "connection" && typeof v === "string") {
      for (const token of v.split(",")) {
        const clean = token.trim().toLowerCase();
        if (clean) strip.add(clean);
      }
    }
  }
  for (const [k, v] of Object.entries(input)) {
    if (!strip.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

/** Credentialed providers send only bounded text to an explicit origin. This helper never follows redirects automatically; callers decide whether to surface or re-validate a redirect (e.g., `fetchICloudCalendar` allows one read-only iCloud-to-iCloud follow). */
export function fixedOriginFetch(origins: readonly string[], implementation: typeof fetch = globalThis.fetch) {
  return (url: URL | string, options: RequestInit): Promise<Response> => {
    const target = assertPinnedOrigin(String(url), origins);
    const body = options.body;
    if (body != null && !(typeof body === "string" || body instanceof URLSearchParams)) throw new Error("Unsupported provider request body.");
    if (body != null && Buffer.byteLength(String(body)) > MAX_STANDARD_BODY_BYTES) throw new Error("Provider request exceeds the size limit.");
    const timeout = AbortSignal.timeout(120_000);
    return implementation(target.href, { ...options, redirect: options.redirect === "manual" ? "manual" : "error",
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
  };
}
