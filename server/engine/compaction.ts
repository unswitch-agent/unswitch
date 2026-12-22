// Two-tier context compaction and stale screenshot eviction for bounded token usage:
// - Stale tool-image eviction drops older tool screenshots at turn boundaries while preserving user images.
// - Tier-1 (zero LLM cost): archives oversized historical tool outputs into FTS5 when above watermark.
// - Tier-2 (structured checkpoint): summarizes older turns on the same provider (or fast same-provider model)
//   while never splitting toolCall/toolResult pairs or resetting disclosure/private-source state.

import type { Api, Message, Model } from "@earendil-works/pi-ai";
import type { Chat, ModelRef } from "../../shared/types.ts";
import { completeOnce, ModelConsentRequired } from "../core/providers.ts";
import { buildCompactionInstructions } from "../disclosure/auxiliary-input.ts";
import { effectiveChatModel, modelSelectionKey } from "../disclosure/model-transfer.ts";
import type { UserState } from "../store/db.ts";
import { SUMMARY_START, SUMMARY_END } from "../store/transcript-privacy.ts";
import { scrubLogMessage } from "../store/private.ts";
import { resolveBackgroundModel } from "./background-model.ts";
import { modelCategoriesForSource } from "../store/model-context.ts";
import { archiveToolOutput, listArchivedEntries, type ArchivedEntrySummary } from "./context-archive.ts";

const CHARS_PER_TOKEN = 4;
const TOKENS_PER_IMAGE = 1_200;
const MASK_MIN_CHARS = 800;
const TIER1_MAX_TOKENS = 60_000;
const ARCHIVE_LOOKUP = "search_tool_output";
const TIER2_RESERVE_TOKENS = 16_384;
const MAX_SERIALIZED_COMPACTION_CHARS = 48_000;
export const STALE_TOOL_IMAGE_NOTE = "[Earlier tool screenshot omitted to save context tokens.]";
export const MID_TURN_IMAGE_KEEP_LATEST = 2;
export const MID_TURN_IMAGE_TRIGGER_ABOVE = 4;

export const COMPACTION_SUMMARY_PREFIX = SUMMARY_START;
export const COMPACTION_SUMMARY_SUFFIX = SUMMARY_END;

export interface CompactionOutcome {
  messages: Message[];
  evictedImages: number;
  maskedCount: number;
  compacted: boolean;
  modelGenerated: boolean;
  summaryMessageText?: string;
}

export function isCompactionSummaryMessage(message: Message | undefined): string | null {
  if (!message || message.role !== "user" || typeof message.content !== "string") return null;
  if (!message.content.startsWith(COMPACTION_SUMMARY_PREFIX) || !message.content.endsWith(COMPACTION_SUMMARY_SUFFIX)) {
    return null;
  }
  return message.content.slice(COMPACTION_SUMMARY_PREFIX.length, -COMPACTION_SUMMARY_SUFFIX.length);
}

export function estimateMessageTokens(message: Message): number {
  let chars = 0;
  let images = 0;
  if (message.role === "user") {
    if (typeof message.content === "string") {
      chars += message.content.length;
    } else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type === "image") images++;
      }
    }
    return Math.ceil(chars / CHARS_PER_TOKEN) + images * TOKENS_PER_IMAGE + 12;
  }
  if (message.role === "assistant") {
    for (const block of message.content) {
      if (block.type === "text") chars += block.text.length;
      else if (block.type === "thinking") chars += block.thinking.length;
      else if (block.type === "toolCall") chars += block.name.length + JSON.stringify(block.arguments ?? {}).length + 24;
    }
    return Math.ceil(chars / CHARS_PER_TOKEN) + 16;
  }
  if (message.role === "toolResult") {
    for (const block of message.content) {
      if (block.type === "text") chars += block.text.length;
      else if (block.type === "image") images++;
    }
    return Math.ceil(chars / CHARS_PER_TOKEN) + images * TOKENS_PER_IMAGE + 12;
  }
  return 16;
}

