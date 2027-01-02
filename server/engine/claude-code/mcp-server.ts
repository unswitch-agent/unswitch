// Per-run loopback MCP HTTP endpoint (`/mcp/:token`) on the runtime listener, guarded by a random
// per-turn token and `noBrowsers`, forwarding every Claude Code tool call through `RunSession.callTool`.

import { randomBytes } from "node:crypto";
import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { bindScheduledDispatch, withChatDispatch } from "../../broker/client.ts";
import { sameSecret } from "../../broker/protocol.ts";
import { parseJsonValue } from "../../routes/validation.ts";
import { noBrowsers } from "../../security/gate.ts";
import { MAX_STANDARD_BODY_BYTES } from "../../security/http-gateway.ts";
import { notifyPluginsConnectionReady } from "../../core/plugins.ts";
import { APP_VERSION } from "../../version.ts";
import type { AppId } from "../../../shared/types.ts";
import { modelToolResult } from "../model-tool-result.ts";
import { type RunSession } from "../session.ts";
import { MCP_SERVER } from "./cli.ts";

export interface ActiveClaudeRun {
  session: RunSession;
  abort: AbortController;
  /** Tool calls run one at a time so review cards appear in order. */
  queue: Promise<unknown>;
  calls: Map<string | number, AbortController>;
  /** Runs a tool request as part of the scheduled task this run belongs to, so the vault finds that task's permissions. */
  asTask?: <T>(work: () => T) => T;
  readyApps?: Set<AppId>;
  reviewedTools?: string;
  refreshTools?: () => Promise<void>;
  /** Active Streamable HTTP SSE listeners subscribed to `notifications/tools/list_changed`. */
  sseStreams?: Set<(payload: string) => void>;
  /** Cleanup handles closing open SSE streams and detaching abort listeners on run teardown. */
  sseClosers?: Set<() => void>;
  /** Sorted tool-name fingerprint last observed on this run. */
  lastToolFingerprint?: string;
  /** Optional lifecycle hook notified when an MCP tool call starts/ends so turn inactivity timers pause during reviews. */
  onToolActivity?: (phase: "start" | "end") => void;
  onBrowserStart?: (sessionActive: () => Promise<boolean>, signal: AbortSignal) => Promise<boolean>;
}

const MAX_SSE_STREAMS_PER_RUN = 8;

const activeRuns = new Map<string, ActiveClaudeRun>();

function toolFingerprint(run: ActiveClaudeRun): string {
  return [...run.session.modelSpecs.keys()].sort().join("\0");
}

