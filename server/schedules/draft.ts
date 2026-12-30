// Analyzes an existing conversation and turns it into a reusable Scheduled Task draft
// under the same chat disclosure and model-selection rules as interactive model calls.

import { extname } from "node:path";
import { messagePlainText } from "../../shared/chat.ts";
import {
  DEFAULT_SCHEDULE_TIMEOUT_MINUTES,
  MAX_SCHEDULE_TIMEOUT_MINUTES,
  MIN_SCHEDULE_TIMEOUT_MINUTES,
  type ActivityPart,
  type ChatMessage,
  type ScheduleDraftResult,
  type ScheduleSpec,
} from "../../shared/types.ts";
import { completeOnce, firstConnectedModel, ModelConsentRequired } from "../core/providers.ts";
import { buildScheduleDraftInstructions } from "../disclosure/auxiliary-input.ts";
import { effectiveChatModel, modelSelectionKey } from "../disclosure/model-transfer.ts";
import { resolveBackgroundModel } from "../engine/background-model.ts";
import { inert } from "../memory/guard.ts";
import { findChat, user } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { normalizeScheduleSpec } from "./cron.ts";
import { prepareScheduleName, prepareSchedulePrompt } from "./store.ts";

export const SCHEDULE_DRAFT_TIMEOUT_MS = 45_000;
const DEFAULT_DRAFT_SCHEDULE: ScheduleSpec = { kind: "daily", time: "08:00" };

export class ScheduleDraftError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "ScheduleDraftError";
    this.status = status;
  }
}

export interface ConversationDigest {
  digest: string;
  fallbackPrompt: string;
  userMessageCount: number;
}

function truncateDigestLines(lines: string[], maxChars: number): string {
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;

  const marker = "\n...[earlier turns omitted]...\n";
  const budget = Math.max(0, maxChars - marker.length);
  const headBudget = Math.floor(budget * 0.4);
  const tailBudget = Math.max(0, budget - headBudget);

  const head: string[] = [];
  let headLen = 0;
  let headIdx = 0;
  while (headIdx < lines.length) {
    const line = lines[headIdx] ?? "";
    const nextLen = headLen + (head.length ? 1 : 0) + line.length;
    if (nextLen > headBudget) break;
    head.push(line);
    headLen = nextLen;
    headIdx++;
  }
  if (!head.length && lines.length && headBudget > 0) {
    head.push((lines[0] ?? "").slice(0, headBudget));
    headIdx = 1;
  }

  const tail: string[] = [];
  let tailLen = 0;
  for (let i = lines.length - 1; i >= headIdx; i--) {
    const line = lines[i] ?? "";
    const nextLen = tailLen + (tail.length ? 1 : 0) + line.length;
    if (nextLen > tailBudget) break;
    tail.unshift(line);
    tailLen = nextLen;
  }
  if (!tail.length && lines.length > headIdx && tailBudget > 0) {
    tail.push((lines[lines.length - 1] ?? "").slice(-tailBudget));
  }

  const combined = `${head.join("\n")}${marker}${tail.join("\n")}`.trim();
  return combined.length <= maxChars ? combined : combined.slice(-maxChars);
}

/**
 * Formats conversation messages into a compact digest of user intent, file names,
 * tool activity labels (no raw payloads), and assistant replies.
 * `ownWords` leaves out everything that someone else may have written: replies, file names and what a step looked for.
 */
export function buildConversationDigest(messages: ChatMessage[], maxChars = 16_000, { ownWords = false } = {}): ConversationDigest {
  const lines: string[] = [];
  const fallbackParts: string[] = [];
  let userMessageCount = 0;

  for (const m of messages) {
    if (m.role === "user") {
      const text = (m.text ?? "").trim();
      const files = (m.attachments ?? []).map((a) => a.name.trim()).filter(Boolean);
      if (!text && !files.length) continue;
      userMessageCount++;
      if (text) {
        const clipped = text.slice(0, 2500);
        if (!fallbackParts.includes(clipped)) fallbackParts.push(clipped);
        lines.push(`Person: ${inert(clipped)}`);
      }
      if (files.length) {
        const fileList = files.map(name => ownWords ? extname(name).slice(1) || "file" : name).join(", ");
        if (!text && !ownWords) fallbackParts.push(`Files: ${fileList}`);
        lines.push(`[Attached files: ${inert(fileList)}]`);
      }
      continue;
    }

    if (m.role === "assistant") {
      const activities = (m.parts ?? [])
        .filter((p): p is ActivityPart => p.type === "activity")
        .slice(0, 10);
      for (const act of activities) {
        const prefix = act.app ? `${act.app} — ` : "";
        const suffix = act.status === "error" ? " (failed)" : "";
        lines.push(`[Tool: ${inert(`${prefix}${ownWords ? act.tool : act.label}${suffix}`)}]`);
      }
      const reply = messagePlainText(m, "\n").trim();
      if (reply && !ownWords) lines.push(`Assistant: ${inert(reply.slice(0, 1200))}`);
    }
  }

  return {
    digest: truncateDigestLines(lines, maxChars),
    fallbackPrompt: fallbackParts.join("\n\n").slice(0, 4000).trim(),
    userMessageCount,
  };
}

export interface ParsedScheduleDraft {
  name: string;
  prompt: string;
  schedule: ScheduleSpec;
  timeoutMinutes: number;
}

