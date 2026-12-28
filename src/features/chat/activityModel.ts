// Pure data model that splits assistant message parts between the clean main chat
// transcript and the collapsible right-hand Agent Activity timeline.

import type { ActivityPart, ActivityStatus, ChatMessage, Part, TextPart } from "@shared/types";

export type ActivityFilter = "all" | "thought" | "tool" | "goal";

export type ActivityItem =
  | {
      id: string;
      messageId: string;
      kind: "thought";
      createdAt?: number;
      durationMs?: number;
      status: "streaming" | "done";
      title?: string;
      text: string;
      source: "thinking" | "narration";
    }
  | {
      id: string;
      messageId: string;
      kind: "tool" | "goal";
      createdAt?: number;
      durationMs?: number;
      status: ActivityStatus;
      part: ActivityPart;
    };

export interface MessagePartition {
  chatParts: Part[];
  activityItems: ActivityItem[];
  hasActivity: boolean;
  activeStep: ActivityItem | null;
  completedCount: number;
  errorCount: number;
  waitingCount: number;
  totalDurationMs: number;
  latestStatusLabel: string | null;
}

export interface ConversationActivityTurn {
  messageId: string;
  turnIndex: number;
  promptPreview?: string;
  createdAt: number;
  status?: ChatMessage["status"];
  items: ActivityItem[];
}

export interface ConversationActivity {
  turns: ConversationActivityTurn[];
  items: ActivityItem[];
  counts: Record<ActivityFilter, number>;
  state: "running" | "waiting" | "error" | "done";
  totalDurationMs: number;
}

const GOAL_TOOLS = new Set([
  "today_create_goal",
  "today_update_goal",
  "today_report",
  "schedules_create",
  "schedules_delete",
  "schedules_list",
]);

const INTERACTION_PART_TYPES = new Set<Part["type"]>([
  "approval",
  "connect",
  "artifact",
  "link",
  "live-review",
  "unsent",
]);

export function classifyToolCategory(part: ActivityPart): "tool" | "goal" {
  if (GOAL_TOOLS.has(part.tool) || part.app === "schedules" || part.tool.includes("goal")) {
    return "goal";
  }
  return "tool";
}

function isConciseNarrationText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 420) return false;
  if (/^#{1,6}\s/m.test(trimmed)) return false;
  if (trimmed.includes("```")) return false;
  if (/^\|.+\|$/m.test(trimmed)) return false;
  const paragraphs = trimmed.split(/\n\s*\n/).filter((p) => p.trim().length > 0);
  return paragraphs.length <= 2;
}

/**
 * Treats a short transitional text block placed directly before a tool call as
 * agent narration for the right-hand timeline instead of polluting the main reply.
 * Final text, long prose, headings, code blocks, tables, and text separated from
 * the next tool by an approval/artifact/connect/link card always stay in chat.
 */
export function isIntermediateNarration(parts: readonly Part[], index: number, streaming: boolean): boolean {
  const part = parts[index];
  if (!part || part.type !== "text") return false;
  if (!isConciseNarrationText(part.text)) return false;

  let nextActivityIndex = -1;
  let lastActivityIndex = -1;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]?.type === "activity") {
      if (nextActivityIndex === -1 && i > index) nextActivityIndex = i;
      lastActivityIndex = i;
    }
  }
  if (nextActivityIndex === -1 || lastActivityIndex === -1) return false;

  for (let i = index + 1; i < nextActivityIndex; i++) {
    const between = parts[i];
    if (between && INTERACTION_PART_TYPES.has(between.type)) return false;
  }

  if (streaming) return true;
  for (let i = lastActivityIndex + 1; i < parts.length; i++) {
    const trailing = parts[i];
    if (trailing?.type === "text" && trailing.text.trim().length > 0) return true;
  }
  return false;
}

function normalizeHeading(value: string): string {
  return value.trim().replace(/:$/, "").toLowerCase();
}

