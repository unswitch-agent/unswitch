export const RELEASE_REPO: string;
export const DEFAULT_MANIFEST_URL: string;
export const UPDATE_API_LATEST_URL: string;
export const RELEASES_PAGE_URL: string;
export const ALLOWED_RELEASE_HOSTS: ReadonlySet<string>;
export const ALLOWED_RELEASE_ORIGINS: ReadonlySet<string>;
export const SAFE_VERSION_RE: RegExp;

export function isAllowedReleaseUrl(rawUrl: string | URL, allowLoopback?: boolean): boolean;
export function assertAllowedReleaseUrl(rawUrl: string | URL, allowLoopback?: boolean): URL;

export interface ParsedSemver {
  major: bigint;
  minor: bigint;
  patch: bigint;
  pre: string[];
  build: string[];
  version: string;
}

export function parseSemver(raw: string): ParsedSemver | null;
export function isValidReleaseVersion(raw: string): boolean;
export function compareSemver(a: string, b: string): number;
export function parseSha256Sums(text: string): Map<string, string>;
export function platformReleaseAssets(platform?: NodeJS.Platform | string, arch?: string): string[];
