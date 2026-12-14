// signal-cli v0.14.11, man/signal-cli-jsonrpc.5.adoc and http/SseEventBuffer.java.
// The daemon has no authentication and exposes write operations. Only fixed discovery
// requests and one account-scoped event stream are permitted here.
import { createHash, randomUUID } from "node:crypto";
import { ownPorts } from "../../shared/brand.ts";
import { asRecord, isRecord } from "../../shared/record.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { signalRequest } from "../connectors/signal-operations.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { authorizeProviderSend, providerAuthority } from "./provider-authority.ts";

const base = "http://127.0.0.1:8080/api/v1/";
const unavailable = () => new Error("Signal is unavailable. Check the linked account and local signal-cli service.");
const invalid = () => new Error("Unexpected response from signal-cli.");
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const number = /^\+[1-9]\d{4,14}$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const maxBytes = 8 * 1024 * 1024;

export function signalAccounts(payload: unknown) {
  if (!Array.isArray(payload) || payload.length > 128) throw invalid();
  const identifiers = new Set<string>();
  return payload.map(row => {
    if (!isRecord(row) || typeof row.aci !== "string" || !uuid.test(row.aci) ||
        !(row.number == null || (typeof row.number === "string" && number.test(row.number)))) throw invalid();
    const aci = row.aci;
    const identifier = row.number ?? aci;
    for (const key of new Set([aci, identifier])) {
      if (identifiers.has(key)) throw invalid();
      identifiers.add(key);
    }
    // Preserve neither the full phone number nor a raw account identifier in settings.
    const id = hash(aci + "/" + identifier);
    const label = "Signal " + (row.number ? "•••• " + row.number.slice(-4) + " · " : "") + id.slice(0, 8);
    return { id, label, aci, identifier };
  });
}
type Account = ReturnType<typeof signalAccounts>[number];

interface Message {
  chatId: string;
  chat?: string;
  sender?: string;
  outgoing: boolean;
  timestamp: number;
  text: string;
}

function displayName(value: unknown) {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 128) || undefined : undefined;
}

function recentMessages(events: unknown[], account: Account) {
  const messages: Message[] = [];
  const withdrawn = new Set<number>();
  let skippedErrors = false;
  for (const event of events) {
    if (!isRecord(event) || event.account !== account.identifier) throw invalid();
    if (event.exception) { skippedErrors = true; continue; }
    const envelope = asRecord(event.envelope);
    if (!envelope) throw invalid();
    const sent = asRecord(asRecord(envelope.syncMessage)?.sentMessage);
    const edit = asRecord((sent ?? envelope).editMessage);
    const data = edit ? asRecord(edit.dataMessage) : sent ?? asRecord(envelope.dataMessage);
    if (!data) continue;
    // Replays can include both an original and its subsequent withdrawal. Suppress
    // all originals with that timestamp even if the sender's profile changed.
    const deletion = asRecord(data.remoteDelete ?? data.adminDelete);
    if (deletion || edit) {
      const target = deletion?.targetTimestamp ?? edit?.targetSentTimestamp;
      if (typeof target !== "number" || !Number.isSafeInteger(target)) throw invalid();
      withdrawn.add(target);
      continue;
    }
    if (data.expiresInSeconds !== 0 || data.viewOnce !== false || data.isExpirationUpdate ||
        typeof data.message !== "string" || !data.message.trim()) continue;
    const timestamp = data.timestamp;
    if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > 8.64e15) throw invalid();
    const group = asRecord(data.groupInfo);
    const peer = sent ? sent.destinationUuid ?? sent.destinationNumber : envelope.sourceUuid ?? envelope.sourceNumber;
    const key = group ? group.groupId : peer;
    if (typeof key !== "string" || !key || key.length > 256 ||
        (group ? group.type !== "DELIVER" : !(uuid.test(key) || number.test(key)))) continue;
    const chatId = hash(account.id + (group ? "/group/" : "/direct/") + key).slice(0, 20);
    const sender = sent ? undefined : displayName(envelope.sourceName);
    messages.push({
      chatId, chat: group ? displayName(group.groupName) : sender, sender,
      outgoing: Boolean(sent), timestamp, text: data.message,
    });
  }
  return { messages: messages.filter(m => !withdrawn.has(m.timestamp)).reverse(), skippedErrors };
}