export function estimateContextTokens(
  systemPrompt: string,
  tools: readonly unknown[],
  messages: readonly Message[],
): number {
  const fixedChars = systemPrompt.length + JSON.stringify(tools).length;
  let total = Math.ceil(fixedChars / CHARS_PER_TOKEN);
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

/**
 * Removes older image blocks from `toolResult` messages across prior turns while keeping
 * user-attached images and the newest `keepLatestToolImages` tool screenshots untouched.
 */
export function evictStaleToolImages(
  messages: readonly Message[],
  keepLatestToolImages = 1,
): { messages: Message[]; evictedCount: number } {
  let remainingToKeep = Math.max(0, Math.floor(keepLatestToolImages));
  let evictedCount = 0;
  const out = [...messages];

  for (let i = out.length - 1; i >= 0; i--) {
    const msg = out[i];
    if (!msg || msg.role !== "toolResult" || !Array.isArray(msg.content)) continue;
    const hasImage = msg.content.some((block) => block.type === "image");
    if (!hasImage) continue;

    let changed = false;
    const nextContent = [...msg.content];
    for (let j = nextContent.length - 1; j >= 0; j--) {
      const block = nextContent[j];
      if (!block || block.type !== "image") continue;
      if (remainingToKeep > 0) {
        remainingToKeep--;
        continue;
      }
      nextContent[j] = { type: "text", text: STALE_TOOL_IMAGE_NOTE };
      changed = true;
      evictedCount++;
    }
    if (changed) {
      out[i] = { ...msg, content: nextContent };
    }
  }

  return { messages: out, evictedCount };
}

/**
 * Evicts older tool-result screenshots mid-turn in chunks to bound multimodal token growth while
 * preserving provider prompt caches across consecutive steps: eviction triggers only once total
 * tool-result images exceed `triggerAbove`, keeping the newest `keepLatest` tool screenshots intact.
 */
export function evictMidTurnToolImages(
  messages: readonly Message[],
  opts: {
    keepLatest?: number;
    triggerAbove?: number;
    onEvicted?: (previous: Message, next: Message) => void;
  } = {},
): { messages: Message[]; evictedCount: number } {
  const keepLatest = Math.max(0, Math.floor(opts.keepLatest ?? MID_TURN_IMAGE_KEEP_LATEST));
  const triggerAbove = Math.max(keepLatest, Math.floor(opts.triggerAbove ?? MID_TURN_IMAGE_TRIGGER_ABOVE));
  let totalToolImages = 0;
  for (const msg of messages) {
    if (!msg || msg.role !== "toolResult" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block && block.type === "image") totalToolImages++;
    }
  }
  if (totalToolImages <= triggerAbove) {
    return { messages: [...messages], evictedCount: 0 };
  }

  let remainingToKeep = keepLatest;
  let evictedCount = 0;
  const out = [...messages];

  for (let i = out.length - 1; i >= 0; i--) {
    const msg = out[i];
    if (!msg || msg.role !== "toolResult" || !Array.isArray(msg.content)) continue;
    const hasImage = msg.content.some((block) => block.type === "image");
    if (!hasImage) continue;

    let changed = false;
    const nextContent = [...msg.content];
    for (let j = nextContent.length - 1; j >= 0; j--) {
      const block = nextContent[j];
      if (!block || block.type !== "image") continue;
      if (remainingToKeep > 0) {
        remainingToKeep--;
        continue;
      }
      nextContent[j] = { type: "text", text: STALE_TOOL_IMAGE_NOTE };
      changed = true;
      evictedCount++;
    }
    if (changed) {
      const nextMsg: Message = { ...msg, content: nextContent };
      out[i] = nextMsg;
      opts.onEvicted?.(msg, nextMsg);
    }
  }

  return { messages: out, evictedCount };
}

