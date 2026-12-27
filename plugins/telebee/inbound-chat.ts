// Outbound-polling inbound call monitor for Telebee (zero open ports).
// - Finalized inbound calls create a fresh isolated `externalOrigin: "telebee"` summary chat + quiet-hours-aware browser alert (no LLM turn).
// - Opt-in live mid-call lookups run inside `restrictedExternal` with ONLY the narrowed read-only lookup tools,
//   and deliver replies via `session.callAdapter` + `ctx.replyReview` (identical to Telegram / Slack DM).

import { setTimeout as delay } from "node:timers/promises";
import { obj, str } from "@earendil-works/pi-schema";
import type {
  TelebeeInboundCallSummary,
  TelebeeInboundLookupEvent,
  TelebeeInboundPollBatch,
} from "../../shared/telebee.ts";
import { shouldSuppressNotification } from "../../shared/notification-dedup.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import type { Chat } from "../../shared/types.ts";
import { getBrokerClient, withProviderDispatch } from "../../server/broker/client.ts";
import { createAsyncQueue } from "../../server/core/async-lock.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { onRunCompleted, sendMessage, stopRun } from "../../server/engine/run.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { emit, newId, save, user } from "../../server/store/db.ts";
import { telebeeInboundToolsFor } from "./inbound-tools.ts";
import { currentBrokerStatus, currentEnrollment, currentInboundSettings, setTelebeeProblem } from "./settings.ts";

const FINALIZED_POLL_MS = 30_000;
const LIVE_DISCOVER_MS = 4_000;
const LIVE_REPEAT_MS = 1_000;
const LOOKUP_TIMEOUT_MS = 120_000;

function formatSummaryMessage(call: TelebeeInboundCallSummary): string {
  const lines = [
    `**Inbound call received**`,
    call.caller ? `- Caller: ${call.caller}` : call.from ? `- From: ${call.from}` : "",
    call.groupName ? `- Group: ${call.groupName}` : "",
    call.outcome ? `- Outcome: ${call.outcome}` : "",
    call.handlingMode ? `- Handling: ${call.handlingMode}` : "",
    call.durationSeconds !== undefined ? `- Duration: ${call.durationSeconds}s` : "",
    `- Call ID: \`${call.id}\``,
  ].filter(Boolean);
  if (call.summary) {
    lines.push("", wrapUntrusted("telebee", call.summary, "Caller summary"));
  }
  return lines.join("\n");
}

function shouldNotify(userId: string): boolean {
  const inbound = currentInboundSettings();
  if (!inbound.notifications) return false;
  const quietHours = user(userId).today?.settings.quietHours;
  return !shouldSuppressNotification({ now: Date.now(), quietHours });
}

export class TelebeeInboundMonitor {
  private controller?: AbortController;
  private readonly serialize = createAsyncQueue();
  private activeChatId: string | null = null;
  /** The questions already taken from each call. */
  private readonly lookups = new Map<string, Set<string>>();

  constructor(private readonly userId: string) {}

  start(): void {
    this.stop();
    const enrollment = currentEnrollment();
    if (!enrollment || !currentBrokerStatus()?.inboundCapable) return;
    if (currentInboundSettings().mode === "off") return;
    const ctrl = (this.controller = new AbortController());
    void this.loopFinalized(ctrl, enrollment);
    void this.loopLive(ctrl, enrollment);
  }

  stop(): void {
    this.controller?.abort();
    this.controller = undefined;
    if (this.activeChatId) {
      stopRun(this.activeChatId);
      this.activeChatId = null;
    }
    this.lookups.clear();
  }

  private isActive(ctrl: AbortController, enrollment: string): boolean {
    return this.controller === ctrl && !ctrl.signal.aborted && currentEnrollment() === enrollment;
  }

  private createIsolatedChat(title: string, preview: string): Chat {
    const state = user(this.userId);
    const now = Date.now();
    const chat: Chat = {
      id: newId("chat"),
      title: title.slice(0, 80),
      projectId: null,
      createdAt: now,
      updatedAt: now,
      model: null,
      pinned: false,
      memoryPaused: true,
      untrustedContentRead: true,
      externalOrigin: "telebee",
      privateSources: [],
      readGrants: [],
      running: false,
      waiting: null,
      preview: preview.slice(0, 120),
    };
    state.chats.unshift(chat);
    state.messages[chat.id] = [];
    state.transcripts[chat.id] = [];
    save();
    emit(this.userId, { type: "chat.upsert", chat });
    return chat;
  }