function extractThoughtHeading(trimmed: string): { title?: string; body: string } {
  if (!trimmed) return { title: undefined, body: "" };

  const boldHeading = /^\*\*([^*\n]{2,100})\*\*(?:\s*\n+([\s\S]+))?$/.exec(trimmed);
  if (boldHeading?.[1]) {
    return { title: boldHeading[1].trim(), body: (boldHeading[2] ?? "").trim() };
  }

  const lines = trimmed.split("\n");
  if (lines.length >= 2) {
    const first = (lines[0] ?? "").trim();
    const rest = lines.slice(1).join("\n").trim();
    const isShortHeading =
      first.length >= 3 &&
      first.length <= 72 &&
      !first.endsWith(",") &&
      !first.endsWith(";") &&
      !/^[-*•\d]/.test(first) &&
      (lines[1]?.trim() === "" || !first.endsWith("."));
    if (isShortHeading && rest) {
      return { title: first.replace(/:$/, ""), body: rest };
    }
  }
  return { title: undefined, body: trimmed };
}

/** Splits an optional short heading line from a thought block body. */
export function splitThoughtTitleAndBody(text: string, explicitTitle?: string): { title?: string; body: string } {
  const trimmed = text.trim();
  const extracted = extractThoughtHeading(trimmed);
  const cleanExplicit = explicitTitle?.trim();
  if (cleanExplicit) {
    const sameHeading = extracted.title && normalizeHeading(extracted.title) === normalizeHeading(cleanExplicit);
    return { title: cleanExplicit, body: sameHeading ? extracted.body : trimmed };
  }
  return extracted;
}

function itemDuration(item: ActivityItem): number {
  return typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs > 0
    ? item.durationMs
    : 0;
}

function activeItemFromList(items: readonly ActivityItem[]): ActivityItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === "thought" && item.status === "streaming") return item;
    if (item.kind !== "thought" && (item.status === "running" || item.status === "waiting")) return item;
  }
  return null;
}

function latestStatusLabelFor(items: readonly ActivityItem[], activeStep: ActivityItem | null): string | null {
  if (activeStep) {
    if (activeStep.kind === "thought") {
      return splitThoughtTitleAndBody(activeStep.text, activeStep.title).title ?? null;
    }
    return activeStep.part.label;
  }
  const lastTool = [...items].reverse().find((it) => it.kind !== "thought");
  if (lastTool) return lastTool.part.label;
  const lastThought = [...items].reverse().find((it) => it.kind === "thought");
  if (lastThought) {
    return splitThoughtTitleAndBody(lastThought.text, lastThought.title).title ?? null;
  }
  return null;
}

/**
 * A part and a message are replaced when they change, never edited. So the step made from one is kept
 * with it, and stays the same object while a reply streams: what shows a step can skip unchanged ones.
 */
const stepOfPart = new WeakMap<Part, { from: string; item: ActivityItem }>();
const partitionOf = new WeakMap<ChatMessage, MessagePartition>();

function keptStep(part: Part, from: string, make: () => ActivityItem): ActivityItem {
  const kept = stepOfPart.get(part);
  if (kept?.from === from) return kept.item;
  const item = make();
  stepOfPart.set(part, { from, item });
  return item;
}

function partitionOfMessage(message: ChatMessage): MessagePartition {
  let partition = partitionOf.get(message);
  if (!partition) partitionOf.set(message, partition = partitionMessageParts(message));
  return partition;
}

