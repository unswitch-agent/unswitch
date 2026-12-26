// Phase 3 A5: Broker-owned Slack owner-only DM channel (Socket Mode + pinned HTTPS).
// Strictly separate from the existing Composio Slack connector.
// Tokens and enrollment live solely inside the encrypted vault (`SLACK_CHANNEL_VAULT_KEY`).

import { randomBytes } from "node:crypto";
import {
  isValidSlackAppToken,
  isValidSlackBotToken,
  isValidSlackId,
  SLACK_NOTICE_TEXT,
  type SlackChannelAccount,
  type SlackChannelBatch,
  type SlackChannelStatus,
  type SlackInboundPrompt,
  type SlackNoticeKind,
} from "../../shared/slack-channel.ts";
import { assertPinnedSlackWsUrl, SLACK_API_ORIGIN } from "../security/http-gateway.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { SLACK_CHANNEL_VAULT_KEY } from "../store/vault-paths.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

const MAX_SEEN_EVENT_IDS = 512;
const MAX_PENDING_PROMPTS = 64;
const MAX_TICKETS = 64;
const TICKET_TTL_MS = 30 * 60_000;
const FRESH_MESSAGE_WINDOW_MS = 5 * 60_000;
const MAX_PROMPT_CHARS = 8192;
const MAX_REPLY_CHARS = 4000;

export function scrubSlackSecrets(text: string): string {
  return text.replace(/xox[a-z]-[A-Za-z0-9-]+|xapp-[A-Za-z0-9-]+/g, "[redacted]");
}

interface StoredSlackChannel {
  botToken: string;
  appToken: string;
  enrollment: SlackChannelAccount & { id: string; pairedAt: number };
  seenEventIds: string[];
}

export interface SlackSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export type SlackWsFactory = (url: string) => SlackSocketLike;

export interface SlackChannelOptions {
  fetchImpl?: typeof fetch;
  wsFactory?: SlackWsFactory;
  now?: () => number;
}

interface TicketEntry {
  enrollmentId: string;
  expiresAt: number;
}

function defaultWsFactory(url: string): SlackSocketLike {
  return new WebSocket(url);
}

export class BrokerSlackChannel {
  private readonly tickets = new Map<string, TicketEntry>();
  private readonly pendingPrompts: SlackInboundPrompt[] = [];
  private reconnectAfter = 0;
  private reconnecting = false;

  resume(): string | null {
    return this.readStored()?.enrollment.id ?? null;
  }

  async pollConnected(enrollmentId: unknown, signal: AbortSignal): Promise<SlackChannelBatch> {
    const stored = this.readStored();
    if (stored && stored.enrollment.id === enrollmentId && !this.socket &&
        !this.reconnecting && this.nowFn() >= this.reconnectAfter) {
      this.reconnecting = true;
      this.reconnectAfter = this.nowFn() + 10_000;
      try {
        const open = await this.slackApi("apps.connections.open", stored.appToken, {},
          AbortSignal.any([signal, AbortSignal.timeout(8000)]));
        if (typeof open.url !== "string") throw new Error("Missing socket URL.");
        if (!signal.aborted && this.resume() === enrollmentId && !this.socket) {
          this.problem = undefined;
          this.openSocket(assertPinnedSlackWsUrl(open.url).toString());
        }
      } catch {
        if (this.resume() === enrollmentId) this.problem = "socket";
      } finally {
        this.reconnecting = false;
      }
    }
    return this.poll(enrollmentId);
  }

  private socket: SlackSocketLike | null = null;
  private problem: SlackChannelStatus["problem"];
  private readonly nowFn: () => number;
  private readonly wsFactory: SlackWsFactory;
  private readonly fetchImpl?: typeof fetch;

