import { randomBytes } from "node:crypto";
import { sameSecret } from "../broker/protocol.ts";
import { checkedMcpUrl } from "../security/mcp-url.ts";

interface StoredMcpEndpointRecord {
  version: 2;
  key: string;
  url: string;
  private: boolean;
}

/** Only these fixed routes can be displayed without storing a capability URL in browser state. */
export function publicEndpoint(url: URL): string {
  return !url.search && ["/", "/mcp", "/sse", "/rpc"].includes(url.pathname) ? url.href : url.origin + "/";
}

/** Encodes a broker-enrolled HTTP MCP endpoint with a random opaque handle (zero URL hash leakage). */
export function encodeStoredEndpoint(
  rawUrl: string,
  existingRaw?: string | null,
): { encoded: string; endpointKey: string; displayUrl: string; privateEndpoint: boolean; canonicalUrl: string } {
  const parsed = checkedMcpUrl(rawUrl);
  const displayUrl = publicEndpoint(parsed);
  const privateEndpoint = displayUrl !== parsed.href;
  let key = randomBytes(16).toString("hex");
  if (existingRaw) {
    try {
      const prev = JSON.parse(existingRaw) as Partial<StoredMcpEndpointRecord>;
      if (
        prev &&
        typeof prev === "object" &&
        prev.version === 2 &&
        typeof prev.key === "string" &&
        /^[a-f0-9]{32,64}$/.test(prev.key) &&
        typeof prev.url === "string" &&
        checkedMcpUrl(prev.url).href === parsed.href
      ) {
        key = prev.key;
      }
    } catch {
      // Rotate legacy plain-URL records to a v2 opaque handle.
    }
  }
  const record: StoredMcpEndpointRecord = { version: 2, key, url: parsed.href, private: privateEndpoint };
  return {
    encoded: JSON.stringify(record),
    endpointKey: key,
    displayUrl,
    privateEndpoint,
    canonicalUrl: parsed.href,
  };
}

function parseStoredEndpoint(raw: string): { key: string; url: string; privateEndpoint: boolean } | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredMcpEndpointRecord>;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === 2 &&
      typeof parsed.key === "string" &&
      /^[a-f0-9]{32,64}$/.test(parsed.key) &&
      typeof parsed.url === "string"
    ) {
      const canonical = checkedMcpUrl(parsed.url);
      return {
        key: parsed.key,
        url: canonical.href,
        privateEndpoint: typeof parsed.private === "boolean" ? parsed.private : publicEndpoint(canonical) !== canonical.href,
      };
    }
  } catch {
    return null;
  }
  return null;
}

/** Plain words and versions, as in `/v1/docs-server/mcp/`. Such a path names a service and holds no secret. */
const ORDINARY_PATH_RE = /^(?:\/(?:v\d{1,3}|[a-z]{1,16}(?:[-_.][a-z]{1,16}){0,3})?)+$/;

/** The saved address when it can hold a secret, in its query or in its path. */
export function secretEndpointUrl(raw: string): string | undefined {
  const record = parseStoredEndpoint(raw);
  if (!record?.privateEndpoint) return undefined;
  const { search, pathname } = new URL(record.url);
  return !search && ORDINARY_PATH_RE.test(pathname) ? undefined : record.url;
}

export async function resolveStoredEndpointDetail(
  store: { readSecret(id: string): Promise<string | null | undefined> | string | null | undefined },
  id: string,
  display: string,
  key: unknown,
): Promise<{ url: string; privateEndpoint: boolean }> {
  const saved = await store.readSecret(`mcp_endpoint:${id}`);
  if (!saved || typeof key !== "string" || !key) {
    throw new Error("The saved endpoint changed. Enter the server address again.");
  }
  const record = parseStoredEndpoint(saved);
  if (!record || !sameSecret(record.key, key) || publicEndpoint(checkedMcpUrl(record.url)) !== display) {
    throw new Error("The saved endpoint changed. Enter the server address again.");
  }
  return { url: record.url, privateEndpoint: record.privateEndpoint };
}

export async function resolveStoredEndpoint(
  store: { readSecret(id: string): Promise<string | null | undefined> | string | null | undefined },
  id: string,
  display: string,
  key: unknown,
): Promise<string> {
  return (await resolveStoredEndpointDetail(store, id, display, key)).url;
}
