// Transport helpers for BrokerTelebee: pinned REST route mapping, MCP tool argument translation,
// guide revision extraction, and inbound call/lookup event normalizers.

import type { TelebeeInboundCallSummary, TelebeeInboundLookupEvent } from "../../shared/telebee.ts";
import { asRecord, isRecord } from "../../shared/record.ts";
import { formatTelebeeError, validateTelebeeRequest, type TelebeeOperation } from "../connectors/telebee-operations.ts";

export const TELEBEE_ORIGIN = "https://api.telebee.ai";
export const TELEBEE_MCP_URL = TELEBEE_ORIGIN + "/mcp";
export const TELEBEE_GUIDE_INDEX_URL = TELEBEE_ORIGIN + "/guides/v1/index.md";
export const TELEBEE_SCOPES = "calls:read calls:write";
const GUIDE_REV_RE = /Guide revision:\s*`([a-f0-9]{64})`|\brevision=([a-f0-9]{64})\b/i;
const TELEBEE_GROUP_ROUTE_RE = /^\/api\/plugins\/telebee\/groups\/([^/]+)$/;

export function parseTelebeeSettingsRoute(
  method: string,
  pathname: string,
  body: unknown,
  emptyBody: boolean,
): { name: TelebeeOperation; args: Record<string, unknown> } | undefined {
  const upper = method.toUpperCase();
  try {
    if (upper === "GET" && pathname === "/api/plugins/telebee/preferences" && emptyBody) {
      return validateTelebeeRequest("get_call_settings", {});
    }
    if (upper === "PATCH" && pathname === "/api/plugins/telebee/preferences" && isRecord(body)) {
      return validateTelebeeRequest("update_call_settings", body);
    }
    if (upper === "GET" && pathname === "/api/plugins/telebee/groups" && emptyBody) {
      return validateTelebeeRequest("list_groups", {});
    }
    if (upper === "POST" && pathname === "/api/plugins/telebee/groups" && isRecord(body)) {
      return validateTelebeeRequest("save_group", body);
    }
    const groupMatch = TELEBEE_GROUP_ROUTE_RE.exec(pathname);
    if (groupMatch?.[1]) {
      const id = decodeURIComponent(groupMatch[1]);
      if (upper === "PATCH" && isRecord(body)) {
        return validateTelebeeRequest("save_group", { ...body, id });
      }
      if (upper === "DELETE" && emptyBody) {
        return validateTelebeeRequest("delete_group", { group_id: id });
      }
    }
  } catch {
    // Malformed URI encoding or invalid payload fails closed; route handler returns HTTP 400.
    return undefined;
  }
  return undefined;
}

export interface TelebeeInboundEntitlement {
  inboundCapable: boolean;
  reservedNumber?: string;
  answeringNumbers?: string[];
}

export function extractInboundEntitlement(raw: unknown): TelebeeInboundEntitlement {
  const rec = asRecord(raw);
  const inbound = asRecord(rec?.inbound);
  if (!inbound || inbound.enabled !== true) return { inboundCapable: false };
  const rawReserved = inbound.active_reserved_number;
  const reservedObj = asRecord(rawReserved);
  const reservedNumber =
    typeof rawReserved === "string" && rawReserved.trim()
      ? rawReserved.trim()
      : typeof reservedObj?.phone_number === "string" && reservedObj.phone_number.trim()
        ? reservedObj.phone_number.trim()
        : undefined;
  const answeringNumbers = Array.isArray(inbound.answering_numbers)
    ? inbound.answering_numbers.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : undefined;
  return {
    inboundCapable: true,
    ...(reservedNumber ? { reservedNumber } : {}),
    ...(answeringNumbers?.length ? { answeringNumbers } : {}),
  };
}

export function parseGuideRevision(markdown: string): string | undefined {
  const match = GUIDE_REV_RE.exec(markdown);
  const rev = match?.[1] ?? match?.[2];
  return rev && /^[a-f0-9]{64}$/.test(rev) ? rev : undefined;
}

export function toMcpToolCall(name: TelebeeOperation, args: Record<string, unknown>): { tool: string; args: Record<string, unknown> } {
  switch (name) {
    case "reply_live_call":
      return {
        tool: "track_call",
        args: {
          call_id: args.call_id,
          reply: { request_id: args.request_id, text: args.text, final: true },
        },
      };
    case "track_call":
      return {
        tool: "track_call",
        args: { call_id: args.call_id },
      };
    case "place_call": {
      const { idempotency_key: _restOnly, ...rest } = args;
      const handoff = isRecord(rest.handoff) ? rest.handoff : { enabled: false };
      return {
        tool: "place_call",
        args: {
          ...rest,
          delegation: rest.delegation === true,
          handoff,
        },
      };
    }
    default:
      return { tool: name, args };
  }
}

export interface RestRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
  needsGuideRevision?: boolean;
}

