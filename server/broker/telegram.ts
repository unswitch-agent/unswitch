// Dedicated Telegram Bot API transport. Never return the token, raw updates, or a provider error
// (Bot API URLs include the bearer credential). Only an incoming owner DM unlocks one reply.
import { randomBytes, randomUUID } from "node:crypto";
import { asRecord, isRecord } from "../../shared/record.ts";
import { translator } from "../../shared/messages.ts";
import { matchesRemoval, type TelegramRemoval, type TelegramBatch, type TelegramEnrollment, type TelegramSetup } from "../../shared/telegram.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { TELEGRAM_VAULT_KEY as KEY } from "../store/vault-paths.ts";
import { providerAuthority } from "./provider-authority.ts";

interface Account extends TelegramEnrollment { token: string; offset: number; lastUpdate: number }
interface Attempt extends TelegramSetup { token: string; expires: number; offset?: number }
const API = "https://api.telegram.org";
const validToken = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{4,15}:[A-Za-z0-9_-]{25,128}$/.test(value);
const positive = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const username = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_]{5,32}$/.test(value);
const failed = () => new Error("Telegram could not complete the request.");

function privateText(value: unknown) {
  const msg = asRecord(value);
  const chat = asRecord(msg?.chat);
  const from = asRecord(msg?.from);
  if (!msg || chat?.type !== "private" || !positive(chat.id) || from?.is_bot !== false || from.id !== chat.id ||
      !positive(msg.message_id) || !positive(msg.date) || typeof msg.text !== "string" || !msg.text.trim() ||
      msg.text.length > 8192 || msg.forward_origin || msg.forward_date || msg.via_bot || msg.sender_chat ||
      msg.is_automatic_forward || msg.business_connection_id || msg.is_from_offline || msg.sender_business_bot) return;
  return { id: chat.id, text: msg.text, date: msg.date };
}

function updates(result: unknown, offset?: number) {
  if (!Array.isArray(result) || result.length > 100) throw failed();
  let next = offset ?? 0;
  return result.map((item: unknown) => {
    if (!isRecord(item) || !positive(item.update_id) || item.update_id < next) throw failed();
    next = item.update_id + 1;
    return { item, next };
  });
}

export class BrokerTelegram {
  private send: typeof fetch;
  private lifetime = new AbortController();
  private attempt?: Attempt;
  private expiry?: NodeJS.Timeout;
  private tickets = new Map<string, { expires: number; notified: boolean }>();

  constructor(private vault: EncryptedVaultStore, dataDir: string, transport?: typeof fetch) {
    this.send = transport ?? isolatedFetch(dataDir, {
      authorize: url => {
        if (url.origin !== API || vault.locked) throw failed();
      },
      timeoutMs: 38_000, responseLimit: 2_000_000,
    });
  }

