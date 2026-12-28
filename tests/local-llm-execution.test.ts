import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage, type Context, type Message } from "@earendil-works/pi-ai";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { registerDirectConnectors } from "../server/connectors/direct/index.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { getModelProvider } from "../server/core/providers.ts";
import { explainVerifyFailure, friendlyRunError } from "../server/engine/errors.ts";
import type { SafeStreamDiagnostics } from "../server/models/stream-errors.ts";
import { registerLocalModelsProvider } from "../server/engine/local-models.ts";
import { brokerStreamSimple } from "../server/engine/models.ts";
import { runPiTurn, type PiRunnerDeps } from "../server/engine/pi-runner.ts";
import { APP_IDENTITY } from "../server/models/pi-models.ts";
import { buildSystemPrompt, buildTurnContext } from "../server/engine/prompt.ts";
import { ToolCatalog } from "../server/engine/tool-catalog.ts";
import { RunSession, type SystemPromptSection } from "../server/engine/session.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import {
  LocalLlmRequestError, LocalLlmService, type LocalLlmTestServerFactory, resolveLocalContextSize,
  resolveLocalIdleUnloadMs,
} from "../server/local-llm/service.ts";
import { buildLocalOpenAiPayload, extractLocalLlmErrorDiagnostics } from "../server/local-llm/openai-payload.ts";
import { buildLlamaServerArgs } from "../server/local-llm/server-args.ts";
import { hardwareWithCard, hardwareWithoutCard, inspectLocalHardware, largestCard, listCudaDevices, locateCudaRunner } from "../server/local-llm/hardware.ts";
import { streamLocalCompletionOverSocket } from "../server/local-llm/sse-stream.ts";
import { captureWeightsIdentity, verifyWeightsUnchanged } from "../server/models/weights-lock.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import { attachJsonLineReader } from "../server/workers/framing.mjs";
import {
  assessLocalHardwareRecommendation,
  assessLocalModelFit,
  findLocalLlmSpec,
  LOCAL_LLM_CATALOG,
  type LocalLlmModelStatus,
  type LocalLlmStatus,
  orderLocalModelsForHardware,
  recommendedLocalModelId,
  type HardwareProfile,
} from "../shared/local-llm.ts";
import { CUDA_FILES } from "../shared/cuda-runner.mjs";
import type { Chat, ModelInfo } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const toOpenAiPayload = (...args: Parameters<typeof buildLocalOpenAiPayload>) => buildLocalOpenAiPayload(...args).payload;

/** An estimate of the prompt's size that does not rely on the one the payload builder makes. */
function estimateOpenAiPayloadTokens(payload: Record<string, unknown>): number {
  const messages = payload.messages as Record<string, unknown>[];
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const size = (value: unknown) => typeof value === "string" ? value.length : value === undefined || value === null ? 0 : JSON.stringify(value).length;
  return messages.reduce((total, m) =>
    total + 8 + Math.ceil((size(m.content) + size(m.reasoning_content) + size(m.name) + size(m.tool_calls)) / 3.5), 32) +
    (tools.length ? Math.ceil(size(tools) / 3.5) + 64 : 0);
}

const GiB = 1024 ** 3;

function makeHw(ramGb: number, accelerator: HardwareProfile["accelerator"] = "metal"): HardwareProfile {
  return {
    platform: "darwin",
    arch: "arm64",
    cpuModel: "Apple Silicon",
    cpuCores: 10,
    totalRamBytes: ramGb * GiB,
    freeRamBytes: Math.floor(ramGb * 0.6 * GiB),
    freeDiskBytes: 200 * GiB,
    accelerator,
    gpuName: accelerator === "metal" ? "Apple GPU" : undefined,
    unifiedMemory: accelerator === "metal",
  };
}

class FakeGuestChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  constructor() {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        this.emit("hostLine", line);
      }
    });
  }

  sendRaw(line: string) {
    this.stdout.write(line + "\n");
  }

  sendFrame(channel: "P" | "C", obj: unknown) {
    this.stdout.write(channel + JSON.stringify(obj) + "\n");
  }

  kill() {
    if (this.killed) return false;
    this.killed = true;
    this.stdout.end();
    this.emit("close", 0, null);
    return true;
  }
}

async function startUnixMockLlmServer(
  t: TestContext,
  onCompletion: (body: Record<string, unknown>, req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
) {
  const sockDir = process.platform === "win32" ? null : fs.mkdtempSync(path.join("/tmp", "usw-mock-llm-"));
  const socketPath = sockDir
    ? path.join(sockDir, "s.sock")
    : `\\\\.\\pipe\\usw-mock-llm-${process.pid}-${randomBytes(6).toString("hex")}`;
  const requests: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push(body);
      await onCompletion(body, req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  let closed = false;
  const handle = {
    socketPath,
    exited: false,
    stderrTail: [] as string[],
    close: async () => {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (sockDir) fs.rmSync(sockDir, { recursive: true, force: true });
    },
  };
  t.after(async () => {
    await handle.close();
  });
  return { server, handle, requests };
}

function bridgeRealPiWorker(t: TestContext): EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  kill: () => boolean;
} {
  const hostChild = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    kill: () => boolean;
  };
  hostChild.stdin = new PassThrough();
  hostChild.stdout = new PassThrough();
  hostChild.stderr = new PassThrough();
  hostChild.killed = false;

  const workerPath = path.resolve(process.cwd(), "server/engine/pi-worker.mjs");
  const child = spawn(process.execPath, [workerPath], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => hostChild.stderr.write(chunk));

  attachJsonLineReader(hostChild.stdin, (line) => {
    if (line === "P+") return;
    if (line.startsWith("P{")) child.stdin.write(`${line.slice(1)}\n`);
  });

  attachJsonLineReader(child.stdout, (line) => {
    hostChild.stdout.write(`P${line}\n`);
  });

  hostChild.stdout.write("UNSWITCH-GUEST/1\n");

  let closed = false;
  const cleanup = (code: number | null, signal: NodeJS.Signals | null) => {
    if (closed) return;
    closed = true;
    hostChild.killed = true;
    hostChild.stdout.end();
    hostChild.stderr.end();
    hostChild.emit("close", code, signal);
  };
  child.once("error", (err) => hostChild.emit("error", err));
  child.once("close", (code, signal) => cleanup(code, signal));

  hostChild.kill = () => {
    if (hostChild.killed) return false;
    hostChild.killed = true;
    try { child.kill(); } catch { /* ignore */ }
    cleanup(0, null);
    return true;
  };
  t.after(() => hostChild.kill());
  return hostChild;
}

