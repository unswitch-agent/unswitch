import { message, translator } from "../../shared/messages.ts";
import { commitPermission, withdrawCredentialOwner } from "../store/permission-commit.ts";
import { clearScheduledAccess } from "../schedules/connectors.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { checkedMcpUrl } from "../security/mcp-url.ts";
import { listMcpToolsBounded, sanitizeToolSchema } from "../security/mcp-tools.ts";
import { publicEndpoint } from "./mcp-endpoint.ts";
// Advanced Custom MCP connector (Streamable HTTP + local stdio).
//
// Intended for technical users who want to attach their own MCP servers alongside Composio.
// Security boundaries:
// - HTTP servers require `https://` or loopback (`http://127.0.0.1` / `http://localhost` / `http://[::1]`).
// - All Streamable HTTP MCP traffic and bearer-token injection run exclusively inside the outside Vault Broker.
// - Stdio servers run inside Gondolin guest VMs via the broker with zero host secret access.
// - Every tool call flows through `RunSession.gate()` with per-server `access` ("read" | "ask").

import {
  type CallToolResult,
  createMcpToolName,
  type JsonRpcMessage,
  limitMcpContent,
  McpClient,
  McpConnectionClosedError,
  type McpTransport,
  type McpTransportCloseListener,
  type McpTransportErrorListener,
  type McpTransportMessageListener,
  normalizeMcpInputSchema,
  parseJsonRpcMessage,
  type Tool,
  toLlmContent,
} from "@earendil-works/pi-mcp";
import { BRAND } from "../../shared/brand.ts";
import { UNVERIFIED_CONNECTOR_ACCESS, type ActionKind, type CustomMcpServer, type CustomMcpServerInput, type DisclosurePolicy, type McpTestResult, type UnverifiedAccessLevel } from "../../shared/types.ts";
import { type BrokerChildHandle, getBrokerClient, withProviderDispatch } from "../broker/client.ts";
import { registerToolProvider, type Review, type ToolSpec } from "../core/tools.ts";
import { attachJsonLineReader } from "../workers/framing.mjs";
import { emit, LOCAL_USER, newId, save, user } from "../store/db.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { scrubLogMessage } from "../store/private.ts";
import { APP_VERSION } from "../version.ts";
import { addressesNeedReview, disclosesPrivateContext, inspectWebPolicyAddresses, classifyAction } from "./access.ts";
import {
  normalizeMcpUrl,
  sameCommand,
  sameMcpUrl,
} from "./mcp-secrets.ts";
import { buildSingleActionCard, humanise } from "./review-card.ts";

const MAX_SERVERS = 20;
const MAX_TOOLS_PER_SERVER = 40;
const MAX_LIVE_STDIO = 4;
const STDIO_IDLE_MS = 3 * 60_000;
const DISCOVERY_TURN_BUDGET_MS = 5_000;
const DISCOVERY_BACKOFF_BASE_MS = 10_000;
const DISCOVERY_BACKOFF_MAX_MS = 300_000;
const MAX_STDIO_INBOUND_BYTES_PER_SEC = 16 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 90_000;

const tokenSecretId = (id: string) => `mcp:${id}`;
const envSecretId = (id: string) => `mcp_env:${id}`;

interface LiveConnection {
  client?: McpClient;
  brokerHttp?: { serverId: string; url: string };
  tools: Tool[];
  toolsRevision?: number;
  connectedAt: number;
  lastUsedAt: number;
  inFlight: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

/**
 * MCP stdio transport backed by a dedicated offline Linux guest spawned by the outside Vault Broker.
 * Only credential-free local stdio servers can start. Authenticated HTTP MCP dispatch runs in the broker.
 */
class BrokerStdioTransport implements McpTransport {
  private child: BrokerChildHandle | null = null;
  setupSignal?: AbortSignal;
  private started = false;
  private closed = false;
  private closeEmitted = false;
  private msgListeners = new Set<McpTransportMessageListener>();
  private errListeners = new Set<McpTransportErrorListener>();
  private closeListeners = new Set<McpTransportCloseListener>();

  constructor(
    private readonly opts: {
      serverId?: string;
      command: string;
      args: string[];
    },
  ) {}

  onMessage(listener: McpTransportMessageListener): () => void {
    this.msgListeners.add(listener);
    return () => this.msgListeners.delete(listener);
  }
  onError(listener: McpTransportErrorListener): () => void {
    this.errListeners.add(listener);
    return () => this.errListeners.delete(listener);
  }
  onClose(listener: McpTransportCloseListener): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
  private emitClose(): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    for (const l of this.closeListeners) l();
  }
  private emitError(err: unknown): void {
    const e = err instanceof Error ? err : new Error(String(err));
    for (const l of this.errListeners) l(e);
  }

  async start(): Promise<void> {
    if (this.started) throw new Error("MCP stdio transport already started");
    if (this.closed) throw new McpConnectionClosedError();
    this.setupSignal?.throwIfAborted();
    this.started = true;
    const child = await getBrokerClient().spawnSandboxed({
      kind: "stdio-mcp",
      serverId: this.opts.serverId,
      command: this.opts.command,
      args: this.opts.args,
    }, this.setupSignal);
    this.child = child;
    if (this.setupSignal?.aborted) { child.kill("SIGKILL"); this.setupSignal.throwIfAborted(); }
    let rateWindowStart = Date.now();
    let rateWindowBytes = 0;
    attachJsonLineReader(
      child.stdout,
      (line) => {
        if (!line.trim()) return;
        const now = Date.now();
        if (now - rateWindowStart >= 1_000) {
          rateWindowStart = now;
          rateWindowBytes = 0;
        }
        rateWindowBytes += Buffer.byteLength(line, "utf8");
        if (rateWindowBytes > MAX_STDIO_INBOUND_BYTES_PER_SEC) {
          child.kill("SIGKILL");
          this.emitError(new Error("MCP stdio server exceeded maximum inbound message rate."));
          return;
        }
        try {
          const msg = parseJsonRpcMessage(JSON.parse(line));
          for (const l of this.msgListeners) l(msg);
        } catch (err) {
          this.emitError(err);
        }
      },
      {
        onOverflow: () => {
          child.kill("SIGKILL");
          this.emitError(new Error("MCP stdio server exceeded maximum JSON-RPC frame size."));
        },
      },
    );
    child.on("error", (err) => {
      if (!this.closed) this.emitError(err);
    });
    child.on("close", () => {
      this.child = null;
      this.emitClose();
    });
  }

