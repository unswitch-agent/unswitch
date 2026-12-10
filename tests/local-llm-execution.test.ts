import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { normalizeContext, type Context, type Message } from "@earendil-works/pi-ai";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { getModelProvider } from "../server/core/providers.ts";
import { explainVerifyFailure, friendlyRunError } from "../server/engine/errors.ts";
import type { SafeStreamDiagnostics } from "../server/models/stream-errors.ts";
import { registerLocalModelsProvider } from "../server/engine/local-models.ts";
import { brokerStreamSimple } from "../server/engine/models.ts";
import { runPiTurn, type PiRunnerDeps } from "../server/engine/pi-runner.ts";
import { APP_IDENTITY } from "../server/models/pi-models.ts";
import { buildSystemPrompt, buildTurnContext } from "../server/engine/prompt.ts";
import { RunSession, type SystemPromptSection } from "../server/engine/session.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import {
  buildLlamaServerArgs,
  estimateOpenAiPayloadTokens,
  extractLocalLlmErrorDiagnostics,
  resolveLocalContextSize,
  toOpenAiPayload,
} from "../server/local-llm/service.ts";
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
import type { Chat, ModelInfo } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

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
    assert.ok(metalArgs.includes("--jinja"));
    assert.ok(metalArgs.includes("--no-webui"));

    const cpuArgs = buildLlamaServerArgs(qwen4b, "/weights.gguf", "/tmp/s.sock", hwCpu);
    assert.equal(cpuArgs[cpuArgs.indexOf("-ngl") + 1], "0");
    assert.equal(cpuArgs[cpuArgs.indexOf("-fa") + 1], "auto");
    assert.equal(cpuArgs.includes("-ctk"), false);
    assert.equal(cpuArgs.includes("-ctv"), false);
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
              tool_calls: [{ index: 0, id: "tc_cat_1", type: "function", function: { name: "connector_catalog", arguments: '{"app":"gmail"}' } }],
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
});
