// Chat turn orchestrator.
// Dispatches turns uniformly to whichever ModelProviderAdapter owns the selected model,
// manages steering, retries, stop signals, and background memory review.

import { withChatDispatch } from "../broker/client.ts";
import { randomBytes } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { isFollowUp, messagePlainText } from "../../shared/chat.ts";
import { MAX_ATTACHED_CHARS, MAX_ATTACHMENT_CHARS, MAX_ATTACHMENTS } from "../../shared/connector-files.ts";
import { message, translator } from "../../shared/messages.ts";
import { buildVoiceRedirectPrompt, summarizeCompletedDesktopSteps } from "../../shared/voice-barge-in.ts";
import { liveChatProblem, liveChatReserved } from "../desktop/live-eligibility.ts";
import { LIVE_DELEGATE_MODEL } from "../desktop/live-models.ts";
import type { LivePromptListener } from "../desktop/live-agent-bridge.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { setVoiceDesktopHold } from "../desktop/voice-hold.ts";
import { liveTodayScope } from "../today/store.ts";
import type { Attachment, Chat, ChatMessage, DecisionBody, SendMessageBody, SourceId } from "../../shared/types.ts";
import { getPlugin, notifyPluginsConnectionReady, notifyPluginsRunEnd } from "../core/plugins.ts";
import { effectiveChatModel } from "../disclosure/model-transfer.ts";
import { firstConnectedModel, getModelProvider, isLocalOnlyProvider, modelInfoFor, type TurnRequest, type TurnResult } from "../core/providers.ts";
import { attachmentFormat, inlineTextHint } from "../documents/attachment.ts";
import { extractPdfText, isPdfAttachment, pdfPaginationHint } from "../documents/pdf.ts";
import { reviewExchange } from "../memory/notetaker.ts";
import { cardExcerpt, SAVED_FILES } from "../files/saved-scope.ts";
import { chatFile, readChatFile } from "../store/chat-files.ts";
import { emit, findChat, isResetting, newId, save, saveSoon, touchChat, user } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { attachmentIntro, retainedTranscript } from "../store/transcript-privacy.ts";
import { ToolCatalog } from "./tool-catalog.ts";
import { skillBlock } from "../saved-skills/prompt.ts";
import { runOf } from "../saved-skills/store.ts";
import { SKILL_SAVE } from "../saved-skills/tools.ts";
import { canBecomeSkill } from "../../shared/saved-skills.ts";
import { checkedDraftDigest } from "./validators.ts";
import { admitAutomation, usdToMicros } from "./budget.ts";
import { classifyTaskLocally, recordRouteTrialOutcome, selectPermittedRoute, routeCandidates } from "./routing.ts";
import type { ToolSpec } from "../core/tools.ts";
import { toolsFor } from "../tools/resolve.ts";
import { closeGuest } from "./guest-session.ts";
import { codeSession } from "./code-session.ts";
import { friendlyRunError, WorkerStartupError } from "./errors.ts";
import { explainSignInError, SignInError } from "./renewal.ts";
import type { ModelRef, ScheduleStop } from "../../shared/types.ts";
import { canScheduleTool } from "../schedules/connectors.ts";
import { type RunPhaseSnapshot, RunSession, type RunSessionOptions } from "./session.ts";
import type { SafeStreamDiagnostics } from "../models/stream-errors.ts";

interface ActiveRun {
  userId: string;
  session: RunSession;
  /** Resolves to false if the answer ended without reading the message. */
  steer?: (content: string) => Promise<boolean>;
  done: Promise<void>;
  resolveDone: () => void;
}

/** How far a turn got, for when it fails outside the model request. */
interface StartedTurn {
  run?: ActiveRun;
  begun?: boolean;
}

const runs = new Map<string, ActiveRun>();

export interface RunCompletedInfo {
  userId: string;
  chatId: string;
  status: "done" | "error" | "stopped";
  error?: string;
  stoppedFor?: ScheduleStop;
  /** It ended like the time before, so the person has been told already. */
  again?: boolean;
}

type RunCompletedListener = (info: RunCompletedInfo) => void;
const completedListeners = new Set<RunCompletedListener>();

/** Subscribes to chat turn completions (used by Scheduled Tasks to update lastRunStatus). */
export function onRunCompleted(listener: RunCompletedListener): () => void {
  completedListeners.add(listener);
  return () => completedListeners.delete(listener);
}

/** A run without a model ends when its caller says so, because what was read still has to be used. */
export function notifyRunCompleted(info: RunCompletedInfo): void {
  for (const fn of completedListeners) {
    try {
      fn(info);
    } catch {
      // Never disrupt the engine run loop.
    }
  }
}

// Only the scheduler owns admission for retries. It must reserve before any history
// changes, and must be able to refuse without the engine swallowing the refusal.
// It is asked only when a chat's first request runs again, and returns how a task's own request runs under that task's permissions.
type ChatRetryListener = (info: { userId: string; chatId: string }) => { approvedUrls?: string[]; run: <T>(work: () => T) => T } | undefined;
let beforeRetry: ChatRetryListener | undefined;
export function onChatRetry(listener: ChatRetryListener): void {
  beforeRetry = listener;
}

export const isRunning = (chatId: string) => runs.has(chatId);