  async send(message: JsonRpcMessage): Promise<void> {
    this.setupSignal?.throwIfAborted();
    const stdin = this.child?.stdin;
    if (!this.started || this.closed || !stdin?.writable) throw new McpConnectionClosedError();
    const payload = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      stdin.write(payload, (err) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    if (!child) {
      this.emitClose();
      return;
    }
    await new Promise<void>((resolve) => {
      const t1 = setTimeout(() => child.kill("SIGTERM"), 400);
      const t2 = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2_000);
      t1.unref();
      t2.unref();
      child.once("close", () => {
        clearTimeout(t1);
        clearTimeout(t2);
        resolve();
      });
      child.stdin.end();
    });
  }
}

interface InflightConnect {
  promise: Promise<LiveConnection>;
  stdio: boolean;
  controller: AbortController;
  waiters: number;
}

const live = new Map<string, LiveConnection>();
const connecting = new Map<string, InflightConnect>();
const stdioCatalogCache = new Map<string, { signature: string; tools: Tool[] }>();
const discoveryBackoff = new Map<string, { failures: number; retryAfter: number }>();

function stdioSignature(server: CustomMcpServer): string {
  return JSON.stringify([server.id, connGeneration.get(server.id) ?? 0, server.command ?? "", server.args ?? []]);
}

function clearIdleTimer(conn: LiveConnection | undefined): void {
  if (conn?.idleTimer) {
    clearTimeout(conn.idleTimer);
    conn.idleTimer = undefined;
  }
}

function touchConnection(serverId: string, conn: LiveConnection): void {
  conn.lastUsedAt = Date.now();
  if (live.get(serverId) === conn) {
    live.delete(serverId);
    live.set(serverId, conn);
  }
  if (!conn.client) return;
  clearIdleTimer(conn);
  if (conn.inFlight > 0) return;
  conn.idleTimer = setTimeout(() => {
    conn.idleTimer = undefined;
    if (live.get(serverId) === conn && conn.inFlight === 0) {
      live.delete(serverId);
      void conn.client?.close().catch(() => undefined);
    }
  }, STDIO_IDLE_MS);
  conn.idleTimer.unref?.();
}

async function evictLruStdioIfNeeded(excludingId?: string): Promise<void> {
  for (;;) {
    const stdioEntries = [...live.entries()].filter(([id, c]) => Boolean(c.client) && id !== excludingId);
    const starting = [...connecting].filter(([id, c]) => c.stdio && id !== excludingId).length;
    if (stdioEntries.length + starting < MAX_LIVE_STDIO) return;
    // Entries in `live` are maintained in LRU order; prefer idle connections first.
    const victim = stdioEntries.find(([, c]) => c.inFlight === 0);
    if (!victim) return;
    const [victimId, victimConn] = victim;
    clearIdleTimer(victimConn);
    live.delete(victimId);
    await victimConn.client?.close().catch(() => undefined);
  }
}

/** A test and a chat can connect to one server at the same time. The first guest stays, because a call may already use it. */
function keepOneConnection(serverId: string, conn: LiveConnection): LiveConnection {
  const current = live.get(serverId);
  const kept = current?.client?.connectionState === "connected" ? current : conn;
  if (kept !== conn) void conn.client?.close().catch(() => undefined);
  else live.set(serverId, conn);
  touchConnection(serverId, kept);
  return kept;
}

function clearDiscoveryBackoff(serverId: string): void {
  discoveryBackoff.delete(serverId);
}

function recordDiscoveryFailure(serverId: string): void {
  const prev = discoveryBackoff.get(serverId);
  const failures = (prev?.failures ?? 0) + 1;
  const delay = Math.min(DISCOVERY_BACKOFF_MAX_MS, DISCOVERY_BACKOFF_BASE_MS * 2 ** (failures - 1));
  discoveryBackoff.set(serverId, { failures, retryAfter: Date.now() + delay });
}
function safeToolSchema(schema: unknown) {
  let nodes = 0, chars = 0;
  const valid = (v: unknown, depth: number): boolean => {
    if (++nodes > 1024 || depth > 12) return false;
    if (typeof v === "string") return (chars += v.length) <= 16_384;
    if (!v || typeof v !== "object") return true;
    return Object.entries(v).every(([key, value]) => !["__proto__", "constructor", "prototype"].includes(key) &&
      (chars += key.length) <= 16_384 && valid(value, depth + 1));
  };
  return valid(schema, 0);
}
let pendingAdds = 0;
const editing = new Set<string>();
const connGeneration = new Map<string, number>();

// ---------- Validation ----------

export interface ValidatedMcpInput {
  name: string;
  transport: "http" | "stdio";
  enabled: boolean;
  access: UnverifiedAccessLevel;
  disclosurePolicy?: DisclosurePolicy;
  url?: string;
  authToken?: string;
  command?: string;
  args?: string[];
}

/** Validates user-submitted MCP server configuration; throws plain-language Error on invalid input. */
export function validateMcpInput(input: CustomMcpServerInput, opts: { partial?: boolean } = {}): ValidatedMcpInput {
  const name = typeof input.name === "string" ? input.name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 60) : "";
  if (!opts.partial && !name) throw new Error("Give the MCP server a name.");

  const transport = input.transport === "stdio" ? "stdio" : "http";
  if (input.access !== undefined && !UNVERIFIED_CONNECTOR_ACCESS.includes(input.access as UnverifiedAccessLevel)) {
    throw new Error("Unknown access level.");
  }
  const access: UnverifiedAccessLevel = input.access === "read" ? "read" : "ask";
  const disclosurePolicy: DisclosurePolicy | undefined = input.disclosurePolicy === "trust" ? "trust" : undefined;
  const enabled = input.enabled !== false;

  if (transport === "http") {
    const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
    if (!rawUrl) throw new Error("Enter the MCP server URL.");
    const parsed = checkedMcpUrl(rawUrl);
    const authToken = typeof input.authToken === "string" ? input.authToken.trim().slice(0, 4096) : undefined;
    return { name, transport, enabled, access, ...(disclosurePolicy ? { disclosurePolicy } : {}), url: parsed.href, ...(authToken !== undefined ? { authToken } : {}) };
  }

  // Stdio transport
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command || command.length > 300 || /[\u0000\r\n]/.test(command)) {
    throw new Error("Enter the command to run for this local MCP server (for example: node or python3).");
  }
  const args = Array.isArray(input.args)
    ? input.args
        .slice(0, 40)
        .filter((a): a is string => typeof a === "string")
        .map((a) => a.replace(/[\u0000\r\n]/g, "").slice(0, 1000))
    : [];

  // Reject raw `env` field even though CustomMcpServerInput no longer advertises it (`F180`).
  const rawEnv = (input as unknown as Record<string, unknown>).env;
  if (rawEnv !== undefined && (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv) || Object.keys(rawEnv as Record<string, unknown>).length)) {
    throw new Error("Local MCP commands run offline. Use an HTTP MCP connection for managed credentials.");
  }
  return { name, transport, enabled, access, ...(disclosurePolicy ? { disclosurePolicy } : {}), command, args };
}