export function partitionMessageParts(message: Pick<ChatMessage, "id" | "parts" | "status" | "createdAt">): MessagePartition {
  const parts = message.parts ?? [];
  const streaming = message.status === "streaming";
  const chatParts: Part[] = [];
  const activityItems: ActivityItem[] = [];
  const from = `${message.id} ${message.createdAt} ${streaming}`;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (part.type === "thinking") {
      if (!part.text.trim() && part.status !== "streaming") continue;
      activityItems.push(keptStep(part, from, () => ({
        id: part.id,
        messageId: message.id,
        kind: "thought",
        createdAt: part.createdAt ?? message.createdAt,
        durationMs: part.durationMs,
        status: part.status === "streaming" && streaming ? "streaming" : "done",
        title: splitThoughtTitleAndBody(part.text, part.title).title,
        text: part.text,
        source: "thinking",
      })));
      continue;
    }
    if (part.type === "activity") {
      activityItems.push(keptStep(part, from, () => ({
        id: part.id,
        messageId: message.id,
        kind: classifyToolCategory(part),
        createdAt: part.startedAt ?? message.createdAt,
        durationMs: part.trace?.durationMs,
        status: part.status,
        part,
      })));
      continue;
    }
    if (part.type === "text" && isIntermediateNarration(parts, i, streaming)) {
      activityItems.push(keptStep(part, from, () => ({
        id: part.id,
        messageId: message.id,
        kind: "thought",
        createdAt: message.createdAt,
        status: "done",
        title: splitThoughtTitleAndBody(part.text).title,
        text: part.text,
        source: "narration",
      })));
      continue;
    }
    chatParts.push(part);
  }

  let completedCount = 0;
  let errorCount = 0;
  let waitingCount = 0;
  let totalDurationMs = 0;
  for (const item of activityItems) {
    totalDurationMs += itemDuration(item);
    if (item.kind === "thought") {
      if (item.status === "done") completedCount++;
    } else if (item.status === "done") {
      completedCount++;
    } else if (item.status === "error") {
      errorCount++;
    } else if (item.status === "waiting") {
      waitingCount++;
    }
  }

  const activeStep = activeItemFromList(activityItems);
  return {
    chatParts,
    activityItems,
    hasActivity: activityItems.length > 0,
    activeStep,
    completedCount,
    errorCount,
    waitingCount,
    totalDurationMs,
    latestStatusLabel: latestStatusLabelFor(activityItems, activeStep),
  };
}

export function mainChatText(parts: readonly Part[]): string {
  return parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("\n\n");
}

function promptPreviewFor(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > 72 ? `${clean.slice(0, 69)}…` : clean;
}

export function buildConversationActivity(messages: readonly ChatMessage[]): ConversationActivity {
  const turns: ConversationActivityTurn[] = [];
  const items: ActivityItem[] = [];
  const counts: Record<ActivityFilter, number> = { all: 0, thought: 0, tool: 0, goal: 0 };
  let totalDurationMs = 0;
  let hasRunning = false;
  let hasWaiting = false;
  let hasError = false;
  let lastUserText: string | undefined;

  for (const msg of messages) {
    if (msg.role === "user") {
      lastUserText = msg.text;
      continue;
    }
    if (msg.liveDesktop) continue;
    const partition = partitionOfMessage(msg);
    if (!partition.hasActivity) continue;
    turns.push({
      messageId: msg.id,
      turnIndex: turns.length + 1,
      promptPreview: promptPreviewFor(lastUserText),
      createdAt: msg.createdAt,
      status: msg.status,
      items: partition.activityItems,
    });
    for (const item of partition.activityItems) {
      items.push(item);
      counts.all++;
      counts[item.kind]++;
      totalDurationMs += itemDuration(item);
      if (item.kind === "thought") {
        if (item.status === "streaming") hasRunning = true;
      } else if (item.status === "running") {
        hasRunning = true;
      } else if (item.status === "waiting") {
        hasWaiting = true;
      } else if (item.status === "error") {
        hasError = true;
      }
    }
    if (msg.status === "streaming" && !hasWaiting) hasRunning = true;
  }

  const state: ConversationActivity["state"] = hasWaiting
    ? "waiting"
    : hasRunning
      ? "running"
      : hasError
        ? "error"
        : "done";

  return { turns, items, counts, state, totalDurationMs };
}

export function formatDurationMs(ms: number | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function formatClockTime(ts: number | undefined, locale: string): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  try {
    return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(ts);
  } catch {
    // Fall back to default locale if the configured locale tag is rejected by Intl.
    return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(ts);
  }
}
