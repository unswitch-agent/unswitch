// Broker-mediated manual update check against GitHub Releases (never runs in the background).
import { verifyReleaseManifest } from "../../shared/release-signature.mjs";
import { isolatedFetch } from "../egress/dispatch.ts";
import {
  ALLOWED_RELEASE_ORIGINS,
  DEFAULT_MANIFEST_URL,
  RELEASES_PAGE_URL,
  compareSemver,
} from "../../shared/release-policy.mjs";
import { APP_VERSION } from "../version.ts";
import type { UpdateCheckResult } from "../../shared/types.ts";

export const UPDATE_MANIFEST_URL = DEFAULT_MANIFEST_URL;
export const UPDATE_RELEASES_URL = RELEASES_PAGE_URL;
export const UPDATE_ALLOWED_ORIGINS: ReadonlySet<string> = ALLOWED_RELEASE_ORIGINS;

export function compareAppVersions(a: string, b: string): number {
  return compareSemver(a, b);
}

async function fetchReleaseBytes(
  initialUrl: string,
  fetchFn: typeof fetch,
  authorize: (url: URL) => void,
  signal: AbortSignal,
): Promise<Buffer> {
  let current = initialUrl;
  for (let hop = 0; hop < 4; hop++) {
    const parsed = new URL(current);
    authorize(parsed);
    const res = await fetchFn(parsed.href, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "application/octet-stream, application/json", "User-Agent": "unswitch-update-check" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) throw new Error("Update check redirect did not provide a destination.");
      current = new URL(next, parsed.href).href;
      continue;
    }
    if (!res.ok) throw new Error(`Could not check for updates (HTTP ${res.status}).`);
    return Buffer.from(await res.arrayBuffer());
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

  const bytes = await fetchReleaseBytes(UPDATE_MANIFEST_URL, fetchFn, authorize, signal);
  const signature = await fetchReleaseBytes(UPDATE_MANIFEST_URL + ".sig", fetchFn, authorize, signal);
  const { version: normalizedLatest, tag } = verifyReleaseManifest(bytes, signature);
  const normalizedCurrent = APP_VERSION.replace(/^v/, "").trim();
  return {
    currentVersion: normalizedCurrent,
    latestVersion: normalizedLatest,
    updateAvailable: compareAppVersions(normalizedCurrent, normalizedLatest) < 0,
    releaseUrl: `${UPDATE_RELEASES_URL}/tag/${tag}`,
    checkedAt: new Date().toISOString(),
  };
}