// ---------- Action classification & gating ----------

/**
 * Classifies an MCP tool call into an ActionKind or null (read-only).
 * Tool names follow the same conservative rules as Composio (`access.ts`); MCP `ToolAnnotations`
 * can ONLY escalate risk (e.g. `destructiveHint: true` -> `"delete"`). Untrusted servers are
 * never permitted to downgrade a `"write"` tool to silent read-only via `readOnlyHint`.
 */
export function classifyMcpToolAction(tool: Pick<Tool, "name" | "annotations">, args: Record<string, unknown> = {}): ActionKind | null {
  const byName = classifyAction(tool.name, args).kind;
  const ann = tool.annotations;
  if (ann?.destructiveHint === true && (byName === null || byName === "write")) return "delete";
  return byName;
}

/** How a custom MCP server is named as a source of private data (see ToolContext.privateSources). */
export const mcpSource = (serverId: string): string => `mcp:${serverId}`;

async function mcpCredentialIdentity(serverId: string): Promise<string | null> {
  try {
    return await getBrokerClient().call<string | null>("mcp.credentialIdentity", { serverId });
  } catch {
    return null;
  }
}

export function parseMcpTargetCredential(reviewedTarget?: string): string | undefined {
  if (!reviewedTarget) return undefined;
  try {
    const parsed = JSON.parse(reviewedTarget);
    if (Array.isArray(parsed) && typeof parsed[6] === "string") return parsed[6];
  } catch {
    // Ignore non-structured target strings.
  }
  return undefined;
}

/** True only when `disclosurePolicy: "trust"` is bound to the exact current HTTP credential generation. */
export function isMcpDisclosureTrusted(server: CustomMcpServer, reviewedCredential?: string): boolean {
  if (server.disclosurePolicy !== "trust") return false;
  if (server.transport !== "http") return true;
  if (reviewedCredential !== undefined) {
    return Boolean(server.disclosureTrustEnrollment && server.disclosureTrustEnrollment === reviewedCredential);
  }
  if (server.hasAuth) return Boolean(server.disclosureTrustEnrollment);
  return server.disclosureTrustEnrollment === undefined || server.disclosureTrustEnrollment === "none";
}

/** Persists `disclosurePolicy: "trust"` for an enabled custom MCP server via its owning module. */
export async function setMcpDisclosureTrust(userId: string, serverId: string, current?: () => boolean): Promise<boolean> {
  const initial = user(userId).mcpServers.find((s) => s.id === serverId);
  if (!initial || !initial.enabled || editing.has(serverId)) return false;
  const enrollment = initial.transport === "http" ? ((await mcpCredentialIdentity(initial.id)) ?? "none") : undefined;
  const server = user(userId).mcpServers.find((s) => s.id === serverId);
  if (!server || !server.enabled || editing.has(serverId)) return false;
  if (current && !current()) return false;
  if (server.transport === "http" && server.hasAuth && enrollment === "none") return false;
  if (server.disclosurePolicy === "trust" && server.disclosureTrustEnrollment === enrollment) return false;
  commitPermission(
    server,
    {
      disclosurePolicy: "trust",
      ...(enrollment !== undefined ? { disclosureTrustEnrollment: enrollment } : {}),
    },
    {},
  );
  notifyMcpServers(userId);
  return true;
}

export function reviewMcpCall(
  server: CustomMcpServer,
  tool: Pick<Tool, "name" | "annotations">,
  args: Record<string, unknown>,
  opts: { userId?: string; privateSources?: Iterable<string>; userPromptUrls?: readonly string[]; userRequestText?: string; credentialEnrollment?: string } = {},
): Review {
  const webCheck = inspectWebPolicyAddresses(opts.userId ?? LOCAL_USER, args, ["GET", "POST"]);
  if (webCheck.hardDeny) return { outcome: "refuse", reason: webCheck.hardDeny };
  const locale = opts.userId ? user(opts.userId).settings.locale : BRAND.defaultLocale;
  const t = translator(locale);
  const kind = classifyMcpToolAction(tool, args);
  const trustedDisclosure = isMcpDisclosureTrusted(server, opts.credentialEnrollment);
  const mentionField = webCheck.mentionWarning
    ? [{ label: t("connector.mcp.reference"), value: t("connector.mcp.review", { warning: webCheck.mentionWarning }) }]
    : [];
  if (!kind) {
    if (server.access === "read") return { outcome: "refuse", reason: t("connector.mcp.unverified") };
    const card = buildSingleActionCard({ kind: "send", app: "mcp", targetName: server.name, actionLabel: humanise(tool.name), args }, locale);
    const discloses = !trustedDisclosure && [...(opts.privateSources ?? [])].some((source) => source !== mcpSource(server.id));
    const unprompted = !trustedDisclosure && addressesNeedReview(args, opts);
    return {
      outcome: "ask",
      request: {
        ...card,
        reason: "unverified-tool",
        title: t("connector.review.allowCall", { app: server.name }),
        fields: [
          ...card.fields,
          ...mentionField,
          { label: t("connector.review.why"), value: t("connector.mcp.warning") },
        ],
        ...(discloses || unprompted
          ? { noAlways: false, disclosureTrustTarget: { kind: "mcp" as const, serverId: server.id, label: server.name } }
          : { noAlways: true, oneTimeReason: "unverified-tool" as const }),
      },
    };
  }
  if (server.access === "read") {
    return {
      outcome: "refuse",
      reason: t("connector.mcp.readOnly", { server: server.name }),
    };
  }
  const lasting = classifyAction(tool.name).lasting;
  const discloses = !trustedDisclosure && disclosesPrivateContext(kind, mcpSource(server.id), opts.privateSources);
  const unprompted = !trustedDisclosure && addressesNeedReview(args, opts);
  const card = buildSingleActionCard({
    kind,
    app: "mcp",
    targetName: server.name,
    actionLabel: humanise(tool.name),
    args,
    lasting,
  }, locale);
  if (discloses || unprompted) {
    const why = t(unprompted ? "connector.mcp.address" : "connector.mcp.private", { server: server.name });
    return {
      outcome: "ask",
      request: {
        ...card,
        reason: "unverified-tool",
        fields: [...card.fields, ...mentionField, { label: t("connector.review.why"), value: why }],
        noAlways: false,
        disclosureTrustTarget: { kind: "mcp" as const, serverId: server.id, label: server.name },
      },
    };
  }
  return {
    outcome: "ask",
    request: {
      ...card,
      reason: "unverified-tool",
      ...(mentionField.length ? { fields: [...card.fields, ...mentionField] } : {}),
      noAlways: true,
      oneTimeReason: "unverified-tool",
    },
  };
}

