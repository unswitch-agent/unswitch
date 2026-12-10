// Custom MCP server types (Advanced opt-in connector for technical users).

import type { UnverifiedAccessLevel } from "./connections.ts";
import type { DisclosurePolicy } from "./settings.ts";

export type McpTransportKind = "http" | "stdio";

export interface CustomMcpServer {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransportKind;
  /** Streamable HTTP endpoint (https:// or loopback http://127.0.0.1 / http://localhost). */
  url?: string;
  /** Broker-minted opaque handle binding this HTTP endpoint to its enrolled vault record. */
  endpointKey?: string;
  /** True when the enrolled HTTP endpoint has a private path or query omitted from `url`. */
  privateEndpoint?: boolean;
  /** The user saved this command for execution inside a fresh Linux guest. */
  guestStdio?: boolean;
  /** Executable inside the guest (stdio transport only). */
  command?: string;
  /** Arguments passed to `command` (stdio transport only). */
  args?: string[];
  /** What the assistant may do with this server's tools ("read" | "ask"). Defaults to "ask". */
  access: UnverifiedAccessLevel;
  /** Whether sending private/sensitive data to this server requires review ("ask") or is trusted ("trust"). Defaults to "ask". */
  disclosurePolicy?: DisclosurePolicy;
  /** Durable vault credential generation bound when `disclosurePolicy: "trust"` was granted. */
  disclosureTrustEnrollment?: string;
  /** True when an HTTP bearer token is saved in the runtime credential store. */
  hasAuth?: boolean;
  /** A failed credential change must finish before this connection can be used again. */
  credentialCleanupPending?: boolean;
  /** Number of tools discovered on the last successful connection. */
  toolCount?: number;
  /** Last connection problem, if any. */
  lastError?: string;
  createdAt: number;
}

export interface CustomMcpServerInput {
  name: string;
  transport: McpTransportKind;
  enabled?: boolean;
  url?: string;
  /** Optional bearer token (HTTP transport). Stored in credentials store; never returned. */
  authToken?: string;
  command?: string;
  args?: string[];
  access?: UnverifiedAccessLevel;
  disclosurePolicy?: DisclosurePolicy;
}

export interface McpTestResult {
  ok: boolean;
  tools?: { name: string; description: string }[];
  error?: string;
}
