const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Strict allowlist for explicit local loopback hosts (`127.0.0.1`, `localhost`, `::1`). */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase().replace(/\.+$/, ""));
}

/** Broad deny-side classifier matching any loopback or unspecified address (`127.*`, `*.localhost`, `0.*`, `::`, `::1`, IPv4-mapped loopback/unspecified). */
export function isAnyLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::" || host === "::1" ||
    host.startsWith("0.") || host.startsWith("127.") ||
    /^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0{0,2}[0-9a-f]{1,2}:[0-9a-f]{1,4}|(?:127|0)\.\d+\.\d+\.\d+)$/.test(host);
}

/** Compare exactly the address used for the HTTP request. Fragments never go on the wire. */
export function httpTarget(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    url.hash = "";
    const host = url.hostname.replace(/\.+$/, "");
    if (!host) return;
    url.hostname = host;
    return url;
  } catch { return; }
}