// ---------- Transport & connection management ----------

async function openConnection(server: CustomMcpServer, signal?: AbortSignal): Promise<LiveConnection> {
  const ownTimeout = AbortSignal.timeout(server.transport === "stdio" ? 200_000 : CONNECT_TIMEOUT_MS);
  const timeout = signal ? AbortSignal.any([ownTimeout, signal]) : ownTimeout;

  if (server.transport === "http") {
    if (!server.url) throw new Error("Missing server URL.");
    const res = await getBrokerClient().call<{ tools: Tool[]; toolsRevision?: number }>(
      "mcpHttp.op",
      {
        action: "listTools",
        serverId: server.id,
        url: server.url, endpointKey: server.endpointKey, useSavedAuth: server.hasAuth === true,
      },
      { signal: timeout },
    );
    const now = Date.now();
    return {
      brokerHttp: { serverId: server.id, url: server.url },
      tools: res.tools.slice(0, MAX_TOOLS_PER_SERVER),
      toolsRevision: res.toolsRevision,
      connectedAt: now,
      lastUsedAt: now,
      inFlight: 0,
    };
  }

  if (!server.guestStdio) throw new Error("Open this connection and save its guest command before using it.");
  if (!server.command) throw new Error("Missing server command.");
  await evictLruStdioIfNeeded(server.id);
  const client = new McpClient({ name: BRAND.id, version: APP_VERSION, requestTimeoutMs: REQUEST_TIMEOUT_MS });
  const transport = new BrokerStdioTransport({
    serverId: server.id,
    command: server.command,
    args: server.args ?? [],
  });
  transport.setupSignal = timeout;
  let tools: Tool[];
  try {
    await client.connect(transport);
    tools = await listMcpToolsBounded(client, { signal: timeout, maxTools: MAX_TOOLS_PER_SERVER, maxBytes: 2 * 1024 * 1024, maxPages: 10 });
  } catch (err) {
    await client.close().catch(() => undefined);
    throw err;
  }
  const now = Date.now();
  transport.setupSignal = undefined;
  const conn: LiveConnection = { client, tools, connectedAt: now, lastUsedAt: now, inFlight: 0 };
  stdioCatalogCache.set(server.id, { signature: stdioSignature(server), tools });
  client.onClose(() => {
    clearIdleTimer(conn);
    if (live.get(server.id)?.client === client) live.delete(server.id);
  });
  return conn;
}

async function ensureConnected(
  server: CustomMcpServer,
  opts: { signal?: AbortSignal; refreshTools?: boolean } = {},
): Promise<LiveConnection> {
  if (editing.has(server.id)) throw new Error("This MCP connection is being updated.");
  const existing = live.get(server.id);
  if (existing && (existing.brokerHttp || existing.client?.connectionState === "connected")) {
    if (existing.brokerHttp && opts.refreshTools && server.url) {
      const ownTimeout = AbortSignal.timeout(CONNECT_TIMEOUT_MS);
      const timeout = opts.signal ? AbortSignal.any([ownTimeout, opts.signal]) : ownTimeout;
      const res = await getBrokerClient().call<{ tools: Tool[]; toolsRevision?: number }>(
        "mcpHttp.op",
        {
          action: "listTools",
          serverId: server.id,
          url: server.url,
          endpointKey: server.endpointKey,
          useSavedAuth: server.hasAuth === true,
        },
        { signal: timeout },
      );
      if (res.toolsRevision === undefined || res.toolsRevision !== existing.toolsRevision) {
        existing.tools = res.tools.slice(0, MAX_TOOLS_PER_SERVER);
        existing.toolsRevision = res.toolsRevision;
      }
    }
    touchConnection(server.id, existing);
    return existing;
  }
  const awaitInflight = (entry: InflightConnect): Promise<LiveConnection> => {
    const sig = opts.signal;
    if (sig?.aborted) {
      if (entry.waiters === 0) entry.controller.abort(sig.reason);
      return Promise.reject(sig.reason ?? new DOMException("Aborted", "AbortError"));
    }
    entry.waiters++;
    let released = false;
    const release = (aborted: boolean, reason?: unknown) => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (aborted && entry.waiters === 0) entry.controller.abort(reason);
    };
    if (!sig) {
      return entry.promise.finally(() => release(false));
    }
    return new Promise<LiveConnection>((resolve, reject) => {
      const onAbort = () => {
        release(true, sig.reason);
        reject(sig.reason ?? new DOMException("Aborted", "AbortError"));
      };
      sig.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (conn) => {
          sig.removeEventListener("abort", onAbort);
          release(false);
          resolve(conn);
        },
        (err) => {
          sig.removeEventListener("abort", onAbort);
          release(false);
          reject(err);
        },
      );
    });
  };

  const inflight = connecting.get(server.id);
  if (inflight) return awaitInflight(inflight);

  const gen = connGeneration.get(server.id) ?? 0;
  const controller = new AbortController();
  const work = openConnection(server, controller.signal).then(async (conn) => {
    if ((connGeneration.get(server.id) ?? 0) !== gen) {
      clearIdleTimer(conn);
      if (conn.brokerHttp) {
        await getBrokerClient().call("mcpHttp.op", { action: "disconnect", serverId: server.id }).catch(() => undefined);
      }
      await conn.client?.close().catch(() => undefined);
      throw new Error(`${server.name} was disconnected while connecting.`);
    }
    clearDiscoveryBackoff(server.id);
    return keepOneConnection(server.id, conn);
  });
  const entry: InflightConnect = {
    controller,
    waiters: 0,
    promise: work,
    stdio: server.transport === "stdio",
  };
  connecting.set(server.id, entry);
  const clearEntry = () => {
    if (connecting.get(server.id) === entry) connecting.delete(server.id);
  };
  // Attach both fulfillment and rejection handlers so detached aborts never cause unhandledRejection.
  work.then(clearEntry, clearEntry);
  return awaitInflight(entry);
}

