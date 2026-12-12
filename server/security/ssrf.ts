// Shared SSRF protection primitives: canonical IPv4/IPv6 private/reserved range classification
// and DNS lookup validation with IP pinning. Zero module-level side effects so both the sandboxed
// runtime and the outside Vault Broker can import it cleanly.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface LookupEntry {
  address: string;
  family: number;
}

export type LookupFn = (hostname: string) => Promise<LookupEntry[]>;

export const defaultDnsLookup: LookupFn = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : null;
}

function isPrivateIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4(ip);
  if (!octets) return true;
  return isPrivateIpv4Octets(octets[0]!, octets[1]!, octets[2]!, octets[3]!);
}

/** Parses any valid IPv6 textual form (compressed `::`, full hex, or dotted-quad tail) into 16 bytes. */
function parseIpv6Bytes(ip: string): Uint8Array | null {
  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(working.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(":");
    const nums: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      nums.push(Number.parseInt(g, 16));
    }
    return nums;
  };

  const left = parseGroups(halves[0] ?? "");
  const right = halves.length === 2 ? parseGroups(halves[1] ?? "") : [];
  if (!left || !right) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array.from({ length: missing }, () => 0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i] ?? 0;
    bytes[i * 2] = (g >> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  }
  return bytes;
}

function isAllZero(bytes: Uint8Array, start: number, endExclusive: number): boolean {
  for (let i = start; i < endExclusive; i++) if (bytes[i] !== 0) return false;
  return true;
}

/** Returns true for any loopback, private, link-local, metadata, NAT64, Teredo, 6to4, multicast, or malformed IP. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const version = isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version !== 6) return true;

  const b = parseIpv6Bytes(ip);
  if (!b) return true;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (isAllZero(b, 0, 15) && (b[15] === 0 || b[15] === 1)) return true;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (isAllZero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) {
    return isPrivateIpv4Octets(b[12]!, b[13]!, b[14]!, b[15]!);
  }
  // ::ffff:0:0:0/96 (IPv4-translated RFC 2765)
  if (isAllZero(b, 0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return true;
  // ::/96 (deprecated IPv4-compatible IPv6)
  if (isAllZero(b, 0, 12)) return true;
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (isAllZero(b, 4, 12)) return true;
    if (b[4] === 0x00 && b[5] === 0x01) return true;
  }
  // 100::/64 (Discard-Only RFC 6666)
  if (b[0] === 0x01 && b[1] === 0x00 && isAllZero(b, 2, 8)) return true;
  // 2001::/23 (IETF protocol assignments: includes Teredo 2001::/32 & benchmarking 2001:2::/48)
  if (b[0] === 0x20 && b[1] === 0x01 && (b[2] ?? 0) <= 0x01) return true;
  // 2001:db8::/32 (Documentation)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true;
  // 2002::/16 (6to4)
  if (b[0] === 0x20 && b[1] === 0x02) return true;
  // 3fff::/20 (Documentation RFC 9637)
  if (b[0] === 0x3f && b[1] === 0xff && ((b[2] ?? 0) & 0xf0) === 0x00) return true;
  // 5f00::/16 (SRv6 SIDs RFC 9602)
  if (b[0] === 0x5f && b[1] === 0x00) return true;
  // fc00::/7 (Unique local)
  if (((b[0] ?? 0) & 0xfe) === 0xfc) return true;
  // fe80::/10 (Link-local) and fec0::/10 (Deprecated site-local)
  if (b[0] === 0xfe && ((b[1] ?? 0) & 0xc0) === 0x80) return true;
  if (b[0] === 0xfe && ((b[1] ?? 0) & 0xc0) === 0xc0) return true;
  // ff00::/8 (Multicast)
  if (b[0] === 0xff) return true;

  return false;
}

/**
 * Synchronous literal check for loopback/private hostnames and IP literals (including WHATWG-normalized
 * decimal/octal/hex IPv4 and IPv6-mapped forms) so private targets fail before approval cards appear (`F313`).
 */
export function assertPublicHostLiteral(parsed: URL): LookupEntry | null {
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Only http:// and https:// web URLs are allowed.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Local or private network addresses cannot be fetched.");
  }

  const unbracketed = host.replace(/^\[|\]$/g, "");
  const ipVer = isIP(unbracketed);
  if (ipVer) {
    if (isPrivateOrReservedIp(unbracketed)) {
      throw new Error("Local or private IP addresses cannot be fetched.");
    }
    return { address: unbracketed, family: ipVer };
  }
  return null;
}

export async function assertSafePublicUrlWithPin(
  rawUrl: string,
  lookupFn: LookupFn = defaultDnsLookup,
): Promise<{ url: URL; pinned: LookupEntry; addresses: LookupEntry[] }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL. Provide a full https:// or http:// web address.");
  }
  const literalPin = assertPublicHostLiteral(parsed);
  if (literalPin) return { url: parsed, pinned: literalPin, addresses: [literalPin] };
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");

  let addresses: LookupEntry[];
  try {
    addresses = await lookupFn(host);
  } catch {
    throw new Error(`Could not resolve host "${host}".`);
  }
  const firstAddress = addresses[0];
  if (!firstAddress) throw new Error(`Could not resolve host "${host}".`);
  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error("Local or private network addresses cannot be fetched.");
    }
  }
  return { url: parsed, pinned: firstAddress, addresses };
}
