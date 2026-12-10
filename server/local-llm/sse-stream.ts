// SSE streaming request execution and OpenAI chat-completions delta accumulator for local llama-server.

import { randomUUID } from "node:crypto";
import http from "node:http";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  JsonObject,
  StopReason,
  TextContent,
  ThinkingContent,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import { scrubLogMessage } from "../store/private.ts";
import {
  enrichStreamErrorMessage,
  type SafeStreamDiagnostics,
  toSafeStreamDiagnostics,
} from "../models/stream-errors.ts";
import { extractLocalLlmErrorDiagnostics, LocalLlmRequestError } from "./openai-payload.ts";

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function parseJsonObjectSafe(raw: string): { args: JsonObject; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { args: {} };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { args: {}, error: `Expected JSON object arguments, received: ${trimmed.slice(0, 200)}` };
    }
    return { args: parsed as JsonObject };
  } catch (err) {
    return { args: {}, error: `Invalid JSON tool arguments (${err instanceof Error ? err.message : String(err)}): ${trimmed.slice(0, 200)}` };
  }
}

export interface LocalCompletionStreamParams {
  modelId: string;
  socketPath: string;
  payload: string;
  signal: AbortSignal;
  emitEvent: (event: AssistantMessageEvent) => void;
  getServerErrorContext: () => { exited: boolean; stderrTail: string[] };
  onCompleteSuccess: () => void;
}