export function projectSignal(events: unknown[], account: Account, { name, args }: ReturnType<typeof signalRequest>) {
  const { messages, skippedErrors } = recentMessages(events, account);
  const chats = new Map<string, { chatId: string; chat?: string; latest: string }>();
  for (const { chatId, chat, timestamp } of messages) {
    const known = chats.get(chatId);
    if (!known) chats.set(chatId, { chatId, chat, latest: new Date(timestamp).toISOString() });
    else known.chat ??= chat;
  }
  const limit = args.limit ?? 20;
  const query = args.query?.toLowerCase();
  const matching = messages.filter(m =>
    (!args.chatId || args.chatId === m.chatId) && (!query || m.text.toLowerCase().includes(query)));
  const listing = name === "list_chats";
  const result = JSON.stringify({
    coverage: "Recent signal-cli events only. History is incomplete. Edits, disappearing and view-once messages are excluded.",
    skippedErrors, moreInBuffer: (listing ? chats.size : matching.length) > limit,
    items: listing ? [...chats.values()].slice(0, limit) : matching.slice(0, limit).map(m => ({
      ...m, chat: chats.get(m.chatId)?.chat, timestamp: new Date(m.timestamp).toISOString(),
    })),
  });
  if (result.length > 100_000) throw new Error("Signal result too large. Use a smaller limit.");
  return result;
}

// signal-cli writes one id/event/data block per receive notification. Its first
// keep-alive comment follows the entire replay. Don't return an interrupted prefix.
async function replay(response: Response, deadline: AbortSignal) {
  if (!response.body) throw invalid();
  const reader = response.body.getReader();
  const events: unknown[] = [];
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  deadline.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      deadline.throwIfAborted();
      const { value, done } = await reader.read();
      if (done || (size += value.byteLength) > maxBytes) throw invalid();
      const frames = (pending + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n").split("\n\n");
      pending = frames.pop() ?? "";
      for (const frame of frames) {
        if (frame.startsWith(":\n")) return events;
        const body = /^id: *\d+-\d+\nevent: *receive\ndata: *(.+)$/.exec(frame)?.[1];
        if (!body || events.length >= 1100) throw invalid();
        events.push(JSON.parse(body));
      }
      if (pending.startsWith(":\n")) return events;
    }
  } finally {
    deadline.removeEventListener("abort", cancel);
    cancel();
  }
}

export class SignalCli {
  private readonly send: typeof fetch;

  constructor(dataDir: string) {
    this.send = isolatedFetch(dataDir, {
      loopback: true, responseLimit: maxBytes,
      authorize(url) {
        if (ownPorts().includes(8080) || url.origin !== "http://127.0.0.1:8080" ||
            !["/api/v1/rpc", "/api/v1/events"].includes(url.pathname)) throw unavailable();
      },
    });
  }

  private async rpc(method: "version" | "listAccounts", signal: AbortSignal) {
    const id = randomUUID();
    const response = await this.send(base + "rpc", {
      method: "POST", signal, redirect: "error", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }),
    });
    if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      throw invalid();
    }
    const reply = asRecord(JSON.parse((await boundedBody(response, 128 * 1024)).toString("utf8")));
    if (reply?.id !== id || reply.jsonrpc !== "2.0" || reply.error != null) throw invalid();
    return reply.result;
  }

  private async list(signal: AbortSignal) {
    const version = asRecord(await this.rpc("version", signal))?.version;
    const match = typeof version === "string" && /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!match || (Number(match[1]) === 0 && (Number(match[2]) < 14 ||
        (Number(match[2]) === 14 && Number(match[3]) < 11)))) throw unavailable();
    return signalAccounts(await this.rpc("listAccounts", signal));
  }

  async discover(signal: AbortSignal) {
    try {
      const available = await this.list(AbortSignal.any([signal, AbortSignal.timeout(8000)]));
      return available.map(({ id, label }) => ({ id, label }));
    } catch {
      // Neither provider errors nor malformed JSON may cross the broker boundary.
      throw unavailable();
    }
  }

  async read(params: Record<string, unknown>, signal: AbortSignal) {
    const request = signalRequest(params.name, params.args);
    if (!providerAuthority() || typeof params.accountId !== "string") throw unavailable();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
    const stream = new AbortController();
    await authorizeProviderSend();
    let result: string;
    try {
      const account = (await this.list(deadline)).find(a => a.id === params.accountId);
      if (!account) throw unavailable();
      await authorizeProviderSend();
      const url = new URL(base + "events");
      url.searchParams.set("account", account.aci);
      const response = await this.send(url, {
        method: "GET", redirect: "error", signal: AbortSignal.any([deadline, stream.signal]),
        headers: { Accept: "text/event-stream", "Last-Event-ID": "0-1" },
      });
      if (response.status !== 200 || !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
        throw invalid();
      }
      result = projectSignal(await replay(response, deadline), account, request);
    } catch {
      throw unavailable();
    } finally {
      // The daemon would otherwise keep the stream open after returning the replay.
      stream.abort();
    }
    deadline.throwIfAborted();
    await authorizeProviderSend();
    return result;
  }
}
