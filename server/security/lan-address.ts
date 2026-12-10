import { isIP } from "node:net";
import os from "node:os";

const IPV4_PART_RE = /^(?:0|[1-9][0-9]{0,2})$/;
const TAILSCALE_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TAILSCALE_HTTPS_ORIGIN_RE = /^https:\/\/([a-z0-9.-]+\.ts\.net):([1-9][0-9]{0,4})$/;

/** Returns true when `ip` is a canonical dotted-quad IPv4 address (no leading zeros). */
export function isValidIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!IPV4_PART_RE.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

/** Returns true when `ip` is a Tailscale CGNAT IPv4 address (`100.64.0.0/10`). */
export function isTailscaleIpv4(ip: string): boolean {
  if (!isValidIpv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

/** Returns true when `ip` is a Tailscale ULA IPv6 address (`fd7a:115c:a1e0::/48`). */
export function isTailscaleIpv6(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase();
  if (!trimmed || trimmed.includes("%") || isIP(trimmed) !== 6) return false;
  return trimmed.startsWith("fd7a:115c:a1e0:");
}

/** Validates a lowercase Tailscale MagicDNS hostname (`<node>.<tailnet>.ts.net`). */
export function isValidTailscaleHostname(host: string): boolean {
  if (typeof host !== "string" || !host || host.length > 253) return false;
  if (host !== host.toLowerCase() || !host.endsWith(".ts.net")) return false;
  const labels = host.split(".");
  if (labels.length < 3) return false;
  return labels.every((label) => TAILSCALE_LABEL_RE.test(label));
}

/** Formats an HTTPS origin for a validated Tailscale hostname and unprivileged port. */
export function buildTailscaleOrigin(hostname: string, httpsPort: number): string {
  if (!isValidTailscaleHostname(hostname)) throw new TypeError("Invalid Tailscale hostname.");
  if (!Number.isInteger(httpsPort) || httpsPort < 1024 || httpsPort > 65535) {
    throw new RangeError("Invalid HTTPS port.");
  }
  return `https://${hostname}:${httpsPort}`;
}

/** Parses `https://<node>.<tailnet>.ts.net:<port>` origins strictly. */
export function parseTailscaleHttpsOrigin(raw: string): { hostname: string; port: number } | null {
  const match = TAILSCALE_HTTPS_ORIGIN_RE.exec(raw.trim());
  if (!match) return null;
  const hostname = match[1] ?? "";
  const port = Number(match[2] ?? "");
  if (!isValidTailscaleHostname(hostname) || !Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { hostname, port };
}

/** Allow-lists Tailscale setup/login/DNS URLs surfaced to users in Settings or launcher alerts. */
export function isAllowedTailscaleActionUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    return parsed.hostname === "tailscale.com" || parsed.hostname === "login.tailscale.com";
  } catch {
    return false;
  }
}

/** Lists active non-loopback IPv4 addresses bound to Tailscale interfaces on this machine. */
export function listTailscaleIpv4s(ifaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const entry of list) {
      const family = String(entry.family);
      if ((family !== "IPv4" && family !== "4") || entry.internal) continue;
      if (isTailscaleIpv4(entry.address) && !seen.has(entry.address)) {
        seen.add(entry.address);
        out.push(entry.address);
      }
    }
  }
  return out;
}