function findProtectedTailStart(messages: readonly Message[], keepRecentTokens: number): number {
  let acc = 0;
  let idx = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg) continue;
    acc += estimateMessageTokens(msg);
    idx = i;
    if (acc >= keepRecentTokens) break;
  }
  // Never start the preserved suffix on a toolResult (would orphan its assistant toolCall).
  while (idx > 0 && messages[idx]?.role === "toolResult") {
    idx--;
  }
  return idx;
}

/**
 * Selects the cut index `0 < cut < messages.length` for Tier-2 compaction without splitting any
 * assistant `toolCall` from its corresponding `toolResult` messages. Returns -1 if unsafe or too short.
 */
export function findSafeCompactionCutIndex(
  messages: readonly Message[],
  contextWindow: number,
): number {
  if (messages.length < 6) return -1;
  const keepRecentTokens = Math.max(2_000, Math.min(20_000, Math.floor(contextWindow * 0.25)));
  let cut = findProtectedTailStart(messages, keepRecentTokens);
  const minPrefix = isCompactionSummaryMessage(messages[0]) ? 3 : 4;

  // If moving backward pulled us too close to the beginning, step forward past the active tool chain instead.
  if (cut < minPrefix) {
    cut = Math.min(messages.length - 1, minPrefix);
    while (cut < messages.length && messages[cut]?.role === "toolResult") {
      cut++;
    }
    // Also do not stop immediately on an assistant toolCall message whose toolResults follow next.
    while (cut < messages.length && messages[cut]?.role === "assistant" && messages[cut + 1]?.role === "toolResult") {
      cut++;
      while (cut < messages.length && messages[cut]?.role === "toolResult") cut++;
    }
  }

  if (cut < minPrefix || cut >= messages.length) return -1;
  // Final invariant guard: cut must not leave a toolResult at messages[cut].
  if (messages[cut]?.role === "toolResult") return -1;
  return cut;
}

const MIN_ROLLING_TOOL_CHARS = 12_000;
const BASE_ROLLING_TOOL_CHARS = 24_000;
// Holds several full document reads, and stays well below the vault's limit for one inspected request.
const MAX_ROLLING_TOOL_CHARS = 320_000;
const NON_ROLLING_MASK_TOOLS = new Set(["load_skill"]);

/** Scales mid-turn rolling tool-output retention with model context window to avoid context amnesia. */
export function rollingToolCharBudget(contextWindow = 128_000): number {
  if (contextWindow <= 40_000) return MIN_ROLLING_TOOL_CHARS;
  return Math.min(
    MAX_ROLLING_TOOL_CHARS,
    Math.max(BASE_ROLLING_TOOL_CHARS, Math.floor(contextWindow * 0.6)),
  );
}

function maskable(text: string, toolName = ""): boolean {
  return text.length >= MASK_MIN_CHARS && (toolName === ARCHIVE_LOOKUP || !text.includes("search_tool_output("));
}

/** A lookup came from the archive, so it only needs a pointer back, never a second copy. */
function lookupPointer(text: string): string | undefined {
  const found = /^\[(ctx_[A-Za-z0-9]+) · .{1,200} · offset (\d+) of \d+\]$/m.exec(text);
  return found ? `[Earlier section of archived output removed to save space. Call search_tool_output(id: "${found[1]}", offset: ${found[2]}) to read it again.]` : undefined;
}

// Use hysteresis so small additions do not continually invalidate cached
// prefixes. Protect complete recent tool batches even if one exceeds budget.
function rollingCut(messages: readonly Message[], contextWindow = 128_000): number {
  const budget = rollingToolCharBudget(contextWindow);
  let chars = 0;
  let cut = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "toolResult" && !NON_ROLLING_MASK_TOOLS.has(msg.toolName ?? "")) {
      for (const b of msg.content) {
        if (b.type === "text" && maskable(b.text, msg.toolName)) chars += b.text.length;
      }
    }
    if (!cut && chars >= budget / 2 && msg.role === "assistant") cut = i;
    if (cut && chars > budget) return cut;
  }
  return 0;
}

