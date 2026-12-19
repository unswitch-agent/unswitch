// OpenAI-compatible payload construction, context-window compaction, and error diagnostics for local llama.cpp inference.

import type {
  Context,
  Message,
  SystemMessage,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCall,
} from "@earendil-works/pi-ai";
import { type LocalLlmSpec, resolveLocalContextSize } from "../../shared/local-llm.ts";
import { isRecord } from "../../shared/record.ts";
import { type SafeStreamDiagnostics, toSafeStreamDiagnostics } from "../models/stream-errors.ts";

export { resolveLocalContextSize };

const REASONING_BUDGET_MESSAGE = "\n\nI have enough context to answer clearly now.\n";

const QWEN_REASONING_BUDGETS: Record<LocalLlmSpec["family"], Record<string, number>> = {
  "qwen3.5": { minimal: 256, low: 384, medium: 1_024, high: 2_560, xhigh: 4_096, max: 4_096 },
  qwen3: { minimal: 256, low: 512, medium: 1_536, high: 4_096, xhigh: 6_144, max: 6_144 },
  "qwen3-moe": { minimal: 256, low: 512, medium: 1_536, high: 4_096, xhigh: 6_144, max: 6_144 },
};

function resolveReasoningBudgetTokens(
  spec: LocalLlmSpec,
  options: Record<string, unknown>,
  maxTokens: number,
): number {
  const level = typeof options.reasoning === "string" ? options.reasoning : "medium";
  const overrides = isRecord(options.thinkingBudgets) ? options.thinkingBudgets : undefined;
  const overrideVal = overrides ? overrides[level] : undefined;
  const familyBudgets = QWEN_REASONING_BUDGETS[spec.family];
  const rawBudget = typeof overrideVal === "number" && Number.isFinite(overrideVal) && overrideVal > 0
    ? Math.floor(overrideVal)
    : (familyBudgets[level] ?? 1_536);
  let maxThink: number;
  if (maxTokens <= 64) {
    maxThink = Math.max(16, Math.floor(maxTokens * 0.5));
  } else {
    const minVisibleReserve = maxTokens >= 1024 ? Math.min(2_048, Math.floor(maxTokens * 0.5)) : 0;
    maxThink = Math.max(32, Math.min(Math.floor(maxTokens * 0.75), maxTokens - minVisibleReserve));
  }
  return Math.min(rawBudget, maxThink);
}

export class LocalLlmRequestError extends Error {
  readonly diagnostics: SafeStreamDiagnostics;
  constructor(message: string, diagnostics: SafeStreamDiagnostics) {
    super(message);
    this.name = "LocalLlmRequestError";
    this.diagnostics = diagnostics;
  }
}

function systemMessageText(msg: Pick<SystemMessage, "content" | "sections">): string {
  const base = typeof msg.content === "string"
    ? msg.content
    : msg.content.map((part) => part.text).join("");
  if (!msg.sections) return base;
  const sectionText = Object.values(msg.sections)
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join("\n\n");
  if (!sectionText) return base;
  return base ? `${base}\n\n${sectionText}` : sectionText;
}

export function extractLocalLlmErrorDiagnostics(
  statusCode: number | undefined,
  rawBody: string,
  modelId: string,
  fallbackType?: string,
): { diagnostics: SafeStreamDiagnostics; nPromptTokens?: number; nCtx?: number } {
  let parsedObj: Record<string, unknown> | undefined;
  const trimmed = rawBody.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) parsedObj = parsed;
    } catch {
      // Non-JSON error body; fall back to raw status/text scanning.
    }
  }
  const errRecord = parsedObj && isRecord(parsedObj.error) ? parsedObj.error : parsedObj;
  const jsonCode = errRecord && (typeof errRecord.code === "number" || typeof errRecord.code === "string")
    ? String(errRecord.code)
    : undefined;
  const errorCode = statusCode !== undefined ? String(statusCode) : jsonCode;
  const jsonType = errRecord && typeof errRecord.type === "string" ? errRecord.type : fallbackType;
  const jsonMsg = errRecord && typeof errRecord.message === "string"
    ? errRecord.message
    : parsedObj && typeof parsedObj.error === "string"
      ? parsedObj.error
      : trimmed;
  const nPromptTokens = errRecord && typeof errRecord.n_prompt_tokens === "number" ? errRecord.n_prompt_tokens : undefined;
  const nCtx = errRecord && typeof errRecord.n_ctx === "number" ? errRecord.n_ctx : undefined;
  const transientRaw = [jsonMsg, trimmed].filter(Boolean).join(" ");
  const diagnostics = toSafeStreamDiagnostics(
    {
      ...(errorCode ? { errorCode } : {}),
      ...(jsonType ? { errorType: jsonType } : {}),
    },
    transientRaw,
    modelId,
  );
  return {
    diagnostics,
    ...(nPromptTokens !== undefined ? { nPromptTokens } : {}),
    ...(nCtx !== undefined ? { nCtx } : {}),
  };
}