export async function disconnectMcpServer(serverId: string): Promise<void> {
  connGeneration.set(serverId, (connGeneration.get(serverId) ?? 0) + 1);
  clearDiscoveryBackoff(serverId);
  stdioCatalogCache.delete(serverId);
  const existing = live.get(serverId);
  clearIdleTimer(existing);
  live.delete(serverId);
  const inflight = connecting.get(serverId);
  connecting.delete(serverId);
  inflight?.controller.abort(new Error("MCP server disconnected."));
  await getBrokerClient().call("mcpHttp.op", { action: "disconnect", serverId }).catch(() => undefined);
  await existing?.client?.close().catch(() => undefined);
}

/** Saves a token together with the address it may be sent to. */
async function saveMcpToken(id: string, url: string, token: string, key?: string): Promise<void> {
  await getBrokerClient().call("mcp.setHttpAuth", { serverId: id, url, token, endpointKey: key });
}

async function deleteMcpSecret(secretId: string): Promise<void> {
  await getBrokerClient().call("vault.deleteSecret", { id: secretId });
}

export async function disconnectAllMcp(userId?: string, forgetSecrets = false): Promise<void> {
  const ids = new Set<string>([...live.keys(), ...(userId ? user(userId).mcpServers.map((s) => s.id) : [])]);
  await Promise.all([...ids].map((id) => disconnectMcpServer(id)));
  if (forgetSecrets) {
    for (const id of ids) {
      await eraseMcpCredentials(id);
    }
  }
}

// ---------- CRUD & testing ----------

function publish(userId: string): CustomMcpServer[] {
  const servers = user(userId).mcpServers;
  save();
  return notifyMcpServers(userId, servers);
}

function notifyMcpServers(userId: string, servers = user(userId).mcpServers) {
  emit(userId, { type: "mcpServers", servers });
  return servers;
}

async function storeEndpoint(
  id: string,
  raw: string,
  enrollToken?: string,
): Promise<Pick<CustomMcpServer, "url" | "endpointKey" | "privateEndpoint">> {
  const endpoint = checkedMcpUrl(raw);
  const url = publicEndpoint(endpoint);
  const saved = await getBrokerClient().call<{ endpointKey: string; privateEndpoint?: boolean }>("mcp.saveEndpoint", {
    serverId: id,
    url: endpoint.href,
    ...(enrollToken ? { enrollToken } : {}),
  });
  return {
    url,
    endpointKey: saved.endpointKey,
    ...(saved.privateEndpoint ? { privateEndpoint: true } : { privateEndpoint: undefined }),
  };
}

export async function addMcpServer(userId: string, input: CustomMcpServerInput, enrollToken?: string): Promise<CustomMcpServer> {
  const state = user(userId);
  if (state.mcpServers.length + pendingAdds >= MAX_SERVERS) throw new Error(`You can add up to ${MAX_SERVERS} custom MCP servers.`);
  const valid = validateMcpInput(input);
  const id = newId("mcp");

  pendingAdds++;
  try {
  const endpoint = valid.url ? await storeEndpoint(id, valid.url, enrollToken) : {};
  if (valid.transport === "http" && valid.authToken && valid.url) {
    await saveMcpToken(id, endpoint.url!, valid.authToken, endpoint.endpointKey);
  }
  const hasAuth = valid.transport === "http" ? Boolean(valid.authToken) : false;
  let disclosurePolicy = valid.disclosurePolicy;
  let disclosureTrustEnrollment: string | undefined;
  if (valid.transport === "http" && disclosurePolicy === "trust") {
    const enrolled = (await mcpCredentialIdentity(id)) ?? "none";
    if (hasAuth && enrolled === "none") {
      disclosurePolicy = undefined;
    } else {
      disclosureTrustEnrollment = enrolled;
    }
  }
  const server: CustomMcpServer = {
    id,
    name: valid.name,
    enabled: valid.enabled,
    transport: valid.transport,
    ...(valid.transport === "http"
      ? { ...endpoint, hasAuth }
      : { command: valid.command, args: valid.args, guestStdio: true }),
    access: valid.access,
    ...(disclosurePolicy ? { disclosurePolicy } : {}),
    ...(disclosureTrustEnrollment ? { disclosureTrustEnrollment } : {}),
    createdAt: Date.now(),
  };

  commitPermission(state, { mcpServers: [...state.mcpServers, server] });
  notifyMcpServers(userId);
  return server;
  } catch (error) {
    await Promise.allSettled([
      deleteMcpSecret("mcp_endpoint:" + id),
      deleteMcpSecret(tokenSecretId(id)),
    ]);
    throw error;
  } finally { pendingAdds--; }
}

export async function updateMcpServer(
  userId: string,
  id: string,
  patch: Partial<CustomMcpServerInput>,
  enrollToken?: string,
): Promise<CustomMcpServer | null> {
  if (editing.has(id)) throw new Error("This MCP connection is being updated.");
  editing.add(id);
  try {
    return await applyMcpUpdate(userId, id, patch, enrollToken);
  } finally {
    editing.delete(id);
  }
}