/**
 * Tier-1 observation masking (zero LLM cost): archives oversized older `toolResult` payloads to
 * SQLite FTS5 and swaps compact `ctx_...` retrieval pointers into the prefix before `protectedFrom`.
 */
export function maskOldToolResults(
  chatId: string,
  messages: readonly Message[],
  contextWindow: number,
  onMasked?: (toolName: string, originalText: string, stubText: string) => void,
  resolveSource?: (toolName: string) => string,
  rollingOnly = false,
): { messages: Message[]; maskedCount: number; savedChars: number } {
  const keepRecentTokens = Math.max(2_000, Math.min(20_000, Math.floor(contextWindow * 0.25)));
  const windowCut = rollingOnly ? 0 : findProtectedTailStart(messages, keepRecentTokens);
  const protectedFrom = Math.max(rollingCut(messages, contextWindow), windowCut);
  if (protectedFrom <= 0) return { messages: [...messages], maskedCount: 0, savedChars: 0 };

  let maskedCount = 0;
  let savedChars = 0;
  const out = [...messages];

  for (let i = 0; i < protectedFrom; i++) {
    const msg = out[i];
    if (!msg || msg.role !== "toolResult" || !Array.isArray(msg.content)) continue;
    if (i >= windowCut && NON_ROLLING_MASK_TOOLS.has(msg.toolName ?? "")) continue;
    let changed = false;
    const nextContent = msg.content.map((block) => {
      if (block.type !== "text" || !maskable(block.text, msg.toolName)) {
        return block;
      }
      const toolName = msg.toolName || "tool";
      const pointer = toolName === ARCHIVE_LOOKUP ? lookupPointer(block.text) : undefined;
      if (pointer) {
        onMasked?.(toolName, block.text, pointer);
        changed = true;
        maskedCount++;
        savedChars += Math.max(0, block.text.length - pointer.length);
        return { type: "text" as const, text: pointer };
      }
      const rawSource = resolveSource ? resolveSource(toolName) : toolName;
      const source = rawSource === "" ? "" : modelCategoriesForSource(rawSource) ? rawSource : "search_tool_output";
      const archived = archiveToolOutput({
        chatId,
        toolName,
        text: block.text,
        source,
      });
      const stub = `[Earlier tool output from ${toolName} (${block.text.length} chars) archived as ${archived.id}. Call search_tool_output(id: "${archived.id}", query: "...") if you need details.]`;
      onMasked?.(toolName, block.text, stub);
      changed = true;
      maskedCount++;
      savedChars += Math.max(0, block.text.length - stub.length);
      return { type: "text" as const, text: stub };
    });
    if (changed) {
      out[i] = { ...msg, content: nextContent };
    }
  }

  return { messages: out, maskedCount, savedChars };
}

/** True when the model can see an archive ID, so it needs the tool that reads it. */
export function mentionsArchive(messages: readonly Message[]): boolean {
  const hasId = (text: string) => /\bctx_[a-z0-9]{6}/i.test(text);
  return messages.some(({ content }) => typeof content === "string" ? hasId(content)
    : content.some(block => block.type === "text" && hasId(block.text)));
}

function serializeMessagesForCompaction(messages: readonly Message[]): string {
  const lines: string[] = [];
  let budget = MAX_SERIALIZED_COMPACTION_CHARS;
  for (const m of messages) {
    if (budget <= 0) break;
    let line = "";
    if (m.role === "user") {
      const text = typeof m.content === "string"
        ? m.content
        : m.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n");
      line = `User: ${text}`;
    } else if (m.role === "assistant") {
      const parts: string[] = [];
      for (const b of m.content) {
        if (b.type === "text" && b.text.trim()) parts.push(b.text.trim());
        else if (b.type === "toolCall") parts.push(`[Called ${b.name}(${JSON.stringify(b.arguments ?? {}).slice(0, 240)})]`);
      }
      if (parts.length) line = `Assistant: ${parts.join("\n")}`;
    } else if (m.role === "toolResult") {
      const text = m.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n");
      const clipped = text.length > 2_000 ? `${text.slice(0, 1_500)}…\n${text.slice(-300)}` : text;
      line = `Tool (${m.toolName}${m.isError ? ", error" : ""}): ${clipped}`;
    }
    if (!line.trim()) continue;
    const chunk = line.slice(0, budget);
    lines.push(chunk);
    budget -= chunk.length + 2;
  }
  return lines.join("\n\n");
}

