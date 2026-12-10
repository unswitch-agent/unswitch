// Shared, dependency-free release URL policy, version comparator, checksum parser, and platform asset rules
// used by `cli/updater.mjs`, `server/broker/update-check.ts`, and `install.sh`.

export const RELEASE_REPO = "unswitch-agent/unswitch";
export const DEFAULT_MANIFEST_URL = `https://github.com/${RELEASE_REPO}/releases/latest/download/release-manifest.json`;
export const UPDATE_API_LATEST_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
export const RELEASES_PAGE_URL = `https://github.com/${RELEASE_REPO}/releases`;

export const ALLOWED_RELEASE_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

export const ALLOWED_RELEASE_ORIGINS = new Set([...ALLOWED_RELEASE_HOSTS].map((host) => `https://${host}`));

export function isAllowedReleaseUrl(rawUrl, allowLoopback = false) {
  try {
    const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "localhost";
    if (allowLoopback && u.protocol === "http:" && loopback) return true;
    return u.protocol === "https:" && ALLOWED_RELEASE_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function assertAllowedReleaseUrl(rawUrl, allowLoopback = false) {
  const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
  if (!isAllowedReleaseUrl(u, allowLoopback)) {
    throw new Error(`Disallowed release download origin: ${u.origin}`);
  }
  return u;
}

export const SAFE_VERSION_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const NUMERIC_ID_RE = /^\d+$/;

/** Parses a SemVer 2.0.0 string (with optional leading `v`), returning `null` if invalid. */
export function parseSemver(raw) {
  const m = SAFE_VERSION_RE.exec(String(raw ?? "").trim());
  if (!m) return null;
  return {
    major: BigInt(m[1]),
    minor: BigInt(m[2]),
    patch: BigInt(m[3]),
    pre: m[4] ? m[4].split(".") : [],
    build: m[5] ? m[5].split(".") : [],
    version: String(raw).trim().replace(/^v/, ""),
  };
}

export function isValidReleaseVersion(raw) {
  return parseSemver(raw) !== null;
}

/**
 * Compares two SemVer 2.0.0 versions per §11 (BigInt numeric core + prerelease identifiers;
 * ignores build metadata per §10). Returns `-1` when `a < b`, `0` when equal, `1` when `a > b`.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const sa = String(a ?? "");
    const sb = String(b ?? "");
    return sa === sb ? 0 : sa < sb ? -1 : 1;
  }
  for (const k of ["major", "minor", "patch"]) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.min(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === bi) continue;
    const aNum = NUMERIC_ID_RE.test(ai);
    const bNum = NUMERIC_ID_RE.test(bi);
    if (aNum && bNum) {
      const an = BigInt(ai);
      const bn = BigInt(bi);
      if (an !== bn) return an < bn ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  if (pa.pre.length === pb.pre.length) return 0;
  return pa.pre.length < pb.pre.length ? -1 : 1;
}

/** Parses standard `sha256sum` / `shasum -a 256` output into `<filename> -> <lowerHex64>`. */
export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([a-fA-F0-9]{64})\s+[* ]?(.+)$/.exec(line);
    if (!m) throw new Error(`Malformed SHA256SUMS line: ${line}`);
    const digest = m[1].toLowerCase();
    const name = m[2].replace(/^\.\//, "").trim();
    if (!name || name.includes("/") || name.includes("\\") || name.includes("\0")) {
      throw new Error(`Unsafe filename in SHA256SUMS: ${name}`);
    }
    if (map.has(name) && map.get(name) !== digest) {
      throw new Error(`Conflicting checksum entries for ${name}`);
    }
    map.set(name, digest);
  }
  return map;
}

/** Required/optional release asset keys for `(platform, arch)`. */
export function platformReleaseAssets(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") {
    return ["app", `guest-darwin-${arch}`, `qemu-darwin-${arch}`, `helpers-darwin-${arch}`];
  }
  if (platform === "linux") {
    return ["app", `guest-linux-${arch}`, `helpers-linux-${arch}`];
  }
  if (platform === "win32") {
    return ["app", `wsl-${arch}`];
  }
  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}