export function toRestRoute(name: TelebeeOperation, args: Record<string, unknown>): RestRoute {
  switch (name) {
    case "get_balance":
      return { method: "GET", path: "/balance" };
    case "get_call_settings":
      return { method: "GET", path: "/me/call-preferences" };
    case "update_call_settings":
      return { method: "PUT", path: "/me/call-preferences", body: args, needsGuideRevision: true };
    case "list_calls": {
      const qs = new URLSearchParams();
      if (typeof args.direction === "string") qs.set("direction", args.direction);
      if (typeof args.limit === "number") qs.set("limit", String(args.limit));
      if (typeof args.q === "string") qs.set("q", args.q);
      if (typeof args.group === "string") qs.set("group", args.group);
      if (typeof args.since === "string") qs.set("since", args.since);
      if (args.live === true) qs.set("live", "true");
      const query = qs.toString();
      return { method: "GET", path: query ? `/me/calls?${query}` : "/me/calls" };
    }
    case "get_call":
      return { method: "GET", path: `/call/${encodeURIComponent(String(args.call_id))}` };
    case "get_call_transcript":
      return { method: "GET", path: `/call/${encodeURIComponent(String(args.call_id))}` };
    case "get_recording":
      return { method: "GET", path: `/call/${encodeURIComponent(String(args.call_id))}/recording` };
    case "track_call":
      return {
        method: "POST",
        path: `/call/${encodeURIComponent(String(args.call_id))}/track`,
        body: {},
      };
    case "reply_live_call":
      return {
        method: "POST",
        path: `/call/${encodeURIComponent(String(args.call_id))}/track`,
        body: { reply: { request_id: args.request_id, text: args.text, final: true } },
      };
    case "hangup_call":
      return { method: "POST", path: `/call/${encodeURIComponent(String(args.call_id))}/hangup`, body: {} };
    case "place_call":
      return { method: "POST", path: "/call", body: args, needsGuideRevision: true };
    case "list_groups":
      return { method: "GET", path: "/me/contact-groups" };
    case "save_group": {
      const { id, ...body } = args;
      if (typeof id === "string" && id) {
        return { method: "PATCH", path: `/me/contact-groups/${encodeURIComponent(id)}`, body };
      }
      return { method: "POST", path: "/me/contact-groups", body };
    }
    case "delete_group":
      return { method: "DELETE", path: `/me/contact-groups/${encodeURIComponent(String(args.group_id))}` };
    case "find_contact": {
      const qs = new URLSearchParams();
      if (typeof args.q === "string") qs.set("q", args.q);
      if (typeof args.phone === "string") qs.set("phone", args.phone);
      if (typeof args.group_id === "string") qs.set("group_id", args.group_id);
      if (typeof args.limit === "number") qs.set("limit", String(args.limit));
      const query = qs.toString();
      return { method: "GET", path: query ? `/me/contacts?${query}` : "/me/contacts" };
    }
    case "get_contact":
      return { method: "GET", path: `/me/contacts/${encodeURIComponent(String(args.contact_id))}` };
    case "save_contact": {
      const { id, ...body } = args;
      if (typeof id === "string" && id) {
        return { method: "PATCH", path: `/me/contacts/${encodeURIComponent(id)}`, body };
      }
      return { method: "POST", path: "/me/contacts", body };
    }
    case "delete_contact":
      return { method: "DELETE", path: `/me/contacts/${encodeURIComponent(String(args.contact_id))}` };
  }
}

