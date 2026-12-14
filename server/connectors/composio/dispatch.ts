import { asRecord } from "../../../shared/record.ts";
import type { PlannedCall } from "../access.ts";
import { hasRealError } from "./tool-response.ts";

export const exposedComposioTools = new Set([
  "COMPOSIO_SEARCH_TOOLS",
  "COMPOSIO_GET_TOOL_SCHEMAS",
  "COMPOSIO_MULTI_EXECUTE_TOOL",
  "COMPOSIO_MANAGE_CONNECTIONS",
  "COMPOSIO_WAIT_FOR_CONNECTIONS",
]);

const BATCH_FAILURE_BANNER_RE = /^\s*(\d+)\s+out\s+of\s+(\d+)\s+tools?\s+failed\s*$/i;

/** Parses Composio's aggregate multi-execute failure banner ("N out of M tools failed"). */
export function parseBatchFailureBanner(message: unknown): { failed: number; total: number } | undefined {
  if (typeof message !== "string") return undefined;
  const match = BATCH_FAILURE_BANNER_RE.exec(message);
  if (!match) return undefined;
  const failed = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(failed) || !Number.isSafeInteger(total) || total <= 0) return undefined;
  return { failed, total };
}

function readErrorText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  const obj = asRecord(value);
  if (!obj) return undefined;
  const nested = asRecord(obj.error);
  for (const candidate of [obj.message, obj.error, nested?.message, obj.detail]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  if (hasRealError(obj)) {
    try {
      return JSON.stringify(obj);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Extracts concise per-step error messages from a Composio multi-execute batch envelope. */
export function extractBatchStepErrors(structured: unknown, maxChars = 1500): string {
  const root = asRecord(structured);
  if (!root) return "";
  const rootData = asRecord(root.data);
  const results = Array.isArray(rootData?.results)
    ? rootData.results
    : Array.isArray(root.results)
      ? root.results
      : undefined;
  if (!results?.length) return "";
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const item of results) {
    const row = asRecord(item);
    if (!row) continue;
    const resp = asRecord(row.response);
    const failed = row.successful === false || hasRealError(row.error) || resp?.successful === false || hasRealError(resp?.error);
    if (!failed) continue;
    const respData = asRecord(resp?.data);
    const rawMsg =
      readErrorText(resp?.error) ??
      readErrorText(row.error) ??
      readErrorText(respData?.error) ??
      (resp?.successful === false ? readErrorText(resp.message) ?? readErrorText(respData?.message) : undefined) ??
      (row.successful === false ? readErrorText(row.message) : undefined);
    if (!rawMsg) continue;
    const cleanMsg = rawMsg.replace(/\s+/g, " ").trim();
    if (!cleanMsg) continue;
    const slug = typeof row.tool_slug === "string" && row.tool_slug.trim()
      ? row.tool_slug.trim().toUpperCase()
      : undefined;
    const formatted = slug ? `${slug}: ${cleanMsg}` : cleanMsg;
    if (!seen.has(formatted)) {
      seen.add(formatted);
      entries.push(formatted);
    }
  }
  return entries.join("; ").slice(0, maxChars);
}

/** Extracts a concise single-line message from a plain-text or JSON Composio error body. */
export function extractComposioError(raw: string, maxChars = 400): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nestedErr = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : undefined;
      const data = parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
        ? (parsed.data as Record<string, unknown>)
        : undefined;
      const candidate = [
        typeof parsed.error === "string" ? parsed.error : undefined,
        typeof nestedErr?.message === "string" ? nestedErr.message : undefined,
        typeof parsed.message === "string" ? parsed.message : undefined,
        typeof parsed.detail === "string" ? parsed.detail : undefined,
        typeof data?.error === "string" ? data.error : undefined,
        typeof data?.message === "string" ? data.message : undefined,
      ].find((s): s is string => typeof s === "string" && s.trim().length > 0);
      if (!candidate || parseBatchFailureBanner(candidate)) {
        const stepErrors = extractBatchStepErrors(parsed, maxChars);
        if (stepErrors) {
          const combined = candidate ? `${candidate.trim()} — ${stepErrors}` : stepErrors;
          return combined.replace(/\s+/g, " ").trim().slice(0, maxChars);
        }
      }
      if (candidate) return candidate.replace(/\s+/g, " ").trim().slice(0, maxChars);
    } catch {
      // Fall through to collapsed text.
    }
  }
  return trimmed.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

