import { checkedBrokerPath, GARMIN_ALLOWED_PREFIXES, PINNED_ORIGINS } from "../../server/security/http-gateway.ts";
// Official Garmin Connect Personal API client.
//
// All Personal API Key storage, 24-hour JWT minting, and authenticated GET requests run inside
// the outside Vault Broker (`server/broker/provider-proxies.ts`).

import { normalizeCredential } from "../../shared/format.ts";
import { resolveIsoDateRange, splitIsoDateRange, todayIsoDate, validateIsoDate } from "../../shared/health-dates.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import type { GarminRegion } from "./types.ts";

export { splitIsoDateRange, todayIsoDate, validateIsoDate };

/** Safe per-request window cap within Garmin's 28-day steps/stress and 31-day sleep/Body Battery/hydration limits. */
export const GARMIN_MAX_RANGE_CHUNK_DAYS = 28;

const MAX_REMOTE_ERROR_CHARS = 200;

/** Makes remote-supplied error text safe to quote in an error message: no control/format characters, one line, short. */
export function sanitizeGarminErrorText(text: string): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_REMOTE_ERROR_CHARS) return clean;
  return `${clean.slice(0, MAX_REMOTE_ERROR_CHARS).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

function parseGarminError(body: string, status: number): string {
  let detail: string | undefined;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const errObj = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? (parsed.error as Record<string, unknown>)
      : undefined;
    detail = [
      errObj?.message,
      parsed.errorMessage,
      parsed.message,
      parsed.detail,
      parsed.error_description,
      typeof parsed.error === "string" ? parsed.error : undefined,
    ].find((v): v is string => typeof v === "string" && v.trim().length > 0);
  } catch {
    // Non-JSON error body
  }
  const clean = detail ? sanitizeGarminErrorText(detail) : "";
  return clean ? `Garmin Connect returned HTTP ${status}: ${clean}` : `Garmin Connect returned HTTP ${status}.`;
}

export const GARMIN_API_BASES: Record<GarminRegion, string> = {
  global: PINNED_ORIGINS["garmin-global"][0],
  cn: PINNED_ORIGINS["garmin-cn"][0],
};

/** The only metric names that may appear in a daily-stats URL path. */
export const GARMIN_DAILY_STAT_METRICS = ["steps", "stress", "hydration"] as const;

/**
 * Builds the daily-stats path. The metric comes from the model, so it is checked here against the
 * fixed set (not just by the tool schema) and the path is built from the matching constant.
 */
export function garminDailyStatsPath(metric: unknown, startDate: unknown, endDate: unknown): string {
  const allowed = GARMIN_DAILY_STAT_METRICS.find((m) => m === metric);
  if (!allowed) {
    throw new GarminApiError(`Unsupported Garmin daily stat. Use one of: ${GARMIN_DAILY_STAT_METRICS.join(", ")}.`);
  }
  return `/usersummary-service/stats/${allowed}/daily/${validateIsoDate(startDate, "startDate")}/${validateIsoDate(endDate, "endDate")}`;
}

/** Strips surrounding quotes, invisible characters, and accidental "ApiKey "/"Bearer " header prefixes. */
export function normalizeGarminApiKey(raw: string): string {
  return normalizeCredential(raw, /^(?:ApiKey|Bearer)\s+/i);
}

export { parseTokenResponseBody } from "../../server/broker/garmin-token.ts";

export class GarminApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GarminApiError";
  }
}

/**
 * Executes an authenticated read-only GET request against Garmin's Personal API through the
 * outside Vault Broker (which handles Personal API Key storage, 24-hour JWT minting, and 401 retry).
 */
export async function garminGet<T = unknown>(
  region: GarminRegion,
  path: string,
  query: Record<string, string | number | undefined> = {},
  signal?: AbortSignal,
): Promise<T> {
  const baseUrl = GARMIN_API_BASES[region];
  if (path.startsWith("//")) throw new GarminApiError("Refused request outside Garmin Personal API origin.");
  let url: URL;
  try {
    if (/[?#]/.test(path) || path.includes("://")) throw new Error("Invalid path.");
    url = checkedBrokerPath(path, baseUrl, [baseUrl], GARMIN_ALLOWED_PREFIXES, "Garmin");
  } catch { throw new GarminApiError("Invalid Garmin API path."); }
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }

  let brokerRes: { status: number; ok: boolean; body: string };
  try {
    brokerRes = await getBrokerClient().call<{ status: number; ok: boolean; body: string }>(
      "http.garmin",
      { region, path: `${url.pathname}${url.search}` },
      { signal },
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : "Could not reach Garmin Connect.";
    if (/exceeds the size limit/i.test(msg)) {
      throw new GarminApiError("Garmin Connect returned a response that was too large to read.");
    }
    const match = msg.match(/\bHTTP\s+(\d{3})\b/i);
    const status = match ? Number(match[1]) : undefined;
    throw new GarminApiError(msg, status);
  }
  if (brokerRes.status === 204) return null as T;
  if (!brokerRes.ok) {
    if (brokerRes.status === 401 || brokerRes.status === 403) {
      throw new GarminApiError(
        "Garmin Connect rejected the access token. Your Personal API Key may have expired or been revoked — update it under Skills & Plugins → Garmin Connect.",
        brokerRes.status,
      );
    }
    if (brokerRes.status === 404) {
      throw new GarminApiError("No Garmin data was found for that request or date range.", 404);
    }
    if (brokerRes.status === 429) {
      throw new GarminApiError("Garmin rate-limited this request. Wait a moment and try again.", 429);
    }
    throw new GarminApiError(parseGarminError(brokerRes.body, brokerRes.status), brokerRes.status);
  }
  if (!brokerRes.body.trim()) return null as T;
  try {
    return JSON.parse(brokerRes.body) as T;
  } catch {
    return brokerRes.body as unknown as T;
  }
}

// ---------- Date & parameter helpers ----------

export const resolveDateRange = resolveIsoDateRange;
