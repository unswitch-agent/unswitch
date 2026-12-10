// Broker-mediated manual update check against GitHub Releases (never runs in the background).
import { isolatedFetch } from "../egress/dispatch.ts";
import {
  ALLOWED_RELEASE_ORIGINS,
  DEFAULT_MANIFEST_URL,
  RELEASES_PAGE_URL,
  UPDATE_API_LATEST_URL,
  compareSemver,
  parseSemver,
} from "../../shared/release-policy.mjs";
import { APP_VERSION } from "../version.ts";
import type { UpdateCheckResult } from "../../shared/types.ts";

export const UPDATE_MANIFEST_URL = DEFAULT_MANIFEST_URL;
export { UPDATE_API_LATEST_URL };
export const UPDATE_RELEASES_URL = RELEASES_PAGE_URL;
export const UPDATE_ALLOWED_ORIGINS: ReadonlySet<string> = ALLOWED_RELEASE_ORIGINS;

export function compareAppVersions(a: string, b: string): number {
  return compareSemver(a, b);
}

async function fetchReleaseJson(
  initialUrl: string,
  fetchFn: typeof fetch,
  authorize: (url: URL) => void,
  signal: AbortSignal,
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  let current = initialUrl;
  for (let hop = 0; hop < 4; hop++) {
    const parsed = new URL(current);
    authorize(parsed);
    const res = await fetchFn(parsed.href, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "application/json", "User-Agent": "unswitch-update-check" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) throw new Error("Update check redirect did not provide a destination.");
      current = new URL(next, parsed.href).href;
      continue;
    }
    if (!res.ok) return { status: res.status, data: null };
    const data = (await res.json()) as unknown;
    return {
      status: res.status,
      data: data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null,
    };
  }
  throw new Error("Update check exceeded redirect limit.");
}

export async function checkForAppUpdate(
  dataDir: string,
  webRule: (request: { url: string; method: string }) => string,
  signal: AbortSignal,
  customFetch?: typeof fetch,
): Promise<UpdateCheckResult> {
  const authorize = (url: URL) => {
    if (url.protocol !== "https:" || !UPDATE_ALLOWED_ORIGINS.has(url.origin)) {
      throw new Error("Update check destination is not allowed.");
    }
    if (webRule({ url: url.href, method: "GET" }) === "deny") {
      throw new Error("Web Policies blocks update checks.");
    }
  };
  const fetchFn =
    customFetch ??
    isolatedFetch(dataDir, {
      authorize,
      responseLimit: 64 * 1024,
      timeoutMs: 10_000,
      skipProviderPolicy: true,
    });

  let rawLatest = "";
  let releaseUrl = UPDATE_RELEASES_URL;

  const manifestRes = await fetchReleaseJson(UPDATE_MANIFEST_URL, fetchFn, authorize, signal);
  if (manifestRes.data && typeof manifestRes.data.version === "string") {
    rawLatest = manifestRes.data.version;
    if (typeof manifestRes.data.releaseUrl === "string" && manifestRes.data.releaseUrl.startsWith("https://github.com/")) {
      releaseUrl = manifestRes.data.releaseUrl;
    }
  } else if (manifestRes.status === 404) {
    const apiRes = await fetchReleaseJson(UPDATE_API_LATEST_URL, fetchFn, authorize, signal);
    if (apiRes.data && typeof apiRes.data.tag_name === "string") {
      rawLatest = apiRes.data.tag_name;
      if (typeof apiRes.data.html_url === "string" && apiRes.data.html_url.startsWith("https://github.com/")) {
        releaseUrl = apiRes.data.html_url;
      }
    } else if (apiRes.status && apiRes.status >= 400) {
      throw new Error(`Could not check for updates (HTTP ${apiRes.status}).`);
    }
  } else if (manifestRes.status >= 400) {
    throw new Error(`Could not check for updates (HTTP ${manifestRes.status}).`);
  }

  const normalizedLatest = rawLatest.replace(/^v/, "").trim();
  if (!parseSemver(normalizedLatest)) {
    throw new Error("Release metadata did not contain a valid version.");
  }
  const normalizedCurrent = APP_VERSION.replace(/^v/, "").trim();
  return {
    currentVersion: normalizedCurrent,
    latestVersion: normalizedLatest,
    updateAvailable: compareAppVersions(normalizedCurrent, normalizedLatest) < 0,
    releaseUrl,
    checkedAt: new Date().toISOString(),
  };
}
