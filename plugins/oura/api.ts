import { checkedBrokerPath, PINNED_ORIGINS } from "../../server/security/http-gateway.ts";
// Pure Oura Cloud API v2 helpers & OAuth 2.0 URL/error utilities.
//
// All authenticated Oura API requests, OAuth token exchanges, and single-use refresh-token
// rotation execute exclusively inside the outside Vault Broker (`server/broker/provider-proxies.ts`).

import { normalizeCredential } from "../../shared/format.ts";
import { resolveIsoDateRange, validateIsoDate } from "../../shared/health-dates.ts";

export { validateIsoDate };

export const OURA_API_ORIGIN = PINNED_ORIGINS.oura[0];
export const OURA_AUTHORIZE_URL = "https://cloud.ouraring.com/oauth/authorize";
export const OURA_DEVELOPER_PORTAL_URL = "https://developer.ouraring.com/applications";

export const OURA_OAUTH_SCOPES = [
  "email",
  "personal",
  "daily",
  "heartrate",
  "workout",
  "tag",
  "session",
  "spo2",
  "stress",
  "heart_health",
].join(" ");

const MAX_REMOTE_ERROR_CHARS = 200;

/** Makes remote-supplied error text safe to quote in an error message: no control/format characters, one line, short. */
export function sanitizeOuraErrorText(text: string): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_REMOTE_ERROR_CHARS) return clean;
  return `${clean.slice(0, MAX_REMOTE_ERROR_CHARS).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

/** Strips surrounding quotes, invisible characters, and accidental "Bearer " prefixes. */
export function normalizeOuraSecret(raw: string): string {
  return normalizeCredential(raw, /^Bearer\s+/i);
}

export function buildOuraAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  scope?: string;
  codeChallenge?: string;
}): string {
  const url = new URL(OURA_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scope ?? OURA_OAUTH_SCOPES);
  url.searchParams.set("state", params.state);
  if (params.codeChallenge) {
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

export function parseOuraError(body: string, status: number): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const detail = [parsed.error_description, parsed.detail, parsed.message, parsed.error].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    const clean = detail ? sanitizeOuraErrorText(detail) : "";
    if (clean) return clean;
  } catch {
    // Non-JSON error body
  }
  if (status === 401) {
    return "Oura rejected the authorization token. Note that Oura retired legacy Personal Access Tokens in December 2025 — reconnect using OAuth 2.0 under Skills & Plugins → Oura Ring.";
  }
  if (status === 403) {
    return "Oura declined access to this data (missing OAuth scope or inactive Oura membership). Reconnect Oura Ring to grant all requested scopes.";
  }
  if (status === 429) return "Oura rate-limited this request. Wait a moment and try again.";
  if (status >= 500) return `Oura Cloud returned a temporary server error (${status}). Try again in a moment.`;
  return `Oura Cloud returned HTTP ${status}.`;
}

export class OuraApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "OuraApiError";
  }
}

export function ouraReadUrl(path: string): URL {
  try {
    if (/[?#]/.test(path) || path.includes("://")) throw new Error("Invalid path.");
    return checkedBrokerPath(path, OURA_API_ORIGIN, [OURA_API_ORIGIN], ["/v2/"], "Oura");
  } catch { throw new OuraApiError("Invalid Oura API v2 path."); }
}

// ---------- Date & datetime helpers ----------

export function resolveOuraDateRange(
  args: { date?: unknown; startDate?: unknown; endDate?: unknown },
  defaultDays: number,
  maxDays = 90,
): { startDate: string; endDate: string } {
  const { startDate, endDate } = resolveIsoDateRange(args, defaultDays, maxDays);
  return { startDate, endDate };
}

export function resolveOuraDatetimeRange(
  args: { date?: unknown; startDatetime?: unknown; endDatetime?: unknown },
  maxDays = 7,
): { startDatetime: string; endDatetime: string } {
  if (args.date !== undefined && args.date !== "") {
    const day = validateIsoDate(args.date, "date");
    return { startDatetime: `${day}T00:00:00Z`, endDatetime: `${day}T23:59:59Z` };
  }
  for (const [key, value] of [["startDatetime", args.startDatetime], ["endDatetime", args.endDatetime]] as const) {
    if (value === undefined) continue;
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) throw new Error(`${key} must be a valid ISO-8601 timestamp with a timezone.`);
    validateIsoDate(value.slice(0, 10), key);
  }
  const now = new Date();
  const endStr = typeof args.endDatetime === "string" && args.endDatetime.trim() ? args.endDatetime.trim() : now.toISOString();
  const endMs = Date.parse(endStr);
  if (!Number.isFinite(endMs)) throw new Error("endDatetime must be a valid ISO-8601 timestamp (e.g. 2026-11-24T23:59:59Z).");

  const startStr =
    typeof args.startDatetime === "string" && args.startDatetime.trim()
      ? args.startDatetime.trim()
      : new Date(endMs - 24 * 60 * 60_000).toISOString();
  const startMs = Date.parse(startStr);
  if (!Number.isFinite(startMs)) throw new Error("startDatetime must be a valid ISO-8601 timestamp (e.g. 2026-11-23T00:00:00Z).");
  if (startMs > endMs) throw new Error("startDatetime cannot be after endDatetime.");
  if (endMs - startMs > maxDays * 86_400_000) {
    throw new Error(`Heart rate time range cannot exceed ${maxDays} days.`);
  }
  return { startDatetime: startStr, endDatetime: endStr };
}