export function createInitialAssistantMessage(modelId: string): AssistantMessage & { streamDiagnostics?: SafeStreamDiagnostics } {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "local",
    model: modelId,
    usage: zeroUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

export function completeLocalStreamWithError(
  partial: AssistantMessage & { streamDiagnostics?: SafeStreamDiagnostics },
  modelId: string,
  err: unknown,
  aborted: boolean,
  emitEvent: (event: AssistantMessageEvent) => void,
): AssistantMessage {
  partial.stopReason = aborted ? "aborted" : "error";
  partial.durationMs = Date.now() - partial.timestamp;
  if (aborted) {
    partial.errorMessage = "Aborted";
  } else {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const errDiag = err instanceof LocalLlmRequestError ? err.diagnostics : undefined;
    const safeDiag = toSafeStreamDiagnostics(errDiag, rawMsg, modelId);
    partial.errorMessage = rawMsg;
    enrichStreamErrorMessage(partial, safeDiag);
  }
  emitEvent({ type: "error", reason: aborted ? "aborted" : "error", error: partial });
  return partial;
}

/** Streams a `/v1/chat/completions` request over Unix socket and emits structured AssistantMessageEvents. */
export async function streamLocalCompletionOverSocket(params: LocalCompletionStreamParams): Promise<AssistantMessage> {
  const { modelId, socketPath, payload, signal, emitEvent, getServerErrorContext, onCompleteSuccess } = params;

  const partial = createInitialAssistantMessage(modelId);

  let thinkingIndex = -1;
  let thinkingClosed = false;
  let textIndex = -1;
  let textClosed = false;
  const toolIndexMap = new Map<number, number>();
  const toolArgBuffers = new Map<number, string>();
  const closedToolIndices = new Set<number>();
  let stopReason: Extract<StopReason, "stop" | "length" | "toolUse" | "deferred"> = "stop";
  let sawFinishReason = false;
  let sawDone = false;

  const closeThinking = () => {
    if (thinkingIndex !== -1 && !thinkingClosed) {
      thinkingClosed = true;
      const block = partial.content[thinkingIndex] as ThinkingContent;
      emitEvent({ type: "thinking_end", contentIndex: thinkingIndex, content: block.thinking, partial });
    }
  };

  const closeText = () => {
    if (textIndex !== -1 && !textClosed) {
      textClosed = true;
      const block = partial.content[textIndex] as TextContent;
      emitEvent({ type: "text_end", contentIndex: textIndex, content: block.text, partial });
    }
  };

  const closeTools = () => {
    for (const [streamIdx, contentIndex] of toolIndexMap.entries()) {
      if (closedToolIndices.has(streamIdx)) continue;
      closedToolIndices.add(streamIdx);
      const tc = partial.content[contentIndex] as ToolCall;
      const { args, error } = parseJsonObjectSafe(toolArgBuffers.get(streamIdx) ?? "");
      tc.arguments = args;
      if (error) tc.argumentsError = error;
      emitEvent({ type: "toolcall_end", contentIndex, toolCall: tc, partial });
    }
  };

  const processChunk = (data: Record<string, unknown>) => {
    if (data.error !== undefined) {
      const errPayload = typeof data.error === "string" ? data.error : JSON.stringify(data.error);
      const extracted = extractLocalLlmErrorDiagnostics(undefined, errPayload, modelId, "stream_error");
      const warnParts = [
        `model=${modelId}`,
        extracted.diagnostics.errorCode ? `code=${extracted.diagnostics.errorCode}` : undefined,
        extracted.diagnostics.errorType ? `type=${extracted.diagnostics.errorType}` : undefined,
        extracted.diagnostics.reasonCategory ? `category=${extracted.diagnostics.reasonCategory}` : undefined,
      ].filter(Boolean);
      console.warn(`[local-llm] SSE error chunk (${warnParts.join(", ")})`);
      throw new LocalLlmRequestError(`Local LLM stream error: ${errPayload}`, extracted.diagnostics);
    }

    const usageRaw = data.usage as Record<string, unknown> | undefined;
    if (usageRaw && typeof usageRaw === "object") {
      const input = typeof usageRaw.prompt_tokens === "number" ? usageRaw.prompt_tokens : partial.usage.input;
      const output = typeof usageRaw.completion_tokens === "number" ? usageRaw.completion_tokens : partial.usage.output;
      const total = typeof usageRaw.total_tokens === "number" ? usageRaw.total_tokens : input + output;
      partial.usage = { ...partial.usage, input, output, totalTokens: total };
    }

    const choices = Array.isArray(data.choices) ? (data.choices as Record<string, unknown>[]) : [];
    const choice = choices[0];
    if (!choice) return;

    const finish = choice.finish_reason;
    if (finish === "tool_calls") {
      stopReason = "toolUse";
      sawFinishReason = true;
    } else if (finish === "length") {
      stopReason = "length";
      sawFinishReason = true;
    } else if (finish === "stop") {
      stopReason = "stop";
      sawFinishReason = true;
    } else if (typeof finish === "string" && finish.length > 0) {
      sawFinishReason = true;
    }

    const delta = choice.delta as Record<string, unknown> | undefined;
    if (!delta) return;

    const reasoningDelta = typeof delta.reasoning_content === "string"
      ? delta.reasoning_content
      : typeof delta.reasoning === "string"
        ? delta.reasoning
        : undefined;
    if (reasoningDelta) {
      if (thinkingIndex === -1) {
        thinkingIndex = partial.content.length;
        partial.content.push({ type: "thinking", thinking: "" });
        emitEvent({ type: "thinking_start", contentIndex: thinkingIndex, partial });
      }
      const block = partial.content[thinkingIndex] as ThinkingContent;
      block.thinking += reasoningDelta;
      emitEvent({ type: "thinking_delta", contentIndex: thinkingIndex, delta: reasoningDelta, partial });
    }

    if (typeof delta.content === "string" && delta.content.length > 0) {
      closeThinking();
      if (textIndex === -1) {
        textIndex = partial.content.length;
        partial.content.push({ type: "text", text: "" });
        emitEvent({ type: "text_start", contentIndex: textIndex, partial });
      }
      const block = partial.content[textIndex] as TextContent;
      block.text += delta.content;
      emitEvent({ type: "text_delta", contentIndex: textIndex, delta: delta.content, partial });
    }

    if (Array.isArray(delta.tool_calls)) {
      closeThinking();
      closeText();
      for (const rawTc of delta.tool_calls as Record<string, unknown>[]) {
        const idx = typeof rawTc.index === "number" ? rawTc.index : 0;
        const fn = (rawTc.function as Record<string, unknown> | undefined) ?? {};
        let contentIndex = toolIndexMap.get(idx);
        if (contentIndex === undefined) {
          contentIndex = partial.content.length;
          toolIndexMap.set(idx, contentIndex);
          toolArgBuffers.set(idx, "");
          const tc: ToolCall = {
            type: "toolCall",
            id: typeof rawTc.id === "string" && rawTc.id ? rawTc.id : `call_${randomUUID().slice(0, 12)}`,
            name: typeof fn.name === "string" ? fn.name : "",
            arguments: {},
          };
          partial.content.push(tc);
          emitEvent({ type: "toolcall_start", contentIndex, partial });
        } else if (typeof fn.name === "string" && fn.name) {
          const tc = partial.content[contentIndex] as ToolCall;
          if (!tc.name) tc.name = fn.name;
        }
        if (typeof fn.arguments === "string" && fn.arguments.length > 0) {
          toolArgBuffers.set(idx, (toolArgBuffers.get(idx) ?? "") + fn.arguments);
          emitEvent({ type: "toolcall_delta", contentIndex, delta: fn.arguments, partial });
        }
      }
    }
  };

  try {
    emitEvent({ type: "start", partial });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let req: http.ClientRequest;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (err !== undefined) reject(err);
        else resolve();
      };
      const failStream = (err: unknown) => {
        try { req.destroy(); } catch { /* ignore */ }
        finish(err);
      };

      const dispatchSseLine = (rawLine: string, onParseFailureIsEnd = false): boolean => {
        const line = rawLine.trim();
        if (!line || !line.startsWith("data:")) return true;
        const dataStr = line.slice(5).trim();
        if (!dataStr) return true;
        if (dataStr === "[DONE]") {
          sawDone = true;
          return true;
        }
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(dataStr) as Record<string, unknown>;
        } catch {
          // Ignore malformed partial keep-alive chunk.
        }
        if (parsed) {
          try {
            processChunk(parsed);
          } catch (chunkErr) {
            if (onParseFailureIsEnd) finish(chunkErr);
            else failStream(chunkErr);
            return false;
          }
        }
        return true;
      };

      req = http.request(
        {
          socketPath,
          path: "/v1/chat/completions",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
            accept: "text/event-stream",
          },
        },
        (res) => {
          if ((res.statusCode ?? 500) >= 400) {
            let errBody = "";
            res.setEncoding("utf8");
            res.on("data", (c: string) => { if (errBody.length < 4096) errBody += c; });
            res.on("end", () => {
              const status = res.statusCode ?? 500;
              const extracted = extractLocalLlmErrorDiagnostics(status, errBody, modelId);
              const warnParts = [
                `model=${modelId}`,
                `status=${status}`,
                extracted.diagnostics.errorType ? `type=${extracted.diagnostics.errorType}` : undefined,
                extracted.diagnostics.reasonCategory ? `category=${extracted.diagnostics.reasonCategory}` : undefined,
                extracted.nPromptTokens !== undefined ? `n_prompt_tokens=${extracted.nPromptTokens}` : undefined,
                extracted.nCtx !== undefined ? `n_ctx=${extracted.nCtx}` : undefined,
              ].filter(Boolean);
              console.warn(`[local-llm] HTTP error (${warnParts.join(", ")})`);
              finish(new LocalLlmRequestError(
                `Local LLM returned HTTP ${status}: ${errBody.trim() || "request failed"}`,
                extracted.diagnostics,
              ));
            });
            res.on("error", (err) => {
              finish(err);
            });
            return;
          }
          let buffer = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            if (settled) return;
            buffer += chunk;
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";
            for (const rawLine of lines) {
              if (!dispatchSseLine(rawLine, false)) return;
            }
          });
          res.on("end", () => {
            if (settled) return;
            if (!dispatchSseLine(buffer, true)) return;
            const { exited } = getServerErrorContext();
            if ((!sawFinishReason && !sawDone) || (exited && !sawFinishReason)) {
              finish(
                new LocalLlmRequestError(
                  exited
                    ? "Local LLM server exited before finishing the response."
                    : "Local LLM stream ended unexpectedly before completion.",
                  {
                    errorType: exited ? "server_exited" : "stream_truncated",
                    reasonCategory: "local_unavailable",
                  },
                ),
              );
              return;
            }
            finish();
          });
          res.on("error", (err) => {
            finish(err);
          });
        },
      );

      const onAbort = () => {
        req.destroy(new DOMException("Aborted", "AbortError"));
      };
      if (signal.aborted) {
        onAbort();
        finish(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("error", (err) => {
        if (signal.aborted) {
          finish(err);
          return;
        }
        const { exited, stderrTail } = getServerErrorContext();
        const rawTail = stderrTail.join("").trim();
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[local-llm] socket error (model=${modelId}, exited=${exited}):`,
          scrubLogMessage(rawTail || msg),
        );
        finish(new LocalLlmRequestError(
          msg,
          { errorType: exited ? "server_exited" : "server_unreachable", reasonCategory: "local_unavailable" },
        ));
      });
      req.write(payload);
      req.end();
    });

    closeThinking();
    closeText();
    closeTools();
    if (partial.content.some((c) => c.type === "toolCall") && stopReason === "stop") {
      stopReason = "toolUse";
    }
    partial.stopReason = stopReason;
    partial.durationMs = Date.now() - partial.timestamp;
    onCompleteSuccess();
    emitEvent({ type: "done", reason: stopReason, message: partial });
    return partial;
  } catch (err) {
    return completeLocalStreamWithError(partial, modelId, err, signal.aborted, emitEvent);
  }
}