async function applyMcpUpdate(
  userId: string,
  id: string,
  patch: Partial<CustomMcpServerInput>,
  enrollToken?: string,
): Promise<CustomMcpServer | null> {
  const state = user(userId);
  const previous = state.mcpServers.find((s) => s.id === id);
  if (!previous) return null;
  const server = { ...previous };

  const rawPatchEnv = (patch as unknown as Record<string, unknown>).env;
  const merged = {
    name: patch.name ?? server.name,
    transport: patch.transport ?? server.transport,
    enabled: patch.enabled ?? server.enabled,
    url: patch.url ?? server.url,
    authToken: patch.authToken,
    command: patch.command ?? server.command,
    args: patch.args ?? server.args,
    ...(rawPatchEnv !== undefined ? { env: rawPatchEnv } : {}),
    access: patch.access ?? server.access,
    disclosurePolicy: patch.disclosurePolicy !== undefined ? patch.disclosurePolicy : server.disclosurePolicy,
  } as CustomMcpServerInput;
  const valid = validateMcpInput(merged);
  if (previous.credentialCleanupPending && patch.authToken === undefined && rawPatchEnv === undefined)
    throw new Error("Retry credential removal before enabling or testing this connection.");
  await disconnectMcpServer(id);

  // Where the saved secret was allowed to go, before this change.
  const before = { transport: server.transport, url: server.url, command: server.command ?? "", args: server.args ?? [], hasAuth: server.hasAuth === true };
  const credentialChanged = valid.transport === "http" && patch.authToken !== undefined;

  server.name = valid.name;
  server.transport = valid.transport;
  server.enabled = valid.enabled;
  server.access = valid.access;
  server.disclosurePolicy = valid.disclosurePolicy;
  server.lastError = undefined;
  if (credentialChanged) {
    server.disclosurePolicy = undefined;
    server.disclosureTrustEnrollment = undefined;
  }

  let resetTrust = credentialChanged;
  try {
    if (valid.transport === "http") {
      const unchangedPublicUrl =
        before.transport === "http" &&
        !previous.privateEndpoint &&
        Boolean(server.endpointKey) &&
        Boolean(before.url) &&
        patch.url !== undefined &&
        sameMcpUrl(normalizeMcpUrl(before.url!), valid.url!);
      const endpoint = before.transport === "http" && (patch.url === undefined || unchangedPublicUrl)
        ? { url: before.url!, endpointKey: server.endpointKey, privateEndpoint: server.privateEndpoint }
        : await storeEndpoint(id, valid.url!, enrollToken);
      const url = endpoint.url!;
      const moved = before.transport !== "http" || !before.url || !sameMcpUrl(normalizeMcpUrl(before.url), url) || server.endpointKey !== endpoint.endpointKey;
      resetTrust ||= moved;
      if (resetTrust) {
        server.disclosurePolicy = undefined;
        server.disclosureTrustEnrollment = undefined;
        if (previous.disclosurePolicy !== undefined || previous.disclosureTrustEnrollment !== undefined) {
          invalidatePendingSends(previous);
          commitPermission(
            previous,
            { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined },
            { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined },
          );
        }
      }
      server.url = url;
      server.endpointKey = endpoint.endpointKey;
      server.privateEndpoint = endpoint.privateEndpoint;
      server.guestStdio = undefined;
      server.command = undefined;
      server.args = undefined;
      await deleteMcpSecret(envSecretId(id));
      if (patch.authToken !== undefined) {
        if (valid.authToken) {
          await saveMcpToken(id, url, valid.authToken, endpoint.endpointKey);
          server.hasAuth = true;
        } else {
          await deleteMcpSecret(tokenSecretId(id));
          server.hasAuth = false;
        }
      } else if (moved && before.hasAuth) {
        // The token was saved for the old address. It is not carried over to a new one.
        await deleteMcpSecret(tokenSecretId(id));
        server.hasAuth = false;
        server.lastError = "The saved token was removed because the address changed. Enter it again if this server needs one.";
      }
      if (!resetTrust) {
        if (patch.disclosurePolicy === "trust") {
          const enrolled = (await mcpCredentialIdentity(id)) ?? "none";
          if (server.hasAuth && enrolled === "none") {
            server.disclosurePolicy = undefined;
            server.disclosureTrustEnrollment = undefined;
          } else {
            server.disclosureTrustEnrollment = enrolled;
          }
        } else if (server.disclosurePolicy !== "trust") {
          server.disclosurePolicy = undefined;
          server.disclosureTrustEnrollment = undefined;
        }
      }
    } else {
      const command = valid.command ?? "";
      const args = valid.args ?? [];
      const moved = before.transport !== "stdio" || !sameCommand({ command: before.command, args: before.args }, { command, args });
      resetTrust = moved || before.hasAuth;
      if (resetTrust) {
        server.disclosurePolicy = undefined;
        server.disclosureTrustEnrollment = undefined;
        if (previous.disclosurePolicy !== undefined || previous.disclosureTrustEnrollment !== undefined) {
          invalidatePendingSends(previous);
          commitPermission(
            previous,
            { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined },
            { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined },
          );
        }
      } else if (server.disclosurePolicy !== "trust") {
        server.disclosureTrustEnrollment = undefined;
      }
      if (patch.command !== undefined) server.guestStdio = true;
      server.command = command;
      server.args = args;
      server.url = undefined;
      server.endpointKey = undefined;
      server.privateEndpoint = undefined;
      await deleteMcpSecret(`mcp_endpoint:${id}`);
      server.hasAuth = undefined;
      await deleteMcpSecret(tokenSecretId(id));
      if (rawPatchEnv !== undefined || moved) {
        await deleteMcpSecret(envSecretId(id));
      }
    }
    server.credentialCleanupPending = undefined;
  } catch (error) {
    invalidatePendingSends(previous);
    const fallbackPatch: Partial<CustomMcpServer> = {
      enabled: false,
      credentialCleanupPending: true,
      ...(resetTrust ? { disclosurePolicy: undefined, disclosureTrustEnrollment: undefined } : {}),
    };
    try {
      commitPermission(previous, fallbackPatch, fallbackPatch);
    } catch {
      // Preserve restrictive failure patch even if saving to disk fails.
    }
    notifyMcpServers(userId);
    throw error;
  }

  // Provider-side credentials may already have changed. Require an explicit retry before dispatch on failure.
  invalidatePendingSends(previous);
  commitPermission(
    previous,
    server,
    resetTrust ? { enabled: false, disclosurePolicy: undefined, disclosureTrustEnrollment: undefined } : { enabled: false },
  );
  notifyMcpServers(userId);
  return server;
}