export function extractMcpPayload(raw: unknown): unknown {
  const rec = asRecord(raw);
  if (!rec) return raw;
  if (rec.isError === true) {
    const content = Array.isArray(rec.content) ? rec.content : [];
    const text = content
      .map((item) => (isRecord(item) && typeof item.text === "string" ? item.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
    throw new Error(text ? text.slice(0, 400) : "Telebee returned an error.");
  }
  if (rec.structuredContent !== undefined) return rec.structuredContent;
  const content = Array.isArray(rec.content) ? rec.content : [];
  const text = content
    .map((item) => (isRecord(item) && typeof item.text === "string" ? item.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
  if (!text) return rec;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function parseCallList(raw: unknown): TelebeeInboundCallSummary[] {
  const rec = asRecord(raw);
  const rows = Array.isArray(raw)
    ? raw
    : Array.isArray(rec?.calls)
      ? rec.calls
      : Array.isArray(rec?.data)
        ? rec.data
        : Array.isArray(rec?.items)
          ? rec.items
          : [];
  const out: TelebeeInboundCallSummary[] = [];
  for (const row of rows) {
    const item = asRecord(row);
    const id = typeof item?.id === "string" ? item.id.trim() : typeof item?.call_id === "string" ? item.call_id.trim() : "";
    if (!id) continue;
    const numbers = asRecord(item?.numbers);
    const timestamps = asRecord(item?.timestamps);
    const callerObj = asRecord(item?.caller);
    const contactObj = asRecord(item?.contact);
    const groupObj = asRecord(item?.group);
    const fromRaw = typeof numbers?.from === "string" ? numbers.from : typeof item?.from === "string" ? item.from : undefined;
    const toRaw = typeof numbers?.to === "string" ? numbers.to : typeof item?.to === "string" ? item.to : undefined;
    const durationRaw = item?.talk_seconds ?? item?.duration_seconds ?? item?.durationSeconds ?? item?.duration;
    const finalizedRaw =
      typeof timestamps?.finalized_at === "string"
        ? timestamps.finalized_at
        : typeof item?.finalized_at === "string"
          ? item.finalized_at
          : typeof item?.ended_at === "string"
            ? item.ended_at
            : undefined;
    const callerRaw =
      typeof callerObj?.name === "string" && callerObj.name.trim()
        ? callerObj.name.trim()
        : typeof contactObj?.name === "string" && contactObj.name.trim()
          ? contactObj.name.trim()
          : typeof item?.caller === "string" && item.caller.trim()
            ? item.caller.trim()
            : undefined;
    const summaryRaw =
      typeof item?.summary === "string" && item.summary.trim()
        ? item.summary
        : typeof callerObj?.reason === "string" && callerObj.reason.trim()
          ? callerObj.reason
          : undefined;
    const groupNameRaw =
      typeof groupObj?.name === "string" && groupObj.name.trim()
        ? groupObj.name
        : typeof item?.group_name === "string" && item.group_name.trim()
          ? item.group_name
          : typeof item?.group === "string" && item.group.trim()
            ? item.group
            : undefined;
    out.push({
      id,
      ...(fromRaw ? { from: fromRaw.slice(0, 64) } : {}),
      ...(toRaw ? { to: toRaw.slice(0, 64) } : {}),
      ...(callerRaw ? { caller: callerRaw.slice(0, 160) } : {}),
      ...(typeof item?.outcome === "string" ? { outcome: item.outcome.slice(0, 64) } : {}),
      ...(typeof durationRaw === "number" && Number.isFinite(durationRaw) ? { durationSeconds: Math.max(0, Math.round(durationRaw)) } : {}),
      ...(finalizedRaw ? { finalizedAt: finalizedRaw } : {}),
      ...(typeof item?.handling_mode === "string" ? { handlingMode: item.handling_mode.slice(0, 48) } : {}),
      ...(summaryRaw ? { summary: summaryRaw.slice(0, 2000) } : {}),
      ...(groupNameRaw ? { groupName: groupNameRaw.slice(0, 120) } : {}),
    });
  }
  return out;
}

export function normalizeLookupEvent(callId: string, raw: unknown): TelebeeInboundLookupEvent {
  const rec = asRecord(raw) ?? {};
  const eventObj = asRecord(rec.event);
  const rawEvent =
    typeof rec.event === "string"
      ? rec.event
      : typeof eventObj?.type === "string"
        ? eventObj.type
        : "";
  const event: TelebeeInboundLookupEvent["event"] =
    rawEvent === "request" || rawEvent === "loop_in" || rawEvent === "waiting" ||
    rawEvent === "superseded" || rawEvent === "taken_over" || rawEvent === "ended"
      ? rawEvent
      : "idle";
  const pending = asRecord(rec.pending);
  const requestId =
    (typeof pending?.request_id === "string" && pending.request_id.trim()) ||
    (typeof rec.request_id === "string" && rec.request_id.trim()) ||
    undefined;
  const prompt =
    (typeof pending?.prompt === "string" && pending.prompt.trim()) ||
    (typeof pending?.question === "string" && pending.question.trim()) ||
    (typeof rec.prompt === "string" && rec.prompt.trim()) ||
    (typeof rec.message === "string" && rec.message.trim()) ||
    undefined;
  const caller =
    (typeof rec.caller === "string" && rec.caller.trim()) ||
    (typeof pending?.caller === "string" && pending.caller.trim()) ||
    undefined;
  const conversationState =
    typeof rec.conversation_state === "string"
      ? rec.conversation_state.slice(0, 4000)
      : rec.conversation_state !== undefined
        ? JSON.stringify(rec.conversation_state).slice(0, 4000)
        : undefined;
  return {
    event,
    callId,
    ...(requestId ? { requestId: requestId.slice(0, 128) } : {}),
    ...(prompt ? { prompt: prompt.slice(0, 2000) } : {}),
    ...(caller ? { caller: caller.slice(0, 160) } : {}),
    ...(conversationState ? { conversationState } : {}),
  };
}

export async function readRestJson(res: Response): Promise<{ ok: boolean; status: number; body: unknown }> {
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = { message: text.slice(0, 400) };
    }
  }
  return { ok: res.ok, status: res.status, body };
}

export function isGuideRevisionMismatch(status: number, body: unknown): boolean {
  if (status !== 409) return false;
  const rec = asRecord(body);
  const err = asRecord(rec?.error);
  const code = typeof err?.code === "string" ? err.code : typeof rec?.code === "string" ? rec.code : undefined;
  return code === "guide_revision_mismatch" && rec?.operation_started === false;
}

export function throwTelebeeHttpError(status: number, body: unknown): never {
  throw new Error(formatTelebeeError(undefined, status, body));
}