  private emitAlert(chatId: string, title: string, body: string): void {
    if (!shouldNotify(this.userId)) return;
    emit(this.userId, {
      type: "telebee.alert",
      alertId: newId("alert"),
      chatId,
      title: title.slice(0, 100),
      body: body.slice(0, 200),
    });
  }

  recordFinalizedCall(call: TelebeeInboundCallSummary): Chat {
    const who = call.caller || call.from || call.id;
    const chat = this.createIsolatedChat(`Telebee · ${who}`, call.summary || call.outcome || "Inbound call received");
    const text = formatSummaryMessage(call);
    user(this.userId).messages[chat.id] = [{
      id: newId("msg"),
      chatId: chat.id,
      role: "assistant",
      status: "done",
      createdAt: Date.now(),
      parts: [{ type: "text", id: newId("part"), text }],
    }];
    save();
    emit(this.userId, {
      type: "message.upsert",
      chatId: chat.id,
      message: user(this.userId).messages[chat.id]![0]!,
    });
    this.emitAlert(
      chat.id,
      `Telebee · ${who}`,
      call.outcome ? `Inbound call (${call.outcome}). Open chat for details.` : "Inbound call received. Open chat for details.",
    );
    return chat;
  }

  private async loopFinalized(ctrl: AbortController, enrollment: string): Promise<void> {
    let backoff = FINALIZED_POLL_MS;
    while (this.isActive(ctrl, enrollment)) {
      const inbound = currentInboundSettings();
      if (inbound.mode === "off") break;
      try {
        const batch = await withProviderDispatch(
          () => { if (!this.isActive(ctrl, enrollment)) throw new Error("Telebee stopped."); },
          ctrl.signal,
          () => getBrokerClient().call<TelebeeInboundPollBatch>("telebee.pollInbound", { enrollment }, { signal: ctrl.signal }),
        );
        if (!this.isActive(ctrl, enrollment)) break;
        if (batch.problem === "auth") {
          setTelebeeProblem("auth");
          break;
        }
        if (batch.problem === "entitlement") break;
        if (batch.problem === "poll") {
          setTelebeeProblem("poll");
          backoff = Math.min(120_000, backoff * 2);
        } else {
          setTelebeeProblem(undefined);
          backoff = FINALIZED_POLL_MS;
          for (const call of batch.calls) this.recordFinalizedCall(call);
        }
      } catch {
        if (!this.isActive(ctrl, enrollment)) break;
        setTelebeeProblem("poll");
        backoff = Math.min(120_000, backoff * 2);
      }
      await delay(backoff, undefined, { signal: ctrl.signal }).catch(() => undefined);
    }
  }

  private async loopLive(ctrl: AbortController, enrollment: string): Promise<void> {
    while (this.isActive(ctrl, enrollment)) {
      const inbound = currentInboundSettings();
      if (inbound.mode !== "live-lookups") {
        await delay(LIVE_DISCOVER_MS, undefined, { signal: ctrl.signal }).catch(() => undefined);
        continue;
      }
      try {
        const discovery = await withProviderDispatch(
          () => { if (!this.isActive(ctrl, enrollment)) throw new Error("Telebee stopped."); },
          ctrl.signal,
          () => getBrokerClient().call<TelebeeInboundLookupEvent>("telebee.trackInbound", { enrollment }, { signal: ctrl.signal }),
        );
        if (!this.isActive(ctrl, enrollment)) break;
        const callIds = discovery.activeCallIds ?? [];
        for (const callId of callIds) {
          if (!this.isActive(ctrl, enrollment) || currentInboundSettings().mode !== "live-lookups") break;
          await this.trackOneCall(ctrl, enrollment, callId);
        }
      } catch {
        if (!this.isActive(ctrl, enrollment)) break;
      }
      await delay(LIVE_DISCOVER_MS, undefined, { signal: ctrl.signal }).catch(() => undefined);
    }
  }

  private async trackOneCall(ctrl: AbortController, enrollment: string, callId: string): Promise<void> {
    while (this.isActive(ctrl, enrollment) && currentInboundSettings().mode === "live-lookups") {
      const event = await withProviderDispatch(
        () => { if (!this.isActive(ctrl, enrollment)) throw new Error("Telebee stopped."); },
        ctrl.signal,
        () => getBrokerClient().call<TelebeeInboundLookupEvent>("telebee.trackInbound", { enrollment, callId }, { signal: ctrl.signal }),
      );
      // Sending an answer replaces this wait. The call goes on, and so does its count.
      if (event.event === "superseded") return;
      if (event.event === "ended" || event.event === "taken_over") {
        this.lookups.delete(callId);
        return;
      }
      if (event.event === "request" && event.ticket && event.requestId && event.prompt) {
        const taken = this.lookups.get(callId) ?? new Set();
        // Telebee can hand out the same question again until it is answered.
        if (!taken.has(event.requestId)) {
          if (taken.size >= currentInboundSettings().limits.maxLookupsPerCall) return;
          this.lookups.set(callId, taken.add(event.requestId));
          void this.serialize(() => this.handleLookup(ctrl, enrollment, event));
        }
      }
      if (event.event === "idle") return;
      await delay(LIVE_REPEAT_MS, undefined, { signal: ctrl.signal }).catch(() => undefined);
    }
  }