  constructor(
    private readonly vault: EncryptedVaultStore,
    private readonly dataDir: string,
    opts: SlackChannelOptions = {},
  ) {
    this.fetchImpl = opts.fetchImpl;
    this.wsFactory = opts.wsFactory ?? defaultWsFactory;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  private readStored(): StoredSlackChannel | null {
    if (this.vault.locked) return null;
    const raw = this.vault.readBlob(SLACK_CHANNEL_VAULT_KEY);
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Partial<StoredSlackChannel>;
    if (!obj.botToken || !obj.appToken || !obj.enrollment?.id) return null;
    return {
      botToken: obj.botToken,
      appToken: obj.appToken,
      enrollment: obj.enrollment,
      seenEventIds: Array.isArray(obj.seenEventIds) ? obj.seenEventIds : [],
    };
  }

  private writeStored(record: StoredSlackChannel): void {
    this.vault.writeBlob(SLACK_CHANNEL_VAULT_KEY, record);
  }

  private async slackApi(
    method: string,
    token: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const url = `${SLACK_API_ORIGIN}/api/${method}`;
    const doFetch = this.fetchImpl
      ? this.fetchImpl
      : isolatedFetch(this.dataDir, {
          authorize: (target) => target.origin === SLACK_API_ORIGIN && !this.vault.locked,
          timeoutMs: 20_000,
          responseLimit: 256 * 1024,
        });
    const res = await doFetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error("Slack could not complete the request.");
    const parsed = (await res.json()) as Record<string, unknown>;
    if (parsed.ok !== true) throw new Error("Slack could not complete the request.");
    return parsed;
  }

  status(): SlackChannelStatus {
    const stored = this.readStored();
    if (!stored) return { connected: false };
    return {
      connected: true,
      account: {
        workspaceId: stored.enrollment.workspaceId,
        workspaceName: stored.enrollment.workspaceName,
        botUserId: stored.enrollment.botUserId,
        ownerUserId: stored.enrollment.ownerUserId,
        dmChannelId: stored.enrollment.dmChannelId,
      },
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }

  async enroll(input: unknown, signal?: AbortSignal): Promise<{ enrollmentId: string; account: SlackChannelAccount }> {
    await authorizeProviderSend();
    if (this.vault.locked) throw new Error("Unlock the vault before connecting Slack DM.");
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Provide valid Slack DM credentials and owner IDs.");
    }
    const raw = input as Record<string, unknown>;
    if (
      !isValidSlackBotToken(raw.botToken) ||
      !isValidSlackAppToken(raw.appToken) ||
      !isValidSlackId(raw.workspaceId) ||
      !isValidSlackId(raw.ownerUserId)
    ) {
      throw new Error("Check bot token (xoxb-), app token (xapp-), workspace ID, and owner user ID.");
    }
    const botToken = raw.botToken.trim();
    const appToken = raw.appToken.trim();
    const workspaceId = raw.workspaceId.trim();
    const ownerUserId = raw.ownerUserId.trim();

    const auth = await this.slackApi("auth.test", botToken, {}, signal);
    if (auth.team_id !== workspaceId || typeof auth.user_id !== "string") {
      throw new Error("Bot token does not match the specified workspace.");
    }
    const botUserId = auth.user_id;
    const workspaceName = typeof auth.team === "string" ? auth.team.slice(0, 80) : workspaceId;

    const dm = await this.slackApi("conversations.open", botToken, { users: ownerUserId }, signal);
    const channelObj = dm.channel as Record<string, unknown> | undefined;
    const dmChannelId = typeof channelObj?.id === "string" ? channelObj.id : "";
    if (!isValidSlackId(dmChannelId)) {
      throw new Error("Could not open the owner DM channel.");
    }

    // Verify Socket Mode URL is strictly pinned to official Slack WSS hosts.
    const wsOpen = await this.slackApi("apps.connections.open", appToken, {}, signal);
    if (typeof wsOpen.url !== "string") {
      throw new Error("Could not obtain a Slack Socket Mode connection.");
    }
    const wsUrl = assertPinnedSlackWsUrl(wsOpen.url);

    const enrollment = {
      id: `slk_${randomBytes(8).toString("hex")}`,
      workspaceId,
      workspaceName,
      botUserId,
      ownerUserId,
      dmChannelId,
      pairedAt: this.nowFn(),
    };
    this.writeStored({ botToken, appToken, enrollment, seenEventIds: [] });
    this.problem = undefined;
    this.openSocket(wsUrl.toString());

    return {
      enrollmentId: enrollment.id,
      account: { workspaceId, workspaceName, botUserId, ownerUserId, dmChannelId },
    };
  }

  private openSocket(wsUrl: string): void {
    this.closeSocket();
    try {
      const ws = this.wsFactory(wsUrl);
      this.socket = ws;
      ws.addEventListener("message", (ev) => {
        if (this.socket === ws) this.handleSocketEnvelope(ev.data, ws);
      });
      ws.addEventListener("close", () => {
        if (this.socket === ws) { this.socket = null; this.problem = "socket"; }
      });
      ws.addEventListener("error", () => {
        if (this.socket !== ws) return;
        this.closeSocket();
        this.problem = "socket";
      });
    } catch {
      this.problem = "socket";
    }
  }

  private closeSocket(): void {
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // Socket may already be closed during disconnect.
      }
      this.socket = null;
    }
  }

  /** Exposed for deterministic broker unit tests exercising Slack Socket Mode envelopes. */
  handleSocketEnvelope(rawData: unknown, ws?: SlackSocketLike): SlackInboundPrompt | null {
    const stored = this.readStored();
    if (!stored) return null;
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(typeof rawData === "string" ? rawData : String(rawData)) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (typeof envelope.envelope_id === "string" && ws) {
      try {
        ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      } catch {
        // Best-effort ack on live socket.
      }
    }
    if (envelope.type !== "events_api") return null;
    const payload = envelope.payload as Record<string, unknown> | undefined;
    if (!payload || payload.team_id !== stored.enrollment.workspaceId) return null;
    const eventId = typeof payload.event_id === "string" ? payload.event_id : "";
    const event = payload.event as Record<string, unknown> | undefined;
    if (!eventId || !event) return null;

    // Deduplicate event_id durably in vault (100 duplicate deliveries -> 1 prompt).
    if (stored.seenEventIds.includes(eventId)) return null;

    // Strict owner-only fresh original DM filter.
    if (event.type !== "message") return null;
    if (event.channel_type !== "im") return null;
    if (event.channel !== stored.enrollment.dmChannelId) return null;
    if (event.user !== stored.enrollment.ownerUserId) return null;
    if (event.user === stored.enrollment.botUserId) return null;
    if (event.subtype !== undefined || event.bot_id !== undefined || event.edited !== undefined) return null;
    const text = typeof event.text === "string" ? event.text.trim() : "";
    if (!text || text.length > MAX_PROMPT_CHARS) return null;
    const tsRaw = typeof event.ts === "string" ? event.ts : "";
    const tsMs = Number(tsRaw) * 1000;
    const now = this.nowFn();
    if (!Number.isFinite(tsMs) || now - tsMs > FRESH_MESSAGE_WINDOW_MS || tsMs - now > 60_000) return null;

    // Persist seenEventId in vault BEFORE emitting prompt.
    stored.seenEventIds.push(eventId);
    if (stored.seenEventIds.length > MAX_SEEN_EVENT_IDS) {
      stored.seenEventIds.splice(0, stored.seenEventIds.length - MAX_SEEN_EVENT_IDS);
    }
    this.writeStored(stored);

    const ticket = `slkt_${randomBytes(12).toString("hex")}`;
    this.tickets.set(ticket, { enrollmentId: stored.enrollment.id, expiresAt: now + TICKET_TTL_MS });
    if (this.tickets.size > MAX_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest) this.tickets.delete(oldest);
    }
    const prompt: SlackInboundPrompt = { eventId, text, ts: tsRaw, ticket };
    this.pendingPrompts.push(prompt);
    if (this.pendingPrompts.length > MAX_PENDING_PROMPTS) {
      this.pendingPrompts.shift();
    }
    return prompt;
  }

  poll(enrollmentId: unknown): SlackChannelBatch {
    const stored = this.readStored();
    if (!stored || stored.enrollment.id !== enrollmentId) {
      return { prompts: [], problem: "auth" };
    }
    const prompts = this.pendingPrompts.splice(0, this.pendingPrompts.length);
    return { prompts, ...(this.problem ? { problem: this.problem } : {}) };
  }

  async reply(
    enrollmentId: unknown,
    ticket: unknown,
    text: unknown,
    signal?: AbortSignal,
    notice?: SlackNoticeKind,
    locale: "en" | "pt-BR" | "bg" = "en",
    review?: (channel: string, text: string) => Promise<void>,
  ): Promise<{ ok: true; ts: string }> {
    await authorizeProviderSend();
    const stored = this.readStored();
    if (!stored || stored.enrollment.id !== enrollmentId) {
      throw new Error("Slack DM channel is not connected.");
    }
    const isGenericNotice = Boolean(notice && Object.hasOwn(SLACK_NOTICE_TEXT.en, notice));
    let expires = Infinity;
    if (!isGenericNotice) {
      const tok = typeof ticket === "string" ? ticket : "";
      const entry = this.tickets.get(tok);
      if (!entry || entry.enrollmentId !== stored.enrollment.id || entry.expiresAt <= this.nowFn()) {
        throw new Error("Reply ticket is invalid or expired.");
      }
      expires = entry.expiresAt;
      this.tickets.delete(tok);
    }
    const messageText = isGenericNotice
      ? (SLACK_NOTICE_TEXT[locale] ?? SLACK_NOTICE_TEXT.en)[notice!]
      : typeof text === "string"
        ? text.trim().slice(0, MAX_REPLY_CHARS)
        : "";
    if (!messageText) throw new Error("Reply text is empty.");
    if (review) {
      await review(stored.enrollment.dmChannelId, messageText);
      const current = this.readStored();
      if (current?.enrollment.id !== enrollmentId || current?.enrollment.dmChannelId !== stored.enrollment.dmChannelId ||
          current.botToken !== stored.botToken || this.nowFn() >= expires) throw new Error("Slack reply authorization expired.");
    }

    const res = await this.slackApi(
      "chat.postMessage",
      stored.botToken,
      {
        channel: stored.enrollment.dmChannelId,
        text: messageText,
        unfurl_links: false,
        unfurl_media: false,
      },
      signal,
    );
    if (res.channel !== stored.enrollment.dmChannelId || typeof res.ts !== "string") {
      this.problem = "delivery";
      throw new Error("Slack did not confirm message delivery.");
    }
    return { ok: true, ts: res.ts };
  }

  disconnect(): { ok: true } {
    this.closeSocket();
    this.tickets.clear();
    this.pendingPrompts.length = 0;
    this.problem = undefined;
    if (!this.vault.locked) {
      this.vault.eraseBlobs([SLACK_CHANNEL_VAULT_KEY]);
    }
    return { ok: true };
  }
}
