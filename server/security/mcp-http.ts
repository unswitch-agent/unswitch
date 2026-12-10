import { isolatedFetch } from "../egress/dispatch.ts";
import { DATA_DIR } from "../store/data-dir.ts";
import { isLoopbackHost } from "../../shared/http-target.ts";
import { checkedMcpUrl } from "./mcp-url.ts";

export { checkedMcpUrl };

const MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Connect directly to the approved address. TLS still authenticates the configured hostname. */
export function buildSafeMcpFetch(origin: string, dataDir = DATA_DIR, authorizeCredentials?: () => void): typeof fetch {
  const send = isolatedFetch(dataDir, {
    authorize: url => {
      authorizeCredentials?.();
      if (checkedMcpUrl(url.href).origin !== origin) throw new Error("MCP transport refused a cross-origin request.");
    },
    loopback: isLoopbackHost(new URL(origin).hostname), responseLimit: MAX_MCP_RESPONSE_BYTES,
  });
  return async (input, init) => {
    const response = await send(input, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
      await response.body?.cancel();
      throw new Error("MCP transport refused a redirect.");
    }
    return response;
  };
}