function normalizeToolParameters(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "object", properties: {} };
  }
  const copy = { ...(raw as Record<string, unknown>) };
  delete copy.$schema;
  if (!copy.type) copy.type = "object";
  return copy;
}

const COMPACT_NOTICE = "[Earlier turns in this chat were trimmed to fit the local model context window.]";

function estimateMessageTokens(msg: Record<string, unknown>): number {
  let chars = 0;
  if (typeof msg.content === "string") chars += msg.content.length;
  if (typeof msg.reasoning_content === "string") chars += msg.reasoning_content.length;
  if (typeof msg.name === "string") chars += msg.name.length;
  if (Array.isArray(msg.tool_calls)) chars += JSON.stringify(msg.tool_calls).length;
  return 8 + Math.ceil(chars / 3.5);
}

export function estimateOpenAiPayloadTokens(payload: {
  messages?: unknown;
  tools?: unknown;
}): number {
  const messages = Array.isArray(payload.messages) ? (payload.messages as Record<string, unknown>[]) : [];
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  let total = 32;
  for (const m of messages) total += estimateMessageTokens(m);
  if (tools.length > 0) total += Math.ceil(JSON.stringify(tools).length / 3.5) + 64;
  return total;
}

function trimToolContent(msg: Record<string, unknown>, targetChars: number, note: string): boolean {
  if (typeof msg.content !== "string" || msg.content.length <= targetChars) return false;
  msg.content = `${msg.content.slice(0, targetChars)}\n${note}`;
  return true;
}

