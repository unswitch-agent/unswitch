// Phase 3 A5: Fresh restricted Slack DM chat executor.
// Every accepted owner DM creates a FRESH restricted chat (`externalOrigin: "slack"`, `memoryPaused: true`)
// with zero ambient permission inheritance. Consequential reviews stay inside Unswitch.

import { obj, str } from "@earendil-works/pi-schema";
import type { Chat } from "../../shared/types.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import type { SlackInboundPrompt, SlackNoticeKind } from "../../shared/slack-channel.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { createAsyncQueue } from "../../server/core/async-lock.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { sendMessage, onRunCompleted, stopRun } from "../../server/engine/run.ts";
import { emit, newId, save, user } from "../../server/store/db.ts";

const MAX_PENDING_PROMPTS = 8;

export class SlackDmChat {
  private readonly serialize = createAsyncQueue();
  private generation = 0;
  private pending = 0;
  revoke(): void {
    this.generation++;
    if (this.activeChatId) stopRun(this.activeChatId);
  }
  private activeChatId: string | null = null;

  constructor(private readonly userId: string) {}

  enqueue(enrollmentId: string, prompt: SlackInboundPrompt): void {
    if (this.pending >= MAX_PENDING_PROMPTS) {
      void this.sendNotice(enrollmentId, "expired");
      return;
    }
    const generation = this.generation;
    this.pending++;
    void this.serialize(async () => {
      try {
        if (this.generation === generation) await this.runOne(enrollmentId, prompt);
      } finally {
        this.pending--;
      }
    });
  }

  onPromptWaiting(enrollmentId: string, chatId: string): void {
    if (this.activeChatId === chatId) {
      void this.sendNotice(enrollmentId, "review");
    }
  }

  private async sendNotice(enrollmentId: string, notice: SlackNoticeKind): Promise<void> {
    const locale = user(this.userId).settings.locale;
    try {
      await getBrokerClient().call("slackChannel.reply", {
        enrollment: enrollmentId,
        notice,
        locale,
      });
    } catch {
      // Failed notices remain recorded in Today; never leak tokens or raw text.
    }
  }

  // Fixed reply adapter, never advertised to the model. Consumes the single-use ticket once
  // and always routes through outbound disclosure review with noAlways + ungrantable-action.
  private replySpec(enrollmentId: string, ticket: string, text: string): ToolSpec {
    const label = "Send Slack DM reply";
    return {
      name: "slack_channel_owner_reply",
      app: "slack-channel",
      pluginId: "slack-channel",
      scheduledConnector: "slack-channel",
      label,
      description: label,
      parameters: obj({ text: str() }),
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      running: () => label,
      dispatchPolicyKey: () => enrollmentId,
      review: (_args, _ctx) => ({
        outcome: "ask",
        sendsContent: true,
        request: {
          kind: "send",
          title: label,
          account: "slack-dm-owner",
          fields: [],
          body: text,
          noAlways: true,
          oneTimeReason: "ungrantable-action",
          ...jsonDetails({ destination: "slack-dm-owner", text }),
        },
      }),
      outboundDisclosure: (_args, _ctx) => ({
        destination: "slack-dm-owner",
        outgoing: { text },
        card: {
          kind: "send",
          title: label,
          account: "slack-dm-owner",
          fields: [],
          body: text,
          noAlways: true,
          oneTimeReason: "ungrantable-action",
          ...jsonDetails({ destination: "slack-dm-owner", text }),
        },
      }),
      run: async (_args, _ctx, signal) => {
        await getBrokerClient().call(
          "slackChannel.reply",
          {
            enrollment: enrollmentId,
            ticket,
            text,
            locale: user(this.userId).settings.locale,
          },
          { signal },
        );
        return { text: "Reply sent with link previews disabled.", summary: label, confirmedAction: true };
      },
    };
  }

  private async runOne(enrollmentId: string, prompt: SlackInboundPrompt): Promise<void> {
    const state = user(this.userId);
    const now = Date.now();
    // Always create a FRESH restricted chat with zero ambient permissions.
    const chat: Chat = {
      id: newId("chat"),
      title: `Slack DM · ${prompt.text.slice(0, 40)}`,
      projectId: null,
      createdAt: now,
      updatedAt: now,
      model: null,
      pinned: false,
      memoryPaused: true,
      externalOrigin: "slack",
      privateSources: [],
      readGrants: [],
      running: false,
      waiting: null,
      preview: prompt.text.slice(0, 120),
    };
    state.chats.unshift(chat);
    state.messages[chat.id] = [];
    state.transcripts[chat.id] = [];
    save();
    emit(this.userId, { type: "chat.upsert", chat });

    this.activeChatId = chat.id;
    const generation = this.generation;
    let unsubscribe: (() => void) | undefined;
    const completion = new Promise<void>(resolve => {
      unsubscribe = onRunCompleted(info => {
        if (info.userId === this.userId && info.chatId === chat.id) resolve();
      });
    });
    const timeout = setTimeout(() => stopRun(chat.id), 10 * 60_000).unref();
    try {
      const res = sendMessage(
        this.userId,
        chat.id,
        { text: prompt.text },
        {
          deliverReply: async (session) => {
            if (this.generation !== generation) return;
            const text = session.spokenText().trim().slice(0, 4000);
            if (!text) return;
            await session.callAdapter(this.replySpec(enrollmentId, prompt.ticket, text), { text }, session.stopSignal);
          },
        },
      );
      if (!res.ok) await this.sendNotice(enrollmentId, "error");
      else await completion;
    } catch {
      await this.sendNotice(enrollmentId, "error");
    } finally {
      clearTimeout(timeout);
      unsubscribe?.();
      this.activeChatId = null;
    }
  }
}