  private async request(token: string, method: string, args: object, signal: AbortSignal): Promise<unknown> {
    try {
      if (this.vault.locked || !validToken(token)) throw failed();
      const active = AbortSignal.any([signal, this.lifetime.signal]);
      active.throwIfAborted();
      const res = await this.send(API + "/bot" + token + "/" + method, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args),
        signal: active, redirect: "error",
      });
      const body = asRecord(JSON.parse((await boundedBody(res, 2_000_000)).toString("utf8")));
      active.throwIfAborted();
      if (this.vault.locked || !res.ok || res.redirected || body?.ok !== true) throw failed();
      return body.result;
    } catch {
      throw failed();
    }
  }

  private load() {
    const a = this.vault.readBlob<Account>(KEY);
    if (this.vault.locked || !a || !validToken(a.token) || !positive(a.owner) || !username(a.username) ||
      !positive(a.offset) || !positive(a.lastUpdate) || typeof a.enrollment !== "string" || !a.enrollment) return;
    return a;
  }

  status(): TelegramEnrollment | null {
    const a = this.load();
    return a ? { enrollment: a.enrollment, username: a.username, owner: a.owner } : null;
  }

  close() {
    clearTimeout(this.expiry);
    this.attempt = undefined;
    this.tickets.clear();
    this.lifetime.abort();
    this.lifetime = new AbortController();
  }

  disconnect() {
    this.close();
    this.vault.eraseBlobs([KEY]);
    return { ok: true };
  }

  async start(token: unknown, signal: AbortSignal): Promise<TelegramSetup> {
    if (this.load() || !validToken(token)) throw failed();
    this.close();
    const bound = AbortSignal.any([signal, this.lifetime.signal]);
    const me = asRecord(await this.request(token, "getMe", {}, bound));
    if (me?.is_bot !== true || !username(me.username) || String(me.id) !== token.split(":")[0]) throw failed();
    const webhook = asRecord(await this.request(token, "getWebhookInfo", {}, bound));
    if (webhook?.url !== "" || bound.aborted) throw failed();
    const setup = { username: me.username, attempt: randomUUID(), start: randomBytes(24).toString("base64url") };
    const ttl = 5 * 60_000;
    this.attempt = { ...setup, token, expires: Date.now() + ttl };
    this.expiry = setTimeout(() => { this.attempt = undefined; }, ttl).unref();
    return setup;
  }

  async pair(id: unknown, signal: AbortSignal) {
    const pending = this.attempt;
    if (!pending || id !== pending.attempt || Date.now() >= pending.expires || this.load()) throw failed();
    const enrolled = this.vault.bindBlobEnrollment(KEY);
    const batch = updates(await this.request(pending.token, "getUpdates", {
      allowed_updates: ["message"], offset: pending.offset, limit: 100, timeout: 2,
    }, signal), pending.offset);
    enrolled();
    if (pending !== this.attempt || Date.now() >= pending.expires || signal.aborted) throw failed();
    for (const { item, next } of batch) {
      const msg = privateText(item.message);
      if (msg?.text === "/start " + pending.start) {
        const account: Account = { username: pending.username, token: pending.token, enrollment: randomUUID(),
          owner: msg.id, offset: next, lastUpdate: Date.now() };
        this.vault.writeBlob(KEY, account);
        this.close();
        return this.status();
      }
      pending.offset = next;
    }
    return null;
  }

  private active(enrollment: unknown) {
    const account = this.load();
    if (!account || account.enrollment !== enrollment || !providerAuthority()) throw failed();
    return account;
  }

  async poll(enrollment: unknown, readSince: unknown, signal: AbortSignal): Promise<TelegramBatch> {
    const account = this.active(enrollment);
    const since = positive(readSince) ? readSince : undefined;
    const active = AbortSignal.any([signal, this.lifetime.signal]);
    // Telegram resets the update sequence after a week without activity.
    const offset = Date.now() - account.lastUpdate < 7 * 86_400_000 ? account.offset : undefined;
    const batch = updates(await this.request(account.token, "getUpdates", {
      offset, timeout: 25, limit: 20, allowed_updates: since ? [
        "message", "channel_post", "business_message", "business_connection",
        "edited_message", "edited_channel_post", "edited_business_message", "deleted_business_messages",
      ] : ["message"],
    }, active), offset);
    const result: TelegramBatch = { prompts: [], posts: [] };
    if (!batch.length) return result;
    const businesses = new Map<string, boolean>();
    const evict = (removal: TelegramRemoval) => {
      (result.removals ??= []).push(removal);
      result.posts = result.posts.filter(post => !matchesRemoval(post, removal));
    };
    for (const { item } of batch) {
      const dm = privateText(item.message);
      if (dm?.id === account.owner) {
        if (Math.abs(Date.now() - dm.date * 1000) <= 5 * 60_000 && !dm.text.startsWith("/start")) {
          result.prompts.push({ ticket: randomUUID(), text: dm.text, date: dm.date });
        }
        continue;
      }
      if (!since) continue;
      if (item.business_connection) {
        businesses.clear();
        evict({});
        continue;
      }
      const edit = asRecord(item.edited_message ?? item.edited_channel_post ?? item.edited_business_message);
      const deletion = asRecord(item.deleted_business_messages);
      if (edit || deletion) {
        const chatId = asRecord((edit ?? deletion)?.chat)?.id;
        const ids = deletion?.message_ids ?? [edit?.message_id];
        if (typeof chatId === "number" && Number.isSafeInteger(chatId)) {
          evict({ chatId, messageIds: Array.isArray(ids) && ids.every(positive) ? ids : undefined });
        }
        continue;
      }
      const msg = asRecord(item.channel_post ?? item.business_message ?? item.message);
      const chat = asRecord(msg?.chat);
      if (!msg || !chat || typeof chat.id !== "number" || !Number.isSafeInteger(chat.id) || !positive(msg.date) || !positive(msg.message_id) ||
          msg.date * 1000 < since || typeof msg.text !== "string" || msg.has_protected_content || msg.message_auto_delete_timer_changed) continue;
      if (item.business_message) {
        // A business bot can serve several owners. Never assume the Telegram user who
        // paired this instance owns an arbitrary business_connection_id.
        const id = msg.business_connection_id;
        if (typeof id !== "string" || !id || id.length > 256 || chat.type !== "private" ||
            asRecord(msg.from)?.id !== chat.id || chat.id === account.owner) continue;
        if (!businesses.has(id)) {
          // A stale business link must not prevent unrelated direct messages from being processed.
          const link = asRecord(await this.request(account.token, "getBusinessConnection", { business_connection_id: id }, active)
            .catch(() => undefined));
          businesses.set(id, link?.id === id && link.is_enabled === true && asRecord(link.user)?.id === account.owner);
        }
        if (!businesses.get(id)) {
          evict({ chatId: chat.id });
          continue;
        }
      } else if (!["group", "supergroup", "channel"].includes(String(chat.type)) || chat.id >= 0) continue;
      const title = chat.title ?? chat.username ?? chat.first_name;
      result.posts.push({ chatId: chat.id, messageId: msg.message_id, title: typeof title === "string" ? title.slice(0, 160) : String(chat.id),
        date: msg.date, text: msg.text.slice(0, 4096) });
    }
    active.throwIfAborted();
    if (this.active(enrollment).offset !== account.offset) throw failed();
    // Checkpoint before exposing prompts, so a restart cannot execute a command twice.
    this.vault.writeBlob(KEY, { ...account, offset: batch[batch.length - 1]!.next, lastUpdate: Date.now() });
    for (const [key, { expires }] of this.tickets) if (expires < Date.now()) this.tickets.delete(key);
    for (const { ticket } of result.prompts) {
      if (this.tickets.size >= 64) this.tickets.delete(this.tickets.keys().next().value!);
      this.tickets.set(ticket, { expires: Date.now() + 30 * 60_000, notified: false });
    }
    return result;
  }

  async reply(enrollment: unknown, ticket: unknown, value: unknown, signal: AbortSignal, notice?: unknown, locale?: unknown,
    review?: (owner: number, text: string) => Promise<void>) {
    const a = this.active(enrollment);
    if (typeof ticket !== "string") throw failed();
    const grant = this.tickets.get(ticket);
    if (notice !== undefined && notice !== "review" && notice !== "error" && notice !== "new" && notice !== "expired") throw failed();
    const text = notice ? translator(typeof locale === "string" ? locale : "en")(`connector.telegram.${notice}`) : value;
    if (!grant || Date.now() >= grant.expires || (notice === "review" && grant.notified) ||
        typeof text !== "string" || !text.trim() || text.length > 4096) throw failed();
    if (notice === "review") grant.notified = true;
    else this.tickets.delete(ticket);
    if (review) {
      await review(a.owner, text);
      const current = this.active(enrollment);
      if (current.owner !== a.owner || current.token !== a.token || Date.now() >= grant.expires) throw failed();
    }
    const receipt = asRecord(await this.request(a.token, "sendMessage", {
      chat_id: a.owner, text, link_preview_options: { is_disabled: true },
    }, signal));
    if (!positive(receipt?.message_id) || asRecord(receipt?.chat)?.id !== a.owner) throw failed();
    return { ok: true };
  }
}