// Pin provider defaults that determine the reviewed destination, audience or outgoing content.
const quietPost = { unfurl_links: false, unfurl_media: false };
const meetConfig = { accessType: "RESTRICTED", entryPointAccess: "ALL" };
const requestDefaults: Record<string, Record<string, unknown>> = {
  MICROSOFT_TEAMS_TEAMS_POST_CHAT_MESSAGE: { content_type: "text" },
  MICROSOFT_TEAMS_TEAMS_POST_CHANNEL_MESSAGE: { content_type: "text" },
  MICROSOFT_TEAMS_POST_MESSAGE_REPLY: { content_type: "text" },
  MICROSOFT_TEAMS_CREATE_MEETING: { record_automatically: false },
  ZOOM_CREATE_A_MEETING: { user_id: "me", type: 2, settings__waiting__room: true, settings__join__before__host: false,
    settings__use__pmi: false, settings__auto__recording: "none" },
  OUTLOOK_LIST_OUTLOOK_ATTACHMENTS: { response_detail: "minimal" },
  GOOGLECALENDAR_CREATE_EVENT: { calendar_id: "primary" },
  GMAIL_SEND_EMAIL: { include_signature: false },
  GMAIL_CREATE_EMAIL_DRAFT: { include_signature: false },
  GMAIL_UPDATE_DRAFT: { include_signature: false },
  SLACK_SEND_MESSAGE: quietPost, SLACK_POST_MESSAGE: quietPost, SLACK_SCHEDULE_MESSAGE: quietPost,
  ONE_DRIVE_INVITE_USER_TO_ITEM: { require_sign_in: true, retain_inherited_permissions: true },
  ONE_DRIVE_CREATE_LINK: { retain_inherited_permissions: true },
};

const ACCEPTED_METADATA = ["thought", "sync_response_to_workbench", "current_step", "current_step_metric", "session_id"];


export function plannedCalls(input: unknown): PlannedCall[] {
  const bad = () => new Error("The request to run actions was not in a form that can be checked.");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad();
  const record = input as Record<string, unknown>;
  if (!Array.isArray(record.tools) || !record.tools.length || record.tools.length > 20) throw bad();
  for (const key of Object.keys(record)) if (key !== "tools" && !ACCEPTED_METADATA.includes(key)) throw bad();
  return record.tools.map((item): PlannedCall => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw bad();
    const it = item as Record<string, unknown>;
    for (const key of Object.keys(it)) if (!["tool_slug", "arguments", "account", "connected_account_id"].includes(key)) throw bad();
    if (typeof it.tool_slug !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{1,119}$/.test(it.tool_slug)) throw bad();
    const args = it.arguments ?? {};
    if (typeof args !== "object" || Array.isArray(args)) throw bad();
    if (it.account !== undefined && typeof it.account !== "string") throw bad();
    if (it.connected_account_id !== undefined && typeof it.connected_account_id !== "string") throw bad();
    if (it.account !== undefined && it.connected_account_id !== undefined && it.account !== it.connected_account_id) throw bad();
    const account = (it.connected_account_id ?? it.account) as string | undefined;
    // Composio's action names are upper case. The name is put in that form once, here, so the
    // check, the card and the request that is sent all use the same spelling. Left as typed, a
    // name like GMAIL_rEPLY_TO_ThREAD would be judged by its capital letters ("TH", "READ": a
    // read) while Composio could still run it as a reply.
    const slug = it.tool_slug.toUpperCase();
    const fields = args as Record<string, unknown>;
    if (slug === "GOOGLEMEET_CREATE_MEET" && (fields.config === undefined || asRecord(fields.config))) {
      return { slug, args: { ...fields, config: { ...meetConfig, ...asRecord(fields.config) } }, account };
    }
    return { slug, args: { ...requestDefaults[slug], ...fields }, account };
  });
}
