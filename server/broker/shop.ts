// Broker-hosted anonymous client for Shopify's official Shop MCP (`https://mcp.shop.com/`).
// Speaks stateless MCP protocol `2026-07-28`, enforces the shared operation allowlist, and keeps
// all outbound traffic pinned to `https://mcp.shop.com` with redirects disabled.
import { McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { BRAND } from "../../shared/brand.ts";
import { shopResult, validateShopRequest, validateShopTool } from "../connectors/shop-operations.ts";
import { buildSafeMcpFetch } from "../security/mcp-http.ts";
import { listMcpToolsBounded } from "../security/mcp-tools.ts";
import { APP_VERSION } from "../version.ts";
import { authorizeProviderSend, providerAuthority } from "./provider-authority.ts";

const ORIGIN = "https://mcp.shop.com";
const ENDPOINT = `${ORIGIN}/`;

export class BrokerShop {
  private readonly send: typeof fetch;
  private lifetime = new AbortController();

  constructor(dataDir?: string, customFetch?: typeof fetch) {
    this.send = customFetch ?? buildSafeMcpFetch(ORIGIN, dataDir);
  }

  close(): void {
    this.lifetime.abort();
    this.lifetime = new AbortController();
  }

  async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const request = validateShopRequest(name, args);
    if (!providerAuthority()) throw new Error("Shop requests require provider permission.");
    const deadline = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(90_000)]);
    const check = () => {
      deadline.throwIfAborted();
    };
    const boundFetch: typeof fetch = (input, init) => {
      check();
      return this.send(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
      });
    };
    check();
    await authorizeProviderSend();
    const client = new McpClient({
      name: BRAND.id,
      version: APP_VERSION,
      protocol: "2026-07-28",
      requestTimeoutMs: 60_000,
    });
    const fail = () => {
      check();
      throw new Error("Shop could not complete this request. Try again.");
    };
    let result;
    try {
      await client.connect(
        new StreamableHttpTransport({
          url: ENDPOINT,
          fetch: boundFetch,
          openGetStream: false,
        }),
      ).catch(fail);
      const tools = await listMcpToolsBounded(client, { signal: deadline, maxTools: 64 }).catch(fail);
      validateShopTool(request, tools);
      await authorizeProviderSend();
      check();
      result = await client.callTool(request.name, request.args, { signal: deadline }).catch(fail);
    } finally {
      await client.close().catch(() => undefined);
    }
    await authorizeProviderSend();
    check();
    return shopResult(request.name, result);
  }
}
