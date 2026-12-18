// Shared SSRF protection primitives: canonical IPv4/IPv6 private/reserved range classification
// and DNS lookup validation with IP pinning. Zero module-level side effects so both the sandboxed
// runtime and the outside Vault Broker can import it cleanly.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { wasmIsPrivateOrReservedIp } from "./policy-kernel.mjs";

export interface LookupEntry {
  address: string;
  family: number;
}

export type LookupFn = (hostname: string) => Promise<LookupEntry[]>;

export const defaultDnsLookup: LookupFn = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** Returns true for any loopback, private, link-local, metadata, NAT64, Teredo, 6to4, multicast, or malformed IP. */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  return wasmIsPrivateOrReservedIp(rawIp);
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