/** Pushes `notifications/tools/list_changed` to any open SSE listeners when the run's tool set changed. */
export function notifyRunToolsChanged(run: ActiveClaudeRun): boolean {
  const next = toolFingerprint(run);
  if (run.lastToolFingerprint === next) return false;
  run.lastToolFingerprint = next;
  if (!run.sseStreams?.size) return true;
  const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`;
  for (const send of Array.from(run.sseStreams)) {
    try {
      send(frame);
    } catch {
      run.sseStreams.delete(send);
    }
  }
  return true;
}

export function registerActiveRun(token: string, run: ActiveClaudeRun): void {
  run.lastToolFingerprint = toolFingerprint(run);
  run.asTask = bindScheduledDispatch();
  activeRuns.set(token, run);
}

export function unregisterActiveRun(token: string): void {
  const run = activeRuns.get(token);
  if (run?.sseClosers) {
    for (const close of Array.from(run.sseClosers)) close();
    run.sseClosers.clear();
  }
  if (run?.sseStreams) {
    run.sseStreams.clear();
  }
  activeRuns.delete(token);
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
}

const rpcResult = (id: RpcMessage["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcMessage["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

function inputSchema(parameters: object): Record<string, unknown> {
  const schema = JSON.parse(JSON.stringify(parameters ?? {})) as Record<string, unknown>;
  return schema.type === "object" ? schema : { type: "object", properties: {}, ...schema };
}

export function claudeToolDefinitions(session: RunSession) {
  return [...session.modelSpecs.values()].map((spec) => ({ name: spec.name, description: spec.description, inputSchema: inputSchema(spec.parameters) }));
}

async function handleRpc(run: ActiveClaudeRun, message: RpcMessage): Promise<object | null> {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(message?.id, -32600, "Invalid request");
  }
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;
  const { session } = run;

  if (isNotification) {
    if (method === "notifications/cancelled" && params?.requestId !== undefined) run.calls.get(params.requestId)?.abort();
    return null;
  }

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: MCP_SERVER, version: APP_VERSION },
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      if (run.refreshTools) {
        await run.refreshTools();
        run.lastToolFingerprint = toolFingerprint(run);
      }
      {
        const tools = claudeToolDefinitions(session);
        const fingerprint = JSON.stringify(tools);
        if (run.reviewedTools !== undefined && fingerprint !== run.reviewedTools) {
          const blocked = await session.reviewModelDisclosure({ tools }, run.abort.signal, false, ["tools"]);
          if (blocked) return rpcError(id, -32603, "Tool definitions could not be shared.");
        }
        run.reviewedTools = fingerprint;
        return rpcResult(id, { tools });
      }
    case "tools/call": {
      const name = typeof params?.name === "string" ? params.name : "";
      let spec = session.modelSpecs.get(name);
      if (!spec && run.refreshTools) {
        await run.refreshTools();
        notifyRunToolsChanged(run);
        spec = session.modelSpecs.get(name);
      }
      let args: unknown = params?.arguments ?? {};
      const argObject: JsonObject =
        typeof args === "object" && args !== null && !Array.isArray(args) ? (args as JsonObject) : {};
      if (!spec) return rpcError(id, -32602, "Tool unavailable.");
      try {
        args = validateToolArguments(
          { name: spec.name, description: spec.description, parameters: spec.parameters },
          { type: "toolCall", id: String(id), name: spec.name, arguments: argObject },
        );
      } catch (err) {
        return rpcResult(id, { content: [{ type: "text", text: err instanceof Error ? err.message : "The arguments were not valid." }], isError: true });
      }
      if (run.calls.has(id!)) {
        return rpcError(id, -32600, "Duplicate in-flight request id");
      }
      const cancel = new AbortController();
      const stop = () => cancel.abort();
      run.abort.signal.addEventListener("abort", stop);
      run.calls.set(id!, cancel);
      run.onToolActivity?.("start");
      const call = run.queue.then(async () => {
        const callId = `cc_${randomBytes(6).toString("hex")}`;
        const outcome = run.abort.signal.aborted || cancel.signal.aborted
          ? { text: "This step was cancelled.", isError: true }
          : await session.callTool(callId, name, args, cancel.signal);
        if (outcome.newBrowserSessionActive && await run.onBrowserStart?.(outcome.newBrowserSessionActive, cancel.signal)) {
          return rpcError(id, -32603, "The user switched models.");
        }
        if (name === "load_tools" || name === "browser_open") notifyRunToolsChanged(run);
        if (run.readyApps) {
          const toolsAdded = session.syncReadyApps(run.readyApps, (app) => notifyPluginsConnectionReady(session.chatId, app));
          if (toolsAdded && run.refreshTools) {
            await run.refreshTools();
            notifyRunToolsChanged(run);
          }
        }
        const result = await modelToolResult(session, name, outcome, cancel.signal);
        if (cancel.signal.aborted || run.abort.signal.aborted) return rpcError(id, -32603, "This step was cancelled.");
        if (result.content[0]?.type === "text" && result.content[0].text === outcome.text)
          session.recordSharedToolText(callId);
        return rpcResult(id, result);
      });
      run.queue = call.catch(() => undefined);
      try {
        return await call;
      } catch {
        return rpcResult(id, { content: [{ type: "text", text: "This step failed." }], isError: true });
      } finally {
        run.onToolActivity?.("end");
        run.abort.signal.removeEventListener("abort", stop);
        run.calls.delete(id!);
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

const MAX_MCP_BODY_BYTES = MAX_STANDARD_BODY_BYTES;
const MAX_MCP_BATCH_SIZE = 32;

/** Mounted at /mcp: the tool endpoint Claude Code connects to during a run. */
export const claudeCodeMcp = new Hono();
claudeCodeMcp.use("*", noBrowsers);
claudeCodeMcp.use(
  "*",
  bodyLimit({
    maxSize: MAX_MCP_BODY_BYTES,
    onError: (c) => c.json(rpcError(null, -32600, "Request body too large"), 413),
  }),
);

function findActiveRun(candidate: string): ActiveClaudeRun | undefined {
  if (!candidate) return undefined;
  for (const [token, run] of activeRuns) {
    if (sameSecret(token, candidate)) {
      return run;
    }
  }
  return undefined;
}

claudeCodeMcp.post("/:token", async (c) => {
  const run = findActiveRun(c.req.param("token"));
  if (!run) return c.json({ error: "Not found." }, 404);
  const parsed = await parseJsonValue(c);
  if (!parsed.ok) {
    return c.json(rpcError(null, -32700, "Parse error"), 400);
  }
  const body = parsed.value;
  const batch = Array.isArray(body);
  const messages = (batch ? body : [body]) as RpcMessage[];
  if (!messages.length || messages.length > MAX_MCP_BATCH_SIZE) return c.json(rpcError(null, -32600, "Invalid request"), 400);
  // Claude Code sends each request on its own connection, which knows neither the chat nor the task.
  const handle = () => withChatDispatch(run.session.chatId, () => Promise.all(messages.map((m) => handleRpc(run, m))));
  const replies = (await (run.asTask ? run.asTask(handle) : handle())).filter((r): r is object => r !== null);
  if (!replies.length) return c.body(null, 202);
  return c.json(batch ? replies : replies[0]);
});

claudeCodeMcp.get("/:token", (c) => {
  const run = findActiveRun(c.req.param("token"));
  if (!run) return c.json({ error: "Not found." }, 404);
  if (!c.req.header("accept")?.toLowerCase().includes("text/event-stream")) {
    c.header("Allow", "POST, GET");
    return c.body(null, 405);
  }
  const encoder = new TextEncoder();
  const streams = (run.sseStreams ??= new Set());
  const closers = (run.sseClosers ??= new Set());
  if (streams.size >= MAX_SSE_STREAMS_PER_RUN) {
    return c.json({ error: "Too many open event streams for this run." }, 429);
  }
  let closeStream: (() => void) | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        streams.delete(send);
        closers.delete(cleanup);
        run.abort.signal.removeEventListener("abort", cleanup);
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      };
      const send = (payload: string) => {
        if (closed) return;
        controller.enqueue(encoder.encode(payload));
      };
      closeStream = cleanup;
      streams.add(send);
      closers.add(cleanup);
      run.abort.signal.addEventListener("abort", cleanup, { once: true });
      if (run.abort.signal.aborted) cleanup();
      else send(": connected\n\n");
    },
    cancel() {
      closeStream?.();
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
});

claudeCodeMcp.delete("/:token", (c) => {
  c.header("Allow", "POST, GET");
  return c.body(null, 405);
});
