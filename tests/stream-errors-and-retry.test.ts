import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { completeOnce, getModelProvider, ModelConsentRequired, registerModelProvider } from "../server/core/providers.ts";
import { explainVerifyFailure, friendlyRunError } from "../server/engine/errors.ts";
import { classifyFailure, signInAttention, signInSettled } from "../server/engine/renewal.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { runPiTurn, type PiRunnerDeps } from "../server/engine/pi-runner.ts";
import { onRunCompleted, retry, sendMessage } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import {
  createStreamDiagnosticsCollector,
  enrichStreamErrorMessage,
  isRetryableProviderStreamError,
  parseStreamErrorDiagnostics,
  toSafeStreamDiagnostics,
  type SafeStreamDiagnostics,
} from "../server/models/stream-errors.ts";
import { LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import type { Chat, ChatMessage, ModelInfo, ScheduledTask, ServerEvent } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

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

const TEST_MODEL_INFO: ModelInfo = {
  provider: "openrouter",
  id: "google/gemini-4-neon",
  name: "Google: Gemini 4 Neon",
};

function makeChat(id: string, extra: Partial<Chat> = {}): Chat {
  const chat: Chat = {
    id,
    title: id,
    projectId: null,
    model: { provider: TEST_MODEL_INFO.provider, id: TEST_MODEL_INFO.id },
    pinned: false,
    memoryPaused: true,
    createdAt: 1,
    updatedAt: 1,
    preview: "",
    running: false,
    waiting: null,
    privateSources: [],
    ...extra,
  };
  const state = user(LOCAL_USER);
  state.chats.push(chat);
  state.messages[id] = [];
  return chat;
}

function makeSimplePiStream(opts: {
  deltas?: string[];
  message: Partial<AssistantMessage> & { stopReason: Exclude<AssistantMessage["stopReason"], "pending"> };
}) {
  const stream = createAssistantMessageEventStream();
  const fullMessage: AssistantMessage = {
    role: "assistant",
    content: opts.message.content ?? [],
    api: "openai-completions",
    provider: "openrouter",
    model: "google/gemini-4-neon",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
    ...opts.message,
  };
  const stopReason = opts.message.stopReason;
  queueMicrotask(() => {
    for (const delta of opts.deltas ?? []) {
      stream.push({ type: "text_delta", contentIndex: 0, delta, partial: fullMessage });
    }
    if (stopReason === "error" || stopReason === "aborted") {
      stream.push({ type: "error", reason: stopReason, error: fullMessage });
    } else {
      stream.push({ type: "done", reason: stopReason, message: fullMessage });
    }
  });
  return stream;
}

describe("Mid-stream provider errors: diagnostics, retry, plain wording, and server retry", () => {
  it("collects OpenRouter SSE diagnostics, enriches errorMessage idempotently, classifies retryability, and explains errors plainly", () => {
    const { diagnostics, onProviderStreamEvent } = createStreamDiagnosticsCollector();
    onProviderStreamEvent({
      id: "gen-123",
      provider: "Google",
      model: "google/gemini-4-neon",
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: "error",
          native_finish_reason: "MALFORMED_FUNCTION_CALL",
          error: {
            code: 500,
            message: "Function call parsing failed",
            metadata: { error_type: "provider_unavailable", provider_name: "Google" },
          },
        },
      ],
    });

    assert.equal(diagnostics.upstreamProvider, "Google");
    assert.equal(diagnostics.routedModel, "google/gemini-4-neon");
    assert.equal(diagnostics.responseId, "gen-123");
    assert.equal(diagnostics.finishReason, "error");
    assert.equal(diagnostics.nativeFinishReason, "MALFORMED_FUNCTION_CALL");
    assert.equal(diagnostics.errorCode, "500");
    assert.equal(diagnostics.errorType, "provider_unavailable");
    assert.equal(diagnostics.reasonCategory, "malformed_tool");

    const erroredMsg = {
      stopReason: "error",
      errorMessage: "Provider finish_reason: error",
      model: "google/gemini-4-neon",
    };
    const first = enrichStreamErrorMessage(erroredMsg, diagnostics);
    const second = enrichStreamErrorMessage(erroredMsg, diagnostics);
    assert.equal(first, second, "enrichStreamErrorMessage must be idempotent");
    assert.match(first ?? "", /^Provider finish_reason: error/);
    assert.match(first ?? "", /code: 500/);
    assert.match(first ?? "", /error_type: provider_unavailable/);
    assert.match(first ?? "", /native_finish_reason: MALFORMED_FUNCTION_CALL/);
    assert.match(first ?? "", /upstream: Google/);
    assert.match(first ?? "", /ref: gen-123/);
    assert.ok(!first?.includes("routed_model:"), "same model id should not emit routed_model tag");
    assert.equal(
      (erroredMsg as { streamDiagnostics?: SafeStreamDiagnostics }).streamDiagnostics?.responseId,
      "gen-123",
    );

    const parsed = parseStreamErrorDiagnostics(first ?? "");
    assert.equal(parsed.finishReason, "error");
    assert.equal(parsed.nativeFinishReason, "MALFORMED_FUNCTION_CALL");
    assert.equal(parsed.upstreamProvider, "Google");
    assert.equal(parsed.errorCode, "500");
    assert.equal(parsed.errorType, "provider_unavailable");
    assert.equal(parsed.responseId, "gen-123");
    assert.equal(parsed.reasonCategory, "malformed_tool");

    // Non-error messages must never be mutated.
    const okMsg = { stopReason: "stop", errorMessage: undefined, model: "google/gemini-4-neon" };
    assert.equal(enrichStreamErrorMessage(okMsg, diagnostics), undefined);
    assert.equal(okMsg.errorMessage, undefined);

    // Retryability matrix
    for (const retryable of [
      "Provider finish_reason: error",
      "Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL, upstream: Google)",
      "Provider finish_reason: network_error",
      "Stream ended without finish_reason",
      "Provider stopped with: error (server error)",
      "Provider returned an error stop reason",
    ]) {
      assert.equal(isRetryableProviderStreamError(retryable), true, `expected retryable: ${retryable}`);
    }
    for (const nonRetryable of [
      "",
      "Provider finish_reason: content_filter",
      "Provider finish_reason: error (native_finish_reason: SAFETY, upstream: Google)",
      "Provider finish_reason: error — Content blocked; error_type: moderation",
      "Provider finish_reason: error — 429: Rate limit exceeded",
      "Provider finish_reason: error — 401: Unauthorized",
      "Provider finish_reason: error — 404: No endpoints found matching your data policy (Zero Data Retention)",
      "Provider finish_reason: error — context_length_exceeded",
      "Request was aborted",
      "upstream overloaded",
      "unexpected upstream 599 glitch",
    ]) {
      assert.equal(isRetryableProviderStreamError(nonRetryable), false, `expected non-retryable: ${nonRetryable}`);
    }

    // Friendly UI error messages
    const bare = friendlyRunError("OpenRouter", "Provider finish_reason: error");
    assert.equal(bare.title, "The model failed mid-response");
    assert.equal(bare.action, "retry");
    assert.match(bare.detail, /upstream provider error mid-response/i);

    const malformed = friendlyRunError(
      "OpenRouter",
      "Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL, upstream: Google)",
    );
    assert.equal(malformed.title, "The model generated an invalid tool call");
    assert.match(malformed.detail, /Google/);
    assert.match(malformed.detail, /MALFORMED_FUNCTION_CALL/);

    const safety = friendlyRunError(
      "OpenRouter",
      "Provider finish_reason: error (native_finish_reason: SAFETY, upstream: Google)",
    );
    assert.equal(safety.title, "The model blocked this response");
    assert.match(safety.detail, /SAFETY/);

    assert.equal(friendlyRunError("OpenRouter", "Provider finish_reason: content_filter").title, "The model blocked this response");
    assert.equal(friendlyRunError("OpenRouter", "Provider finish_reason: network_error").title, "The model response was interrupted");
    assert.equal(friendlyRunError("OpenRouter", "Stream ended without finish_reason").title, "The model response was interrupted");

    const midStream502 = friendlyRunError(
      "OpenRouter",
      "Provider finish_reason: error — 502: Upstream provider failed (upstream: Google)",
    );
    assert.equal(midStream502.title, "The model failed mid-response");
    assert.match(midStream502.detail, /Google/);
    assert.match(midStream502.detail, /code 502/);
    assert.doesNotMatch(midStream502.detail, /Upstream provider failed/);

    const midStream500Malformed = friendlyRunError(
      "OpenRouter",
      "Provider finish_reason: error — 500: Function call parsing failed (native_finish_reason: MALFORMED_FUNCTION_CALL, upstream: Google)",
    );
    assert.equal(midStream500Malformed.title, "The model generated an invalid tool call");

    const rateLimited = friendlyRunError("OpenRouter", "Provider finish_reason: error — 429: Rate limit exceeded (upstream: Google)");
    assert.equal(rateLimited.title, "The model account cannot answer right now");
    assert.equal(rateLimited.action, "model-settings");

    const zdr = friendlyRunError(
      "OpenRouter",
      "Provider finish_reason: error — 404: No endpoints found matching your data policy (Zero Data Retention)",
    );
    assert.equal(zdr.title, "No Zero Data Retention endpoint available");
    assert.equal(zdr.action, "model-settings");

    // Verify failure explanations
    assert.equal(explainVerifyFailure("OpenRouter", "Gemini 4 Neon", "Provider finish_reason: error").problem, "OpenRouter stopped mid-response.");
    assert.equal(explainVerifyFailure("OpenRouter", "Gemini 4 Neon", "Provider finish_reason: network_error").problem, "OpenRouter stopped mid-response.");
    assert.equal(explainVerifyFailure("OpenRouter", "Gemini 4 Neon", "Stream ended without finish_reason").problem, "OpenRouter stopped mid-response.");
    assert.equal(explainVerifyFailure("OpenRouter", "Gemini 4 Neon", "Provider finish_reason: content_filter").problem, "Gemini 4 Neon blocked the verification response.");

    // HTTP 400 vs 401/403 and localOnly non-key error messages
    assert.equal(classifyFailure("HTTP 400 Bad Request"), "other");
    assert.equal(classifyFailure("HTTP 401 Unauthorized"), "refused");
    assert.equal(classifyFailure("HTTP 403 Forbidden"), "refused");
    assert.equal(classifyFailure("HTTP 400 invalid_grant"), "refused");

    const vision400 = friendlyRunError("OpenRouter", "400 The selected model does not support image_url input.");
    assert.equal(vision400.title, "The model does not accept images here");
    assert.doesNotMatch(vision400.detail, /saved key/i);

    const ctx400 = friendlyRunError("OpenRouter", "400 context_length_exceeded");
    assert.equal(ctx400.title, "This conversation is too long for one reply");
    assert.doesNotMatch(ctx400.detail, /saved key/i);

    for (const localRaw of [
      "HTTP 400 Bad Request",
      "HTTP 401 Unauthorized",
      "HTTP 403 Forbidden",
      "Operation not permitted: permission denied",
      "connect ECONNREFUSED /tmp/s.sock",
      'Local LLM returned HTTP 400: {"error":{"code":400,"message":"request exceeds the available context size","type":"exceed_context_size_error"}}',
      "Local LLM server exited with status 1",
    ]) {
      const localErr = friendlyRunError("Local LLM", localRaw, undefined, { localOnly: true });
      assert.doesNotMatch(localErr.title + " " + localErr.detail, /key|internet/i, `Local LLM error must never mention key/internet for: ${localRaw}`);
    }
  });

  it("broker llm.streamSimple and llm.completeSimple capture SSE stream diagnostics and strip caller-supplied onProviderStreamEvent", async (t) => {
    const harness = startTestBroker();
    t.after(() => harness.close());
    await harness.vault.writeSecret("openrouter", "sk-or-test-key");

    const piModels = (
      harness.broker as unknown as {
        piModels: {
          getModel: (providerId: string, modelId: string) => unknown;
          completeSimple: (model: unknown, ctx: unknown, opts: Record<string, unknown>) => Promise<AssistantMessage>;
          streamSimple: (model: unknown, ctx: unknown, opts: Record<string, unknown>) => ReturnType<typeof createAssistantMessageEventStream>;
        };
      }
    ).piModels;

    t.mock.method(piModels, "getModel", (providerId: string, modelId: string) => ({
      id: modelId,
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://openrouter.ai/api/v1",
      maxTokens: 4096,
      reasoning: true,
    }));

    let callerHookRan = false;
    t.mock.method(piModels, "streamSimple", (_m: unknown, _ctx: unknown, opts: Record<string, unknown>) => {
      const hook = opts.onProviderStreamEvent as ((chunk: unknown, model: unknown) => void) | undefined;
      assert.equal(typeof hook, "function", "broker must inject onProviderStreamEvent");
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        hook?.(
          {
            id: "gen-stream-1",
            provider: "Google",
            model: "google/gemini-4-neon",
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: "error",
                native_finish_reason: "MALFORMED_FUNCTION_CALL",
                error: { code: 502, message: "Upstream provider failed", metadata: { error_type: "provider_unavailable" } },
              },
            ],
          },
          _m,
        );
        const errMsg: AssistantMessage = {
          role: "assistant",
          content: [],
          api: "openai-completions",
          provider: "openrouter",
          model: "google/gemini-4-neon",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error",
          errorMessage: "Provider finish_reason: error",
          timestamp: Date.now(),
        };
        stream.push({ type: "error", reason: "error", error: errMsg });
      });
      return stream;
    });

    const streamEvents: AssistantMessageEvent[] = [];
    const finalStreamed = await harness.client.call<AssistantMessage>(
      "llm.streamSimple",
      {
        providerId: "openrouter",
        modelId: "google/gemini-4-neon",
        context: { messages: [] },
        options: {
          onProviderStreamEvent: () => {
            callerHookRan = true;
          },
        },
      },
      {
        onEvent: (ev) => {
          streamEvents.push(ev as AssistantMessageEvent);
        },
      },
    );

    assert.equal(callerHookRan, false, "caller-supplied onProviderStreamEvent must be stripped");
    const streamedErr = streamEvents.find((e) => e.type === "error");
    assert.ok(streamedErr && streamedErr.type === "error");
    assert.match(streamedErr.error.errorMessage ?? "", /^Provider finish_reason: error/);
    assert.match(streamedErr.error.errorMessage ?? "", /code: 502/);
    assert.match(streamedErr.error.errorMessage ?? "", /error_type: provider_unavailable/);
    assert.match(streamedErr.error.errorMessage ?? "", /native_finish_reason: MALFORMED_FUNCTION_CALL/);
    assert.match(streamedErr.error.errorMessage ?? "", /upstream: Google/);
    assert.match(streamedErr.error.errorMessage ?? "", /ref: gen-stream-1/);
    assert.doesNotMatch(streamedErr.error.errorMessage ?? "", /Upstream provider failed/);
    assert.equal(finalStreamed.errorMessage, streamedErr.error.errorMessage);

    // Also verify llm.completeSimple enriches errors when stream chunk metadata was observed.
    t.mock.method(piModels, "completeSimple", async (_m: unknown, _ctx: unknown, opts: Record<string, unknown>) => {
      const hook = opts.onProviderStreamEvent as ((chunk: unknown, model: unknown) => void) | undefined;
      hook?.(
        {
          provider: "Google",
          model: "google/gemini-4-neon",
          choices: [{ index: 0, finish_reason: "error", native_finish_reason: "SAFETY" }],
        },
        _m,
      );
      return {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "openrouter",
        model: "google/gemini-4-neon",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "error",
        errorMessage: "Provider finish_reason: error",
        timestamp: Date.now(),
      } as AssistantMessage;
    });

    const completed = await harness.client.call<AssistantMessage>("llm.completeSimple", {
      providerId: "openrouter",
      modelId: "google/gemini-4-neon",
      context: { messages: [] },
      options: {
        onProviderStreamEvent: () => {
          callerHookRan = true;
        },
      },
    });
    assert.equal(callerHookRan, false);
    assert.match(completed.errorMessage ?? "", /native_finish_reason: SAFETY/);
    assert.match(completed.errorMessage ?? "", /upstream: Google/);
  });

  it("runPiTurn auto-retries transient mid-stream errors when silent, guards partial output/toolCalls, and blocks retry on revoked consent", async (t) => {
    const broker = startTestBroker();
    t.after(() => broker.close());
    await broker.vault.writeSecret("openrouter", "sk-or-test");

    const runFakeTurn = async (opts: {
      chatId: string;
      streamFn: PiRunnerDeps["streamFn"];
      onBeforeSecondAttempt?: (session: RunSession) => void;
    }) => {
      const fake = new FakeGuestChild();
      const spawnMock = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
      const chat = makeChat(opts.chatId);
      let toolRuns = 0;
      const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, [
        {
          name: "lookup",
          label: "Look up",
          description: "Lookup fixture",
          parameters: { type: "object", properties: {} },
          running: () => "Looking up",
          run: () => {
            toolRuns++;
            return { text: "ok", summary: "ok" };
          },
        },
      ]);
      t.mock.method(session, "reviewModelDisclosure", async () => null);

      fake.on("hostLine", (line: string) => {
        if (!line.startsWith("P{")) return;
        const frame = JSON.parse(line.slice(1)) as { op: string; value?: unknown };
        if (frame.op === "start") {
          fake.sendFrame("P", { op: "user" });
          fake.sendFrame("P", { op: "generate" });
        } else if (frame.op === "reply") {
          fake.sendFrame("P", { op: "done" });
        }
      });
      fake.sendRaw("UNSWITCH-GUEST/1");

      let calls = 0;
      const deps: PiRunnerDeps = {
        identity: { userAgent: { custom: "unswitch/test" }, attribution: null },
        resolveModel: () =>
          ({
            id: TEST_MODEL_INFO.id,
            provider: TEST_MODEL_INFO.provider,
            api: "openai-completions",
            reasoning: false,
            maxTokens: 4096,
            contextWindow: 128000,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          }) as never,
        checkAuth: async () => true,
        isOAuth: async () => false,
        retryDelayMs: () => {
          opts.onBeforeSecondAttempt?.(session);
          return 0;
        },
        streamFn: (model, context, options) => {
          calls++;
          return opts.streamFn(model, context, options);
        },
      };

      try {
        const res = await runPiTurn(
          deps,
          TEST_MODEL_INFO.provider,
          TEST_MODEL_INFO.id,
          { session, setSteer: () => {}, refreshTools: async () => {} },
          { type: "prompt", content: "Create a presentation", request: "Create a presentation", voice: false },
        );
        return { res, calls, toolRuns, chat, session };
      } finally {
        spawnMock.mock.restore();
      }
    };

    // Scenario A: Retryable finish_reason: error with no text emitted -> auto-retries and succeeds on attempt 2.
    {
      resetUser(LOCAL_USER);
      let attempt = 0;
      const { res, calls, chat } = await runFakeTurn({
        chatId: "pi-retry-recover",
        streamFn: () => {
          attempt++;
          if (attempt === 1) {
            return makeSimplePiStream({
              message: {
                stopReason: "error",
                errorMessage: "Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL, upstream: Google)",
              },
            });
          }
          return makeSimplePiStream({
            deltas: ["Presentation ready."],
            message: {
              stopReason: "stop",
              content: [{ type: "text", text: "Presentation ready." }],
            },
          });
        },
      });
      assert.equal(res.failure, null);
      assert.equal(calls, 2);
      const transcript = user(LOCAL_USER).transcripts[chat.id] as Array<{ role: string }>;
      assert.deepEqual(
        transcript.map((m) => m.role),
        ["user", "assistant"],
      );
    }

    // Scenario B: Partial text_delta already emitted before error -> must NOT retry.
    {
      resetUser(LOCAL_USER);
      const { res, calls } = await runFakeTurn({
        chatId: "pi-no-retry-after-text",
        streamFn: () =>
          makeSimplePiStream({
            deltas: ["Partial answer"],
            message: { stopReason: "error", errorMessage: "Provider finish_reason: error" },
          }),
      });
      assert.equal(calls, 1);
      assert.match(res.failure ?? "", /Provider finish_reason: error/);
      assert.equal(res.failedRequest?.attempts, 1);
    }

    // Count only automatic attempts for this generation, including the last failure.
    {
      resetUser(LOCAL_USER);
      const { res, calls } = await runFakeTurn({
        chatId: "pi-retry-exhausted",
        streamFn: () => makeSimplePiStream({
          message: { stopReason: "error", errorMessage: "Provider finish_reason: network_error" },
        }),
      });
      assert.equal(calls, 3);
      assert.equal(res.failedRequest?.attempts, calls);
      assert.ok(res.failedRequest.elapsedMs >= 0);
      assert.ok(res.failedRequest.failedAt <= Date.now());
    }

    // Scenario C: Non-retryable SAFETY error -> must NOT retry.
    {
      resetUser(LOCAL_USER);
      const { res, calls } = await runFakeTurn({
        chatId: "pi-no-retry-safety",
        streamFn: () =>
          makeSimplePiStream({
            message: {
              stopReason: "error",
              errorMessage: "Provider finish_reason: error (native_finish_reason: SAFETY, upstream: Google)",
            },
          }),
      });
      assert.equal(calls, 1);
      assert.match(res.failure ?? "", /SAFETY/);
    }

    // Scenario D: Partial toolCall inside errored response -> must NOT trigger "The agent sent an invalid turn request." or run tools.
    {
      resetUser(LOCAL_USER);
      const { res, calls, toolRuns } = await runFakeTurn({
        chatId: "pi-errored-partial-toolcall",
        streamFn: () =>
          makeSimplePiStream({
            message: {
              stopReason: "error",
              errorMessage: "Provider finish_reason: error (native_finish_reason: SAFETY)",
              content: [{ type: "toolCall", id: "tc-partial", name: "lookup", arguments: {} }],
            },
          }),
      });
      assert.equal(calls, 1);
      assert.equal(toolRuns, 0);
      assert.match(res.failure ?? "", /Provider finish_reason: error/);
      assert.doesNotMatch(res.failure ?? "", /invalid turn request/i);
    }

    // Scenario E: Model/permission changed between attempt 1 and retry attempt 2 -> blocks retry with 0 second stream call.
    {
      resetUser(LOCAL_USER);
      const { res, calls } = await runFakeTurn({
        chatId: "pi-retry-revoked",
        streamFn: () =>
          makeSimplePiStream({
            message: { stopReason: "error", errorMessage: "Provider finish_reason: error" },
          }),
        onBeforeSecondAttempt: (session) => {
          session.chat.model = { provider: "anthropic", id: "claude-sonnet-5-5" };
        },
      });
      assert.equal(calls, 1, "retry must stop before calling streamFn when selected model/consent changed");
      assert.match(res.failure ?? "", /permissions changed|review the request again/i);
    }
  });

  it("completeOnce retries once on RetryableProviderStreamError and stops if stillAllowed revokes authorization", async (t) => {
    resetUser(LOCAL_USER);
    let brokerCalls = 0;
    let shouldFailFirst = true;
    let allowed = true;

    const prior = _setBrokerClientForTest({
      call: async (method: string) => {
        if (method === "llm.checkAuth") return { ready: true, auth: "key" };
        if (method === "llm.renew") return { ok: true };
        if (method === "llm.completeSimple") {
          brokerCalls++;
          if (shouldFailFirst) {
            shouldFailFirst = false;
            return {
              role: "assistant",
              content: [],
              stopReason: "error",
              errorMessage: "Provider finish_reason: error (native_finish_reason: MALFORMED_FUNCTION_CALL, upstream: Google)",
            };
          }
          return {
            role: "assistant",
            content: [{ type: "text", text: "ready" }],
            stopReason: "stop",
          };
        }
        return {};
      },
    } as unknown as BrokerClient);
    t.after(() => _setBrokerClientForTest(prior));

    registerPiProviders();

    const ok = await completeOnce(
      { provider: "openrouter", id: "google/gemini-4-neon" },
      "sys",
      "prompt",
      {
        purpose: "desktop-intent",
        sources: [],
        userId: LOCAL_USER,
        stillAllowed: () => allowed,
        review: async () => undefined,
      },
    );
    assert.equal(ok, "ready");
    assert.equal(brokerCalls, 2);

    // Revoke stillAllowed during the first call so the retry cannot dispatch a second request.
    brokerCalls = 0;
    allowed = true;
    const prior2 = _setBrokerClientForTest({
      call: async (method: string) => {
        if (method === "llm.checkAuth") return { ready: true, auth: "key" };
        if (method === "llm.renew") return { ok: true };
        if (method === "llm.completeSimple") {
          brokerCalls++;
          allowed = false;
          return {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "Provider finish_reason: error",
          };
        }
        return {};
      },
    } as unknown as BrokerClient);
    t.after(() => _setBrokerClientForTest(prior2));

    const draftChat = {
      id: "retry-schedule-draft-chat",
      title: "Draft Test",
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      model: { provider: "openrouter", id: "google/gemini-4-neon" },
      pinned: false,
      memoryPaused: false,
      privateSources: [],
      running: false,
      waiting: null,
      preview: "",
    };
    user(LOCAL_USER).chats.push(draftChat);

    await assert.rejects(
      () =>
        completeOnce(
          { provider: "openrouter", id: "google/gemini-4-neon" },
          "sys",
          "prompt",
          {
            purpose: "schedule-draft",
            chat: draftChat,
            userId: LOCAL_USER,
            stillAllowed: () => allowed,
          },
        ),
      (err: unknown) => err instanceof ModelConsentRequired,
    );
    assert.equal(brokerCalls, 1, "revoked authorization must block the retry dispatch");
  });

  it("retry() preserves completed tool steps while clearing error cards, and emits message.removed for empty failures", async (t) => {
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    const events: ServerEvent[] = [];
    const unsubscribe = subscribe(LOCAL_USER, (event) => {
      events.push(event);
    });
    t.after(unsubscribe);

    registerModelProvider({
      id: "retry-fixture",
      displayName: "Retry Fixture",
      order: 99,
      listInfo: async () => ({
        id: "retry-fixture",
        name: "Retry Fixture",
        product: "",
        tagline: "",
        routes: [],
        status: "ready",
        models: [{ provider: "retry-fixture", id: "m1", name: "M1" }],
      }),
      allModels: () => [{ provider: "retry-fixture", id: "m1", name: "M1" }],
      modelInfo: (id) => ({ provider: "retry-fixture", id, name: id }),
      verify: async () => ({ ok: true }),
      removeKey: async () => {},
      completeOnce: async () => "",
      runTurn: async (ctx) => {
        const session = ctx.session as RunSession;
        session.textDelta("Recovered reply");
        return { failure: null };
      },
    });

    // 1. Failed assistant message WITH completed activity parts -> preserves parts, clears error, emits message.upsert
    const chatWithTools = makeChat("chat-retry-with-tools", { model: { provider: "retry-fixture", id: "m1" } });
    const completedPart = {
      type: "activity" as const,
      id: "act-1",
      tool: "web_fetch",
      label: "Reading techcrunch.com",
      status: "done" as const,
      summary: "Read techcrunch.com",
    };
    const userMsg: ChatMessage = { id: "u1", chatId: chatWithTools.id, role: "user", createdAt: 1, text: "Make a deck" };
    const failedWithTools: ChatMessage = {
      id: "a1",
      chatId: chatWithTools.id,
      role: "assistant",
      createdAt: 2,
      status: "error",
      parts: [completedPart],
      error: { title: "The model failed mid-response", detail: "OpenRouter encountered an upstream error.", action: "retry" },
    };
    state.messages[chatWithTools.id] = [userMsg, failedWithTools];

    const done1 = new Promise<void>((resolve) => {
      const off = onRunCompleted((info) => {
        if (info.chatId === chatWithTools.id) {
          off();
          resolve();
        }
      });
    });

    events.length = 0;
    assert.deepEqual(retry(LOCAL_USER, chatWithTools.id), { ok: true });
    await done1;

    const storedAfter1 = state.messages[chatWithTools.id];
    const updatedFailed = storedAfter1.find((m) => m.id === "a1");
    assert.ok(updatedFailed);
    assert.equal(updatedFailed.status, "done");
    assert.equal(updatedFailed.error, undefined);
    assert.equal(updatedFailed.parts?.length, 1);
    assert.equal(updatedFailed.parts?.[0]?.id, "act-1");
    assert.ok(events.some((e) => e.type === "message.upsert" && e.message.id === "a1" && e.message.status === "done" && !e.message.error));

    // 2. Empty failed assistant message (no parts) -> popped & emits message.removed
    const chatEmpty = makeChat("chat-retry-empty", { model: { provider: "retry-fixture", id: "m1" } });
    const userMsg2: ChatMessage = { id: "u2", chatId: chatEmpty.id, role: "user", createdAt: 1, text: "Hello" };
    const failedEmpty: ChatMessage = {
      id: "a2",
      chatId: chatEmpty.id,
      role: "assistant",
      createdAt: 2,
      status: "error",
      parts: [],
      error: { title: "The model failed mid-response", detail: "OpenRouter encountered an upstream error.", action: "retry" },
    };
    state.messages[chatEmpty.id] = [userMsg2, failedEmpty];

    const done2 = new Promise<void>((resolve) => {
      const off = onRunCompleted((info) => {
        if (info.chatId === chatEmpty.id) {
          off();
          resolve();
        }
      });
    });

    events.length = 0;
    assert.deepEqual(retry(LOCAL_USER, chatEmpty.id), { ok: true });
    await done2;

    assert.ok(events.some((e) => e.type === "message.removed" && e.messageId === "a2"));
    assert.equal(state.messages[chatEmpty.id].some((m) => m.id === "a2"), false);
  });

  it("aborts background note-taker retries and skips stale applications when a candidate memory is forgotten or edited", async (t) => {
    const { addMemory, forgetMemory, updateMemory } = await import("../server/memory/store.ts");
    const { reviewExchange } = await import("../server/memory/notetaker.ts");
    const { abortableDelay } = await import("../server/models/stream-errors.ts");

    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    state.settings.memoryEnabled = true;
    state.settings.modelDisclosure = { tools: "allow", memory: "allow", sensitive: "trust" };
    state.settings.defaultModel = { provider: "openrouter", id: "google/gemini-4-neon" };
    const chat = makeChat("notetaker-rev", { model: state.settings.defaultModel });
    state.chats.push(chat);

    const runScenario = async (mode: "forget-backoff" | "edit-backoff" | "edit-inflight" | "untouched" | "personal") => {
      resetUser(LOCAL_USER);
      const st = user(LOCAL_USER);
      st.settings.memoryEnabled = true;
      st.settings.modelDisclosure = { tools: "allow", memory: "allow", sensitive: "trust" };
      st.settings.defaultModel = { provider: "openrouter", id: "google/gemini-4-neon" };
      const c = makeChat(`nt-${mode}`, { model: st.settings.defaultModel, memoryPaused: false });
      st.chats.push(c);
      const note = addMemory(LOCAL_USER, {
        author: mode === "personal" ? { by: "person" } : { by: "model", ownWords: "I drink decaf coffee after lunch." },
        via: mode === "personal" ? "manual" : "noticed",
        text: "Drinks decaf coffee after lunch",
        scope: "personal",
        kind: "fact",
        sourceLabel: "Setup",
      });
      let calls = 0;
      const prior = _setBrokerClientForTest({
        call: async (method: string) => {
          if (method === "llm.checkAuth") return { ready: true, auth: "key" };
          if (method === "llm.renew") return { ok: true };
          if (method === "llm.completeSimple") {
            calls++;
            if (calls === 1 && mode !== "edit-inflight") {
              if (mode === "forget-backoff") forgetMemory(LOCAL_USER, note.id);
              if (mode === "edit-backoff") {
                // Force same-millisecond timestamp mutation to test monotonic revision binding.
                updateMemory(LOCAL_USER, note.id, { author: { by: "person" }, text: "Drinks tea only" });
              }
              return { role: "assistant", content: [], stopReason: "error", errorMessage: "Provider finish_reason: error" };
            }
            if (mode === "edit-inflight") {
              updateMemory(LOCAL_USER, note.id, { author: { by: "person" }, text: "User edited mid-flight" });
            }
            return {
              role: "assistant",
              stopReason: "stop",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    notes: [],
                    updates: [{ id: note.id, text: "Prefers espresso over decaf coffee in the morning" }],
                    outdated: [],
                  }),
                },
              ],
            };
          }
          return {};
        },
      } as unknown as BrokerClient);
      t.after(() => _setBrokerClientForTest(prior));
      registerPiProviders();

      const exchange = { said: "Actually I prefer espresso over decaf coffee in the morning.", answered: "Got it, noted." };
      const res = await reviewExchange(LOCAL_USER, c, c.model!, exchange, { tainted: false });
      return { calls, res, live: st.memories.find((m) => m.id === note.id) };
    };

    const forgetRes = await runScenario("forget-backoff");
    assert.equal(forgetRes.calls, 1, "forgotten memory must abort retry before second dispatch");
    assert.equal(forgetRes.live, undefined);
    assert.equal(forgetRes.res.updated.length, 0);

    const editBackoffRes = await runScenario("edit-backoff");
    assert.equal(editBackoffRes.calls, 1, "edited memory must abort retry before second dispatch");
    assert.equal(editBackoffRes.live?.text, "Drinks tea only");
    assert.equal(editBackoffRes.res.updated.length, 0);

    const inflightRes = await runScenario("edit-inflight");
    assert.equal(inflightRes.calls, 1);
    assert.equal(inflightRes.live?.text, "User edited mid-flight");
    assert.equal(inflightRes.res.updated.length, 0);

    const personal = await runScenario("personal");
    assert.equal(personal.live?.text, "Drinks decaf coffee after lunch");
    assert.equal(personal.res.updated.length, 0, "the background model cannot rewrite a person's note");

    const okRes = await runScenario("untouched");
    assert.equal(okRes.calls, 2, "untouched candidate retries and applies update");
    assert.equal(okRes.live?.text, "Prefers espresso over decaf coffee in the morning");
    assert.equal(okRes.res.updated.length, 1);

    // abortableDelay stays referenced cleanly until aborted.
    const ac = new AbortController();
    const delayed = abortableDelay(5000, ac.signal);
    ac.abort(new Error("cancelled"));
    await assert.rejects(() => delayed, /cancelled/);
  });

  it("reports a failed guest mount in chat, voice and schedules before making any model request", { timeout: 15_000 }, async (t) => {
    const { createSchedule } = await import("../server/schedules/store.ts");
    const { runScheduledTaskNow } = await import("../server/schedules/runner.ts");
    resetUser(LOCAL_USER);
    let requests = 0;
    const harness = startTestBroker({ providerFetch: async () => {
      requests++;
      throw new Error("Unexpected provider request");
    } });
    t.after(() => harness.close());
    await harness.vault.writeSecret("openrouter", "synthetic-key");
    registerPiProviders();
    const failure = "Could not verify encrypted child storage.";
    const spawn = t.mock.method(harness.client, "spawnSandboxed", async (profile: { kind: string }) => {
      assert.equal(profile.kind, "run-guest");
      throw new Error(failure, { cause: new Error("private-fixture") });
    });
    const warnings: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));
    for (const kind of ["text", "voice", "schedule"]) {
      const completed = new Promise<void>(resolve => {
        const off = onRunCompleted(() => { off(); resolve(); });
        t.after(off);
      });
      const task = kind === "schedule" ? createSchedule(LOCAL_USER, {
        name: "Test storage", prompt: "Check status",
        schedule: { kind: "once", runAt: Date.now() + 60_000 },
        model: { provider: TEST_MODEL_INFO.provider, id: TEST_MODEL_INFO.id },
      }) : undefined;
      const chat = task ? runScheduledTaskNow(LOCAL_USER, task.id, { manual: true }).chat : makeChat("storage-" + kind);
      if (!task) assert.equal(sendMessage(LOCAL_USER, chat.id, { text: "Check status", viaVoice: kind === "voice" }).ok, true);
      await completed;
      const card = user(LOCAL_USER).messages[chat.id].find(m => m.role === "assistant")?.error;
      assert.equal(card?.title, "Encrypted workspace unavailable");
      assert.equal(card.stage, "Starting the local worker");
      assert.match(card.detail, /before requesting a model reply/);
      assert.equal(card.action, "retry");
      if (task) assert.equal(task.lastError, card.detail);
      assert.doesNotMatch(JSON.stringify({ card, warnings }), /private-fixture|OpenRouter/i);
    }
    assert.equal(requests, 0);
    assert.equal(spawn.mock.callCount(), 3);
    assert.doesNotMatch(friendlyRunError("OpenRouter", failure).title, /workspace/i);
  });

  it("explains distinct provider responses without exposing arbitrary response text", () => {
    for (const [reason, expected] of [
      ["HTTP 429 private-fixture", /request rate.*429/],
      ["HTTP 403 private-fixture", /denied access.*403/],
      ["HTTP 502 private-fixture", /valid reply.*HTTP 502/],
      ["HTTP 503 private-fixture", /available provider.*HTTP 503/],
      ["HTTP 504 Gateway Timeout private-fixture", /timeout.*HTTP 504/],
      ["HTTP 408 private-fixture", /timeout.*HTTP 408/],
      ["HTTP 500 private-fixture", /HTTP 500/],
      ['Connection error.: Could not resolve host "private-fixture.example".', /DNS/],
      ["Connection error.: connect ECONNREFUSED private-fixture", /refused/],
      ["Connection error.: read ECONNRESET private-fixture", /closed unexpectedly/],
      ["Connection error.: The TLS connection could not be established.", /secure connection.*wasn’t sent/],
      ["Connection error.: The isolated HTTP worker stopped before sending headers (signal).", /local network process stopped/],
      ["Connection error.: The upstream server closed the connection before sending headers (34).", /server closed/],
      ["Connection error.: The HTTP connection timed out.", /waiting for OpenRouter/],
      ["The HTTP response timed out.", /reading the reply/],
      ["Connection error.: Provider request exceeds its size limit.", /size limit before it reached OpenRouter/],
      ["Connection error.: The HTTP gateway is busy. Try again shortly.", /too many connections/],
      ["The isolated HTTP transfer did not complete.", /connection closed/],
      ["Error reading response: malformed server-sent event JSON.", /unreadable data/],
    ] as const) {
      const card = friendlyRunError("OpenRouter", reason);
      assert.match(card.detail, expected);
      assert.doesNotMatch(JSON.stringify(card), /private-fixture|check your internet/i);
    }
    const verify = explainVerifyFailure("OpenRouter", "Example", "Gateway timeout", false, { errorCode: "504" });
    assert.match(verify.hint ?? "", /HTTP 504/);
    const unknown = friendlyRunError("OpenRouter", "Connection error.: private-fixture");
    assert.equal(unknown.technicalDetails, "reason=network");
    assert.doesNotMatch(JSON.stringify(unknown), /private-fixture|HTTP|DNS/);
  });

  it("reports a failed follow-up model request after a successful skill load in text and voice", { timeout: 15_000 }, async t => {
    resetUser(LOCAL_USER);
    const harness = startTestBroker();
    t.after(harness.close);
    await harness.vault.modify("openrouter", async () => ({
      type: "oauth", access: "synthetic-key", refresh: "", expires: Number.MAX_SAFE_INTEGER,
    }));
    t.after(() => signInSettled("openrouter"));
    registerPiProviders();
    const warnings: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));
    let requests = 0;
    let status = 504;
    t.mock.method(globalThis, "fetch", async () => {
      if (++requests === 1) {
        const tool = { index: 0, id: "tc_guide", type: "function", function: { name: "load_skill", arguments: '{"id":"unswitch-guide"}' } };
        const chunk = { id: "gen-guide", choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: "tool_calls" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const message = status === 401 ? "Invalid credentials"
        : status === 403 ? "Request blocked: prompt injection patterns detected" : "Gateway timeout";
      return Response.json({ error: { code: status, message: message + " private-fixture" } }, { status });
    });
    t.mock.method(harness.client, "spawnSandboxed", async () => {
      const guest = new FakeGuestChild();
      guest.on("hostLine", (line: string) => {
        if (!line.startsWith("P{")) return;
        const frame = JSON.parse(line.slice(1));
        if (frame.op === "start") {
          guest.sendFrame("P", { op: "user" });
          guest.sendFrame("P", { op: "generate" });
        } else if (frame.op === "reply" && frame.value.stopReason === "toolUse") {
          guest.sendFrame("P", { op: "tool", id: "tc_guide" });
        } else if (frame.op === "reply" && frame.value.stopReason === undefined) {
          guest.sendFrame("P", { op: "toolEnd", id: "tc_guide" });
          guest.sendFrame("P", { op: "generate" });
        } else if (frame.op === "reply") {
          guest.sendFrame("P", { op: "done" });
        }
      });
      guest.sendRaw("UNSWITCH-GUEST/1");
      return guest;
    });
    for (const [code, viaVoice] of [[504, false], [504, true], [403, false], [403, true], [401, false]] as const) {
      status = code;
      requests = 0;
      const chat = makeChat("failure-after-step-" + status + "-" + viaVoice);
      const completed = new Promise<string | undefined>(resolve => {
        const off = onRunCompleted(info => {
          if (info.chatId === chat.id) { off(); resolve(info.error); }
        });
        t.after(off);
      });
      assert.equal(sendMessage(LOCAL_USER, chat.id, { text: "Check the guide", viaVoice }).ok, true);
      const summary = await completed;
      const reply = user(LOCAL_USER).messages[chat.id].at(-1);
      assert.equal(requests, 2);
      assert.ok(reply?.parts?.some(p => p.type === "activity" && p.tool === "load_skill" && p.status === "done"));
      if (code === 401) {
        assert.ok(signInAttention("openrouter"));
        assert.equal(reply?.error?.title, "Your sign-in has expired");
        assert.equal(reply.error.action, "model-settings");
        continue;
      }
      assert.equal(signInAttention("openrouter"), undefined);
      assert.match(reply?.error?.stage ?? "", /Gemini.*1 step completed/);
      if (status === 403) assert.match(reply?.error?.title ?? "", /blocked this response/);
      else assert.match(reply?.error?.detail ?? "", /HTTP 504/);
      assert.equal(summary, reply?.error?.detail);
      assert.equal(reply?.error?.action, "retry");
      const details = reply?.error?.technicalDetails ?? "";
      assert.ok(details.includes("code=" + status));
      assert.match(details, /\nattempts=1, elapsed_ms=\d+, failed_at=\d{4}-/);
      assert.doesNotMatch(JSON.stringify({ card: reply?.error, warnings }), /private-fixture|synthetic-key|gen-guide/);
    }
  });

  it("keeps OpenRouter ready on request refusals and reports a real 401 across reconnects", async t => {
    const harness = startTestBroker();
    t.after(() => { signInSettled("openrouter"); harness.close(); });
    registerPiProviders();
    const provider = getModelProvider("openrouter")!;
    const modelId = TEST_MODEL_INFO.id;
    const connect = async (access: string) => {
      await harness.vault.withEnrollment(provider.id, () => harness.vault.modify(provider.id, async () => ({
        type: "oauth", access, refresh: "", expires: Number.MAX_SAFE_INTEGER,
      })));
      signInSettled(provider.id);
    };
    const verify = () => {
      harness.broker["transactions"].grants.verification(provider.id, { modelId }, () => true)?.();
      return provider.verify(modelId, undefined);
    };
    let status = 401;
    let message = "Invalid credentials";
    let replaceDuringRequest = false;
    const sent: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      sent.push(new Headers(init.headers).get("authorization") ?? "");
      if (replaceDuringRequest) await connect("fixture-new");
      return Response.json({ error: { code: status, message } }, { status });
    });
    await connect("fixture-original");
    assert.match((await verify()).problem ?? "", /sign-in has expired/);
    assert.ok(signInAttention(provider.id));
    assert.equal((await provider.listInfo()).status, "needs-setup");
    await connect("fixture-replacement");
    for (const [code, reason, expected] of [
      [403, "This API key does not have permission to access the model", /access/],
      [403, "Moderation flagged this request", /blocked/],
      [403, "Workspace budget exceeded", /account/],
      [402, "Your API key has insufficient credits", /account/],
    ] as const) {
      status = code;
      message = reason;
      const result = await verify();
      assert.match(result.problem ?? "", expected);
      assert.equal(signInAttention(provider.id), undefined);
      await assert.rejects(provider.completeOnce(modelId, "Answer briefly", "Hello"), expected);
      assert.equal(signInAttention(provider.id), undefined);
      assert.equal((await provider.listInfo()).status, "ready");
    }
    assert.equal(sent[0], "Bearer fixture-original");
    assert.ok(sent.slice(1).every(value => value === "Bearer fixture-replacement"));
    status = 401;
    message = "Invalid credentials";
    replaceDuringRequest = true;
    const stale = await verify();
    assert.equal(stale.ok, false);
    assert.match(stale.problem ?? "", /changed during the test/);
    assert.equal(signInAttention(provider.id), undefined);
    replaceDuringRequest = false;
    await assert.rejects(provider.completeOnce(modelId, "Answer briefly", "Hello"), /saved credentials/);
    assert.equal(sent.at(-1), "Bearer fixture-new");
    assert.ok(signInAttention(provider.id));
  });

  it("strips echoed secrets, headers, and request excerpts across broker diagnostics, chat errors, verify detail, and schedules", async (t) => {
    const { Hono } = await import("hono");
    const { pairTestBrowser } = await import("./helpers/signed-request.ts");
    const { PORT, sameOriginOnly, sessionOnly } = await import("../server/security/gate.ts");
    const { sessionRoutes } = await import("../server/routes/session.ts");
    const { providerRoutes } = await import("../server/routes/providers.ts");
    await import("../server/schedules/runner.ts");
    const { createSchedule } = await import("../server/schedules/store.ts");
    const { runScheduledTaskNow } = await import("../server/schedules/runner.ts");

    resetUser(LOCAL_USER);
    const harness = startTestBroker();
    t.after(() => harness.close());
    await harness.vault.writeSecret("openrouter", ["sk", "or", "v1", "vaultfixture1234567890"].join("-"));

    const echoedSecret = ["sk", "proj", "9876543210zyxwvutsrqponm"].join("-");
    const echoedBearer = ["Bearer", ["tok", "secret", "fixture", "abcdef123456"].join("_")].join(" ");
    const echoedExcerpt = '{"prompt":"confidential board salary note"}';
    const rawInjected = `Upstream failure with ${echoedSecret} Authorization: ${echoedBearer} request=${echoedExcerpt}`;

    const piModels = (
      harness.broker as unknown as {
        piModels: {
          getModel: (providerId: string, modelId: string) => unknown;
          completeSimple: (model: unknown, ctx: unknown, opts: Record<string, unknown>) => Promise<AssistantMessage>;
          streamSimple: (model: unknown, ctx: unknown, opts: Record<string, unknown>) => ReturnType<typeof createAssistantMessageEventStream>;
        };
      }
    ).piModels;

    t.mock.method(piModels, "getModel", (providerId: string, modelId: string) => ({
      id: modelId,
      provider: providerId,
      api: "openai-completions",
      baseUrl: "https://openrouter.ai/api/v1",
      maxTokens: 4096,
      reasoning: true,
    }));

    // 1. Collector + broker boundary strip secrets/excerpts while keeping allowlisted metadata.
    t.mock.method(piModels, "completeSimple", async (_m: unknown, _ctx: unknown, opts: Record<string, unknown>) => {
      const hook = opts.onProviderStreamEvent as ((chunk: unknown, model: unknown) => void) | undefined;
      hook?.(
        {
          id: "gen-secret-1",
          provider: "Google",
          model: "google/gemini-4-neon",
          choices: [
            {
              index: 0,
              finish_reason: "error",
              native_finish_reason: "MALFORMED_FUNCTION_CALL",
              error: {
                code: 502,
                message: rawInjected,
                metadata: { error_type: "provider_unavailable", provider_name: "Google", raw: rawInjected },
              },
            },
          ],
        },
        _m,
      );
      return {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "openrouter",
        model: "google/gemini-4-neon",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "error",
        errorMessage: `Provider finish_reason: error — ${rawInjected}`,
        timestamp: Date.now(),
      } as AssistantMessage;
    });

    const completed = await harness.client.call<AssistantMessage & { streamDiagnostics?: SafeStreamDiagnostics }>(
      "llm.completeSimple",
      {
        providerId: "openrouter",
        modelId: "google/gemini-4-neon",
        context: { messages: [] },
      },
    );
    for (const forbidden of [echoedSecret, ["tok", "secret", "fixture", "abcdef123456"].join("_"), "confidential board salary note"]) {
      assert.equal(completed.errorMessage?.includes(forbidden), false, `errorMessage must not leak ${forbidden}`);
      assert.equal(JSON.stringify(completed.streamDiagnostics ?? {}).includes(forbidden), false);
    }
    assert.equal(completed.streamDiagnostics?.errorCode, "502");
    assert.equal(completed.streamDiagnostics?.errorType, "provider_unavailable");
    assert.equal(completed.streamDiagnostics?.responseId, "gen-secret-1");
    assert.equal(completed.streamDiagnostics?.upstreamProvider, "Google");

    // 2. Provider verification strips echoed secrets from VerifyResult.problem/hint/detail.
    const prior = _setBrokerClientForTest(harness.client);
    t.after(() => _setBrokerClientForTest(prior));
    registerPiProviders();
    const app = new Hono();
    app.use("/api/*", sameOriginOnly);
    app.use("/api/*", sessionOnly);
    app.route("/api", sessionRoutes);
    app.route("/api", providerRoutes);
    const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, harness.broker.mintPairingToken());
    const response = await browser.request("/api/providers/openrouter/verify", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelId: "google/gemini-4-neon" }),
    });
    assert.equal(response.status, 200);
    const { result: verifyRes } = await response.json();
    assert.equal(verifyRes.ok, false);
    for (const forbidden of [echoedSecret, ["tok", "secret", "fixture", "abcdef123456"].join("_"), "confidential board salary note"]) {
      assert.equal(JSON.stringify(verifyRes).includes(forbidden), false, `VerifyResult must not contain ${forbidden}`);
    }
    assert.match(verifyRes.detail ?? "", /code=502/);
    assert.match(verifyRes.detail ?? "", /upstream=Google/);
    assert.match(verifyRes.detail ?? "", /ref=gen-secret-1/);

    // 3. Scheduled turn failure stores allowlisted diagnostic in ChatMessage.error and task.lastError, zero secret leakage.
    t.mock.method(piModels, "streamSimple", (_m: unknown, _ctx: unknown, opts: Record<string, unknown>) => {
      const hook = opts.onProviderStreamEvent as ((chunk: unknown, model: unknown) => void) | undefined;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        hook?.(
          {
            id: "gen-sched-1",
            provider: "Google",
            model: "google/gemini-4-neon",
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: "error",
                native_finish_reason: "SAFETY",
                error: { code: 500, message: rawInjected, metadata: { error_type: "moderation", raw: rawInjected } },
              },
            ],
          },
          _m,
        );
        const errMsg: AssistantMessage = {
          role: "assistant",
          content: [],
          api: "openai-completions",
          provider: "openrouter",
          model: "google/gemini-4-neon",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error",
          errorMessage: `Provider finish_reason: error — ${rawInjected}`,
          timestamp: Date.now(),
        };
        stream.push({ type: "error", reason: "error", error: errMsg });
      });
      return stream;
    });

    const fakeChild = new FakeGuestChild();
    fakeChild.on("hostLine", (line: string) => {
      if (!line.startsWith("P{")) return;
      const frame = JSON.parse(line.slice(1)) as { op: string };
      if (frame.op === "start") {
        fakeChild.sendFrame("P", { op: "user" });
        fakeChild.sendFrame("P", { op: "generate" });
      } else if (frame.op === "reply") {
        fakeChild.sendFrame("P", { op: "done" });
      }
    });
    fakeChild.sendRaw("UNSWITCH-GUEST/1");
    const spawnMock = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fakeChild as never);
    t.after(() => spawnMock.mock.restore());

    const task: ScheduledTask = createSchedule(LOCAL_USER, {
      name: "Nightly check",
      prompt: "Check status",
      schedule: { kind: "once", runAt: Date.now() + 60_000 },
      model: { provider: "openrouter", id: "google/gemini-4-neon" },
    });

    const schedDone = new Promise<void>((resolve) => {
      const off = onRunCompleted((info) => {
        if (info.chatId === task.lastRunChatId) {
          off();
          resolve();
        }
      });
    });

    const { chat } = runScheduledTaskNow(LOCAL_USER, task.id, { manual: true });
    await schedDone;

    const assistantErrMsg = user(LOCAL_USER).messages[chat.id]?.find((m) => m.role === "assistant");
    assert.equal(assistantErrMsg?.status, "error");
    assert.equal(task.lastRunStatus, "error");
    for (const forbidden of [echoedSecret, ["tok", "secret", "fixture", "abcdef123456"].join("_"), "confidential board salary note"]) {
      assert.equal(JSON.stringify(assistantErrMsg?.error ?? {}).includes(forbidden), false);
      assert.equal((task.lastError ?? "").includes(forbidden), false);
    }
    assert.match(assistantErrMsg?.error?.title ?? "", /blocked this response/);
    assert.match(task.lastError ?? "", /SAFETY|content or safety filter/i);
  });

  it("never blames the provider for a request the vault process refused, in every language", () => {
    // Settings sign-in and editing errors, which no model request can raise.
    const elsewhere = new Set(["Choose one read permission change.", "Unknown model purpose."]);
    const refusals = new Set<string>();
    for (const file of ["grants.ts", "model-consent.ts", "transaction.ts", "provider-authority.ts", "protocol.ts"]) {
      const source = fs.readFileSync(new URL("../server/broker/" + file, import.meta.url), "utf8");
      for (const match of source.matchAll(/(?:new Error\(|_(?:REQUIRED|DECLINED) = )"([^"]+)"/g)) refusals.add(match[1]!);
    }
    assert.ok(refusals.size > 40 && refusals.has("Permission declined or expired."), "the refusals are read from the source");
    for (const raw of refusals) {
      if (elsewhere.has(raw)) continue;
      // The message reaches the card directly, or rewritten into its safe diagnostic form.
      const wrapped = { stopReason: "error", errorMessage: raw };
      enrichStreamErrorMessage(wrapped, toSafeStreamDiagnostics(undefined, raw));
      for (const text of [raw, wrapped.errorMessage]) {
        for (const locale of ["en", "pt-BR", "bg"]) {
          const { title, detail } = friendlyRunError("OpenRouter", text, undefined, { locale });
          assert.doesNotMatch(title + " " + detail, /needs attention|account cannot answer|OpenRouter (?:denied|did not accept|reported)|is unavailable/, raw);
        }
      }
      if (/permission|credential|person/i.test(raw)) assert.equal(isRetryableProviderStreamError(raw), false, "never repeated silently: " + raw);
    }
    const declined = friendlyRunError("OpenRouter", "Permission declined or expired.");
    assert.equal(declined.title, "This request was not approved");
    assert.equal(declined.action, "retry");
    // A refusal that does come from the provider keeps its code and still names the provider.
    assert.match(friendlyRunError("OpenRouter", "403 Forbidden").detail, /OpenRouter denied access \(code 403\)/);
    assert.match(friendlyRunError("OpenRouter", "403 Permission declined or expired.").detail, /OpenRouter denied access/);
  });

  it("classifies harness context-change, turn-limit, and agent-sandbox errors clearly for local and cloud providers", () => {
    const cases = [
      {
        raw: "The context changed. The transfer to the model was stopped.",
        category: "context_changed" as const,
        title: "The model or permissions changed",
      },
      {
        raw: "O contexto mudou. O envio ao modelo foi interrompido.",
        category: "context_changed" as const,
        title: "The model or permissions changed",
      },
      {
        raw: "The model or sharing permissions changed. Review the request again.",
        category: "context_changed" as const,
        title: "The model or permissions changed",
      },
      {
        raw: "This turn reached the maximum number of model steps.",
        category: "turn_limit" as const,
        title: "This reply stopped after too many steps",
      },
      {
        raw: "This turn stopped after too many consecutive tool errors.",
        category: "tool_errors" as const,
        title: "This reply stopped after repeated errors",
      },
      {
        raw: "This turn stopped after too many invalid tool calls.",
        category: "tool_errors" as const,
        title: "This reply stopped after repeated errors",
      },
      {
        raw: "The agent sandbox closed.",
        category: "agent_sandbox" as const,
        title: "The assistant worker stopped unexpectedly",
      },
      {
        raw: "The agent sandbox stopped responding.",
        category: "agent_sandbox" as const,
        title: "The assistant worker stopped unexpectedly",
      },
      {
        raw: "The agent turn worker failed.",
        category: "agent_sandbox" as const,
        title: "The assistant worker stopped unexpectedly",
      },
      {
        raw: "The agent sent an invalid turn request.",
        category: "agent_sandbox" as const,
        title: "The assistant worker stopped unexpectedly",
      },
      {
        raw: "The Linux guest failed to boot or lost its proxy channel.",
        category: "agent_sandbox" as const,
        title: "The assistant worker stopped unexpectedly",
      },
      {
        raw: "The guest worker is unavailable.",
        category: "agent_sandbox" as const,
        title: "The assistant worker stopped unexpectedly",
      },
      {
        raw: "The trusted QEMU binary is unavailable.",
        category: "agent_sandbox" as const,
        title: "The assistant worker stopped unexpectedly",
      },
    ];

    for (const c of cases) {
      const diag = toSafeStreamDiagnostics(undefined, c.raw, "qwen3.5-4b");
      assert.equal(diag.reasonCategory, c.category, `expected category ${c.category} for "${c.raw}"`);
      assert.equal(isRetryableProviderStreamError(c.raw, diag), false);

      for (const localOnly of [false, true]) {
        const card = friendlyRunError(localOnly ? "Local LLM" : "OpenRouter", c.raw, diag, { localOnly });
        assert.equal(card.title, c.title);
        assert.equal(card.action, "retry");
        assert.doesNotMatch(card.detail, /returned an error|did not accept|saved key|internet/i);
      }
    }
  });
});
