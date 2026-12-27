// Broker-hosted Streamable HTTP MCP client pool with credential binding and LRU eviction.

import { McpClient, StreamableHttpTransport, type Tool } from "@earendil-works/pi-mcp";
import { BRAND } from "../../shared/brand.ts";
import { resolveStoredEndpointDetail } from "../connectors/mcp-endpoint.ts";
import { decodeHttpSecret, MCP_ADDRESS_CHANGED, sameMcpUrl } from "../connectors/mcp-secrets.ts";
import { buildSafeMcpFetch } from "../security/mcp-http.ts";
import { listMcpToolsBounded } from "../security/mcp-tools.ts";
import { checkedMcpUrl } from "../security/mcp-url.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { APP_VERSION } from "../version.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

const MAX_HTTP_MCP_CLIENTS = 20;
const MAX_HTTP_MCP_TOOLS_BYTES = 512 * 1024;

export function mcpServerId(value: unknown): string {
  const id = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error("Missing or malformed MCP server id.");
  return id;
}

interface HttpMcpEntry {
  url: string;
  useSavedAuth: boolean;
  current: () => boolean;
  client: McpClient;
  tools: Tool[];
  toolsRevision: number;
  toolsStale?: boolean;
  generation: number;
}

interface OpeningHttpMcp extends Pick<HttpMcpEntry, "url" | "useSavedAuth" | "current" | "generation"> {
  /** Resolves either way. Whoever waits then looks for the client, and opens its own when there is none. */
  done: Promise<void>;
}

/** Waits for `work`, but no longer than the caller itself is wanted. */
async function untilDone(work: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => { stop = resolve; });
  signal.addEventListener("abort", stop, { once: true });
  await Promise.race([work, stopped]).finally(() => signal.removeEventListener("abort", stop));
  signal.throwIfAborted();
}

export class BrokerHttpMcpPool {
  private readonly clients = new Map<string, HttpMcpEntry>();
  private readonly opening = new Map<string, OpeningHttpMcp>();
  private readonly generations = new Map<string, number>();
  private toolsSeq = 0;

  constructor(
    private readonly vault: EncryptedVaultStore,
    private readonly dataDir: string,
  ) {}

  private bumpGeneration(serverId?: string): void {
    if (serverId) {
      this.generations.set(serverId, (this.generations.get(serverId) ?? 0) + 1);
      return;
    }
    for (const id of new Set([...this.clients.keys(), ...this.generations.keys()])) {
      this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    }
  }

  /** Invalidates cached clients for one server (or all servers) and returns detached clients for caller-managed close. */
  detach(serverId?: string): McpClient[] {
    this.bumpGeneration(serverId);
    if (serverId) {
      const existing = this.clients.get(serverId);
      this.clients.delete(serverId);
      return existing ? [existing.client] : [];
    }
    const detached = [...this.clients.values()].map((entry) => entry.client);
    this.clients.clear();
    return detached;
  }

  async closeAll(): Promise<void> {
    const clients = this.detach();
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  }