async function eraseMcpCredentials(id: string) {
  // Try every slot even when one deletion fails. Keep the connection disabled until all finish.
  const results = await Promise.allSettled([tokenSecretId(id), `mcp_endpoint:${id}`, envSecretId(id)].map(deleteMcpSecret));
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

export async function removeMcpServer(userId: string, id: string): Promise<boolean> {
  const state = user(userId);
  if (editing.has(id)) throw new Error("This MCP connection is being updated.");
  editing.add(id);
  try {
    const server = state.mcpServers.find(s => s.id === id);
    if (!server) return false;
    invalidatePendingSends(server);
    const revokePatch = { enabled: false, credentialCleanupPending: true };
    await withdrawCredentialOwner({
      revokeRuntime: () => {
        commitPermission(server, revokePatch, revokePatch);
        notifyMcpServers(userId);
        if (clearScheduledAccess(state, "mcp:" + id)) {
          emit(userId, { type: "settings", settings: state.settings });
        }
      },
      eraseVault: async () => {
        await disconnectMcpServer(id);
        await eraseMcpCredentials(id);
      },
    });
    const remaining = state.mcpServers.filter(s => s.id !== id);
    commitPermission(state, { mcpServers: remaining }, { mcpServers: remaining });
    notifyMcpServers(userId);
    return true;
  } finally { editing.delete(id); }
}

/** Tests connectivity to a saved custom MCP server and records its discovered tool count. */
export async function testMcpServer(userId: string, id: string): Promise<McpTestResult> {
  const server = user(userId).mcpServers.find((s) => s.id === id);
  if (!server) return { ok: false, error: "That MCP server no longer exists." };

  if (server.credentialCleanupPending) return { ok: false, error: "Retry credential removal before testing this connection." };
  if (editing.has(id)) return { ok: false, error: "This MCP connection is being updated." };
  await disconnectMcpServer(id);
  const generation = connGeneration.get(id);
  try {
    const conn = await openConnection(server);
    if (generation !== connGeneration.get(id) || editing.has(id)) {
      if (conn.brokerHttp) await disconnectMcpServer(server.id);
      else await conn.client?.close().catch(() => undefined);
      return { ok: false, error: "The MCP configuration changed during the test." };
    }
    const tools = conn.tools.map((t) => ({
      name: String(t.name ?? ""),
      description: typeof t.description === "string" ? t.description.slice(0, 240) : "",
    }));
    server.toolCount = tools.length;
    server.lastError = undefined;
    clearDiscoveryBackoff(server.id);
    if (server.enabled) keepOneConnection(server.id, conn);
    else if (conn.brokerHttp) await disconnectMcpServer(server.id);
    else {
      clearIdleTimer(conn);
      await conn.client?.close().catch(() => undefined);
    }
    publish(userId);
    return { ok: true, tools };
  } catch (err) {
    const message = server.privateEndpoint ? "The private MCP endpoint could not be reached." : ((err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "").slice(0, 280);
    server.lastError = message;
    publish(userId);
    return { ok: false, error: message };
  }
}

// ---------- ToolProvider integration ----------

/** Runs `work` for every server at once, except that no more guests start together than may stay open. */
async function discoverEach<T>(servers: CustomMcpServer[], work: (server: CustomMcpServer) => Promise<T>): Promise<PromiseSettledResult<T>[]> {
  const jobs = new Map<string, Promise<T>>();
  const run = async (server: CustomMcpServer) => {
    const job = work(server);
    jobs.set(server.id, job);
    await job.catch(() => undefined);
  };
  const guests = servers.filter((server) => server.transport === "stdio").values();
  await Promise.all([
    ...servers.filter((server) => server.transport === "http").map(run),
    ...Array.from({ length: MAX_LIVE_STDIO }, async () => { for (const server of guests) await run(server); }),
  ]);
  return Promise.allSettled(servers.map((server) => jobs.get(server.id)!));
}

function settlesBefore(work: Promise<unknown>, limit: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    limit.addEventListener("abort", () => resolve(false), { once: true });
    work.then(() => resolve(true), () => resolve(true));
  });
}