function buildDeterministicFallbackCheckpoint(
  previousSummary: string | null,
  dropped: readonly Message[],
  archivedEntries: readonly ArchivedEntrySummary[],
): string {
  const sections: string[] = [];
  if (previousSummary) {
    sections.push(previousSummary.slice(0, 2_000));
  }
  const userGoals = dropped
    .filter((m) => m.role === "user")
    .slice(-5)
    .map((m) => {
      const txt = typeof m.content === "string"
        ? m.content
        : m.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join(" ");
      return `- ${txt.replace(/\s+/g, " ").trim().slice(0, 240)}`;
    });
  if (userGoals.length) {
    sections.push(`## Goal & Recent User Requests\n${userGoals.join("\n")}`);
  }
  const assistantNotes = dropped
    .filter((m) => m.role === "assistant")
    .slice(-6)
    .map((m) => {
      const txt = m.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join(" ");
      return `- ${txt.replace(/\s+/g, " ").trim().slice(0, 240)}`;
    })
    .filter((l) => l.length > 3);
  if (assistantNotes.length) {
    sections.push(`## Prior Assistant Progress\n${assistantNotes.join("\n")}`);
  }
  if (archivedEntries.length) {
    const refs = archivedEntries.slice(0, 20).map((e) => `- ${e.id} (${e.toolName}, ${e.charCount} chars)`).join("\n");
    sections.push(`## Archived Outputs\nUse search_tool_output(id: "...") to inspect:\n${refs}`);
  }
  return sections.join("\n\n") || "## Goal\nEarlier turns were condensed to fit the model context window.";
}

export interface CompactTranscriptParams {
  state: UserState;
  userId: string;
  chat: Chat;
  activeModel: ModelRef;
  model: Pick<Model<Api>, "id" | "provider" | "contextWindow">;
  systemPrompt: string;
  tools: readonly unknown[];
  messages: Message[];
  signal?: AbortSignal;
  historyCurrent?: () => boolean;
  allowArchiveMasking?: boolean;
  resolveSource?: (toolName: string) => string;
  onMasked?: (toolName: string, originalText: string, stubText: string) => void;
}

/**
 * Runs stale tool-image eviction, Tier-1 FTS5 observation masking, and Tier-2 checkpoint
 * summarization when transcript tokens cross window thresholds.
 */
