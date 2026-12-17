import { obj, str } from "@earendil-works/pi-schema";
import { translator } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import type { TelegramBatch, TelegramEnrollment } from "../../shared/telegram.ts";
import type { Chat } from "../../shared/types.ts";
import { getBrokerClient, withProviderDispatch } from "../../server/broker/client.ts";
import { createAsyncQueue } from "../../server/core/async-lock.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { isRunning, onRunCompleted, sendMessage, stopRun } from "../../server/engine/run.ts";
import { emit, findChat, LOCAL_USER as uid, newId, user } from "../../server/store/db.ts";

type OwnerTurn = { chatId: string; ticket: string; notified: boolean };
const tr = () => translator(user(uid).settings.locale);

/** Bound to one pairing. Never send a turn that originated in the browser, or allow Telegram
 * messages to satisfy in-app approvals. A local edit or a new pairing starts a fresh chat. */
export class TelegramChat {
  private previous?: { chat: Chat; last: string };
  private turn?: OwnerTurn;
  private serialize = createAsyncQueue();
  private pending = 0;
  constructor(private account: TelegramEnrollment, private current: () => boolean, private failed: () => void) {}

  private check() {
    if (!this.current()) throw new Error("Telegram disconnected.");
  }

  stop() {
    if (this.turn) stopRun(this.turn.chatId);
    this.turn = undefined;
    this.previous = undefined;
  }

  private async notice(ticket: string, kind: "new" | "review" | "error" | "expired") {
    try {
      await withProviderDispatch(() => this.check(), undefined, () => getBrokerClient().call("telegram.reply", {
        enrollment: this.account.enrollment, ticket, notice: kind, locale: user(uid).settings.locale,
      }));
    } catch {
      if (this.current()) this.failed();
    }
  }

  waiting(id: string) {
    if (this.turn?.chatId !== id || this.turn.notified || !this.current()) return;
    this.turn.notified = true;
    void this.notice(this.turn.ticket, "review");
  }

  private conversation() {
    const state = user(uid);
    const prior = this.previous;
    if (prior && findChat(state, prior.chat.id) === prior.chat && !prior.chat.projectId && prior.chat.memoryPaused &&
        !prior.chat.scheduledTaskId && !prior.chat.todayRunId && !isRunning(prior.chat.id) &&
        state.messages[prior.chat.id]?.at(-1)?.id === prior.last) return prior.chat;
    const now = Date.now();
    const chat: Chat = {
      id: newId("chat"), externalOrigin: "telegram", title: "Telegram · @" + this.account.username, privateSources: [], projectId: null,
      createdAt: now, updatedAt: now, model: null, thinkingEffort: null, pinned: false,
      memoryPaused: true, running: false, waiting: null, preview: "",
    };
    state.chats.unshift(chat);
    state.messages[chat.id] = [];
    state.transcripts[chat.id] = [];
    emit(uid, { type: "chat.upsert", chat });
    return chat;
  }

  // A fixed adapter, never advertised to the model. The broker supplies the destination
  // and consumes the ticket once. Sensitive replies use the same disclosure gate as tools.
  private reply(ticket: string, text: string): ToolSpec {
    const t = tr();
    const label = t("connector.telegram.reply");
    const account = "@" + this.account.username + " · " + this.account.owner;
    return {
      name: "telegram_owner_reply", app: "telegram", pluginId: "telegram", label, description: label,
      parameters: obj({ text: str() }), live: true, readsPrivateData: false, readsUntrustedExternal: false,
      running: () => label, dispatchPolicyKey: () => this.current() ? this.account.enrollment : "",
      review: (_args, ctx) => ctx.privateDataRead || ctx.externalUntrustedRead ? {
        outcome: "ask", sendsContent: true,
        request: { kind: "send", title: t("connector.telegram.send"), account, fields: [], body: text,
          noAlways: true, oneTimeReason: "ungrantable-action", ...jsonDetails({ account, text }) },
      } : { outcome: "allow", sendsContent: true, disclosureTarget: () => ({ app: "telegram", name: "Telegram", account, details: { text } }) },
      run: async (_args, _ctx, signal) => {
        this.check();
        await getBrokerClient().call("telegram.reply", { enrollment: this.account.enrollment, ticket, text }, { signal });
        return { text: label, summary: label, confirmedAction: true };
      },
    };
  }

  /** Keep polling during a model call or review, but never steer with a later DM or act on a stale prompt. */
  enqueue({ ticket, text, date }: TelegramBatch["prompts"][number]) {
    if (this.pending >= 8) return this.notice(ticket, "expired");
    this.pending++;
    return this.serialize(async () => {
      try {
        if (!this.current()) return;
        if (Date.now() - date * 1000 > 5 * 60_000) return await this.notice(ticket, "expired");
        await this.prompt(ticket, text);
      } catch {
        if (this.current()) this.failed();
      } finally {
        this.pending--;
      }
    });
  }

  private async prompt(ticket: string, text: string) {
    this.check();
    if (text.trim() === "/new") {
      this.previous = undefined;
      return this.notice(ticket, "new");
    }
    const chat = this.conversation();
    this.previous = undefined;
    this.turn = { chatId: chat.id, ticket, notified: false };
    // End abandoned approvals before the reply ticket expires and release queued work.
    let expired = false;
    const timeout = setTimeout(() => {
      expired = true;
      stopRun(chat.id);
    }, 10 * 60_000).unref();
    let attempted = false;
    let unsubscribe: (() => void) | undefined;
    try {
      await new Promise<void>((resolve) => {
        unsubscribe = onRunCompleted(info => {
          if (info.userId === uid && info.chatId === chat.id) resolve();
        });
        const started = sendMessage(uid, chat.id, { text }, {
          deliverReply: async session => {
            this.check();
            const answer = session.spokenText().trim();
            if (!answer) return;
            const value = answer.length <= 4096 ? answer : answer.slice(0, 3900).replace(/[\uD800-\uDBFF]$/, "") + "…\n\n" + tr()("connector.telegram.more");
            attempted = true;
            const receipt = await session.callAdapter(this.reply(ticket, value), { text: value }, session.stopSignal);
            if (receipt.isError && !receipt.localRefusal && this.current()) this.failed();
            if (!receipt.isError && this.current()) this.previous = { chat, last: session.current.id };
          },
        });
        if (!started.ok) resolve();
      });
    } finally {
      clearTimeout(timeout);
      unsubscribe?.();
      this.turn = undefined;
    }
    if ((expired || !attempted) && this.current()) await this.notice(ticket, expired ? "expired" : "error");
  }
}