describe("Local LLM execution, context sizing, payload normalization, and error recovery", () => {
  it("sizes context >= 32K for every catalog model, enables 64K on sufficient RAM, and configures Metal KV quantization", () => {
    const hw8 = makeHw(8, "metal");
    const hw16 = makeHw(16, "metal");
    const hw24 = makeHw(24, "metal");
    const hw32 = makeHw(32, "metal");
    const hwCpu = makeHw(32, "cpu");

    const qwen4b = findLocalLlmSpec("qwen3.5-4b")!;
    const qwen8b = findLocalLlmSpec("qwen3-8b")!;
    const qwen30b = findLocalLlmSpec("qwen3-30b-a3b")!;

    for (const spec of LOCAL_LLM_CATALOG) {
      for (const hw of [hw8, hw16, hw24, hw32, hwCpu]) {
        const ctx = resolveLocalContextSize(spec, hw);
        assert.ok(ctx >= 32_768, `${spec.id} context must never clamp below 32768 (got ${ctx})`);
      }
    }

    assert.equal(resolveLocalContextSize(qwen4b, hw8), 32_768);
    assert.equal(resolveLocalContextSize(qwen4b, hw16), 65_536);
    assert.equal(resolveLocalContextSize(qwen4b, hw32), 65_536);
    assert.equal(resolveLocalContextSize(qwen8b, hw32), 32_768);
    assert.equal(resolveLocalContextSize(qwen30b, hw32), 32_768);

    const metalArgs = buildLlamaServerArgs(qwen4b, "/weights.gguf", "/tmp/s.sock", hw16);
    assert.equal(metalArgs[metalArgs.indexOf("-c") + 1], "65536");
    assert.equal(metalArgs[metalArgs.indexOf("-ngl") + 1], "99");
    assert.equal(metalArgs[metalArgs.indexOf("-fa") + 1], "on");
    assert.equal(metalArgs[metalArgs.indexOf("-ctk") + 1], "q8_0");
    assert.equal(metalArgs[metalArgs.indexOf("-ctv") + 1], "q8_0");
    assert.equal(metalArgs[metalArgs.indexOf("-b") + 1], "2048");
    assert.equal(metalArgs[metalArgs.indexOf("-ub") + 1], "2048");
    assert.equal(metalArgs.includes("--cache-reuse"), false, "hybrid DeltaNet qwen3.5 must not pass --cache-reuse");
    assert.equal(metalArgs[metalArgs.indexOf("--cache-ram") + 1], "1024");
    assert.ok(metalArgs.includes("--jinja"));
    assert.ok(metalArgs.includes("--no-webui"));

    const metal8Args = buildLlamaServerArgs(qwen4b, "/weights.gguf", "/tmp/s.sock", hw8);
    assert.equal(metal8Args[metal8Args.indexOf("-b") + 1], "2048");
    assert.equal(metal8Args[metal8Args.indexOf("-ub") + 1], "1024");
    assert.equal(metal8Args[metal8Args.indexOf("--cache-ram") + 1], "512");

    const qwen8MetalArgs = buildLlamaServerArgs(qwen8b, "/weights.gguf", "/tmp/s.sock", hw32);
    assert.equal(qwen8MetalArgs.includes("--cache-reuse"), false, "exact prefix caching only; do not pass --cache-reuse");
    assert.equal(qwen8MetalArgs[qwen8MetalArgs.indexOf("--cache-ram") + 1], "2048");

    const qwen30MetalArgs = buildLlamaServerArgs(qwen30b, "/weights.gguf", "/tmp/s.sock", hw32);
    assert.equal(qwen30MetalArgs.includes("--cache-reuse"), false, "exact prefix caching only; do not pass --cache-reuse");
    assert.equal(qwen30MetalArgs[qwen30MetalArgs.indexOf("--cache-ram") + 1], "2048");

    const cpuArgs = buildLlamaServerArgs(qwen4b, "/weights.gguf", "/tmp/s.sock", hwCpu);
    assert.equal(cpuArgs[cpuArgs.indexOf("-ngl") + 1], "0");
    assert.equal(cpuArgs[cpuArgs.indexOf("-fa") + 1], "auto");
    assert.equal(cpuArgs.includes("-ctk"), false);
    assert.equal(cpuArgs.includes("-ctv"), false);
    assert.equal(cpuArgs.includes("-b"), false);
    assert.equal(cpuArgs.includes("-ub"), false);
  });

  it("toOpenAiPayload collapses system prompts, merges consecutive user turns, preserves tool names, strips $schema, and builds full-app payloads cleanly", async () => {
    const qwen4b = findLocalLlmSpec("qwen3.5-4b")!;
    const nonThinkingSpec = { ...qwen4b, supportsThinking: false };

    const mixedContext: Context = {
      systemPrompt: "Base rules",
      tools: [
        {
          name: "alpha_tool",
          description: "Alpha",
          parameters: {
            $schema: "http://json-schema.org/draft-07/schema#",
            type: "object",
            properties: { query: { type: "string" } },
          } as never,
        },
        {
          name: "removed_tool",
          description: "Removed later",
          parameters: { type: "object", properties: {} } as never,
        },
      ],
      messages: [
        { role: "system", content: "Base rules", timestamp: 1 } as never,
        { role: "user", content: "First user turn", timestamp: 2 },
        { role: "user", content: "Second consecutive user turn", timestamp: 3 },
        {
          role: "system",
          content: "Late system guidance",
          toolsAdded: [
            { name: "dynamic_tool", label: "Dynamic", description: "Dynamic", parameters: "bad-non-object" as never },
          ],
          toolsRemoved: [{ name: "removed_tool" }],
          timestamp: 4,
        } as never,
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc_1", name: "alpha_tool", arguments: { query: "abc" } }],
          api: "openai-completions",
          provider: "local",
          model: "qwen3.5-4b",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: 5,
        },
        {
          role: "toolResult",
          toolCallId: "tc_1",
          toolName: "alpha_tool",
          content: [{ type: "text", text: "alpha output" }],
          isError: false,
          timestamp: 6,
        },
        { role: "user", content: [{ type: "text", text: "Follow up" }, { type: "image", data: "x", mimeType: "image/png" }], timestamp: 7 },
      ],
    };

    const qwenPayload = toOpenAiPayload(qwen4b, mixedContext, { reasoning: "medium" }, true);
    const msgs = qwenPayload.messages as Array<{ role: string; content: string | null; name?: string; tool_calls?: unknown[] }>;
    assert.equal(msgs.filter((m) => m.role === "system").length, 1, "must collapse all system messages into one leading system message");
    assert.equal(msgs[0].role, "system");
    assert.equal(msgs[0].content, "Base rules\n\nLate system guidance");
    assert.deepEqual(
      msgs.map((m) => m.role),
      ["system", "user", "assistant", "tool", "user"],
      "consecutive user turns must merge cleanly",
    );
    assert.equal(msgs[1].content, "First user turn\n\nSecond consecutive user turn");
    assert.equal(msgs[2].content, null);
    assert.equal(msgs[2].tool_calls?.length, 1);
    assert.equal(msgs[3].name, "alpha_tool");
    assert.equal(msgs[4].content, "Follow up\n[image omitted]");

    const tools = qwenPayload.tools as Array<{ function: { name: string; parameters: Record<string, unknown> } }>;
    assert.deepEqual(tools.map((t) => t.function.name), ["alpha_tool", "dynamic_tool"]);
    assert.equal("$schema" in tools[0].function.parameters, false);
    assert.deepEqual(tools[1].function.parameters, { type: "object", properties: {} });
    assert.deepEqual(qwenPayload.chat_template_kwargs, { enable_thinking: true });

    const qwenNoThink = toOpenAiPayload(qwen4b, mixedContext, { reasoning: "off" }, false);
    assert.deepEqual(qwenNoThink.chat_template_kwargs, { enable_thinking: false });

    const noThinkSpecPayload = toOpenAiPayload(nonThinkingSpec, mixedContext, { reasoning: "high" }, false);
    assert.equal("chat_template_kwargs" in noThinkSpecPayload, false);

    // Realistic full-app context payload check
    resetUser(LOCAL_USER);
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const chat: Chat = {
      id: "chat-payload-real",
      title: "Payload test",
      projectId: null,
      model: { provider: "local", id: "qwen3.5-4b" },
      pinned: false,
      memoryPaused: true,
      createdAt: 1,
      updatedAt: 1,
      preview: "",
      privateSources: [],
      running: false,
      waiting: null,
    };
    state.chats.push(chat);
    const systemPrompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] });
    const appTools = [...(await toolsFor(LOCAL_USER, chat)), ...FILE_TOOLS].map(({ name, label, description, parameters }) => ({
      name,
      label,
      description,
      parameters,
    }));
    const normalized = normalizeContext({
      systemPrompt,
      messages: [{ role: "user", content: "Hello!", timestamp: Date.now() }],
      tools: appTools,
    });
    const realPayload = toOpenAiPayload(qwen4b, normalized, { reasoning: "medium" }, true);
    const realMsgs = realPayload.messages as Array<{ role: string }>;
    assert.equal(realMsgs[0].role, "system");
    assert.equal(realMsgs.filter((m) => m.role === "system").length, 1);
    const realTools = realPayload.tools as Array<{ type: string; function: { parameters: Record<string, unknown> } }>;
    assert.ok(realTools.length >= 20);
    for (const tool of realTools) {
      assert.equal(tool.type, "function");
      assert.equal(tool.function.parameters.type, "object");
      assert.equal("$schema" in tool.function.parameters, false);
    }
  });

  it("streams thinking, text, and tool calls over a Unix socket via BrokerServer and brokerStreamSimple", async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-exec-stream-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const { handle, requests } = await startUnixMockLlmServer(t, (_body, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunks = [
        { choices: [{ index: 0, delta: { reasoning_content: "Thinking..." }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: "Checking notes. " }, finish_reason: null }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "notes_search", arguments: '{"query":' } }],
              },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '"budget"}' } }] },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 25, total_tokens: 145 },
        },
      ];
      for (const chunk of chunks) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });

    const broker = startTestBroker({ dataDir: dir, localLlmTestServer: async () => handle });
    t.after(() => broker.close());

    const spec = findLocalLlmSpec("qwen3.5-4b")!;
    const model = {
      id: spec.id,
      name: spec.name,
      api: "openai-completions" as const,
      provider: "local",
      baseUrl: "http://local.unswitch.invalid",
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: spec.supportsThinking,
      contextWindow: spec.contextWindow,
      maxTokens: spec.maxTokens,
    };

    const stream = brokerStreamSimple(
      model,
      {
        messages: [{ role: "user", content: "Search my notes for budget", timestamp: Date.now() }],
        tools: [{ name: "notes_search", description: "Search notes", parameters: { type: "object", properties: { query: { type: "string" } } } as never }],
      },
      { reasoning: "medium" },
    );

    const events: string[] = [];
    for await (const ev of stream) events.push(ev.type);
    const result = await stream.result();

    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].chat_template_kwargs, { enable_thinking: true });
    assert.deepEqual(requests[0].stream_options, { include_usage: true });
    assert.equal(result.stopReason, "toolUse");
    assert.equal(result.usage.totalTokens, 145);
    assert.deepEqual(result.content, [
      { type: "thinking", thinking: "Thinking..." },
      { type: "text", text: "Checking notes. " },
      { type: "toolCall", id: "call_1", name: "notes_search", arguments: { query: "budget" } },
    ]);
    assert.ok(events.includes("thinking_delta"));
    assert.ok(events.includes("text_delta"));
    assert.ok(events.includes("toolcall_end"));
  });

  it("maps HTTP 400 exceed_context_size_error, Jinja 500/400, SSE error chunks, and server crash without saved-key or internet wording", async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-exec-err-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    let mode: "context" | "jinja" | "invalid400" | "sse-error" | "crash" = "context";
    let failStart = false;
    const broker = startTestBroker({
      dataDir: dir,
      localLlmTestServer: async () => {
        if (failStart) throw new Error("Local LLM server exited with status 1: Operation not permitted");
        const created = await startUnixMockLlmServer(t, (_body, _req, res) => {
          if (mode === "context") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({
              error: {
                code: 400,
                message: "request (25921 tokens) exceeds the available context size (16384 tokens), sk-proj-SECRETVALUE99999999 try increasing it",
                type: "exceed_context_size_error",
                n_prompt_tokens: 25921,
                n_ctx: 16384,
              },
            }));
            return;
          }
          if (mode === "jinja") {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({
              error: { code: 500, message: "Error: Jinja Exception: System message must be at the beginning" },
            }));
            return;
          }
          if (mode === "invalid400") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({
              error: { code: 400, type: "invalid_request_error", message: "Unsupported JSON schema construct" },
            }));
            return;
          }
          if (mode === "sse-error") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(`data: ${JSON.stringify({ error: { code: 400, type: "exceed_context_size_error", message: "exceeds the available context size" } })}\n\n`);
            return;
          }
          if (mode === "crash") {
            created.handle.exited = true;
            created.handle.stderrTail.push("ggml_metal: out of memory (Operation not permitted)");
            res.socket?.destroy();
          }
        });
        return created.handle;
      },
    });
    t.after(() => broker.close());

    const spec = findLocalLlmSpec("qwen3.5-4b")!;
    const model = {
      id: spec.id,
      name: spec.name,
      api: "openai-completions" as const,
      provider: "local",
      baseUrl: "http://local.unswitch.invalid",
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: spec.supportsThinking,
      contextWindow: spec.contextWindow,
      maxTokens: spec.maxTokens,
    };

    const callOnce = async () => {
      const s = brokerStreamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, {});
      return await s.result() as Awaited<ReturnType<typeof s.result>> & { streamDiagnostics?: SafeStreamDiagnostics };
    };

    // 1. HTTP 400 exceed_context_size_error
    mode = "context";
    const ctxErr = await callOnce();
    assert.equal(ctxErr.stopReason, "error");
    assert.equal(ctxErr.streamDiagnostics?.errorCode, "400");
    assert.equal(ctxErr.streamDiagnostics?.errorType, "exceed_context_size_error");
    assert.equal(ctxErr.streamDiagnostics?.reasonCategory, "context_length");
    assert.doesNotMatch(ctxErr.errorMessage ?? "", /SECRETVALUE/);
    const friendlyCtx = friendlyRunError("Local LLM", ctxErr.errorMessage ?? "", ctxErr.streamDiagnostics, { localOnly: true });
    assert.equal(friendlyCtx.title, "This conversation is too long for this local model");
    assert.equal(friendlyCtx.action, "model-settings");
    assert.doesNotMatch(friendlyCtx.detail, /key|internet/i);

    // 2. HTTP 500 Jinja Exception
    mode = "jinja";
    const jinjaErr = await callOnce();
    assert.equal(jinjaErr.stopReason, "error");
    assert.equal(jinjaErr.streamDiagnostics?.reasonCategory, "invalid_request");
    const friendlyJinja = friendlyRunError("Local LLM", jinjaErr.errorMessage ?? "", jinjaErr.streamDiagnostics, { localOnly: true });
    assert.equal(friendlyJinja.title, "The model could not process this request");
    assert.doesNotMatch(friendlyJinja.detail, /key|internet/i);

    // 3. HTTP 400 invalid_request_error
    mode = "invalid400";
    const invalidErr = await callOnce();
    assert.equal(invalidErr.stopReason, "error");
    assert.equal(invalidErr.streamDiagnostics?.reasonCategory, "invalid_request");
    const friendlyInvalid = friendlyRunError("Local LLM", invalidErr.errorMessage ?? "", invalidErr.streamDiagnostics, { localOnly: true });
    assert.equal(friendlyInvalid.title, "The model could not process this request");
    assert.doesNotMatch(friendlyInvalid.detail, /key|internet/i);

    // 4. Mid-stream SSE error chunk
    mode = "sse-error";
    const sseErr = await callOnce();
    assert.equal(sseErr.stopReason, "error");
    assert.equal(sseErr.streamDiagnostics?.reasonCategory, "context_length");
    assert.equal(sseErr.streamDiagnostics?.errorType, "exceed_context_size_error");

    // 5. Socket crash mid-request
    mode = "crash";
    const crashErr = await callOnce();
    assert.equal(crashErr.stopReason, "error");
    assert.equal(crashErr.streamDiagnostics?.reasonCategory, "local_unavailable");
    assert.equal(crashErr.streamDiagnostics?.errorType, "server_exited");
    assert.doesNotMatch(crashErr.errorMessage ?? "", /ggml_metal|Operation not permitted/);
    const friendlyCrash = friendlyRunError("Local LLM", crashErr.errorMessage ?? "", crashErr.streamDiagnostics, { localOnly: true });
    assert.equal(friendlyCrash.title, "The local model could not respond");
    assert.equal(friendlyCrash.action, "model-settings");
    assert.doesNotMatch(friendlyCrash.detail, /key|internet/i);

    // 6. Startup failure
    failStart = true;
    const startErr = await callOnce();
    assert.equal(startErr.stopReason, "error");
    assert.equal(startErr.streamDiagnostics?.reasonCategory, "local_unavailable");
    const friendlyStart = friendlyRunError("Local LLM", startErr.errorMessage ?? "", startErr.streamDiagnostics, { localOnly: true });
    assert.equal(friendlyStart.title, "The local model could not respond");
    assert.doesNotMatch(friendlyStart.detail, /key|internet/i);

    // 7. Provider completeOnce & verify failure explanations
    failStart = false;
    mode = "context";
    registerLocalModelsProvider();
    const localProvider = getModelProvider("local")!;
    await assert.rejects(
      () => localProvider.completeOnce("qwen3.5-4b", "sys", "hello"),
      (err: Error) => /This conversation is too long for this local model/.test(err.message) && !/key|internet|SECRETVALUE/i.test(err.message),
    );

    const verifyCtx = explainVerifyFailure(
      "Local LLM",
      spec.name,
      ctxErr.errorMessage ?? "",
      false,
      ctxErr.streamDiagnostics,
      { localOnly: true },
    );
    assert.equal(verifyCtx.problem, `${spec.name} exceeded its context limit.`);
    assert.doesNotMatch(verifyCtx.problem + " " + verifyCtx.hint, /key|internet/i);

    const extracted = extractLocalLlmErrorDiagnostics(400, '{"error":{"type":"exceed_context_size_error","message":"secret-body"}}', spec.id);
    assert.equal(extracted.diagnostics.errorType, "exceed_context_size_error");
    assert.equal(extracted.diagnostics.reasonCategory, "context_length");
  });

  it("completes multi-step runPiTurn with local provider over BrokerServer and handles 400 errors without false retries or saved-key copy", async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-exec-pi-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    resetUser(LOCAL_USER);

    let failNext = false;
    let step = 0;
    const { handle, requests } = await startUnixMockLlmServer(t, (_body, _req, res) => {
      if (failNext) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: {
            code: 400,
            message: "request (40000 tokens) exceeds the available context size (32768 tokens)",
            type: "exceed_context_size_error",
          },
        }));
        return;
      }
      step++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: "tc_local_1", type: "function", function: { name: "local_lookup", arguments: '{"q":"hello"}' } }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: "All done locally." }, finish_reason: "stop" }],
        })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });

    const broker = startTestBroker({ dataDir: dir, localLlmTestServer: async () => handle });
    t.after(() => broker.close());

    const spec = findLocalLlmSpec("qwen3.5-4b")!;
    const modelInfo: ModelInfo = { provider: "local", id: spec.id, name: spec.name };

    const runTurnWithFakeGuest = async (chatId: string) => {
      const chat: Chat = {
        id: chatId,
        title: chatId,
        projectId: null,
        model: { provider: "local", id: spec.id },
        pinned: false,
        memoryPaused: true,
        createdAt: 1,
        updatedAt: 1,
        preview: "",
        running: false,
        waiting: null,
        privateSources: [],
      };
      const state = user(LOCAL_USER);
      state.chats.push(chat);
      state.messages[chatId] = [];

      const fake = new FakeGuestChild();
      const spawnMock = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
      const session = new RunSession(LOCAL_USER, chat, modelInfo, [
        {
          name: "local_lookup",
          label: "Local lookup",
          description: "Lookup",
          parameters: { type: "object", properties: { q: { type: "string" } } },
          running: () => "Looking up",
          run: () => ({ text: "local result text", summary: "ok" }),
        },
      ]);
      t.mock.method(session, "reviewModelDisclosure", async () => null);

      let expectingToolReply = false;
      fake.on("hostLine", (line: string) => {
        if (!line.startsWith("P{")) return;
        const frame = JSON.parse(line.slice(1)) as { op: string; value?: { stopReason?: string; content?: Array<{ type: string; id?: string }> } };
        if (frame.op === "start") {
          fake.sendFrame("P", { op: "user" });
          fake.sendFrame("P", { op: "generate" });
        } else if (frame.op === "reply") {
          if (expectingToolReply) {
            expectingToolReply = false;
            fake.sendFrame("P", { op: "toolEnd", id: "tc_local_1" });
            fake.sendFrame("P", { op: "generate" });
            return;
          }
          const toolCall = frame.value?.content?.find((b) => b.type === "toolCall");
          if (toolCall?.id && frame.value?.stopReason === "toolUse") {
            expectingToolReply = true;
            fake.sendFrame("P", { op: "tool", id: toolCall.id });
          } else {
            fake.sendFrame("P", { op: "done" });
          }
        }
      });
      fake.sendRaw("UNSWITCH-GUEST/1");

      const deps: PiRunnerDeps = {
        identity: APP_IDENTITY,
        resolveModel: () => ({
          id: spec.id,
          name: spec.name,
          api: "openai-completions",
          provider: "local",
          baseUrl: "http://local.unswitch.invalid",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: spec.supportsThinking,
          contextWindow: spec.contextWindow,
          maxTokens: spec.maxTokens,
        }),
        streamFn: brokerStreamSimple,
        checkAuth: async () => true,
        isOAuth: async () => false,
        retryDelayMs: () => 0,
      };

      try {
        return await runPiTurn(
          deps,
          "local",
          spec.id,
          { session, setSteer: () => {}, refreshTools: async () => {} },
          { type: "prompt", content: "Look something up", request: "Look something up", voice: false },
        );
      } finally {
        spawnMock.mock.restore();
      }
    };

    // Happy multi-step tool call turn
    const okRes = await runTurnWithFakeGuest("pi-local-ok");
    assert.equal(okRes.failure, null);
    assert.equal(requests.length, 2);
    const secondMsgs = requests[1].messages as Array<{ role: string; name?: string; content: string | null }>;
    assert.equal(secondMsgs.filter((m) => m.role === "system").length, 1);
    assert.deepEqual(secondMsgs.map((m) => m.role), ["system", "user", "assistant", "tool"]);
    assert.equal(secondMsgs[3].name, "local_lookup");

    // Failing turn on HTTP 400 exceed_context_size_error must NOT retry and must NEVER claim saved key
    failNext = true;
    const beforeCount = requests.length;
    const errRes = await runTurnWithFakeGuest("pi-local-ctx-err");
    assert.equal(requests.length, beforeCount + 1, "HTTP 400 context overflow must not be retried");
    assert.ok(errRes.failure);
    assert.equal(errRes.diagnostics?.reasonCategory, "context_length");
    const friendly = friendlyRunError("Local LLM", errRes.failure!, errRes.diagnostics, { localOnly: true });
    assert.equal(friendly.title, "This conversation is too long for this local model");
    assert.doesNotMatch(friendly.detail, /key|internet/i);
  });

  it("exercises real pi-worker.mjs across run_code Exit 2, catches mid-turn defaultModel change cleanly, and handles worker failure", async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-real-worker-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    resetUser(LOCAL_USER);

    registerLocalModelsProvider();
    let discovery = false;
    let step = 0;
    let switchModelOnRunCode = false;
    const { handle, requests } = await startUnixMockLlmServer(t, (_body, _req, res) => {
      step++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: "tc_cat_1", type: "function", function: discovery
                ? { name: "load_tools", arguments: '{"groups":["code"]}' }
                : { name: "connector_catalog", arguments: '{"app":"gmail"}' } }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
      } else if (step === 2) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: "tc_code_2", type: "function", function: { name: "run_code", arguments: '{"script":"exit 2"}' } }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: { content: "Summary ready after Exit 2." }, finish_reason: "stop" }],
        })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });

    const broker = startTestBroker({ dataDir: dir, localLlmTestServer: async () => handle });
    t.after(() => broker.close());

    const spec = findLocalLlmSpec("qwen3.5-4b")!;
    const modelInfo: ModelInfo = { provider: "local", id: spec.id, name: spec.name };

    const deps: PiRunnerDeps = {
      identity: APP_IDENTITY,
      resolveModel: () => ({
        id: spec.id,
        name: spec.name,
        api: "openai-completions",
        provider: "local",
        baseUrl: "http://local.unswitch.invalid",
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: spec.supportsThinking,
        contextWindow: spec.contextWindow,
        maxTokens: spec.maxTokens,
      }),
      streamFn: brokerStreamSimple,
      checkAuth: async () => true,
      isOAuth: async () => false,
      retryDelayMs: () => 0,
    };

    const runRealWorkerTurn = async (chatId: string) => {
      const state = user(LOCAL_USER);
      state.settings.defaultModel = { provider: "local", id: spec.id };
      const chat: Chat = {
        id: chatId,
        title: chatId,
        projectId: null,
        model: null,
        pinned: false,
        memoryPaused: true,
        createdAt: 1,
        updatedAt: 1,
        preview: "",
        running: false,
        waiting: null,
        privateSources: [],
      };
      state.chats.push(chat);
      state.messages[chatId] = [];

      const bridge = bridgeRealPiWorker(t);
      const spawnMock = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => bridge as never);
      const session = new RunSession(LOCAL_USER, chat, modelInfo, [
        {
          name: "connector_catalog",
          label: "Look up app tools",
          description: "Lookup tools",
          parameters: { type: "object", properties: { app: { type: "string" } } },
          running: () => "Looking up app tools",
          run: () => ({ text: JSON.stringify({ actions: ["GMAIL_FETCH_EMAILS"] }), summary: "Found app tools" }),
        },
        {
          name: "run_code",
          label: "Run sandboxed code",
          description: "Run code",
          live: true,
          parameters: { type: "object", properties: { script: { type: "string" } } },
          running: () => "Running code in the private workspace",
          run: () => {
            if (switchModelOnRunCode) {
              state.settings.defaultModel = { provider: "openrouter", id: "google/gemini-4-neon" };
            }
            return {
              text: JSON.stringify({ stdout: "", stderr: "missing arg", exitCode: 2, signal: null }),
              summary: "Exit 2",
            };
          },
        },
      ]);

      if (discovery) {
        session.toolCatalog = new ToolCatalog("Hello");
        session.toolCatalog.install(session.specs);
      }
      try {
        return await runPiTurn(
          deps,
          "local",
          spec.id,
          { session, setSteer: () => {}, refreshTools: async () => {} },
          { type: "prompt", content: "Summarize my unread emails", request: "Summarize my unread emails", voice: false },
        );
      } finally {
        spawnMock.mock.restore();
      }
    };

    // 1. Multi-step real pi-worker turn with run_code Exit 2 succeeds end-to-end
    step = 0;
    switchModelOnRunCode = false;
    const happy = await runRealWorkerTurn("real-worker-exit2-ok");
    assert.equal(happy.failure, null);
    assert.equal(requests.length, 3);
    const happyTranscript = user(LOCAL_USER).transcripts["real-worker-exit2-ok"] as Message[];
    const finalMsg = happyTranscript.at(-1);
    assert.equal(finalMsg?.role, "assistant");
    assert.equal(
      Array.isArray(finalMsg?.content) && finalMsg.content.some((c) => c.type === "text" && c.text.includes("Summary ready after Exit 2.")),
      true,
    );

    // 2. Exact bug repro: changing defaultModel while run_code executes stops before step 3 and avoids opaque fallback
    step = 0;
    switchModelOnRunCode = true;
    const beforeSwitchReqs = requests.length;
    const switched = await runRealWorkerTurn("real-worker-model-switch");
    assert.equal(requests.length, beforeSwitchReqs + 2, "must stop in reviewModelDisclosure before calling LLM a 3rd time");
    assert.ok(switched.failure);
    assert.equal(switched.diagnostics?.reasonCategory, "context_changed");
    const switchedCard = friendlyRunError("Local LLM", switched.failure, switched.diagnostics, { localOnly: true });
    assert.equal(switchedCard.title, "The model or permissions changed");
    assert.doesNotMatch(switchedCard.detail, /Local LLM returned an error|saved key|internet/i);

    // A tool absent from the first model request must execute after discovery.
    step = 0;
    switchModelOnRunCode = false;
    discovery = true;
    const beforeDiscovery = requests.length;
    const discovered = await runRealWorkerTurn("real-worker-discovery");
    assert.equal(discovered.failure, null);
    assert.equal(requests.length, beforeDiscovery + 3);
    const history = user(LOCAL_USER).transcripts["real-worker-discovery"] as Message[];
    assert.ok(history.some(m => m.role === "toolResult" && m.toolName === "run_code" &&
      m.content.some(b => b.type === "text" && b.text.includes("missing arg"))));

    // 3. Guest worker emitting { op: "failed" } surfaces agent_sandbox instead of generic error
    const failState = user(LOCAL_USER);
    failState.settings.defaultModel = { provider: "local", id: spec.id };
    const failChat: Chat = {
      id: "real-worker-op-failed",
      title: "failed op",
      projectId: null,
      model: { provider: "local", id: spec.id },
      pinned: false,
      memoryPaused: true,
      createdAt: 1,
      updatedAt: 1,
      preview: "",
      running: false,
      waiting: null,
      privateSources: [],
    };
    failState.chats.push(failChat);
    failState.messages[failChat.id] = [];
    const failChild = new FakeGuestChild();
    failChild.on("hostLine", (line: string) => {
      if (line.startsWith('P{"op":"start"')) failChild.sendFrame("P", { op: "failed" });
    });
    failChild.sendRaw("UNSWITCH-GUEST/1");
    const failSpawnMock = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => failChild as never);
    try {
      const failSession = new RunSession(LOCAL_USER, failChat, modelInfo, []);
      const workerErr = await runPiTurn(
        deps,
        "local",
        spec.id,
        { session: failSession, setSteer: () => {}, refreshTools: async () => {} },
        { type: "prompt", content: "Hello", request: "Hello", voice: false },
      );
      assert.equal(workerErr.diagnostics?.reasonCategory, "agent_sandbox");
      const card = friendlyRunError("Local LLM", workerErr.failure ?? "", workerErr.diagnostics, { localOnly: true });
      assert.equal(card.title, "The assistant worker stopped unexpectedly");
    } finally {
      failSpawnMock.mock.restore();
    }
  });

  it("keeps KV-cache prefix stable across minute ticks, compacts stale/oversized local tool contexts, and recommends hardware-appropriate models", async (t) => {
    resetUser(LOCAL_USER);
    registerBuiltInPlugins();
    const state = user(LOCAL_USER);
    const chat: Chat = {
      id: "kv-compact-chat",
      title: "KV and compaction",
      projectId: null,
      model: { provider: "local", id: "qwen3.5-4b" },
      pinned: false,
      memoryPaused: true,
      createdAt: 1,
      updatedAt: 1,
      preview: "",
      privateSources: [],
      running: false,
      waiting: null,
    };
    state.chats.push(chat);

    // 1. KV-cache prefix stability: ticking minutes keeps buildSystemPrompt 100% byte-identical while buildTurnContext carries Local time.
    t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 4, 19, 30, 0).getTime() });
    t.after(() => t.mock.timers.reset());
    const secA: SystemPromptSection[] = [];
    const promptA = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] }, {
      recordSections: (s) => secA.push(...s),
    });
    assert.equal(secA.map((s) => s.text).join("\n\n"), promptA);
    assert.equal(promptA.includes("Local time is "), false);
    const turnCtxA = buildTurnContext(state, LOCAL_USER, chat);
    assert.match(turnCtxA.text, /Local time is /);

    t.mock.timers.tick(120_000); // +2 minutes
    const secB: SystemPromptSection[] = [];
    const promptB = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] }, {
      recordSections: (s) => secB.push(...s),
    });
    assert.equal(secB.map((s) => s.text).join("\n\n"), promptB);
    assert.equal(promptA, promptB);
    const turnCtxB = buildTurnContext(state, LOCAL_USER, chat);
    assert.match(turnCtxB.text, /Local time is /);
    assert.notEqual(turnCtxA.text, turnCtxB.text);

    // 2. Progressive compaction on realistic 17-message Gmail + schemas + 35KB threads + run_code transcript
    const qwen4b = findLocalLlmSpec("qwen3.5-4b")!;
    const appTools = [...(await toolsFor(LOCAL_USER, chat)), ...FILE_TOOLS].map(({ name, label, description, parameters }) => ({
      name,
      label,
      description,
      parameters,
    }));
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const mkAssistantTool = (id: string, name: string): Message => ({
      role: "assistant",
      content: [{ type: "toolCall", id, name, arguments: { q: name } }],
      api: "openai-completions",
      provider: "local",
      model: qwen4b.id,
      usage,
      stopReason: "toolUse",
      timestamp: Date.now(),
    });
    const mkToolResult = (id: string, name: string, text: string): Message => ({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: Date.now(),
    });

    const largeEmailList = "GMAIL_LIST ".repeat(800); // ~8.8 KB
    const schema1 = "SCHEMA_ONE ".repeat(220); // ~2.4 KB
    const schema2 = "SCHEMA_TWO ".repeat(200); // ~2.2 KB
    const hugeThreads = "THREAD_BODY ".repeat(5500); // ~66 KB
    const exit2Out = JSON.stringify({ stdout: "", stderr: "usage error", exitCode: 2, signal: null });

    const gmailMessages: Message[] = [
      { role: "user", content: "Hello", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Hi there!" }], api: "openai-completions", provider: "local", model: qwen4b.id, usage, stopReason: "stop", timestamp: 2 },
      { role: "user", content: "Summarize my unread emails", timestamp: 3 },
      mkAssistantTool("c1", "connector_catalog"),
      mkToolResult("c1", "connector_catalog", '{"actions":["GMAIL_FETCH_EMAILS"]}'),
      mkAssistantTool("c2", "COMPOSIO_MULTI_EXECUTE_TOOL"),
      mkToolResult("c2", "COMPOSIO_MULTI_EXECUTE_TOOL", largeEmailList),
      mkAssistantTool("c3", "COMPOSIO_GET_TOOL_SCHEMAS"),
      mkToolResult("c3", "COMPOSIO_GET_TOOL_SCHEMAS", schema1),
      mkAssistantTool("c4", "COMPOSIO_GET_TOOL_SCHEMAS"),
      mkToolResult("c4", "COMPOSIO_GET_TOOL_SCHEMAS", schema2),
      mkAssistantTool("c5", "COMPOSIO_MULTI_EXECUTE_TOOL"),
      mkToolResult("c5", "COMPOSIO_MULTI_EXECUTE_TOOL", hugeThreads),
      mkAssistantTool("c6", "run_code"),
      mkToolResult("c6", "run_code", exit2Out),
    ];

    const normalizedGmail = normalizeContext({ systemPrompt: promptA, messages: gmailMessages, tools: appTools });
    const rawTotal = estimateOpenAiPayloadTokens(toOpenAiPayload(qwen4b, normalizedGmail, {}, true, 65_536));
    assert.ok(rawTotal > 26_870, `fixture must exceed 32K input budget (got ${rawTotal})`);

    // At 64K (under budget): preserves earlier tool outputs untouched for KV cache reuse
    const payload64k = toOpenAiPayload(qwen4b, normalizedGmail, {}, true, 65_536);
    const msgs64k = payload64k.messages as Array<{ role: string; name?: string; content: string | null }>;
    assert.equal(msgs64k.find((m) => m.role === "tool" && m.content?.startsWith("THREAD_BODY"))?.content, hugeThreads);

    // At 32K: compacts stale earlier tool outputs oldest-first while keeping latest run_code intact
    const payload32k = toOpenAiPayload(qwen4b, normalizedGmail, {}, true, 32_768);
    const msgs32k = payload32k.messages as Array<{ role: string; name?: string; content: string | null }>;
    const est32k = estimateOpenAiPayloadTokens(payload32k);
    assert.ok(est32k + Number(payload32k.max_tokens) <= 32_768 + 64, `expected compacted prompt+max_tokens <= 32768 (got ${est32k} + ${payload32k.max_tokens})`);
    const compactedList = msgs32k.find((m) => m.role === "tool" && m.content?.startsWith("GMAIL_LIST"));
    assert.ok(compactedList?.content?.includes("output compacted to fit local model context"));
    const compactedThread = msgs32k.find((m) => m.role === "tool" && m.content?.startsWith("THREAD_BODY"));
    assert.ok(compactedThread?.content?.includes("output compacted to fit local model context"));
    assert.equal(msgs32k.at(-1)?.name, "run_code");
    assert.equal(msgs32k.at(-1)?.content, exit2Out, "latest tool result must remain intact");
    assert.equal((gmailMessages[6] as { content: { text: string }[] }).content[0].text, largeEmailList, "must never mutate caller context");

    // 3. Extreme multi-turn overflow drops oldest completed turn groups cleanly with zero orphaned tool messages
    const multiTurnMessages: Message[] = [];
    for (let i = 0; i < 4; i++) {
      multiTurnMessages.push({ role: "user", content: `Turn ${i}: ` + `question_${i} `.repeat(3000), timestamp: i * 10 });
      multiTurnMessages.push(mkAssistantTool(`mt_${i}`, "COMPOSIO_MULTI_EXECUTE_TOOL"));
      multiTurnMessages.push(mkToolResult(`mt_${i}`, "COMPOSIO_MULTI_EXECUTE_TOOL", `RESP_${i} `.repeat(4000)));
      multiTurnMessages.push({ role: "assistant", content: [{ type: "text", text: `Answer ${i}: ` + `reply_${i} `.repeat(2500) }], api: "openai-completions", provider: "local", model: qwen4b.id, usage, stopReason: "stop", timestamp: i * 10 + 5 });
    }
    const extremePayload = toOpenAiPayload(qwen4b, normalizeContext({ systemPrompt: promptA, messages: multiTurnMessages, tools: appTools }), {}, true, 32_768);
    const extremeMsgs = extremePayload.messages as Array<{ role: string; content: string | null }>;
    assert.equal(extremeMsgs[0].role, "system");
    assert.equal(extremeMsgs[1].role, "user");
    assert.ok(extremeMsgs[1].content?.startsWith("[Earlier turns in this chat were trimmed"));
    for (let i = 1; i < extremeMsgs.length; i++) {
      if (extremeMsgs[i].role === "tool") {
        assert.ok(extremeMsgs[i - 1].role === "assistant" || extremeMsgs[i - 1].role === "tool", "tool message must never be orphaned");
      }
    }
    assert.ok(estimateOpenAiPayloadTokens(extremePayload) + Number(extremePayload.max_tokens) <= 32_768 + 64);

    // 4. Single-turn oversized trailing tool output trims via Pass 2/4 to fit 32K
    const singleHugeCtx = normalizeContext({
      systemPrompt: promptA,
      messages: [
        { role: "user", content: "Fetch all emails", timestamp: 1 },
        mkAssistantTool("single_1", "COMPOSIO_MULTI_EXECUTE_TOOL"),
        mkToolResult("single_1", "COMPOSIO_MULTI_EXECUTE_TOOL", "RAW_GMAIL_ITEM ".repeat(6500)),
      ],
      tools: appTools,
    });
    const singlePayload = toOpenAiPayload(qwen4b, singleHugeCtx, {}, true, 32_768);
    const singleMsgs = singlePayload.messages as Array<{ role: string; content: string | null }>;
    assert.ok(singleMsgs.at(-1)?.content?.includes("truncated to fit local model context"));
    assert.ok(estimateOpenAiPayloadTokens(singlePayload) + Number(singlePayload.max_tokens) <= 32_768 + 64);

    // 5. Hardware-matched local model recommendations across RAM, unified vs discrete VRAM, disk, and downloaded subsets
    const hw32 = makeHw(32, "metal");
    const hw24 = makeHw(24, "metal");
    const hw16 = makeHw(16, "metal");
    const hw8 = makeHw(8, "metal");
    const hw16Cpu = makeHw(16, "cpu");
    const hw4 = makeHw(4, "metal");

    assert.equal(recommendedLocalModelId(hw8), "qwen3.5-4b");
    assert.equal(recommendedLocalModelId(hw16), "qwen3-8b");
    assert.equal(recommendedLocalModelId(hw24), "qwen3-8b");
    assert.equal(recommendedLocalModelId(hw32), "qwen3-30b-a3b");
    assert.equal(recommendedLocalModelId(hw16Cpu), "qwen3.5-4b");
    assert.equal(recommendedLocalModelId(hw4), null);

    assert.deepEqual(assessLocalHardwareRecommendation(hw32), { recommendedId: "qwen3-30b-a3b", tier: "strong" });
    assert.deepEqual(assessLocalHardwareRecommendation(hw24), { recommendedId: "qwen3-8b", tier: "balanced" });
    assert.deepEqual(assessLocalHardwareRecommendation(hw16), { recommendedId: "qwen3-8b", tier: "balanced" });
    assert.deepEqual(assessLocalHardwareRecommendation(hw8), { recommendedId: "qwen3.5-4b", tier: "light" });
    assert.deepEqual(assessLocalHardwareRecommendation(hw16Cpu), { recommendedId: "qwen3.5-4b", tier: "cpu-only" });
    assert.deepEqual(assessLocalHardwareRecommendation(hw4), { recommendedId: null, tier: "unsupported" });

    // 24 GB Metal: 30B exists as tight fit while 8B/12B are recommended
    assert.equal(assessLocalModelFit(findLocalLlmSpec("qwen3-30b-a3b")!, hw24).compatibility, "tight");

    // Discrete GPU VRAM tiers
    const makeCuda = (ramGb: number, vramGb: number): HardwareProfile => ({
      platform: "linux",
      arch: "x64",
      cpuModel: "x86_64",
      cpuCores: 16,
      totalRamBytes: ramGb * GiB,
      freeRamBytes: Math.floor(ramGb * 0.7 * GiB),
      freeDiskBytes: 200 * GiB,
      accelerator: "cuda",
      gpuName: "NVIDIA GeForce RTX",
      vramBytes: vramGb * GiB,
      unifiedMemory: false,
    });
    const cuda32_8 = makeCuda(32, 8);
    assert.equal(recommendedLocalModelId(cuda32_8), "qwen3-8b");
    const fit30On8Vram = assessLocalModelFit(findLocalLlmSpec("qwen3-30b-a3b")!, cuda32_8);
    assert.equal(fit30On8Vram.compatibility, "tight");
    assert.match(fit30On8Vram.reason ?? "", /Exceeds GPU VRAM/i);

    assert.deepEqual(assessLocalHardwareRecommendation(makeCuda(32, 24)), { recommendedId: "qwen3-30b-a3b", tier: "strong" });
    assert.deepEqual(assessLocalHardwareRecommendation(makeCuda(16, 6)), { recommendedId: "qwen3.5-4b", tier: "light" });

    // Low free disk skips undownloaded 30B (~17.3 GB), but preserves it if already downloaded
    const hw32LowDisk: HardwareProfile = { ...hw32, freeDiskBytes: 10 * GiB };
    assert.equal(recommendedLocalModelId(hw32LowDisk), "qwen3-8b");
    assert.equal(recommendedLocalModelId(hw32LowDisk, { downloadedIds: new Set(["qwen3-30b-a3b"]) }), "qwen3-30b-a3b");

    // onlyDownloaded selects best capable downloaded model on that machine
    assert.equal(
      recommendedLocalModelId(hw16, { downloadedIds: new Set(["qwen3.5-4b", "qwen3-8b"]), onlyDownloaded: true }),
      "qwen3-8b",
    );
    assert.equal(
      recommendedLocalModelId(hw32, { downloadedIds: new Set(["qwen3.5-4b", "qwen3-30b-a3b"]), onlyDownloaded: true }),
      "qwen3-30b-a3b",
    );

    // Ordering for hardware: recommended match first, runnable before too-large
    const mkEntries = (hw: HardwareProfile, downloaded: string[] = []): LocalLlmModelStatus[] =>
      LOCAL_LLM_CATALOG.map((spec) => ({
        spec,
        downloaded: downloaded.includes(spec.id),
        downloading: false,
        downloadedBytes: downloaded.includes(spec.id) ? spec.size : 0,
        active: false,
        fit: assessLocalModelFit(spec, hw, { downloaded: downloaded.includes(spec.id) }),
      }));

    assert.equal(orderLocalModelsForHardware(mkEntries(hw32), hw32)[0].spec.id, "qwen3-30b-a3b");
    assert.equal(orderLocalModelsForHardware(mkEntries(hw32, ["qwen3.5-4b"]), hw32)[0].spec.id, "qwen3-30b-a3b");
    assert.equal(orderLocalModelsForHardware(mkEntries(hw16), hw16)[0].spec.id, "qwen3-8b");
    assert.equal(orderLocalModelsForHardware(mkEntries(hw8), hw8)[0].spec.id, "qwen3.5-4b");
    assert.equal(orderLocalModelsForHardware(mkEntries(hw16Cpu), hw16Cpu)[0].spec.id, "qwen3.5-4b");
    assert.equal(orderLocalModelsForHardware(mkEntries(hw8), hw8).at(-1)?.fit.compatibility, "too-large");

    // Backend listLocalInfo orders and marks the realistic hardware match `recommended: true`
    registerLocalModelsProvider();
    const localAdapter = getModelProvider("local")!;
    let mockStatus: LocalLlmStatus = {
      binaryAvailable: true,
      binaryPath: "/usr/local/bin/llama-server",
      hardware: hw32,
      models: mkEntries(hw32, ["qwen3.5-4b", "qwen3-30b-a3b"]),
    };
    const prevBroker = _setBrokerClientForTest({
      call: async (method: string) => {
        if (method === "localLlm.status") return mockStatus;
        throw new Error(`Unexpected broker method: ${method}`);
      },
    } as never);
    try {
      const info32Ready = await localAdapter.listInfo();
      assert.equal(info32Ready.status, "ready");
      assert.equal(info32Ready.models[0].id, "qwen3-30b-a3b");
      assert.equal(info32Ready.models[0].recommended, true);
      assert.equal(info32Ready.models[1].id, "qwen3.5-4b");
      assert.equal(info32Ready.models[1].recommended, false);

      mockStatus = {
        binaryAvailable: true,
        binaryPath: "/usr/local/bin/llama-server",
        hardware: hw32,
        models: mkEntries(hw32, ["qwen3.5-4b", "qwen3-8b"]),
      };
      const info32BestDl = await localAdapter.listInfo();
      assert.equal(info32BestDl.models[0].id, "qwen3-8b");
      assert.equal(info32BestDl.models[0].recommended, true);
      assert.equal(info32BestDl.models[1].recommended, false);

      mockStatus = {
        binaryAvailable: true,
        binaryPath: "/usr/local/bin/llama-server",
        hardware: hw16,
        models: mkEntries(hw16),
      };
      const info16NeedsSetup = await localAdapter.listInfo();
      assert.equal(info16NeedsSetup.status, "needs-setup");
      assert.equal(info16NeedsSetup.models[0].id, "qwen3-8b");
      assert.equal(info16NeedsSetup.models[0].recommended, true);
      assert.equal(info16NeedsSetup.models.slice(1).every((m) => !m.recommended), true);
    } finally {
      _setBrokerClientForTest(prevBroker);
    }
  });

  it("bounds Qwen thinking budgets, applies sampling defaults, tunes idle timeout, prioritizes chat over background calls, warms up via RPC, caches hardware probe, and stat-locks weights", async (t) => {
    const qwen4b = findLocalLlmSpec("qwen3.5-4b")!;
    const qwen8b = findLocalLlmSpec("qwen3-8b")!;
    const baseCtx: Context = {
      messages: [{ role: "user", content: "Hello", timestamp: 1 }],
    };
    const toolCtx: Context = {
      ...baseCtx,
      tools: [{ name: "ping", description: "Ping", parameters: { type: "object", properties: {} } as never }],
    };

    // 1. Distinct reasoning budgets across low / medium / high and tighter defaults for qwen3.5-4b
    const p4Low = toOpenAiPayload(qwen4b, baseCtx, { reasoning: "low" }, true);
    const p4Med = toOpenAiPayload(qwen4b, baseCtx, { reasoning: "medium" }, true);
    const p4High = toOpenAiPayload(qwen4b, baseCtx, { reasoning: "high" }, true);
    assert.equal(p4Low.reasoning_budget_tokens, 384);
    assert.equal(p4Med.reasoning_budget_tokens, 1024);
    assert.equal(p4High.reasoning_budget_tokens, 2560);
    assert.equal(typeof p4Med.reasoning_budget_message, "string");

    const p8Low = toOpenAiPayload(qwen8b, baseCtx, { reasoning: "low" }, true);
    const p8Med = toOpenAiPayload(qwen8b, baseCtx, { reasoning: "medium" }, true);
    const p8High = toOpenAiPayload(qwen8b, baseCtx, { reasoning: "high" }, true);
    assert.equal(p8Low.reasoning_budget_tokens, 512);
    assert.equal(p8Med.reasoning_budget_tokens, 1536);
    assert.equal(p8High.reasoning_budget_tokens, 4096);

    // Budget clamping for small maxTokens and explicit thinkingBudgets override
    const pSmall = toOpenAiPayload(qwen4b, baseCtx, { reasoning: "high", maxTokens: 64 }, true);
    assert.equal(pSmall.reasoning_budget_tokens, 32);
    const pOverride = toOpenAiPayload(qwen4b, baseCtx, { reasoning: "low", thinkingBudgets: { low: 200 } }, true);
    assert.equal(pOverride.reasoning_budget_tokens, 200);

    // reasoning: "off" omits budget fields
    const pOff = toOpenAiPayload(qwen4b, baseCtx, { reasoning: "off" }, true);
    assert.equal("reasoning_budget_tokens" in pOff, false);
    assert.equal("reasoning_budget_message" in pOff, false);

    // 2. Qwen sampling defaults when temperature is omitted vs preserved when explicit
    assert.equal(p4Med.temperature, 0.6);
    assert.equal(p4Med.top_p, 0.95);
    assert.equal(p4Med.top_k, 20);
    assert.equal(p4Med.min_p, 0);
    assert.equal(p4Med.presence_penalty, 0.2);

    const p4ThinkTools = toOpenAiPayload(qwen4b, toolCtx, { reasoning: "medium" }, true);
    assert.equal(p4ThinkTools.presence_penalty, 0.0);

    assert.equal(pOff.temperature, 0.7);
    assert.equal(pOff.top_p, 0.8);
    assert.equal(pOff.top_k, 20);
    assert.equal(pOff.min_p, 0);
    assert.equal(pOff.presence_penalty, 0.0);

    const pOffTools = toOpenAiPayload(qwen4b, toolCtx, { reasoning: "off" }, true);
    assert.equal(pOffTools.presence_penalty, 0.0);

    const pExplicitTemp = toOpenAiPayload(qwen4b, baseCtx, { reasoning: "medium", temperature: 0 }, true);
    assert.equal(pExplicitTemp.temperature, 0);
    assert.equal("top_p" in pExplicitTemp, false);
    assert.equal("top_k" in pExplicitTemp, false);
    assert.equal("presence_penalty" in pExplicitTemp, false);

    // 3. RAM-aware idle timeout
    assert.equal(resolveLocalIdleUnloadMs(qwen4b, makeHw(16, "metal")), 30 * 60_000);
    assert.equal(resolveLocalIdleUnloadMs(qwen4b, makeHw(8, "metal")), 15 * 60_000);
    assert.equal(resolveLocalIdleUnloadMs(qwen8b, makeHw(16, "metal")), 15 * 60_000);
    assert.equal(resolveLocalIdleUnloadMs(qwen8b, makeHw(24, "metal")), 30 * 60_000);

    // 4. Priority queue: interactive streamSimple runs ahead of queued background completeSimple
    const svcDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-prio-")));
    t.after(() => fs.rmSync(svcDir, { recursive: true, force: true }));
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const mock = await startUnixMockLlmServer(t, async (body, _req, res) => {
      const userMsg = (body.messages as Array<{ role: string; content: string }>).find((m) => m.role === "user")?.content ?? "";
      order.push(userMsg);
      if (userMsg === "holder") await firstGate;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    const service = new LocalLlmService(svcDir, () => assert.fail("unexpected download"), undefined, {
      testServer: async () => mock.handle,
    });
    t.after(() => service.shutdown());

    const pHolder = service.streamSimple(
      qwen4b.id,
      { messages: [{ role: "user", content: "holder", timestamp: 1 }] },
      {},
      () => undefined,
      new AbortController().signal,
    );
    const pLow = service.completeSimple(
      qwen4b.id,
      { messages: [{ role: "user", content: "bg-low", timestamp: 2 }] },
      {},
      new AbortController().signal,
    );
    const pHigh = service.streamSimple(
      qwen4b.id,
      { messages: [{ role: "user", content: "chat-high", timestamp: 3 }] },
      {},
      () => undefined,
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 40));
    releaseFirst();
    await Promise.all([pHolder, pLow, pHigh]);
    assert.deepEqual(order, ["holder", "chat-high", "bg-low"]);

    // 5. localLlm.warmup RPC starts warmup and cleans up cleanly on broker close
    let warmups = 0;
    const brokerDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-warmup-")));
    t.after(() => fs.rmSync(brokerDir, { recursive: true, force: true }));
    const warmMock = await startUnixMockLlmServer(t, (_body, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    const warmBroker = startTestBroker({
      dataDir: brokerDir,
      localLlmTestServer: async () => {
        warmups++;
        return warmMock.handle;
      },
    });
    try {
      const res1 = await warmBroker.client.call<{ started: boolean; active: boolean }>("localLlm.warmup", { modelId: qwen4b.id });
      assert.equal(res1.started, true);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(warmups, 1);
      const res2 = await warmBroker.client.call<{ started: boolean; active: boolean }>("localLlm.warmup", { modelId: qwen4b.id });
      assert.equal(res2.active, true);
      assert.equal(warmups, 1);
    } finally {
      await warmBroker.close();
    }

    // 6. inspectLocalHardware honors live os.totalmem() changes while reusing cached static probe
    const origTotalMem = os.totalmem;
    const totalMemMock = t.mock.method(os, "totalmem", () => 16 * GiB);
    try {
      const hwA = await inspectLocalHardware(svcDir);
      assert.equal(hwA.totalRamBytes, 16 * GiB);
      totalMemMock.mock.mockImplementation(() => 32 * GiB);
      const hwB = await inspectLocalHardware(svcDir);
      assert.equal(hwB.totalRamBytes, 32 * GiB);
      assert.equal(hwB.accelerator, hwA.accelerator);
      assert.equal(hwB.cpuModel, hwA.cpuModel);
    } finally {
      totalMemMock.mock.restore();
      assert.equal(os.totalmem, origTotalMem);
    }

    // 7. Weights stat-lock detects modification after initial verification
    const lockFile = path.join(svcDir, "weights.gguf");
    fs.writeFileSync(lockFile, "original-weights", { mode: 0o600 });
    const id = captureWeightsIdentity(lockFile);
    assert.ok(id);
    assert.equal(verifyWeightsUnchanged(lockFile, id), true);
    fs.writeFileSync(lockFile, "tampered-weights-bytes", { mode: 0o600 });
    assert.equal(verifyWeightsUnchanged(lockFile, id), false);

    // 8. local-models adapter aligns qwen3.5-4b contextWindow to 65536 on 16 GB+ hardware via listInfo/checkAuth
    registerLocalModelsProvider();
    const localAdapter = getModelProvider("local")!;
    const hw16 = makeHw(16, "metal");
    const hw8 = makeHw(8, "metal");
    let activeHw = hw16;
    let activeFake: FakeGuestChild | null = null;
    const capturedContexts: Array<Message[]> = [];
    const makeStatus = (hw: HardwareProfile): LocalLlmStatus => ({
      binaryAvailable: true,
      binaryPath: "/usr/local/bin/llama-server",
      hardware: hw,
      models: LOCAL_LLM_CATALOG.map((spec) => ({
        spec,
        downloaded: spec.id === qwen4b.id,
        downloading: false,
        downloadedBytes: spec.id === qwen4b.id ? spec.size : 0,
        active: false,
        fit: assessLocalModelFit(spec, hw, { downloaded: spec.id === qwen4b.id }),
      })),
    });
    const runContextProbe = async (chatId: string, hw: HardwareProfile) => {
      activeHw = hw;
      await localAdapter.listInfo();
      const chat: Chat = {
        id: chatId,
        title: chatId,
        projectId: null,
        model: { provider: "local", id: qwen4b.id },
        pinned: false,
        memoryPaused: true,
        createdAt: 1,
        updatedAt: 1,
        preview: "",
        privateSources: [],
        running: false,
        waiting: null,
      };
      const st = user(LOCAL_USER);
      st.chats.push(chat);
      st.messages[chat.id] = [];
      const bigToolText = "word ".repeat(18_000); // ~90K chars (~22.5K tokens)
      const tailText = "Recent summary detail. ".repeat(1_700); // ~39K chars (~9.8K tokens): past 8.2K tail on 32K, total ~32K < 39.3K on 64K
      st.transcripts[chat.id] = [
        { role: "user", content: "read big doc", timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc_big", name: "read_file", arguments: { path: "doc.txt" } }],
          api: "openai-completions",
          provider: "local",
          model: qwen4b.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "tc_big",
          toolName: "read_file",
          content: [{ type: "text", text: bigToolText }],
          isError: false,
          timestamp: 3,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: tailText }],
          api: "openai-completions",
          provider: "local",
          model: qwen4b.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: 4,
        },
      ] as Message[];
      const fake = new FakeGuestChild();
      fake.on("hostLine", (line: string) => {
        if (!line.startsWith("P{")) return;
        const frame = JSON.parse(line.slice(1)) as { op: string };
        if (frame.op === "start") {
          fake.sendFrame("P", { op: "user" });
          fake.sendFrame("P", { op: "generate" });
        } else if (frame.op === "reply") {
          fake.sendFrame("P", { op: "done" });
        }
      });
      fake.sendRaw("UNSWITCH-GUEST/1");
      activeFake = fake;
      const session = new RunSession(LOCAL_USER, chat, { provider: "local", id: qwen4b.id, name: qwen4b.name }, [
        {
          name: "search_tool_output",
          label: "Search output",
          description: "Search archived output",
          parameters: { type: "object", properties: { id: { type: "string" }, query: { type: "string" } } },
          running: () => "Searching",
          run: () => ({ text: "", summary: "ok" }),
        },
      ]);
      t.mock.method(session, "reviewModelDisclosure", async () => null);
      await localAdapter.runTurn(
        { session, setSteer: () => {}, refreshTools: async () => {} },
        { type: "prompt", content: "summarize", request: "summarize", voice: false },
        qwen4b.id,
      );
      return bigToolText;
    };

    const prevBrokerClient = _setBrokerClientForTest({
      call: async (method: string, params?: { context?: { messages?: Message[] } }) => {
        if (method === "localLlm.status") return makeStatus(activeHw);
        if (method === "llm.checkAuth") return { ready: true, auth: "local", hardware: activeHw };
        if (method === "llm.streamSimple") {
          capturedContexts.push(params?.context?.messages ?? []);
          return {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            api: "openai-completions",
            provider: "local",
            model: qwen4b.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          };
        }
        if (method === "llm.completeSimple") {
          return {
            role: "assistant",
            content: [{ type: "text", text: "summary" }],
            api: "openai-completions",
            provider: "local",
            model: qwen4b.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          };
        }
        throw new Error(`Unexpected broker method: ${method}`);
      },
      spawnSandboxed: async () => {
        if (!activeFake) throw new Error("missing activeFake");
        return activeFake;
      },
    } as never);
    try {
      const big16 = await runContextProbe("ctx-align-64k", hw16);
      const sent16Tool = capturedContexts[0]?.find((m) => m.role === "toolResult");
      assert.equal(
        sent16Tool?.role === "toolResult" && sent16Tool.content[0]?.type === "text" && sent16Tool.content[0].text === big16,
        true,
        "qwen3.5-4b on 16 GB+ must expose 65536 contextWindow so ~25K tokens are not masked prematurely",
      );

      await runContextProbe("ctx-align-32k", hw8);
      const sent8Tool = capturedContexts[1]?.find((m) => m.role === "toolResult");
      assert.equal(
        sent8Tool?.role === "toolResult" && sent8Tool.content[0]?.type === "text" && sent8Tool.content[0].text.includes("archived as"),
        true,
        "qwen3.5-4b on 8 GB must expose 32768 contextWindow and mask ~25K tokens at Tier 1",
      );
    } finally {
      _setBrokerClientForTest(prevBrokerClient);
    }
  });

  it("keeps the model loaded until a long reply ends, then unloads it when idle", { timeout: 20_000 }, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-idle-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    const mock = await startUnixMockLlmServer(t, async (_body, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk({ content: "slow " }));
      await new Promise((r) => setTimeout(r, 200));
      res.write(chunk({ content: "reply" }, "stop"));
      res.end("data: [DONE]\n\n");
    });
    let unloaded = 0;
    const service = new LocalLlmService(dir, () => assert.fail("unexpected download"), undefined, {
      testServer: async () => ({ ...mock.handle, close: () => { unloaded++; return mock.handle.close(); } }),
    });
    t.after(() => service.shutdown());
    const { id } = LOCAL_LLM_CATALOG[0]!;
    assert.equal((await service.warmupModel(id)).started, true);
    while (!service["active"]) await new Promise((r) => setTimeout(r, 5));
    service["active"].idleUnloadMs = 40;

    const reply = await service.streamSimple(id, { messages: [{ role: "user", content: "Hello", timestamp: 1 }] }, {}, () => undefined, new AbortController().signal);
    assert.equal(reply.errorMessage, undefined);
    assert.deepEqual(reply.content, [{ type: "text", text: "slow reply" }]);
    assert.equal(unloaded, 0);
    while (service["active"]) await new Promise((r) => setTimeout(r, 5));
    assert.equal(unloaded, 1);
  });

  it("says how a runner that crashed ended, and leaves nothing of it behind", { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-crash-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const service = new LocalLlmService(dir, () => assert.fail("unexpected download"));
    t.after(() => service.shutdown());
    const socketDir = path.join(dir, "socket");
    fs.mkdirSync(socketDir);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "pipe"] });
    t.after(() => child.kill("SIGKILL"));
    const server: NonNullable<LocalLlmService["active"]> = {
      spec: LOCAL_LLM_CATALOG[0]!, hardware: { ...makeHw(32, "cuda"), gpuDevice: "CUDA0" }, weightsPath: "", weightsIdentity: { dev: 0, ino: 0, size: 0, mtimeMs: 0, ctimeMs: 0, uid: 0 },
      socketPath: path.join(socketDir, "s.sock"), socketDir, child, stderrTail: [], exited: false,
      idleTimer: setTimeout(() => undefined, 0), idleUnloadMs: 60_000,
    };
    service["followRunner"](server, child);
    service["active"] = server;
    child.kill("SIGKILL");
    await once(child, "exit");
    assert.equal(service["active"], null);
    assert.match(server.exitError?.message ?? "", /SIGKILL/);
    assert.equal(await service["card"]["asked"]?.card, null, "after a crash on the graphics card, the next start uses the processor");
    assert.equal(fs.existsSync(socketDir), false);
  });

  it("leaves no model loaded when it is unloaded while it starts", { timeout: 20_000 }, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-unload-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const mock = await startUnixMockLlmServer(t, () => assert.fail("unexpected request"));
    let ready!: () => void;
    const starting = new Promise<void>((resolve) => { ready = resolve; });
    let asked = false;
    const service = new LocalLlmService(dir, () => assert.fail("unexpected download"), undefined, {
      testServer: async () => {
        asked = true;
        await starting;
        return mock.handle;
      },
    });
    t.after(() => service.shutdown());
    await service.warmupModel(LOCAL_LLM_CATALOG[0]!.id);
    while (!asked) await new Promise((r) => setTimeout(r, 5));
    const unloading = service.unload();
    setTimeout(ready, 20);
    await unloading;
    await service["startPromise"];
    assert.equal(service["active"], null);
  });

  describe("on an NVIDIA card", () => {
    const { gpuName: _name, ...computer } = makeHw(64);
    const found: HardwareProfile = {
      ...computer, platform: "linux", arch: "x64", accelerator: "cpu", unifiedMemory: false,
      unusedGpu: { name: "NVIDIA GeForce RTX 4090", reason: "setup" },
    };
    const card = { gpuDevice: "CUDA1", gpuName: "NVIDIA GeForce RTX 4090", vramBytes: 24_564 * 1024 ** 2 };
    const onCard = hardwareWithCard(found, card);
    const spec = LOCAL_LLM_CATALOG[0]!;

    function serviceWith(t: TestContext, testServer: LocalLlmTestServerFactory) {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-card-")));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const service = new LocalLlmService(dir, () => assert.fail("unexpected download"), undefined, { testServer });
      t.after(() => service.shutdown());
      return service;
    }

    it("uses the card with the most memory that the program lists", () => {
      const listed = [
        "Available devices:",
        "  CUDA0: NVIDIA GeForce GTX 1660 (6144 MiB, 5500 MiB free)",
        "  CUDA1: NVIDIA GeForce RTX 4090 (24564 MiB, 24210 MiB free)",
        "  BLAS: OpenBLAS (0 MiB, 0 MiB free)", "",
      ].join("\n");
      assert.deepEqual(largestCard(listed), card);
      for (const none of ["", "Available devices:\n", "Available devices:\n  (none)\n", "  BLAS: OpenBLAS (0 MiB, 0 MiB free)\n"]) {
        assert.equal(largestCard(none), null, none);
      }
      assert.equal(onCard.accelerator, "cuda");
      assert.equal(onCard.unusedGpu, undefined);
      assert.notEqual(assessLocalHardwareRecommendation(onCard).tier, "cpu-only");
    });

    it("counts a card that did not start as unused, and says why", () => {
      const without: HardwareProfile = { ...found, unusedGpu: { name: "NVIDIA GeForce RTX 4090", reason: "failed" } };
      assert.deepEqual(hardwareWithoutCard(onCard), without);
      assert.deepEqual(hardwareWithoutCard(found), without);
      const old: HardwareProfile = { ...found, unusedGpu: { name: "NVIDIA GeForce GTX 1080", reason: "old" } };
      assert.deepEqual(hardwareWithoutCard(old), old);
      assert.equal(assessLocalHardwareRecommendation(without).tier, "cpu-only");
    });

    it("tells the program which card to use, and lets it leave out what does not fit", () => {
      const args = buildLlamaServerArgs(spec, "/weights.gguf", "/tmp/s.sock", onCard);
      assert.equal(args[args.indexOf("--device") + 1], "CUDA1");
      assert.equal(args[args.indexOf("-ngl") + 1], "auto");
      const processor = buildLlamaServerArgs(spec, "/weights.gguf", "/tmp/s.sock", hardwareWithoutCard(onCard));
      assert.equal(processor.includes("--device"), false);
      assert.equal(processor[processor.indexOf("-ngl") + 1], "0");
    });

    it("finds the program only when it is complete and nobody else can change it", { skip: process.platform === "win32" }, (t) => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-cuda-")));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      assert.equal(locateCudaRunner(path.join(dir, "missing")), null);
      for (const name of CUDA_FILES) fs.writeFileSync(path.join(dir, name), "", { mode: name === "llama-server" ? 0o755 : 0o644 });
      assert.equal(locateCudaRunner(dir), path.join(dir, "llama-server"));
      const library = path.join(dir, "libcublas.so.13");
      fs.chmodSync(library, 0o666);
      assert.equal(locateCudaRunner(dir), null);
      fs.rmSync(library);
      assert.equal(locateCudaRunner(dir), null);
    });

    it("asks the program for its devices without a model", { skip: process.platform === "win32" }, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-devices-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      // Stands in for the program: it runs in the same sandbox, and answers with what it was asked.
      assert.equal(await listCudaDevices("/bin/echo", dir), "--list-devices\n");
    });

    it("runs the model on the processor when the card does not start, and leaves the card alone for a while", async (t) => {
      const mock = await startUnixMockLlmServer(t, () => assert.fail("unexpected request"));
      const tried: HardwareProfile[] = [];
      const service = serviceWith(t, async (_spec, hardware) => {
        tried.push(hardware);
        if (hardware.gpuDevice) throw new Error("CUDA error: out of memory");
        return mock.handle;
      });
      const server = await service["ensureRunning"](spec, onCard, new AbortController().signal);
      assert.deepEqual(tried.map((hardware) => hardware.accelerator), ["cuda", "cpu"]);
      assert.equal(server.hardware.accelerator, "cpu");
      assert.equal(service["active"], server);
      const paused = service["card"]["asked"]!;
      assert.equal(await paused.card, null);
      assert.ok(paused.askAgainAt > Date.now() + 5 * 60_000 && paused.askAgainAt < Date.now() + 15 * 60_000);
      // The next message uses the running server, whatever the computer's profile is by then.
      assert.equal(await service["ensureRunning"](spec, onCard, new AbortController().signal), server);
      assert.equal(tried.length, 2);
    });

    it("does not blame the card for a missing model or a cancelled start", async (t) => {
      const cancelled = new AbortController();
      for (const [signal, fail] of [
        [new AbortController().signal, () => new LocalLlmRequestError("missing", { errorType: "weights_unavailable", reasonCategory: "local_unavailable" })],
        [cancelled.signal, () => { cancelled.abort(); return new Error("cancelled"); }],
      ] as const) {
        let tries = 0;
        const service = serviceWith(t, async () => { tries++; throw fail(); });
        await assert.rejects(service["ensureRunning"](spec, onCard, signal));
        assert.equal(tries, 1);
        assert.equal(service["card"]["asked"], undefined);
      }
    });

    it("waits longer for a model that is being copied to the card", { skip: process.platform === "win32" }, async (t) => {
      const dir = fs.realpathSync(fs.mkdtempSync("/tmp/usw-local-load-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      let asked = 0;
      const health = http.createServer((_req, res) => { res.writeHead(++asked % 5 ? 503 : 200).end(); });
      const socketPath = path.join(dir, "s.sock");
      await new Promise<void>((resolve) => health.listen(socketPath, resolve));
      t.after(() => health.close());
      const service = serviceWith(t, () => assert.fail("unexpected start"));
      let now = Date.now();
      t.mock.method(Date, "now", () => (now += 30_000));
      const wait = (hardware: HardwareProfile) => service["waitHealthy"](
        { hardware, socketPath, exited: false, stderrTail: [] } as unknown as Parameters<LocalLlmService["waitHealthy"]>[0],
        new AbortController().signal,
      );
      await wait(onCard);
      assert.equal(asked, 5);
      await assert.rejects(wait(found), /Timed out/);
    });
  });

  it("pads reasoning budget message, preserves visible headroom, keeps intra-turn thinking, supports continue_final_message, parses cached_tokens, enforces stall timeout, and preempts low-priority calls", async (t) => {
    const qwen30b = findLocalLlmSpec("qwen3-30b-a3b")!;
    const baseUser: Message = { role: "user", content: "Summarize my emails", timestamp: 1 };
    const priorAssistant: Message = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "prior turn secret thought" },
        { type: "text", text: "Prior answer" },
      ],
      api: "openai-completions",
      provider: "local",
      model: qwen30b.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2,
    };
    const currUser: Message = { role: "user", content: "Now check unread", timestamp: 3 };
    const intraAssistant: Message = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I should call imap_mail_search next." },
        { type: "toolCall", id: "tc_mail", name: "imap_mail_search", arguments: { unread_only: true } },
      ],
      api: "openai-completions",
      provider: "local",
      model: qwen30b.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 4,
    };
    const toolRes: Message = {
      role: "toolResult",
      toolCallId: "tc_mail",
      toolName: "imap_mail_search",
      content: [{ type: "text", text: "UID 1 | From: alice@example.test | Subject: Hello" }],
      isError: false,
      timestamp: 5,
    };

    // 1. Newline-padded reasoning_budget_message + intra-turn reasoning_content preserved, prior turn stripped
    const intraPayload = toOpenAiPayload(
      qwen30b,
      { messages: [baseUser, priorAssistant, currUser, intraAssistant, toolRes] },
      { reasoning: "medium" },
      true,
    );
    assert.equal(String(intraPayload.reasoning_budget_message).startsWith("\n\n"), true);
    assert.equal(String(intraPayload.reasoning_budget_message).endsWith("\n"), true);
    const intraMsgs = intraPayload.messages as Array<{ role: string; reasoning_content?: string }>;
    assert.equal(intraMsgs[1].reasoning_content, undefined, "prior completed turn thinking must be stripped");
    assert.equal(intraMsgs[3].reasoning_content, "I should call imap_mail_search next.", "intra-turn thinking must be preserved");

    // 2. Guaranteed visible-output headroom under constrained maxTokens
    const tightPayload = toOpenAiPayload(qwen30b, { messages: [baseUser] }, { reasoning: "high", maxTokens: 2048 }, true);
    assert.equal(tightPayload.reasoning_budget_tokens, 1024, "thinking budget must reserve half of constrained 2048 maxTokens for visible text");

    // 3. continue_final_message disables thinking and sets add_generation_prompt: false
    const contPayload = toOpenAiPayload(
      qwen30b,
      {
        messages: [
          baseUser,
          {
            role: "assistant",
            content: [{ type: "text", text: "1. Amazon\nDate: 2026-12-" }],
            api: "openai-completions",
            provider: "local",
            model: qwen30b.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "length",
            timestamp: 6,
          },
        ],
      },
      { reasoning: "medium", samplingParams: { continue_final_message: true } },
      true,
    );
    assert.equal(contPayload.continue_final_message, true);
    assert.equal(contPayload.add_generation_prompt, false);
    assert.deepEqual(contPayload.chat_template_kwargs, { enable_thinking: false });
    assert.equal("reasoning_budget_tokens" in contPayload, false);

    // 4. cached_tokens mapped to usage.cacheRead and subtracted from usage.input
    const cacheMock = await startUnixMockLlmServer(t, (_body, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 20,
            total_tokens: 1020,
            prompt_tokens_details: { cached_tokens: 750 },
          },
          timings: { prompt_per_second: 120.5, predicted_per_second: 35.2 },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    const cacheReply = await streamLocalCompletionOverSocket({
      modelId: qwen30b.id,
      socketPath: cacheMock.handle.socketPath,
      payload: JSON.stringify({ model: qwen30b.id, messages: [{ role: "user", content: "hi" }], stream: true }),
      signal: new AbortController().signal,
      emitEvent: () => undefined,
      getServerErrorContext: () => ({ exited: false, stderrTail: [] }),
      onCompleteSuccess: () => undefined,
    });
    assert.equal(cacheReply.usage.cacheRead, 750);
    assert.equal(cacheReply.usage.input, 250);
    assert.equal(cacheReply.usage.output, 20);
    assert.equal(cacheReply.usage.totalTokens, 1020);

    // 5. Stall timeout rejects cleanly with response_timeout
    const stallMock = await startUnixMockLlmServer(t, (_body, _req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      // Hold connection open without sending any data chunk.
    });
    const stallReply = await streamLocalCompletionOverSocket({
      modelId: qwen30b.id,
      socketPath: stallMock.handle.socketPath,
      payload: JSON.stringify({ model: qwen30b.id, messages: [{ role: "user", content: "hang" }], stream: true }),
      signal: new AbortController().signal,
      emitEvent: () => undefined,
      getServerErrorContext: () => ({ exited: false, stderrTail: [] }),
      onCompleteSuccess: () => undefined,
      firstChunkTimeoutMs: 80,
      chunkTimeoutMs: 80,
    });
    assert.equal(stallReply.stopReason, "error");
    assert.equal(
      (stallReply as { streamDiagnostics?: SafeStreamDiagnostics }).streamDiagnostics?.errorType,
      "response_timeout",
    );

    // 6. Priority preemption: incoming high-priority streamSimple aborts an in-flight low-priority completeSimple
    const svcDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "usw-local-preempt-")));
    t.after(() => fs.rmSync(svcDir, { recursive: true, force: true }));
    let lowAbortedOnServer = false;
    let resolveLowStart!: () => void;
    const lowStarted = new Promise<void>((resolve) => { resolveLowStart = resolve; });
    let resolveLowClose!: () => void;
    const lowClosed = new Promise<void>((resolve) => { resolveLowClose = resolve; });
    const preemptMock = await startUnixMockLlmServer(t, (body, _req, res) => {
      const text = (body.messages as Array<{ role: string; content: string }>).find((m) => m.role === "user")?.content ?? "";
      if (text === "slow-bg") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        res.on("close", () => {
          if (!res.writableEnded) {
            lowAbortedOnServer = true;
            resolveLowClose();
          }
        });
        resolveLowStart();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "fast-reply" }, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    const service = new LocalLlmService(svcDir, () => assert.fail("unexpected download"), undefined, {
      testServer: async () => preemptMock.handle,
    });
    t.after(() => service.shutdown());

    const lowPromise = service.completeSimple(
      qwen30b.id,
      { messages: [{ role: "user", content: "slow-bg", timestamp: 1 }] },
      {},
      new AbortController().signal,
    );
    await Promise.race([lowStarted, new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("Background request did not reach the server")), 5000).unref();
    })]);
    const highReply = await service.streamSimple(
      qwen30b.id,
      { messages: [{ role: "user", content: "urgent-chat", timestamp: 2 }] },
      {},
      () => undefined,
      new AbortController().signal,
    );
    const lowReply = await lowPromise;
    await Promise.race([lowClosed, new Promise((r) => setTimeout(r, 5000).unref())]);
    assert.equal(lowReply.stopReason, "aborted");
    assert.equal(lowAbortedOnServer, true);
    assert.equal(highReply.stopReason, "stop");
  });

  it("auto-continues truncated local replies, recovers empty thinking-only length stops, marks persistent truncation, re-resolves contextWindow after checkAuth, and returns actionable tool errors", async (t) => {
    const qwen4b = findLocalLlmSpec("qwen3.5-4b")!;
    const makeReply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"], output = 10): AssistantMessage => ({
      role: "assistant",
      content,
      api: "openai-completions",
      provider: "local",
      model: qwen4b.id,
      usage: { input: 50, output, cacheRead: 0, cacheWrite: 0, totalTokens: 50 + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason,
      timestamp: Date.now(),
    });
    const streamOf = (msg: AssistantMessage) => {
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        s.push({ type: "start", partial: { ...msg, content: [] } });
        for (let i = 0; i < msg.content.length; i++) {
          const b = msg.content[i];
          if (b.type === "text" && b.text) s.push({ type: "text_delta", contentIndex: i, delta: b.text, partial: msg });
        }
        s.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : msg.stopReason === "length" ? "length" : "stop", message: msg });
        s.end(msg);
      });
      return s;
    };

    const runWithFake = async (opts: {
      chatId: string;
      streamResponses: AssistantMessage[];
      hardwareReady?: boolean;
      toolCatalog?: ToolCatalog;
      specs?: ConstructorParameters<typeof RunSession>[3];
    }) => {
      resetUser(LOCAL_USER);
      const chat: Chat = {
        id: opts.chatId,
        title: opts.chatId,
        projectId: null,
        model: { provider: "local", id: qwen4b.id },
        pinned: false,
        memoryPaused: true,
        createdAt: 1,
        updatedAt: 1,
        preview: "",
        privateSources: [],
        running: false,
        waiting: null,
      };
      const st = user(LOCAL_USER);
      st.chats.push(chat);
      st.messages[chat.id] = [];
      let callIdx = 0;
      const seenOptions: Array<Record<string, unknown>> = [];
      const seenContexts: Context[] = [];
      let hwResolved = Boolean(opts.hardwareReady);
      const fake = new FakeGuestChild();
      fake.on("hostLine", (line: string) => {
        if (!line.startsWith("P{")) return;
        const frame = JSON.parse(line.slice(1)) as { op: string; value?: AssistantMessage };
        if (frame.op === "start") {
          fake.sendFrame("P", { op: "user" });
          fake.sendFrame("P", { op: "generate" });
        } else if (frame.op === "reply") {
          const toolCall = frame.value?.content?.find((b) => b.type === "toolCall");
          if (toolCall && toolCall.type === "toolCall") {
            fake.sendFrame("P", { op: "tool", id: toolCall.id });
          } else {
            fake.sendFrame("P", { op: "done" });
          }
        }
      });
      fake.sendRaw("UNSWITCH-GUEST/1");
      const prevBroker = _setBrokerClientForTest({
        spawnSandboxed: async () => fake,
      } as never);
      const session = new RunSession(LOCAL_USER, chat, { provider: "local", id: qwen4b.id, name: qwen4b.name }, opts.specs ?? []);
      if (opts.toolCatalog) session.toolCatalog = opts.toolCatalog;
      t.mock.method(session, "reviewModelDisclosure", async () => null);
      const observedWindows: number[] = [];
      const deps: PiRunnerDeps = {
        identity: APP_IDENTITY,
        resolveModel: () => ({
          id: qwen4b.id,
          name: qwen4b.name,
          api: "openai-completions",
          provider: "local",
          baseUrl: "http://local.unswitch.invalid",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: true,
          contextWindow: hwResolved ? 65_536 : 32_768,
          maxTokens: 8_192,
        }),
        checkAuth: async () => {
          hwResolved = true;
          return true;
        },
        isOAuth: async () => false,
        streamFn: (m, ctx, o) => {
          observedWindows.push(m.contextWindow);
          seenOptions.push((o ?? {}) as Record<string, unknown>);
          seenContexts.push(ctx);
          const msg = opts.streamResponses[callIdx++] ?? makeReply([{ type: "text", text: "done" }], "stop");
          return streamOf(msg);
        },
      };
      try {
        const res = await runPiTurn(
          deps,
          "local",
          qwen4b.id,
          { session, setSteer: () => {}, refreshTools: async () => {} },
          { type: "prompt", content: "Summarize my unread emails", request: "Summarize my unread emails", voice: false },
        );
        return { res, session, seenOptions, seenContexts, observedWindows, transcript: st.transcripts[chat.id] as Message[] };
      } finally {
        _setBrokerClientForTest(prevBroker);
      }
    };

    // 1. Auto-continues mid-date truncated reply seamlessly into one text part (and re-resolves contextWindow to 65536)
    const cont = await runWithFake({
      chatId: "local-autocont-ok",
      streamResponses: [
        makeReply([{ type: "text", text: "1. Amazon Locker\nDate: 2026-12-" }], "length", 100),
        makeReply([{ type: "text", text: "18 (unread)" }], "stop", 20),
      ],
    });
    assert.equal(cont.res.failure, null);
    assert.equal(cont.observedWindows[0], 65_536, "model must be re-resolved after checkAuth populates hardware");
    assert.equal(cont.session.current.truncated, undefined);
    assert.equal(cont.session.spokenText(), "1. Amazon Locker\nDate: 2026-12-18 (unread)");
    assert.deepEqual(cont.seenOptions[1].samplingParams, { continue_final_message: true });
    assert.equal(cont.seenOptions[1].reasoning, undefined);

    // 2. Marks message.truncated = true when still hitting length after max continuations
    const stillTrunc = await runWithFake({
      chatId: "local-autocont-max",
      streamResponses: [
        makeReply([{ type: "text", text: "Part 1 " }], "length"),
        makeReply([{ type: "text", text: "Part 2 " }], "length"),
        makeReply([{ type: "text", text: "Part 3" }], "length"),
      ],
    });
    assert.equal(stillTrunc.session.current.truncated, true);
    assert.equal(stillTrunc.session.spokenText(), "Part 1 Part 2 Part 3");
    assert.equal(stillTrunc.seenOptions.length, 3);

    // 3. Recovers empty visible text exhausted inside thinking by retrying once with reasoning off
    const emptyThink = await runWithFake({
      chatId: "local-empty-think",
      streamResponses: [
        makeReply([{ type: "thinking", thinking: "looping forever..." }], "length"),
        makeReply([{ type: "text", text: "Here are your unread emails." }], "stop"),
      ],
    });
    assert.equal(emptyThink.session.current.truncated, undefined);
    assert.equal(emptyThink.session.spokenText(), "Here are your unread emails.");
    assert.equal(emptyThink.seenOptions[1].reasoning, undefined);

    // 4. Actionable error for unloaded ToolCatalog tool (names the exact load_tools group)
    const deferredCatalog = new ToolCatalog("Hello", { localModel: true });
    const unloaded = await runWithFake({
      chatId: "local-unloaded-tool",
      toolCatalog: deferredCatalog,
      specs: [
        {
          name: "imap_mail_search",
          label: "Search mail",
          description: "Search mail",
          parameters: { type: "object", properties: {} },
          running: () => "Searching",
          run: () => ({ text: "ok", summary: "ok" }),
        },
      ],
      streamResponses: [
        makeReply([{ type: "toolCall", id: "tc_u", name: "imap_mail_search", arguments: {} }], "toolUse"),
        makeReply([{ type: "text", text: "Got it." }], "stop"),
      ],
    });
    const unloadedToolRes = unloaded.transcript.find((m) => m.role === "toolResult");
    assert.ok(unloadedToolRes && unloadedToolRes.role === "toolResult");
    assert.equal(unloadedToolRes.content[0]?.type, "text");
    assert.match(unloadedToolRes.content[0].type === "text" ? unloadedToolRes.content[0].text : "", /load_tools.*"mail"/);

    // 5. Actionable validation error names missing field without echoing raw argument dumps
    const badArgs = await runWithFake({
      chatId: "local-bad-args",
      specs: [
        {
          name: "fetch_item",
          label: "Fetch item",
          description: "Fetch item",
          parameters: { type: "object", properties: { item_id: { type: "string" } }, required: ["item_id"] },
          running: () => "Fetching",
          run: () => ({ text: "ok", summary: "ok" }),
        },
      ],
      streamResponses: [
        makeReply([{ type: "toolCall", id: "tc_b", name: "fetch_item", arguments: { wrong: "SECRET_DUMP_VALUE" } }], "toolUse"),
        makeReply([{ type: "text", text: "Fixed." }], "stop"),
      ],
    });
    const badArgsRes = badArgs.transcript.find((m) => m.role === "toolResult");
    assert.ok(badArgsRes && badArgsRes.role === "toolResult" && badArgsRes.content[0]?.type === "text");
    const badArgsText = badArgsRes.content[0].type === "text" ? badArgsRes.content[0].text : "";
    assert.match(badArgsText, /item_id/);
    assert.equal(badArgsText.includes("SECRET_DUMP_VALUE"), false);
  });

  it("slims local system prompt (no online_ocr) and defers heavy memory and mail-action schemas on local models", async () => {
    resetUser(LOCAL_USER);
    registerBuiltInPlugins();
    registerDirectConnectors();
    const state = user(LOCAL_USER);
    for (const c of state.connections) {
      if (c.app === "imap-mail") c.state = "ready";
    }
    const chat: Chat = {
      id: "chat-local-slim",
      title: "Local slim",
      projectId: null,
      model: { provider: "local", id: "qwen3-30b-a3b" },
      pinned: false,
      memoryPaused: false,
      createdAt: 1,
      updatedAt: 1,
      preview: "",
      privateSources: [],
      running: false,
      waiting: null,
    };
    const cloudPrompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] });
    const localPrompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] }, { localModel: true });
    assert.match(cloudPrompt, /online_ocr=true/);
    assert.equal(localPrompt.includes("online_ocr=true"), false, "local prompt must omit online_ocr guidance");
    assert.ok(
      localPrompt.length < cloudPrompt.length * 0.65,
      `expected local prompt (${localPrompt.length}) to be significantly smaller than cloud prompt (${cloudPrompt.length})`,
    );

    const specs = new Map((await toolsFor(LOCAL_USER, chat)).map((s) => [s.name, s]));
    const localCatalog = new ToolCatalog("Summarize my unread emails", { localModel: true });
    localCatalog.install(specs);
    assert.equal(localCatalog.visible("imap_mail_search"), true);
    assert.equal(localCatalog.visible("imap_mail_read"), true);
    assert.equal(localCatalog.visible("recall"), true);
    assert.equal(localCatalog.visible("imap_mail_send"), false);
    assert.equal(localCatalog.visible("imap_mail_delete_message"), false);
    assert.equal(localCatalog.visible("remember"), false);
    assert.equal(localCatalog.visible("suggest_memory"), false);
    assert.equal(localCatalog.groupForTool("remember"), "memory_map");
    assert.equal(localCatalog.groupForTool("imap_mail_send"), "mail_actions");
  });
});