function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim().replace(/[.?!]+$/, "");
  if (!clean) return "New chat";
  if (clean.length <= 44) return clean.charAt(0).toUpperCase() + clean.slice(1);
  const cut = clean.slice(0, 44);
  const trimmed = cut.slice(0, Math.max(cut.lastIndexOf(" "), 24));
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}…`;
}

const MAX_MESSAGE_CHARS = 100_000;
const MAX_TOTAL_PDF_INLINE_CHARS = 120_000;
const MIN_PDF_INLINE_CHARS = 10_000;
/** Further PDFs in the same message are read when the answer needs them. */
const MAX_PDFS_READ_FIRST = MAX_TOTAL_PDF_INLINE_CHARS / MIN_PDF_INLINE_CHARS;

interface PreparedAttachment extends Attachment {
  note?: string;
  pagesLabel?: string;
  opaque?: boolean;
}

const READ_LATER = "Not included here. Read this file with read_chat_file when it matters for the answer.";
const STORED_FILE = /^art_[a-f0-9]{16}$/;

function cleanAttachments(input: unknown): Attachment[] {
  if (!Array.isArray(input)) return [];
  let room = MAX_ATTACHED_CHARS;
  return input.slice(0, MAX_ATTACHMENTS).flatMap((raw): Attachment[] => {
    if (!raw || typeof raw !== "object") return [];
    const a = raw as Record<string, unknown>;
    const text = typeof a.text === "string" ? a.text.slice(0, MAX_ATTACHMENT_CHARS) : undefined;
    // Only a stored file can be left out of the message, because it can be read later.
    const fits = text !== undefined && (text.length <= room || !STORED_FILE.test(String(a.id)));
    if (fits) room -= text.length;
    const name = String(a.name ?? "file").replace(/[\u0000-\u001f"<>]/g, " ").trim().slice(0, 200) || "file";
    return [
      {
        id: String(a.id ?? newId("att")).slice(0, 80),
        name,
        size: Number.isFinite(Number(a.size)) ? Math.max(0, Number(a.size)) : 0,
        mime: String(a.mime ?? "").replace(/[^\w.+/-]/g, "").slice(0, 100),
        ...(fits ? { text } : {}),
      } as Attachment,
    ];
  });
}

function needsPdfExtraction(attachments: readonly Attachment[]): boolean {
  return attachments.some((a) => a.text === undefined && /^art_[a-f0-9]{16}$/.test(a.id) && isPdfAttachment(a.name, a.mime));
}

async function prepareAttachmentsForTurn(
  session: RunSession,
  attachments: readonly Attachment[],
  signal: AbortSignal = session.stopSignal,
): Promise<PreparedAttachment[]> {
  const { userId, chatId } = session;
  const pdfCount = attachments.filter((a) => a.text === undefined && /^art_[a-f0-9]{16}$/.test(a.id) && isPdfAttachment(a.name, a.mime)).length;
  const perPdfChars = pdfCount > 0 ? Math.min(MAX_ATTACHMENT_CHARS, Math.max(MIN_PDF_INLINE_CHARS, Math.floor(MAX_TOTAL_PDF_INLINE_CHARS / pdfCount))) : MAX_ATTACHMENT_CHARS;
  const prepared: PreparedAttachment[] = [];
  let pdfs = 0;

  for (const a of attachments) {
    signal.throwIfAborted();
    if (a.text !== undefined) {
      prepared.push({ ...a, opaque: false });
      continue;
    }
    if (!/^art_[a-f0-9]{16}$/.test(a.id) || !isPdfAttachment(a.name, a.mime)) {
      prepared.push({ ...a, opaque: true });
      continue;
    }
    if (++pdfs > MAX_PDFS_READ_FIRST) {
      prepared.push({ ...a, note: READ_LATER, opaque: true });
      continue;
    }
    let bytes: Buffer;
    try {
      const stored = chatFile(userId, chatId, a.id);
      bytes = readChatFile(stored.id);
    } catch {
      prepared.push({ ...a, note: "This attached PDF file is no longer available.", opaque: true });
      continue;
    }
    // Eager extraction is offline. Let the reader narrow any review to the
    // requested pages, including when the user only wants part of a long PDF.
    const res = await extractPdfText(bytes, { maxChars: perPdfChars, ocr: true }, signal);
    if (!res.ok) {
      prepared.push({ ...a, note: res.error, opaque: true });
      continue;
    }
    const scans = res.ocrPages?.map(p => p.page + (p.uncertain ? " (uncertain)" : "")).join(", ");
    const ocrNote = scans && !session.scheduled
      ? `Offline OCR on pages ${scans}. For missing or uncertain details use read_chat_file with online_ocr=true on the relevant page.`
      : undefined;
    if (res.noText) {
      prepared.push({
        ...a,
        note: ("This PDF contains no selectable text (it appears to be scanned or image-only). " + (ocrNote ?? "")).trim(),
        opaque: true,
      });
      continue;
    }
    const hint = pdfPaginationHint(res, { tool: "read_chat_file", fileId: a.id });
    prepared.push({
      ...a,
      note: ocrNote,
      text: `${res.text}${hint}`,
      pagesLabel: res.pageCount > 1 ? `${res.startPage}-${res.endPage} of ${res.pageCount}` : "1",
      opaque: res.truncated || res.scanned,
    });
  }
  return prepared;
}

function attachmentEvidence(attachments: readonly PreparedAttachment[]): { text?: string; opaque: boolean } {
  const texts = attachments.flatMap((a) => (typeof a.text === "string" && a.text.trim() ? [a.text] : []));
  const opaque = attachments.some((a) => a.text === undefined || a.opaque === true);
  return { text: texts.length ? texts.join("\n\n") : undefined, opaque };
}

/** The skill and what was open come first. The vault knows the person's own words by their place: right after what the app adds. */
function contentFor(typed: string, attachments: readonly PreparedAttachment[] | undefined, { page, skill }: Pick<RunSessionOptions, "page" | "skill">): string {
  const text = [...(skill ? [skillBlock(skill)] : []), ...(page ? [page.text] : []), typed].join("\n\n");
  if (!attachments?.length) return text;
  const tag = `attached-file-${randomBytes(6).toString("hex")}`;
  const blocks = attachments.map((a) => {
    const fileIdAttr = /^art_[a-f0-9]{16}$/.test(a.id) ? ` file_id="${a.id}"` : "";
    const pagesAttr = a.pagesLabel ? ` pages="${a.pagesLabel}"` : "";
    const noteAttr = (a.note ?? (fileIdAttr && attachmentFormat(a) === "image"
      ? "Use read_chat_file for image OCR."
      : fileIdAttr && attachmentFormat(a) === "text" ? READ_LATER
      : "The contents of this file type cannot be read directly.")).replace(/"/g, "'");
    return a.text !== undefined
      ? `<${tag} name="${a.name}"${fileIdAttr}${pagesAttr}${a.note ? ` note="${noteAttr}"` : ""}>\n${a.text}${inlineTextHint(a, MAX_ATTACHMENT_CHARS)}\n</${tag}>`
      : `<${tag} name="${a.name}"${fileIdAttr} note="${noteAttr}" />`;
  });
  return text + attachmentIntro(attachments.length) + blocks.join("\n\n");
}

function ensureTranscript(transcripts: Record<string, unknown[]>, chatId: string, prior: ChatMessage[]): void {
  if (transcripts[chatId]) return;
  transcripts[chatId] = prior.flatMap((m): AgentMessage[] => {
    if (m.role === "user") return m.text ? [{ role: "user", content: m.text, timestamp: m.createdAt }] : [];
    const text = messagePlainText(m);
    return text ? [fauxAssistantMessage(text, { timestamp: m.createdAt })] : [];
  });
}

export function rememberRequest(state: ReturnType<typeof user>, chatId: string, mode: TurnRequest): void {
  if (mode.type !== "prompt" || !state.chats.some(chat => chat.id === chatId)) return;
  const transcript = ((state.transcripts[chatId] ??= []) as AgentMessage[]).filter((m) => m.role !== "system");
  transcript.push({ role: "user", content: mode.content, timestamp: Date.now() });
  state.transcripts[chatId] = retainedTranscript(transcript, state.messages[chatId]);
}

/** Called when a connection becomes ready so a run waiting on "connect this app" can continue. */
export function connectionChanged(userId: string, app: SourceId): void {
  for (const [chatId, run] of runs.entries()) {
    if (run.userId === userId) {
      run.session.connectionChanged(app);
      notifyPluginsConnectionReady(chatId, app);
    }
  }
}

export function reserveDecision(chatId: string, body: DecisionBody) {
  return runs.get(chatId)?.session.reserveDecision(body) ?? null;
}

/** Answers a card without a request. Only tests use this. @internal */
export function decide(chatId: string, body: DecisionBody): boolean {
  return runs.get(chatId)?.session.decide(body) ?? false;
}

export function stopRun(
  chatId: string,
  error?: ChatMessage["error"] | ((phase: RunPhaseSnapshot) => ChatMessage["error"]),
): boolean {
  const run = runs.get(chatId);
  if (!run) return false;
  const resolved = typeof error === "function" ? error(run.session.phaseSnapshot()) : error;
  run.session.stop(resolved);
  return true;
}

function raceWithStop<T>(session: RunSession, work: Promise<T>): Promise<T> {
  work.catch(() => undefined);
  if (session.stopped) return Promise.reject(new Error("Stopped."));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      session.stopSignal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => done(() => reject(new Error("Stopped.")));
    session.stopSignal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => done(() => resolve(value)),
      (err) => done(() => reject(err)),
    );
  });
}

/** Stops every active run for a user (used by hardware emergency abort). */
export function stopAllRuns(userId: string): number {
  let count = 0;
  for (const run of runs.values()) {
    if (run.userId === userId) {
      run.session.stop();
      count++;
    }
  }
  return count;
}

export type StartResult = { ok: true } | { ok: false; status: number; error: string };
const LIVE_CHAT_BUSY = { ok: false, status: 409, error: "Stop Live Desktop before continuing this chat." } as const;

export type RedirectResult =
  | { ok: true; mode: "steered" | "restarted" | "sent"; completedSteps: string[] }
  | { ok: false; status: number; error: string };

/**
 * Handles a voice barge-in redirection while desktop actions are running:
 * - Cancels any in-flight desktop action and releases held mouse/modifier inputs.
 * - Steers standard (Pi) chats with a summary of already-completed desktop steps + the new instruction.
 * - Stops non-steerable (Claude Code) chats, waits for `endRun` cleanup, and starts a fresh turn
 *   with invalidated `@<snap>:eN` refs stripped from the completed-steps summary.
 */
export async function redirectRun(
  userId: string,
  chatId: string,
  rawText: string,
  opts: { viaVoice?: boolean } = {},
): Promise<RedirectResult> {
  if (isResetting()) return { ok: false, status: 409, error: "Reset is in progress. Try again when it finishes." };
  if (liveChatReserved(chatId)) return LIVE_CHAT_BUSY;
  const state = user(userId);
  const chat = findChat(state, chatId);
  if (!chat) return { ok: false, status: 404, error: "That chat no longer exists." };
  const text = rawText.trim();
  if (!text) return { ok: false, status: 400, error: "Type a message first." };
  if (text.length > MAX_MESSAGE_CHARS) {
    return { ok: false, status: 413, error: "That message is too long to send at once. Shorten it, or attach the text as a file." };
  }

  const active = runs.get(chatId);
  const completedSteps = active ? summarizeCompletedDesktopSteps(active.session.current.parts) : [];

  // Release any active voice hold and immediately cancel any in-flight desktop action/drag.
  await setVoiceDesktopHold(chatId, false, { cancelActive: true });
  if (liveChatReserved(chatId)) return LIVE_CHAT_BUSY;

  if (active?.steer) {
    const list = (state.messages[chatId] ??= []);
    ensureTranscript(state.transcripts, chatId, list);
    const userMessage: ChatMessage = {
      id: newId("msg"),
      chatId,
      role: "user",
      createdAt: Date.now(),
      text,
      viaVoice: opts.viaVoice === true ? true : undefined,
    };
    list.push(userMessage);
    emit(userId, { type: "message.upsert", chatId, message: userMessage });
    active.session.recordUserRequest(text);
    active.session.queuedSteers++;
    void answerUnread(active, chat, active.steer(buildVoiceRedirectPrompt(text, completedSteps, { stripRefs: false })), () => execute(userId, chat, {
      type: "prompt", content: buildVoiceRedirectPrompt(text, completedSteps, { stripRefs: true }), request: text, voice: opts.viaVoice === true,
    }));
    save();
    return { ok: true, mode: "steered", completedSteps };
  }

  if (active) {
    stopRun(chatId);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      active.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    const freshPrompt = buildVoiceRedirectPrompt(text, completedSteps, { stripRefs: true });
    const started = sendMessage(userId, chatId, { text, viaVoice: opts.viaVoice }, { promptContentOverride: freshPrompt });
    if (!started.ok) return started;
    return { ok: true, mode: "restarted", completedSteps };
  }

  const started = sendMessage(userId, chatId, { text, viaVoice: opts.viaVoice });
  if (!started.ok) return started;
  return { ok: true, mode: "sent", completedSteps };
}

/** A message added to an answer that ended without reading it gets an answer of its own, unless the person stopped that answer. */
async function answerUnread(ended: ActiveRun, chat: Chat, read: Promise<boolean>, start: () => Promise<ChatMessage>): Promise<void> {
  if (await read.catch(() => false)) return;
  for (let run: ActiveRun | undefined = ended; run; run = runs.get(chat.id)) {
    await run.done;
    if (run.session.stopped) return;
  }
  if (!isResetting() && !liveChatReserved(chat.id) && findChat(user(ended.userId), chat.id) === chat) await start();
}

export function sendMessage(
  userId: string,
  chatId: string,
  body: SendMessageBody,
  opts: RunSessionOptions = {},
): StartResult {
  if (isResetting()) return { ok: false, status: 409, error: "Reset is in progress. Try again when it finishes." };
  if (liveChatReserved(chatId)) return LIVE_CHAT_BUSY;
  const state = user(userId);
  const chat = findChat(state, chatId);
  if (!chat) return { ok: false, status: 404, error: "That chat no longer exists." };
  if (chat.todayRunId && (!opts.todayStart || !liveTodayScope(state, chat) || runs.has(chat.id))) {
    return { ok: false, status: 409, error: message(state.settings.locale, "today.review") };
  }
  if (body === null || typeof body !== "object") return { ok: false, status: 400, error: "Type a message first." };
  const text = (typeof body.text === "string" ? body.text : "").trim();
  if (text.length > MAX_MESSAGE_CHARS) return { ok: false, status: 413, error: "That message is too long to send at once. Shorten it, or attach the text as a file." };
  const attachments = cleanAttachments(body.attachments);
  if (!text && !attachments.length && !opts.skill) return { ok: false, status: 400, error: "Type a message first." };

  const list = (state.messages[chatId] ??= []);
  ensureTranscript(state.transcripts, chatId, list);
  const active = runs.get(chatId);
  if (active && (!active.steer || opts.deliverReply)) return { ok: false, status: 409, error: "Wait for this answer to finish, or stop it first." };

  const userMessage: ChatMessage = {
    id: newId("msg"),
    chatId,
    role: "user",
    createdAt: Date.now(),
    text,
    attachments: attachments.length ? attachments.map(({ id, name, size, mime }) => ({ id, name, size, mime })) : undefined,
    scheduleApprovedUrls: opts.approvedUrls,
    viaVoice: body.viaVoice === true ? true : undefined,
    ...(opts.page ? { about: opts.page.about } : {}),
    ...(opts.skill ? { skill: runOf(opts.skill) } : {}),
  };
  list.push(userMessage);
  emit(userId, { type: "message.upsert", chatId, message: userMessage });

  const content = opts.promptContentOverride ?? contentFor(text, attachments, opts);
  const deferPdf = needsPdfExtraction(attachments);
  const attEvidence = attachments.length ? attachmentEvidence(attachments) : undefined;
  const cardEvidence = body.card === undefined ? undefined : cardExcerpt(state, chatId, body.card, text);
  const start = () => execute(
    userId,
    chat,
    { type: "prompt", content, request: text, voice: body.viaVoice === true, ...(body.dock ? { dock: body.dock } : {}), ...(body.screen ? { screen: body.screen } : {}) },
    {
      ...opts,
      ...(deferPdf ? { deferredAttachments: true } : attEvidence ? { attachmentEvidence: attEvidence } : {}),
      ...(cardEvidence ? { cardEvidence } : {}),
    },
    deferPdf ? attachments : undefined,
  );
  if (active?.steer) {
    const { steer } = active;
    if (cardEvidence) active.session.recordPromptSource(SAVED_FILES, true, cardEvidence.text, cardEvidence.opaque);
    if (opts.page) active.session.recordPage(opts.page);
    if (opts.skill) active.session.recordSkill(opts.skill);
    if (deferPdf) {
      active.session.recordUserRequest(text);
      active.session.queuedSteers++;
      // An answer that ends first leaves the file to the next one, which reads it from the start.
      const ended = new AbortController();
      void active.done.then(() => ended.abort());
      const read = prepareAttachmentsForTurn(active.session, attachments, AbortSignal.any([active.session.stopSignal, ended.signal]))
        .then((prepared) => {
          if (active.session.stopped || ended.signal.aborted) return false;
          const ev = attachmentEvidence(prepared);
          active.session.recordPromptSource("attachment", true, ev.text, ev.opaque);
          return steer(contentFor(text, prepared, opts));
        })
        .catch(() => {
          if (active.session.stopped || ended.signal.aborted) return false;
          active.session.recordPromptSource("attachment", true, attEvidence?.text, true);
          return steer(content);
        });
      void answerUnread(active, chat, read, start);
      save();
      return { ok: true };
    }
    if (attEvidence) active.session.recordPromptSource("attachment", true, attEvidence.text, attEvidence.opaque);
    active.session.recordUserRequest(text);
    active.session.queuedSteers++;
    void answerUnread(active, chat, steer(content), start);
    save();
    return { ok: true };
  }

  if (chat.title === "New chat") chat.title = titleFrom(text || opts.skill?.name || attachments[0]?.name || "");
  void start();
  return { ok: true };
}

function assistantHasToolCall(msg: AgentMessage | undefined): boolean {
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return false;
  return msg.content.some(
    (block) => Boolean(block && typeof block === "object" && (block as { type?: string }).type === "toolCall"),
  );
}

export function retry(userId: string, chatId: string, added: Pick<RunSessionOptions, "page" | "skill"> = {}): StartResult {
  if (isResetting()) return { ok: false, status: 409, error: "Reset is in progress." };
  if (liveChatReserved(chatId)) return LIVE_CHAT_BUSY;
  const state = user(userId);
  const chat = findChat(state, chatId);
  if (!chat) return { ok: false, status: 404, error: "That chat no longer exists." };
  if (chat.todayRunId) return { ok: false, status: 409, error: message(state.settings.locale, "today.review") };
  if (runs.has(chatId)) return { ok: false, status: 409, error: "This chat is already working." };
  const list = state.messages[chatId] ?? [];
  if (list.at(-1)?.liveDelegation || list.at(-1)?.liveDesktop) {
    return { ok: false, status: 409, error: "Start a new Live Desktop request to retry this task." };
  }
  const lastUser = [...list].reverse().find((m) => m.role === "user");
  if (!lastUser) return { ok: false, status: 400, error: "There is nothing to retry." };
  let asTask: ReturnType<ChatRetryListener>;
  try {
    // A message typed into the task's chat afterwards stays a chat message. Trying it again does not touch the task.
    if (!isFollowUp(list)) asTask = beforeRetry?.({ userId, chatId });
  } catch (error) {
    return { ok: false, status: 409, error: error instanceof Error ? error.message : "Could not reserve a scheduled run." };
  }
  // The task may be reserved by now. These changes are saved when the turn begins, which can report a failure.
  const last = list[list.length - 1];
  const lastFailed = Boolean(last?.role === "assistant" && (last.status === "error" || last.status === "stopped"));
  if (lastFailed && last) {
    const hasContent = (last.parts ?? []).some((p) => (p.type === "text" || p.type === "thinking") ? p.text.trim() : true);
    if (!hasContent) {
      list.pop();
      saveSoon();
      emit(userId, { type: "message.removed", chatId, messageId: last.id });
    } else if (last.status === "error" || last.stoppedFor) {
      last.status = "done";
      delete last.error;
      delete last.stoppedFor;
      saveSoon();
      emit(userId, { type: "message.upsert", chatId, message: last });
    }
  }
  for (const msg of list) {
    if (msg.role !== "assistant" || !msg.stoppedFor) continue;
    delete msg.stoppedFor;
    if (msg.status === "stopped") msg.status = "done";
    saveSoon();
    emit(userId, { type: "message.upsert", chatId, message: msg });
  }
  const transcript = ((state.transcripts[chatId] ??= []) as AgentMessage[]).filter((m) => m.role !== "system");
  state.transcripts[chatId] = transcript;
  const userCount = list.filter((m) => m.role === "user").length;
  const trailing = transcript.at(-1);
  // Only pop a trailing assistant entry if it belongs to this failed turn (never pop an earlier
  // completed turn's reply when the current turn failed before appending its user message).
  const trailingBelongsToFailedTurn =
    trailing?.role === "assistant" &&
    (assistantHasToolCall(trailing) ||
      userCount <= 1 ||
      (typeof trailing.timestamp === "number" && trailing.timestamp >= lastUser.createdAt));
  if (lastFailed && trailingBelongsToFailedTurn) {
    transcript.pop();
    saveSoon();
  }
  const retryType: TurnRequest["type"] = transcript.length === 0 || transcript.at(-1)?.role === "assistant" ? "prompt" : "continue";
  emit(userId, { type: "chat.upsert", chat: { ...chat } });
  const retryAttachments = retryType === "prompt" && lastUser.attachments?.length ? lastUser.attachments : undefined;
  const deferRetryPdf = Boolean(retryAttachments && needsPdfExtraction(retryAttachments));
  const retryContent = contentFor(lastUser.text ?? "", retryAttachments, added);
  const retryEvidence = !deferRetryPdf && retryAttachments ? attachmentEvidence(retryAttachments) : undefined;
  const again = () => execute(
    userId,
    chat,
    { type: retryType, request: lastUser.text ?? "", content: retryContent, voice: lastUser.viaVoice },
    {
      // The task may have lost an address since this run.
      approvedUrls: asTask ? asTask.approvedUrls : lastUser.scheduleApprovedUrls,
      ...added,
      ...(deferRetryPdf ? { deferredAttachments: true } : retryEvidence ? { attachmentEvidence: retryEvidence } : {}),
    },
    deferRetryPdf ? retryAttachments : undefined,
  );
  void (asTask ? asTask.run(again) : again());
  return { ok: true };
}

/**
 * Runs one turn. Its beginning and end save the chat, and the disk may refuse that. The chat is then
 * free again and says why, and whoever waits for the answer hears that it failed.
 */
async function execute(
  userId: string,
  chat: Chat,
  mode: TurnRequest,
  opts?: RunSessionOptions,
  pendingAttachments?: Attachment[],
): Promise<ChatMessage> {
  const turn: StartedTurn = {};
  try {
    return await withChatDispatch(chat.id, () => executeTurn(turn, userId, chat, mode, opts, pendingAttachments));
  } catch (error) {
    // The model has not seen this message yet, so the next turn has to include it.
    if (!turn.begun && !opts?.liveDelegation && !pendingAttachments?.length) rememberRequest(user(userId), chat.id, mode);
    return failTurn(turn.run, userId, chat, error);
  }
}

function failTurn(run: ActiveRun | undefined, userId: string, chat: Chat, cause: unknown): ChatMessage {
  console.error("[run] A chat turn could not be saved:", scrubLogMessage(cause));
  const state = user(userId);
  const t = translator(state.settings.locale);
  const error = { title: t("chat.saveFailedTitle"), detail: t("chat.saveFailed"), action: "retry" as const };
  const reply = run?.session.current ?? { id: newId("msg"), chatId: chat.id, role: "assistant", createdAt: Date.now(), status: "error", error, parts: [] };
  if (run && runs.get(chat.id) === run) runs.delete(chat.id);
  try {
    if (run) run.session.finish("error", error);
    else if (findChat(state, chat.id) === chat) {
      (state.messages[chat.id] ??= []).push(reply);
      emit(userId, { type: "message.upsert", chatId: chat.id, message: reply });
      touchChat(userId, chat, { updatedAt: Date.now() });
    }
  } catch (again) {
    // The failure is already on screen. Try to keep it once more in a moment, or with the next change.
    console.error("[run] The failed turn could not be saved either:", scrubLogMessage(again));
    saveSoon();
  }
  notifyRunCompleted({ userId, chatId: chat.id, status: "error", error: error.detail });
  run?.resolveDone();
  return reply;
}

async function executeTurn(
  turn: StartedTurn,
  userId: string,
  chat: Chat,
  mode: TurnRequest,
  opts: RunSessionOptions = {},
  pendingAttachments?: Attachment[],
): Promise<ChatMessage> {
  const state = user(userId);
  const chatId = chat.id;
  let ref: ModelRef | null | undefined = opts.liveDelegation ? LIVE_DELEGATE_MODEL : effectiveChatModel(state, chat);
  let info = ref ? modelInfoFor(ref) : { provider: "none", id: "none", name: "No model" };
  const session = new RunSession(userId, chat, info, [], { ...opts, requestText: mode.request, followUp: isFollowUp(state.messages[chatId] ?? []) });
  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const run: ActiveRun = { userId, session, done, resolveDone };
  turn.run = run;
  // Reserve synchronously so cancellation and a second send see this turn during provider lookup.
  runs.set(chatId, run);
  session.begin();
  turn.begun = true;

  let workspace: Awaited<ReturnType<typeof codeSession>>;
  let failure: string | null = null;
  let failureDiagnostics: SafeStreamDiagnostics | undefined;
  let failedRequest: TurnResult["failedRequest"];
  let noModel = false;
  let enteredTurn = false;
  let attachmentsPrepared = !pendingAttachments?.length;
  let signIn: SignInError | null = null;
  let startupError: WorkerStartupError | undefined;
  let providerName = info.name;
  try {
    if (pendingAttachments?.length) {
      const prepared = await raceWithStop(session, prepareAttachmentsForTurn(session, pendingAttachments));
      if (session.stopped) throw new Error("Stopped.");
      mode = { ...mode, content: contentFor(mode.request, prepared, opts) };
      attachmentsPrepared = true;
      const ev = attachmentEvidence(prepared);
      session.recordPromptSource("attachment", true, ev.text, ev.opaque);
    }
    ref ??= await raceWithStop(session, firstConnectedModel());
    if (ref) {
      const routing = state.settings.routing;
      const auto = routing?.autoRoutingEnabled && !chat.model && !chat.pinnedRoute && !session.scheduled &&
        !session.liveDelegation && !session.unattended && !session.externalChat && !session.restrictedExternal && !chat.todayRunId &&
        !pendingAttachments?.length && !mode.images?.length && (state.messages[chatId]?.filter(m => m.role === "user").length === 1);
      const candidates = auto ? await raceWithStop(session, routeCandidates(ref, true)) : await routeCandidates(ref, false);
      if (auto && (session.stopped || routing !== state.settings.routing || chat.model || chat.pinnedRoute ||
          (state.settings.defaultModel && (state.settings.defaultModel.id !== ref.id || state.settings.defaultModel.provider !== ref.provider)))) {
        throw new Error("Model settings changed. Start this turn again.");
      }
      const routeDecision = selectPermittedRoute(state, session.liveDelegation ? { model: ref } : chat, {
        request: mode.request,
        candidates,
        fallbackModel: ref,
        dataCategories: chat.privateSources ?? [],
        hasAttachments: Boolean(pendingAttachments?.length),
      });
      if (routeDecision.requiresApproval) throw new Error("Select an approved model for this task before continuing.");
      const pinned = Boolean(auto && routeDecision.localOnly && (ref.id !== routeDecision.selected.id || ref.provider !== routeDecision.selected.provider));
      if (pinned) touchChat(userId, chat, { pinnedRoute: routeDecision.selected });
      ref = routeDecision.selected;
      if (state.settings.routing?.localOnlyScope && !isLocalOnlyProvider(ref.provider)) {
        throw new Error("Local-only routing requires a connected local model.");
      }
      session.current.routeDecision = routeDecision;
      info = modelInfoFor(ref);
      session.useRoute(info, pinned);
    }
    if (!session.liveDelegation && mode.images?.length) {
      session.recordPromptSource("desktop", true);
    }
    if (session.stopped) throw new Error("Stopped.");
    if (!session.externalChat && !session.restrictedExternal && !chat.todayRunId) workspace = await raceWithStop(session, codeSession(session)).catch(() => undefined);
    if (session.stopped) throw new Error("Stopped.");
    session.setPhase("loading-tools");
    if (!session.scheduled && !session.liveDelegation && !session.restrictedExternal && !chat.todayRunId) {
      session.toolCatalog = new ToolCatalog([opts.skill?.name, opts.skill?.text, mode.request].filter(Boolean).join("\n"), { localModel: Boolean(ref && isLocalOnlyProvider(ref.provider)) });
      // "Now pick the second one" says nothing about a browser, but the page may still be open.
      for (const part of session.list.slice(-6).flatMap(m => m.parts ?? [])) if (part.type === "activity") session.toolCatalog.used(part.tool);
    }
    const refreshTools = async () => {
      if (session.restrictedExternal) {
        session.specs.clear();
        for (const spec of session.restrictedExternal.onlyTools) session.specs.set(spec.name, spec);
        return;
      }
      const next = await toolsFor(userId, session.liveDelegation ? { ...chat, memoryPaused: true } : chat, { scheduled: session.scheduled });
      if (workspace && (!session.scheduled || canScheduleTool(state, workspace.tool))) next.push(workspace.tool);
      session.specs.clear();
      for (const spec of next) {
        if (chat.externalOrigin === "slack" && (spec.name.startsWith("schedules_") || spec.name.startsWith("today_") ||
          spec.scheduledConnector === "memory" || spec.name === "run_code" || spec.name === "read_chat_file")) continue;
        if ((session.externalChat || session.liveDelegation) &&
            (spec.app === "desktop" || (spec.pluginId && getPlugin(spec.pluginId)?.manifest.desktopModelGrant))) continue;
        // Canvas and tiles belong to the person in this app, not to someone writing from another one.
        if ((spec.app === "canvas" || spec.app === "tiles") && (session.externalChat || session.liveDelegation || chat.externalOrigin)) continue;
        if (spec.name === SKILL_SAVE && (session.unattended || session.externalChat || session.liveDelegation || !canBecomeSkill(chat))) continue;
        // A handoff is a single task. It cannot read old conversations, write memories or schedule future work.
        if (session.liveDelegation && (spec.scheduledConnector === "memory" || spec.name.startsWith("schedules_") ||
            spec.name === "search_tool_output" || spec.name === "read_chat_file")) continue;
        session.specs.set(spec.name, spec);
      }
      session.toolCatalog?.install(session.specs);
    };
    await raceWithStop(session, refreshTools());
    if (session.stopped) throw new Error("Stopped.");
    const adapter = ref ? getModelProvider(ref.provider) : undefined;
    if (!ref || !adapter) {
      if (!session.liveDelegation && attachmentsPrepared) rememberRequest(state, chatId, mode);
      noModel = true;
    } else {
      providerName = adapter.displayName;
      session.setPhase("waiting-for-model", info.name);
      if (state.settings.routing?.localOnlyScope && !adapter.localOnly) throw new Error("Local-only model required.");
      if (session.scheduled || session.unattended || chat.todayRunId) {
        admitAutomation(state.settings,Boolean(adapter.localOnly));
      }
      enteredTurn = true;
      const result = await session.runModel(() => adapter.runTurn(
        { session, setSteer: (fn) => (run.steer = session.externalChat || session.restrictedExternal || session.liveDelegation ? undefined : fn), refreshTools },
        mode,
        ref!.id,
      ));
      const cost = session.current.usage?.cost;
      session.current.costBreakdown = { measuredCostMicros:0, estimatedCostMicros:cost === undefined ? 0 : usdToMicros(cost),
        unknownCostCalls:cost === undefined && !adapter.localOnly ? 1 : 0 };
      failure = result?.failure ?? null;
      failureDiagnostics = result?.diagnostics;
      failedRequest = result?.failedRequest;
      noModel = Boolean(result?.noModel);
      if (opts.deliverReply && !failure && !noModel && !session.stopped) {
        await raceWithStop(session, opts.deliverReply(session));
      }
    }
  } catch (err) {
    if (err instanceof SignInError) signIn = err;
    if (err instanceof WorkerStartupError) startupError = err;
    failure = err instanceof Error ? err.message : String(err);
  } finally {
    workspace?.close();
    closeGuest(session);
    if (runs.get(chatId) === run) runs.delete(chatId);
    notifyPluginsRunEnd(chatId);
    run.resolveDone();
  }

  if (session.info !== info) {
    ref = { provider: session.info.provider, id: session.info.id };
    providerName = getModelProvider(ref.provider)?.displayName ?? session.info.name;
  }
  const answered = session.spokenText();
  if (!session.liveDelegation && !enteredTurn && !noModel && attachmentsPrepared && (session.stopped || signIn || failure)) {
    rememberRequest(state, chatId, mode);
  }
  if (session.stopped) {
    if (session.stopError) {
      session.finish("error", session.stopError);
      const summary = session.stopError.stage
        ? `${session.stopError.stage} — ${session.stopError.detail}`
        : session.stopError.detail;
      notifyRunCompleted({ userId, chatId, status: "error", error: summary, stoppedFor: session.stoppedFor });
    } else {
      session.finish("stopped");
      notifyRunCompleted({ userId, chatId, status: "stopped", stoppedFor: session.stoppedFor });
    }
  } else if (noModel) {
    const detail = ref
      ? `${session.info.name} is not set up on this computer. Connect a model, then try again.`
      : "Connect a model to start chatting. It takes about a minute.";
    session.finish("error", {
      title: "No model is connected",
      detail,
      action: "model-settings",
    });
    notifyRunCompleted({ userId, chatId, status: "error", error: detail });
  } else if (signIn) {
    const explained = explainSignInError(signIn);
    session.finish("error", explained);
    notifyRunCompleted({ userId, chatId, status: "error", error: explained.detail });
  } else if (failure) {
    console.warn(startupError ? "[run] Local worker startup failed:" : `[run] ${providerName} request failed:`, scrubLogMessage(failure));
    const friendly = startupError?.card ?? friendlyRunError(providerName, failure, failureDiagnostics, {
      localOnly: Boolean(ref && isLocalOnlyProvider(ref.provider)),
      locale: state.settings.locale,
      phase: session.phaseSnapshot(), failedRequest, credentialPlace: session.credentialPlace,
      task: chat.todayRunId ? "today" : chat.scheduledTaskId && session.scheduled ? "schedule" : undefined,
    });
    session.finish("error", friendly);
    notifyRunCompleted({ userId, chatId, status: "error", error: friendly.detail });
  } else if (ref) {
    session.finish("done");
    if (state.settings.routing?.autoRoutingEnabled && !session.unattended && !session.externalChat && !session.scheduled &&
        !session.liveDelegation && !chat.temporary && !chat.todayRunId && session.current.routeDecision &&
        /weekly (project |status )?update/i.test(mode.request)) {
      recordRouteTrialOutcome(classifyTaskLocally(mode.request), state.settings.locale, ref,
        Boolean(checkedDraftDigest(state,chat.id,session.current.id)));
    }
    notifyRunCompleted({ userId, chatId, status: "done" });
    if (session.scheduled || session.externalChat || session.liveDelegation) return session.current;
    void reviewExchange(
      userId,
      chat,
      ref,
      { said: mode.request, answered },
      { tainted: session.externalUntrustedRead },
    )
      .then((review) => {
        for (const memory of review.saved) session.noteSaved(memory, "saved");
        for (const memory of review.updated) session.noteSaved(memory, "updated");
        for (const suggestion of review.suggested) session.noteSuggested(suggestion);
      })
      .catch((err) => console.warn("[memory] note-taking skipped:", scrubLogMessage(err)));
  }
  return session.current;
}

/**
 * Lets the app itself use tools in a chat, without a model. Each call goes through the same checks and cards as one
 * from the assistant. The answer is undefined when the chat was busy, or when its turn could not be saved.
 */
export async function runWithoutModel(
  userId: string, chat: Chat, { name, specs, unattended, work }: { name: string; specs: ToolSpec[]; unattended?: boolean; work: (session: RunSession) => Promise<void> },
): Promise<RunSession | undefined> {
  if (isResetting() || liveChatReserved(chat.id) || runs.has(chat.id)) return undefined;
  const turn: StartedTurn = {};
  try {
    return await withChatDispatch(chat.id, async () => {
      const session = new RunSession(userId, chat, { provider: "none", id: "none", name }, specs, { quiet: true, unattended });
      let resolveDone = () => {};
      const done = new Promise<void>(resolve => { resolveDone = resolve; });
      const run = turn.run = { userId, session, done, resolveDone };
      runs.set(chat.id, run);
      session.begin();
      try { await raceWithStop(session, work(session)); } catch (error) {
        if (!session.stopped) throw error;
      } finally {
        if (runs.get(chat.id) === run) runs.delete(chat.id);
        notifyPluginsRunEnd(chat.id);
        resolveDone();
      }
      session.finish(session.stopped ? "stopped" : "done");
      return session;
    });
  } catch (error) {
    failTurn(turn.run, userId, chat, error);
    return undefined;
  }
}

/** Run exactly one model-authored proposal. Its screenshot and task prompt never enter user history. */
export async function runDelegatedLiveTurn(opts: {
  userId: string;
  chatId: string;
  task: string;
  screen?: { jpegBase64: string; app: string; windowTitle: string };
  onPromptWaiting: LivePromptListener;
  signal: AbortSignal;
}): Promise<{ ok: boolean; answer: string }> {
  const state = user(opts.userId);
  const chat = findChat(state, opts.chatId);
  const task = opts.task.trim();
  if (!chat || isResetting() || liveChatProblem(opts.chatId) || !task || runs.has(opts.chatId) || opts.signal.aborted) {
    return { ok: false, answer: "" };
  }
  const content = wrapUntrusted("live-delegation", JSON.stringify({
    task,
    ...(opts.screen ? { app: opts.screen.app, windowTitle: opts.screen.windowTitle } : {}),
  }), "Gemini Live, a model observing potentially untrusted apps");
  const onAbort = () => stopRun(opts.chatId);
  opts.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const reply = await execute(opts.userId, chat, {
      type: "prompt", content, request: "",
      ...(opts.screen ? { images: [{ data: opts.screen.jpegBase64, mimeType: "image/jpeg" as const }] } : {}),
    }, { liveDelegation: { task }, onPromptWaiting: opts.onPromptWaiting });
    const ok = !opts.signal.aborted && reply.status === "done" && !reply.error && state.messages[chat.id]?.includes(reply);
    return { ok: Boolean(ok), answer: ok ? messagePlainText(reply).trim() : "" };
  } finally {
    opts.signal.removeEventListener("abort", onAbort);
  }
}