/** Parses and validates model JSON output into normalized schedule fields. */
export function parseScheduleDraftResponse(
  raw: string,
  fallback: { name: string; prompt: string },
): ParsedScheduleDraft | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;

  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    if (!val || typeof val !== "object" || Array.isArray(val)) return null;
    parsed = val as Record<string, unknown>;
  } catch {
    return null;
  }

  const rawName = typeof parsed.name === "string" ? prepareScheduleName(parsed.name).name : "";
  const rawPrompt = typeof parsed.prompt === "string" ? prepareSchedulePrompt(parsed.prompt).prompt : "";
  if (!rawName && !rawPrompt) return null;

  let schedule: ScheduleSpec = DEFAULT_DRAFT_SCHEDULE;
  if (parsed.schedule !== undefined) {
    try {
      schedule = normalizeScheduleSpec(parsed.schedule);
    } catch {
      schedule = DEFAULT_DRAFT_SCHEDULE;
    }
  }

  const rawTimeout = parsed.timeoutMinutes;
  const timeoutMinutes =
    typeof rawTimeout === "number" &&
    Number.isInteger(rawTimeout) &&
    rawTimeout >= MIN_SCHEDULE_TIMEOUT_MINUTES &&
    rawTimeout <= MAX_SCHEDULE_TIMEOUT_MINUTES
      ? rawTimeout
      : DEFAULT_SCHEDULE_TIMEOUT_MINUTES;

  return {
    name: rawName || prepareScheduleName(fallback.name).name || "Scheduled task",
    prompt: rawPrompt || prepareSchedulePrompt(fallback.prompt).prompt,
    schedule,
    timeoutMinutes,
  };
}

/**
 * Analyzes an existing conversation to produce a prefilled, repeatable scheduled task draft.
 * Falls back gracefully to a local transcript draft when privacy policies block transfer,
 * no model is configured, or model inference fails.
 */
export async function draftScheduleFromChat(
  userId: string,
  chatId: string,
  signal?: AbortSignal,
): Promise<ScheduleDraftResult> {
  const state = user(userId);
  const chat = findChat(state, chatId);
  if (!chat) throw new ScheduleDraftError(404, "That chat no longer exists.");
  if (chat.running) {
    throw new ScheduleDraftError(409, "Wait for this chat to finish before turning it into a scheduled task.");
  }

  const privateContext = Boolean(chat.privateSources?.length);
  const maxDigestChars = privateContext ? 6_000 : 16_000;
  const { digest, fallbackPrompt, userMessageCount } = buildConversationDigest(
    state.messages[chat.id] ?? [],
    maxDigestChars,
  );
  if (userMessageCount === 0) {
    throw new ScheduleDraftError(400, "Send a message in this conversation before turning it into a scheduled task.");
  }

  const firstUserLine = fallbackPrompt.split(/\r?\n/)[0] ?? "";
  const fallbackName =
    (chat.title && chat.title !== "New chat" ? prepareScheduleName(chat.title).name : "") ||
    prepareScheduleName(firstUserLine).name ||
    "Scheduled task";
  const fallbackPromptClean = prepareSchedulePrompt(fallbackPrompt).prompt || fallbackName;

  const base: Omit<ScheduleDraftResult, "generated"> = {
    name: fallbackName,
    prompt: fallbackPromptClean,
    schedule: { ...DEFAULT_DRAFT_SCHEDULE },
    model: chat.model ? { ...chat.model } : null,
    projectId: chat.projectId,
    timeoutMinutes: DEFAULT_SCHEDULE_TIMEOUT_MINUTES,
    sourceChatId: chat.id,
    privateContext,
    externalUntrustedRead: chat.untrustedContentRead === true,
  };

  const selection = () => effectiveChatModel(state, chat);
  const selectedAtStart = modelSelectionKey(selection());
  const activeModel = selection() ?? (await firstConnectedModel());
  if (!activeModel) {
    return { ...base, generated: false, fallbackReason: "no-model" };
  }
  const model = resolveBackgroundModel(state, activeModel);
  const bgKey = modelSelectionKey(model);

  const project = chat.projectId ? state.projects.find((p) => p.id === chat.projectId) : undefined;
  const promptText = [
    chat.title && chat.title !== "New chat" ? `Chat title: ${inert(chat.title)}` : "",
    project ? `Project: ${inert(project.name)}` : "",
    `<conversation>\n${digest}\n</conversation>`,
  ]
    .filter(Boolean)
    .join("\n");

  const effectiveSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(SCHEDULE_DRAFT_TIMEOUT_MS)])
    : AbortSignal.timeout(SCHEDULE_DRAFT_TIMEOUT_MS);

  try {
    const reply = await completeOnce(
      model,
      buildScheduleDraftInstructions(state.settings.locale),
      promptText,
      {
        purpose: "schedule-draft",
        userId,
        chat,
        signal: effectiveSignal,
        stillAllowed: () =>
          selectedAtStart === modelSelectionKey(selection()) &&
          bgKey === modelSelectionKey(resolveBackgroundModel(state, activeModel)),
        maxTokens: 1400,
      },
    );
    const parsed = parseScheduleDraftResponse(reply, {
      name: base.name,
      prompt: base.prompt,
    });
    if (!parsed) {
      return { ...base, generated: false, fallbackReason: "error" };
    }
    return { ...base, ...parsed, generated: true };
  } catch (err) {
    if (err instanceof ModelConsentRequired) {
      return { ...base, generated: false, fallbackReason: "privacy" };
    }
    if (signal?.aborted) throw err;
    console.warn("[schedules] draft from chat failed:", scrubLogMessage(err));
    return { ...base, generated: false, fallbackReason: "error" };
  }
}
