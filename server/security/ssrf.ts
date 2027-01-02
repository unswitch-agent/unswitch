// Shared SSRF protection primitives: canonical IPv4/IPv6 private/reserved range classification
// and DNS lookup validation with IP pinning. Zero module-level side effects so both the sandboxed
// runtime and the outside Vault Broker can import it cleanly.

import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { ownPorts } from "../../shared/brand.ts";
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

// Where a model server that the person runs may be: this computer, the network at home or at work, a private network
// such as Tailscale, or the internet. Only the address they typed is ever used, and it is looked up again for every request.
const thisComputer = new BlockList();
thisComputer.addSubnet("127.0.0.0", 8);
thisComputer.addAddress("::1", "ipv6");

// Link-local addresses are left out on purpose: cloud machines answer there with their own credentials.
const nearby = new BlockList();
nearby.addSubnet("10.0.0.0", 8);
nearby.addSubnet("172.16.0.0", 12);
nearby.addSubnet("192.168.0.0", 16);
nearby.addSubnet("100.64.0.0", 10);
nearby.addSubnet("fc00::", 7, "ipv6");

const inside = (list: BlockList, address: string) => list.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

export const SERVER_NEEDS_HTTPS = "A server on the internet needs an https:// address.";
export const SERVER_ADDRESS_CLOSED = "Unswitch does not connect to that address.";

/**
 * The addresses a request may connect to. Without https, a key and a chat could be read on the way,
 * so http is only for networks that are not the internet.
 */
export async function ownServerAddresses(url: URL, lookup: LookupFn = defaultDnsLookup): Promise<string[]> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const found = isIP(host) ? [host] : (await lookup(host).catch(() => [])).map(entry => entry.address);
  if (!found.length) throw new Error(`Could not resolve host "${host}".`);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const near = found.filter(address => inside(nearby, address) ||
    (inside(thisComputer, address) && !ownPorts().includes(port)));
  const open = found.filter(address => !isPrivateOrReservedIp(address));
  // A name can have several addresses, some of them unusable here. Only the checked ones are tried.
  const usable = url.protocol === "https:" ? [...near, ...open] : near;
  if (!usable.length) throw new Error(open.length ? SERVER_NEEDS_HTTPS : SERVER_ADDRESS_CLOSED);
  return usable;
}