export async function compactTranscriptIfNeeded(params: CompactTranscriptParams): Promise<CompactionOutcome> {
  const { state, userId, chat, activeModel, model, systemPrompt, tools, signal, allowArchiveMasking = true, resolveSource, onMasked } = params;
  const contextWindow = Math.max(8_192, model.contextWindow || 128_000);
  const { messages: afterImages, evictedCount: evictedImages } = evictStaleToolImages(params.messages, 1);

  const tier1Threshold = Math.max(8_000, Math.min(Math.max(TIER1_MAX_TOKENS, Math.floor(contextWindow * 0.12)), Math.floor(contextWindow * 0.6)));
  const reserve = Math.min(TIER2_RESERVE_TOKENS, Math.floor(contextWindow * 0.3));
  const tier2Threshold = Math.max(12_000, Math.min(Math.floor(contextWindow * 0.75), contextWindow - reserve));

  let current = afterImages;
  let maskedCount = 0;
  let estimated = estimateContextTokens(systemPrompt, tools, current);

  if (allowArchiveMasking) {
    const masked = maskOldToolResults(chat.id, current, contextWindow, onMasked, resolveSource, estimated <= tier1Threshold);
    current = masked.messages;
    maskedCount = masked.maskedCount;
    if (maskedCount) estimated = estimateContextTokens(systemPrompt, tools, current);
  }

  if (estimated <= tier2Threshold) {
    return { messages: current, evictedImages, maskedCount, compacted: false, modelGenerated: false };
  }

  const cut = findSafeCompactionCutIndex(current, contextWindow);
  if (cut <= 0) {
    return { messages: current, evictedImages, maskedCount, compacted: false, modelGenerated: false };
  }

  const previousSummary = isCompactionSummaryMessage(current[0]);
  const startIdx = previousSummary ? 1 : 0;
  const dropped = current.slice(startIdx, cut);
  const serialized = serializeMessagesForCompaction(dropped);
  const archivedEntries = listArchivedEntries(chat.id);
  const archiveSection = archivedEntries.length
    ? `\n\nArchived tool outputs available in this chat (preserve relevant ctx_... IDs):\n${archivedEntries
        .slice(0, 20)
        .map((e) => `- ${e.id}: ${e.toolName} (${e.charCount} chars)`)
        .join("\n")}`
    : "";

  const promptParts: string[] = [];
  if (previousSummary) {
    promptParts.push(`<previous-checkpoint>\n${previousSummary}\n</previous-checkpoint>`);
  }
  promptParts.push(`<conversation>\n${serialized}\n</conversation>${archiveSection}`);
  const prompt = promptParts.join("\n\n");

  const activeKey = modelSelectionKey(activeModel);
  const bgModel = resolveBackgroundModel(state, activeModel);
  const bgKey = modelSelectionKey(bgModel);
  const stillAllowed = () =>
    params.historyCurrent?.() !== false &&
    state.chats.includes(chat) &&
    modelSelectionKey(effectiveChatModel(state, chat)) === activeKey &&
    modelSelectionKey(resolveBackgroundModel(state, activeModel)) === bgKey;

  let summaryBody = "";
  let modelGenerated = false;
  try {
    const reply = await completeOnce(bgModel, buildCompactionInstructions(state.settings.locale), prompt, {
      purpose: "compaction",
      chat,
      allowRunning: true,
      userId,
      maxTokens: 1_600,
      signal,
      stillAllowed,
    });
    if (reply.trim()) {
      summaryBody = reply.trim();
      modelGenerated = bgKey === activeKey;
    }
  } catch (err) {
    if (err instanceof ModelConsentRequired || estimated <= Math.floor(contextWindow * 0.9)) {
      if (!(err instanceof ModelConsentRequired)) {
        console.warn("[compaction] Tier-2 compaction skipped due to provider error:", scrubLogMessage(err));
      }
      if (estimated <= Math.floor(contextWindow * 0.9)) {
        return { messages: current, evictedImages, maskedCount, compacted: false, modelGenerated: false };
      }
    } else {
      console.warn("[compaction] Tier-2 compaction fell back after error:", scrubLogMessage(err));
    }
  }

  if (!summaryBody) {
    if (estimated <= Math.floor(contextWindow * 0.9)) {
      return { messages: current, evictedImages, maskedCount, compacted: false, modelGenerated: false };
    }
    summaryBody = buildDeterministicFallbackCheckpoint(previousSummary, dropped, archivedEntries);
    modelGenerated = false;
  }

  const summaryMessageText = `${COMPACTION_SUMMARY_PREFIX}${summaryBody}${COMPACTION_SUMMARY_SUFFIX}`;
  const checkpoint: Message = { role: "user", content: summaryMessageText, timestamp: Date.now() };
  return {
    messages: [checkpoint, ...current.slice(cut)],
    evictedImages,
    maskedCount,
    compacted: true,
    modelGenerated,
    summaryMessageText,
  };
}