  async handleOp(params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (typeof params.action !== "string") throw new Error("Invalid MCP action.");
    const action = params.action;
    const serverId = mcpServerId(params.serverId);
    if (action === "disconnect") {
      const detached = this.detach(serverId);
      await Promise.all(detached.map((client) => client.close().catch(() => undefined)));
      return { ok: true };
    }
    const generation = this.generations.get(serverId) ?? 0;
    const current = this.vault.bindCredentials([`mcp:${serverId}`, `mcp_endpoint:${serverId}`]);
    const stillValid = () => (this.generations.get(serverId) ?? 0) === generation && current();
    const authorize = () => {
      if (!stillValid()) throw new Error("The MCP credentials changed.");
    };
    if (params.authTokenOverride !== undefined) {
      throw new Error("Save the MCP connection token before testing this server.");
    }
    const resolved = await resolveStoredEndpointDetail(this.vault, serverId, String(params.url ?? ""), params.endpointKey);
    try {
      const parsed = checkedMcpUrl(resolved.url);

      // A saved token goes to the address it was saved for and nowhere else. The address in the
      // request only has to agree with it; it never decides where the token is sent.
      // Older settings may have recorded a removal before the vault actually erased the token.
      const useSavedAuth = params.useSavedAuth === true;
      const raw = useSavedAuth ? await this.vault.readSecret(`mcp:${serverId}`) : undefined;
      if (useSavedAuth && !raw) throw new Error("The saved MCP credential was removed. Update this connection.");
      const saved = decodeHttpSecret(raw);
      if (raw && !saved) throw new Error(MCP_ADDRESS_CHANGED);
      if (saved && !sameMcpUrl(saved.url, parsed.href)) throw new Error(MCP_ADDRESS_CHANGED);
      const target = saved ? saved.url : parsed.href;
      const targetUrl = checkedMcpUrl(target);

      const connectClient = async () => {
        const headers: Record<string, string> = saved ? { Authorization: `Bearer ${saved.token}` } : {};
        const client = new McpClient({ name: BRAND.id, version: APP_VERSION, requestTimeoutMs: 90_000 });
        await client.connect(
          new StreamableHttpTransport({
            url: target,
            headers,
            fetch: buildSafeMcpFetch(targetUrl.origin, this.dataDir, authorize),
            openGetStream: false,
          }),
        );
        try {
          const tools = await listMcpToolsBounded(client, {
            signal,
            maxTools: 40,
            maxBytes: MAX_HTTP_MCP_TOOLS_BYTES,
            maxPages: 10,
          });
          return { client, tools };
        } catch (err) {
          await client.close().catch(() => undefined);
          throw err;
        }
      };

      if (action === "test") {
        const { client, tools } = await connectClient();
        await client.close().catch(() => undefined);
        return { tools };
      }

      const same = (other: Pick<HttpMcpEntry, "url" | "useSavedAuth" | "current" | "generation"> | undefined) =>
        other?.url === target && other.useSavedAuth === useSavedAuth && other.generation === generation && other.current();
      const connected = () => {
        const found = this.clients.get(serverId);
        return found && same(found) && found.client.connectionState === "connected" ? found : undefined;
      };
      const openClient = async (): Promise<HttpMcpEntry> => {
        const previous = this.clients.get(serverId);
        this.clients.delete(serverId);
        await previous?.client.close().catch(() => undefined);
        const { client, tools } = await connectClient();
        if (!stillValid()) {
          await client.close().catch(() => undefined);
          throw new Error("The MCP credentials changed.");
        }
        while (this.clients.size >= MAX_HTTP_MCP_CLIENTS) {
          const oldestKey = this.clients.keys().next().value;
          if (oldestKey === undefined) break;
          const evicted = this.clients.get(oldestKey);
          this.clients.delete(oldestKey);
          void evicted?.client.close().catch(() => undefined);
        }
        const opened: HttpMcpEntry = { url: target, useSavedAuth, current, client, tools, toolsRevision: ++this.toolsSeq, generation };
        this.clients.set(serverId, opened);
        client.onNotification("notifications/tools/list_changed", () => {
          const liveEntry = this.clients.get(serverId);
          if (liveEntry?.client === client) liveEntry.toolsStale = true;
        });
        client.onClose(() => {
          if (this.clients.get(serverId)?.client === client) this.clients.delete(serverId);
        });
        return opened;
      };

      let entry = connected();
      while (!entry) {
        const other = this.opening.get(serverId);
        if (other && same(other)) {
          // Another call is opening this server. If that one is stopped or fails, this call opens it itself.
          await untilDone(other.done, signal);
          authorize();
          entry = connected();
          continue;
        }
        const work = openClient().finally(() => {
          if (this.opening.get(serverId) === mine) this.opening.delete(serverId);
        });
        const mine: OpeningHttpMcp = { url: target, useSavedAuth, current, generation, done: work.then(() => undefined, () => undefined) };
        this.opening.set(serverId, mine);
        entry = await work;
      }
      // Refresh LRU recency.
      if (this.clients.get(serverId) === entry) {
        this.clients.delete(serverId);
        this.clients.set(serverId, entry);
      }

      if (action === "listTools") {
        authorize();
        await authorizeProviderSend();
        if (entry.toolsStale) {
          entry.tools = await listMcpToolsBounded(entry.client, {
            signal,
            maxTools: 40,
            maxBytes: MAX_HTTP_MCP_TOOLS_BYTES,
            maxPages: 10,
          });
          entry.toolsRevision = ++this.toolsSeq;
          entry.toolsStale = false;
        }
        return { tools: entry.tools, toolsRevision: entry.toolsRevision };
      }
      if (action === "callTool") {
        authorize();
        const result = await entry.client.callTool(String(params.toolName ?? ""), (params.args as Record<string, unknown>) ?? {}, { signal });
        return result;
      }
      throw new Error(`Unknown mcpHttp action: ${action}`);
    } catch (err) {
      if (resolved.privateEndpoint) throw new Error("The private MCP endpoint could not complete the request.");
      throw err;
    }
  }
}