function groupTurnMessages(bodyMessages: Record<string, unknown>[]): Record<string, unknown>[][] {
  const groups: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  for (const msg of bodyMessages) {
    if (msg.role === "user" && current.length > 0) {
      groups.push(current);
      current = [msg];
    } else {
      current.push(msg);
    }
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

export function buildLocalOpenAiPayload(
  spec: LocalLlmSpec,
  context: Context,
  options: Record<string, unknown>,
  stream: boolean,
  ctxSize = spec.contextWindow,
): { payload: Record<string, unknown>; compacted: boolean; estimatedTokensBefore: number; estimatedTokensAfter: number } {
  const systemParts: string[] = [];
  const pushSystemPart = (text: string) => {
    if (!text.trim()) return;
    if (systemParts.length > 0 && systemParts[systemParts.length - 1] === text) return;
    systemParts.push(text);
  };

  let bodyMessages: Record<string, unknown>[] = [];
  const toolsByName = new Map<string, Tool>();
  for (const t of context.tools ?? []) toolsByName.set(t.name, t);

  if (typeof context.systemPrompt === "string") {
    pushSystemPart(context.systemPrompt);
  }

  const wantContinueFinal =
    options.continueFinalMessage === true ||
    (isRecord(options.samplingParams) && options.samplingParams.continue_final_message === true);
  const enableThinking =
    spec.supportsThinking && !wantContinueFinal && options.reasoning !== undefined && options.reasoning !== "off";

  const msgs = context.messages as Message[];
  let lastUserIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  for (let msgIdx = 0; msgIdx < msgs.length; msgIdx++) {
    const msg = msgs[msgIdx];
    if (!msg) continue;
    if (msg.role === "system") {
      for (const t of msg.toolsAdded ?? []) toolsByName.set(t.name, t);
      for (const rem of msg.toolsRemoved ?? []) toolsByName.delete(rem.name);
      pushSystemPart(systemMessageText(msg));
      continue;
    }
    if (msg.role === "user") {
      const content = typeof msg.content === "string"
        ? msg.content
        : msg.content.map((p) => (p.type === "text" ? p.text : "[image omitted]")).join("\n");
      const last = bodyMessages[bodyMessages.length - 1];
      if (last?.role === "user") {
        last.content = `${typeof last.content === "string" ? last.content : ""}\n\n${content}`;
      } else {
        bodyMessages.push({ role: "user", content });
      }
      continue;
    }
    if (msg.role === "assistant") {
      const text = msg.content
        .filter((c): c is TextContent => c.type === "text")
        .map((c) => c.text)
        .join("");
      const thinkingText = enableThinking && msgIdx > lastUserIdx
        ? msg.content
            .filter((c): c is ThinkingContent => c.type === "thinking")
            .map((c) => c.thinking)
            .filter((s) => s.length > 0)
            .join("\n")
        : "";
      const toolCalls = msg.content
        .filter((c): c is ToolCall => c.type === "toolCall")
        .map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments ?? {}),
          },
        }));
      const assistantMsg: Record<string, unknown> = { role: "assistant" };
      if (text || toolCalls.length === 0) assistantMsg.content = text || "";
      else assistantMsg.content = null;
      if (thinkingText) assistantMsg.reasoning_content = thinkingText;
      if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls;
      bodyMessages.push(assistantMsg);
      continue;
    }
    if (msg.role === "toolResult") {
      const text = msg.content
        .map((c) => (c.type === "text" ? c.text : "[image omitted]"))
        .join("\n");
      const toolMsg: Record<string, unknown> = {
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: text,
      };
      if (typeof msg.toolName === "string" && msg.toolName.trim()) {
        toolMsg.name = msg.toolName.trim();
      }
      bodyMessages.push(toolMsg);
    }
  }

  const tools = [...toolsByName.values()].map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: normalizeToolParameters(t.parameters),
    },
  }));

  const systemMessage = systemParts.length > 0 ? { role: "system", content: systemParts.join("\n\n") } : null;
  const fixedTokens =
    32 +
    (systemMessage ? estimateMessageTokens(systemMessage) : 0) +
    (tools.length > 0 ? Math.ceil(JSON.stringify(tools).length / 3.5) + 64 : 0);
  const currentTotalTokens = () =>
    bodyMessages.reduce((sum, msg) => sum + estimateMessageTokens(msg), fixedTokens);

  const effectiveCtx = Math.max(
    4096,
    Math.floor(Number.isFinite(ctxSize) && ctxSize > 0 ? ctxSize : spec.contextWindow),
  );
  const rawMax = typeof options.maxTokens === "number" && Number.isFinite(options.maxTokens)
    ? Math.floor(options.maxTokens)
    : spec.maxTokens;
  const requestedMaxTokens = Math.max(1, Math.min(spec.maxTokens, rawMax));
  const outputReserve = Math.min(requestedMaxTokens, Math.max(2048, Math.floor(effectiveCtx * 0.22)));
  const inputBudget = Math.max(2048, effectiveCtx - outputReserve);

  const estimatedTokensBefore = currentTotalTokens();
  let compacted = false;

  if (estimatedTokensBefore > inputBudget) {
    const findLastAssistantIdx = () => {
      for (let i = bodyMessages.length - 1; i >= 0; i--) {
        if (bodyMessages[i]?.role === "assistant") return i;
      }
      return -1;
    };
    const initialLastAssistantIdx = findLastAssistantIdx();

    // Pass 1: Compact stale earlier `role: "tool"` outputs (oldest first), leaving the latest assistant/tool step untouched.
    if (initialLastAssistantIdx > 0) {
      for (let i = 0; i < initialLastAssistantIdx && currentTotalTokens() > inputBudget; i++) {
        const msg = bodyMessages[i];
        if (!msg || msg.role !== "tool" || typeof msg.content !== "string" || msg.content.length <= 1000) continue;
        const toolLabel = typeof msg.name === "string" && msg.name ? msg.name : "tool";
        const omitted = msg.content.length - 700;
        if (trimToolContent(msg, 700, `… [earlier ${toolLabel} output compacted to fit local model context: ${omitted} chars omitted]`)) {
          compacted = true;
        }
      }
    }

    // Pass 2: Trim oversized trailing tool results if still over budget, keeping >= 1200 chars head.
    const shrinkTrailingTools = (minKeepChars: number) => {
      const currentLastAssistantIdx = findLastAssistantIdx();
      const startIdx = currentLastAssistantIdx >= 0 ? currentLastAssistantIdx + 1 : 0;
      const candidates = bodyMessages
        .map((msg, idx) => ({ msg, idx }))
        .filter(({ msg, idx }) => idx >= startIdx && msg.role === "tool" && typeof msg.content === "string" && msg.content.length > minKeepChars)
        .sort((a, b) => (b.msg.content as string).length - (a.msg.content as string).length);
      for (const { msg } of candidates) {
        const excess = currentTotalTokens() - inputBudget;
        if (excess <= 0) break;
        const content = msg.content as string;
        const keep = Math.max(minKeepChars, Math.floor(content.length - excess * 3.5 - 240));
        if (keep < content.length - 120) {
          if (trimToolContent(msg, keep, "… [truncated to fit local model context; request fewer items or narrow the query]")) {
            compacted = true;
          }
        }
      }
    };
    if (currentTotalTokens() > inputBudget) {
      shrinkTrailingTools(1200);
    }

    // Pass 3: Drop oldest completed user->assistant->tool turn groups atomically so Jinja role alternation stays valid.
    if (currentTotalTokens() > inputBudget) {
      const groups = groupTurnMessages(bodyMessages);
      let droppedTurns = false;
      while (groups.length > 1 && currentTotalTokens() > inputBudget) {
        groups.shift();
        droppedTurns = true;
        bodyMessages = groups.flat();
      }
      if (droppedTurns) {
        compacted = true;
        const firstUser = bodyMessages[0];
        if (firstUser?.role === "user" && typeof firstUser.content === "string" && !firstUser.content.startsWith(COMPACT_NOTICE)) {
          firstUser.content = firstUser.content ? `${COMPACT_NOTICE}\n\n${firstUser.content}` : COMPACT_NOTICE;
        }
      }
    }

    // Final Pass 4 (single-turn huge tool results): shrink trailing tool outputs further if still over budget.
    if (currentTotalTokens() > inputBudget) {
      shrinkTrailingTools(300);
    }
  }

  const estimatedTokensAfter = currentTotalTokens();
  const openAiMessages: Record<string, unknown>[] = systemMessage
    ? [systemMessage, ...bodyMessages]
    : bodyMessages;

  const remainingOutput = Math.max(256, effectiveCtx - Math.ceil(estimatedTokensAfter * 1.05));
  const maxTokens = Math.max(1, Math.min(requestedMaxTokens, remainingOutput));

  const payload: Record<string, unknown> = {
    model: spec.id,
    messages: openAiMessages,
    max_tokens: maxTokens,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
  const lastBodyMsg = bodyMessages[bodyMessages.length - 1];
  const canContinueFinal =
    wantContinueFinal &&
    lastBodyMsg?.role === "assistant" &&
    !Array.isArray(lastBodyMsg.tool_calls);
  if (canContinueFinal) {
    payload.continue_final_message = true;
    payload.add_generation_prompt = false;
  }
  if (typeof options.temperature === "number" && Number.isFinite(options.temperature)) {
    payload.temperature = options.temperature;
  } else if (spec.family === "qwen3.5" || spec.family === "qwen3" || spec.family === "qwen3-moe") {
    if (enableThinking) {
      payload.temperature = 0.6;
      payload.top_p = 0.95;
      payload.top_k = 20;
      payload.min_p = 0;
      payload.presence_penalty = tools.length > 0 ? 0.0 : 0.2;
    } else {
      payload.temperature = 0.7;
      payload.top_p = 0.8;
      payload.top_k = 20;
      payload.min_p = 0;
      payload.presence_penalty = 0.0;
    }
  }
  if (tools.length > 0) {
    payload.tools = tools;
    if (options.toolChoice !== undefined) payload.tool_choice = options.toolChoice;
  }
  if (spec.supportsThinking) {
    payload.chat_template_kwargs = { enable_thinking: enableThinking };
    if (enableThinking) {
      payload.reasoning_budget_tokens = resolveReasoningBudgetTokens(spec, options, maxTokens);
      payload.reasoning_budget_message = REASONING_BUDGET_MESSAGE;
    }
  }
  return { payload, compacted, estimatedTokensBefore, estimatedTokensAfter };
}

export function toOpenAiPayload(
  spec: LocalLlmSpec,
  context: Context,
  options: Record<string, unknown>,
  stream: boolean,
  ctxSize = spec.contextWindow,
): Record<string, unknown> {
  return buildLocalOpenAiPayload(spec, context, options, stream, ctxSize).payload;
}