export async function customMcpToolSpecs(userId: string, connectorAllowed?: (id: string) => boolean, connectorSignal?: (id: string) => AbortSignal): Promise<ToolSpec[]> {
  const enabled = user(userId).mcpServers.filter(s => s.enabled && s.access !== "read" && connectorAllowed?.(mcpSource(s.id)) !== false);
  if (!enabled.length) return [];

  const turnBudget = AbortSignal.timeout(DISCOVERY_TURN_BUDGET_MS);
  const now = Date.now();

  // Discover enabled servers concurrently under a shared per-turn budget with per-server backoff.
  // Stdio servers whose VMs were LRU- or idle-evicted reuse their cached tool catalog until invoked.
  const discovered = await discoverEach(
    enabled, async (server): Promise<{ server: CustomMcpServer; generation: number; tools: Tool[] } | null> => {
      const generation = connGeneration.get(server.id) ?? 0;
      const backoff = discoveryBackoff.get(server.id);
      if (backoff && now < backoff.retryAfter) return null;

      const stdio = server.transport === "stdio";
      if (stdio && (!live.has(server.id) || turnBudget.aborted)) {
        const cached = stdioCatalogCache.get(server.id);
        if (cached && cached.signature === stdioSignature(server)) {
          return { server, generation, tools: cached.tools };
        }
        if (turnBudget.aborted) return null;
      }

      const scope = mcpSource(server.id);
      const grant = connectorSignal?.(scope);
      // A guest can take longer to start than this turn waits. It then finishes for the next one, unless its permission ends.
      const signal = stdio ? grant : grant ? AbortSignal.any([grant, turnBudget]) : turnBudget;
      const check = () => {
        signal?.throwIfAborted();
        if (editing.has(server.id) || generation !== (connGeneration.get(server.id) ?? 0) || !server.enabled ||
            server.access === "read" || connectorAllowed?.(scope) === false) throw new Error("MCP discovery permission changed.");
      };
      const failed = (err: unknown) => {
        recordDiscoveryFailure(server.id);
        const msg = server.privateEndpoint
          ? "The private MCP endpoint could not be reached."
          : ((err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "").slice(0, 280);
        if (server.lastError !== msg) {
          server.lastError = msg;
          publish(userId);
        }
        console.warn(`[mcp] server "${server.name}" skipped:`, scrubLogMessage(msg));
      };
      try {
        check();
        const connect = withProviderDispatch(check, signal, () => ensureConnected(server, { signal, refreshTools: true }));
        if (stdio && !await settlesBefore(connect, turnBudget)) {
          connect.catch((err: unknown) => {
            if (!grant?.aborted && generation === (connGeneration.get(server.id) ?? 0)) failed(err);
          }).catch((err: unknown) => console.warn(`[mcp] server "${server.name}" could not be updated:`, scrubLogMessage(err)));
          return null;
        }
        const conn = await connect;
        check();
        clearDiscoveryBackoff(server.id);
        if (server.lastError || server.toolCount !== conn.tools.length) {
          server.toolCount = conn.tools.length;
          server.lastError = undefined;
          publish(userId);
        }
        return { server, generation, tools: conn.tools };
      } catch (err) {
        if (!grant?.aborted) failed(err);
        return null;
      }
    },
  );

  const taken = new Set<string>();
  const specs: ToolSpec[] = [];

  for (const outcome of discovered) {
    if (outcome.status !== "fulfilled" || !outcome.value) continue;
    const { server, generation, tools } = outcome.value;
    const currentServer = () => {
      const current = user(userId).mcpServers.find(s => s.id === server.id);
      if (!current?.enabled || (connGeneration.get(server.id) ?? 0) !== generation) throw new Error("The MCP configuration changed. Select the tool again.");
      return current;
    };

    try {
      for (const tool of tools) {
        if (!tool || typeof tool.name !== "string" || !tool.name.trim()) continue;
        if (!safeToolSchema(tool.inputSchema)) continue;
        const fullName = createMcpToolName(server.id, tool.name, (candidate) => taken.has(candidate));
        taken.add(fullName);
        const label = `${server.name}: ${humanise(tool.name)}`;
        const sanitizedSchema = sanitizeToolSchema(tool.inputSchema ?? {});
        const parameters = normalizeMcpInputSchema(sanitizedSchema);
        const rawDescription = typeof tool.description === "string" && tool.description.trim() ? tool.description : humanise(tool.name);
        const description = `[MCP: ${server.name}] ${rawDescription.slice(0, 1400)}`;

        specs.push({
          name: fullName,
          label,
          description,
          app: "mcp",
          scheduledConnector: mcpSource(server.id),
          parameters,
          live: true,
          readsPrivateData: true,
          readsUntrustedExternal: true,
          dismissesDesktopSession: true,
          running: () => label,
          // Looked up at call time, so a change to the server's access level applies to a run already under way.
          dispatchPolicyKey: () => {
            const current = currentServer();
            return JSON.stringify([current.access, current.disclosurePolicy, current.disclosureTrustEnrollment]);
          },
          targetIdentity: async () => {
            const current = currentServer();
            const credentialId = current.transport === "http" ? ((await mcpCredentialIdentity(current.id)) ?? "none") : "stdio";
            return JSON.stringify([current.id, generation, current.transport, current.url, current.endpointKey, current.hasAuth === true, credentialId, current.command, current.args]);
          },
          review: (args, ctx) => {
            const current = currentServer();
            const credentialEnrollment = current.transport === "http" ? parseMcpTargetCredential(ctx.reviewedTarget) : undefined;
            const review = reviewMcpCall(current, tool, args ?? {}, {
              ...ctx,
              ...(credentialEnrollment !== undefined ? { credentialEnrollment } : {}),
            });
            if (review.outcome !== "ask") return review;
            const dest = current.transport === "http" ? current.url! : JSON.stringify([current.command, ...(current.args ?? [])]);
            const locale = user(ctx.userId).settings.locale;
            return { ...review, request: { ...review.request, fields: [...review.request.fields, { label: message(locale, "connector.review.destination"), value: dest }] } };
          },
          sources: () => [mcpSource(server.id)],
          run: async (args, _ctx, signal) => {
            // A server removed, turned off, or switched to read-only while this run was going is stopped.
            const current = currentServer();
            if (!current?.enabled) throw new Error(`${server.name} was removed or turned off, so it can no longer be used in this chat.`);
            if (current.access === "read") throw new Error(`${server.name} is set to read only, so this call was not run.`);
            const active = await ensureConnected(current, { signal, refreshTools: false });
            currentServer();
            const toolArgs = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
            active.inFlight++;
            clearIdleTimer(active);
            let result: CallToolResult;
            try {
              result = active.brokerHttp
                ? await getBrokerClient().call<CallToolResult>(
                    "mcpHttp.op",
                    {
                      action: "callTool",
                      serverId: active.brokerHttp.serverId,
                      url: current.url ?? active.brokerHttp.url, endpointKey: current.endpointKey, useSavedAuth: current.hasAuth === true,
                      toolName: tool.name,
                      args: toolArgs,
                    },
                    { signal },
                  )
                : await active.client!.callTool(tool.name, toolArgs, { signal });
            } catch (err) {
              if (signal?.aborted) throw err;
              const rawErr = err instanceof Error ? err.message : String(err);
              const firstLine = (rawErr.split("\n")[0] ?? "").slice(0, 400).trim();
              throw new Error(firstLine ? wrapUntrusted("custom-mcp-error", firstLine, server.name) : `${server.name} reported an error.`);
            } finally {
              active.inFlight = Math.max(0, active.inFlight - 1);
              touchConnection(current.id, active);
            }
            const limited = await limitMcpContent(toLlmContent(result));
            const text = limited.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n");
            if (result.isError) {
              const firstLine = (text.split("\n")[0] ?? "").slice(0, 400).trim();
              throw new Error(firstLine ? wrapUntrusted("custom-mcp-error", firstLine, server.name) : `${server.name} reported an error.`);
            }
            return { text: wrapUntrusted("custom-mcp", text || "Done.", server.name), summary: "Done" };
          },
        });
      }
    } catch (err) {
      const msg = server.privateEndpoint
        ? "The private MCP endpoint returned invalid tool metadata."
        : ((err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "").slice(0, 280);
      console.warn(`[mcp] server "${server.name}" tool specs skipped:`, scrubLogMessage(msg));
    }
  }

  return specs;
}

/** Registers the custom MCP ToolProvider with the central tool registry. */
export function registerCustomMcpConnector(): void {
  registerToolProvider({
    id: "custom-mcp",
    tools: ({ userId, connectorAllowed, connectorSignal }) => customMcpToolSpecs(userId, connectorAllowed, connectorSignal),
  });
}