  // Fixed reply adapter, never advertised to the model. Consumes the single-use ticket once
  // and always routes through outbound disclosure review with noAlways + ungrantable-action.
  private replySpec(enrollment: string, callId: string, requestId: string, ticket: string, text: string): ToolSpec {
    const label = "Send Telebee live reply";
    const destination = `telebee:${callId}`;
    return {
      name: "telebee_inbound_lookup_reply",
      app: "telebee",
      pluginId: "telebee",
      scheduledConnector: "telebee",
      label,
      description: label,
      parameters: obj({ text: str() }),
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      running: () => label,
      dispatchPolicyKey: () => enrollment,
      review: () => ({
        outcome: "ask",
        sendsContent: true,
        request: {
          kind: "send",
          title: label,
          account: destination,
          fields: [],
          body: text,
          noAlways: true,
          oneTimeReason: "ungrantable-action",
          ...jsonDetails({ destination, callId, requestId, text }),
        },
      }),
      outboundDisclosure: () => ({
        destination,
        outgoing: { text },
        card: {
          kind: "send",
          title: label,
          account: destination,
          fields: [],
          body: text,
          noAlways: true,
          oneTimeReason: "ungrantable-action",
          ...jsonDetails({ destination, callId, requestId, text }),
        },
      }),
      run: async (_args, _ctx, signal) => {
        await getBrokerClient().call(
          "telebee.replyLookup",
          { enrollment, ticket, text },
          { signal },
        );
        return { text: "Live lookup reply sent to Telebee.", summary: label, confirmedAction: true };
      },
    };
  }

  private async handleLookup(ctrl: AbortController, enrollment: string, event: TelebeeInboundLookupEvent): Promise<void> {
    const inbound = currentInboundSettings();
    if (!this.isActive(ctrl, enrollment) || inbound.mode !== "live-lookups" || !event.callId || !event.requestId || !event.ticket || !event.prompt) {
      return;
    }
    const callId = event.callId;
    const requestId = event.requestId;
    const ticket = event.ticket;
    const who = event.caller || callId;
    const chat = this.createIsolatedChat(`Telebee Lookup · ${who}`, event.prompt);
    this.emitAlert(chat.id, `Telebee live lookup · ${who}`, "Review and approve before answering the caller.");

    const onlyTools = telebeeInboundToolsFor(this.userId, inbound);
    const notice = onlyTools.length
      ? `You are answering a live read-only lookup for an inbound Telebee call (${callId}). Keep the answer concise (<= ${inbound.limits.maxReplyChars} chars).`
      : `No lookup sources are shared for inbound Telebee calls. Briefly state you do not have that information available right now.`;
    const framed = [
      wrapUntrusted("telebee", event.prompt, "Inbound caller lookup question"),
      ...(event.conversationState ? [wrapUntrusted("telebee", event.conversationState, "Call context")] : []),
    ].join("\n\n");

    this.activeChatId = chat.id;
    let unsubscribe: (() => void) | undefined;
    const completion = new Promise<void>((resolve) => {
      unsubscribe = onRunCompleted((info) => {
        if (info.userId === this.userId && info.chatId === chat.id) resolve();
      });
    });
    const timer = setTimeout(() => stopRun(chat.id), LOOKUP_TIMEOUT_MS).unref();
    try {
      const res = sendMessage(
        this.userId,
        chat.id,
        { text: framed },
        {
          restrictedExternal: {
            onlyTools,
            maxToolCalls: inbound.limits.maxToolCallsPerLookup,
            notice,
          },
          deliverReply: async (session) => {
            if (!this.isActive(ctrl, enrollment)) return;
            const replyText = session.spokenText().trim().slice(0, inbound.limits.maxReplyChars);
            if (!replyText) return;
            await session.callAdapter(this.replySpec(enrollment, callId, requestId, ticket, replyText), { text: replyText }, session.stopSignal);
          },
        },
      );
      if (res.ok) await completion;
    } catch {
      setTelebeeProblem("delivery");
    } finally {
      clearTimeout(timer);
      unsubscribe?.();
      if (this.activeChatId === chat.id) this.activeChatId = null;
    }
  }
}
