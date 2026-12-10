// Pure MCP server URL validation shared between runtime and broker without pulling in egress transport (`F173`).

import { ownPorts } from "../../shared/brand.ts";
import { isLoopbackHost } from "../../shared/http-target.ts";

/** A remote MCP address: https, or http on this computer only (never Unswitch's own ports). */
export function checkedMcpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("The MCP server address is not a valid URL.");
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error("Remote MCP servers must use https://.");
  }
  if (parsed.username || parsed.password) throw new Error("The MCP server address must not contain a user name or password.");
  if (loopback) {
    const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    if (ownPorts().includes(effectivePort)) {
      throw new Error("The MCP server address cannot point to this application's own port.");
    }
  }
  parsed.hash = "";
  return parsed;
}
