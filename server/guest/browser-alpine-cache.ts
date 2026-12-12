// Broker-side Alpine + Chromium package downloader & cryptographic verifier for Browser VM installs.
// Reuses the canonical RSA/SHA-256 verification primitives from `packaging/guest/alpine-verify.mjs`
// untouched (preserving base guest bundle `BUILD_SOURCE_INPUTS` hashes) while adding Broker
// `isolatedFetch`, AbortSignal cancellation, and live progress reporting.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseApkIndex,
  parseTarEntries,
  sha256Buffer,
  splitGzipMembers,
  verifyApkIndexArchive,
  verifyApkPackage,
} from "../../packaging/guest/alpine-verify.mjs";

const DEFAULT_PINS_PATH = fileURLToPath(new URL("../../packaging/guest/alpine-pins.json", import.meta.url));
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface BrowserAlpineProgress {
  phase: "minirootfs" | "apkindex" | "packages" | "libkrunfw";
  current: number;
  total: number;
  detail: string;
}

export interface VerifiedBrowserApk {
  name: string;
  version: string;
  sha256: string;
}

export interface VerifiedBrowserCacheResult {
  alpineVersion: string;
  minirootfsSha256: string;
  libkrunfwVersion: string;
  libkrunfwSha256: string;
  apkPackages: VerifiedBrowserApk[];
  expectedFiles: Set<string>;
}

interface AlpinePinsFile {
  alpine: {
    version: string;
    branch: string;
    mirror: string;
    minirootfs: Record<string, { filename: string; sha256: string; signingKeys: Record<string, string> }>;
  };
  libkrunfw: {
    version: string;
    baseUrl: string;
    archives: Record<string, { filename: string; sha256: string }>;
  };
}

function extractMinirootfsMetadata(minirootfsGz: Buffer, pinnedKeys: Record<string, string>) {
  const members = splitGzipMembers(minirootfsGz);
  if (members.length !== 1) {
    throw new Error(`Alpine minirootfs must be a single gzip member, got ${members.length}.`);
  }
  const entries = parseTarEntries(members[0]!.data);
  const keys: Record<string, string> = {};
  let reposText: string | null = null;
  for (const entry of entries) {
    if (entry.type !== "0" && entry.type !== "\0") continue;
    const normalized = entry.name.replace(/^\.\//, "");
    if (normalized.startsWith("etc/apk/keys/") && normalized.endsWith(".pub")) {
      const name = path.basename(normalized);
      const actualHash = sha256Buffer(entry.content);
      const expectedHash = pinnedKeys[name];
      if (!expectedHash || actualHash !== expectedHash) {
        throw new Error(`Alpine signing key ${name} in minirootfs does not match alpine-pins.json.`);
      }
      keys[name] = entry.content.toString("utf8");
    } else if (normalized === "etc/apk/repositories") {
      reposText = entry.content.toString("utf8");
    }
  }
  for (const expectedKey of Object.keys(pinnedKeys)) {
    if (!keys[expectedKey]) {
      throw new Error(`Pinned Alpine signing key ${expectedKey} missing from minirootfs.`);
    }
  }
  if (!reposText) throw new Error("Alpine minirootfs is missing etc/apk/repositories.");
  const repos = reposText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  return { keys, repos };
}

function packageIndexCacheNames(repo: string, arch: string) {
  const safeName = repo.replace(/[^A-Za-z0-9]+/g, "_");
  const indexName = `APKINDEX-${safeName}-${arch}`;
  return { indexName, tarName: `${indexName}.tar.gz` };
}

/**
 * Populates an isolated Gondolin build cache exclusively with SHA-256-pinned minirootfs/libkrunfw
 * and RSA-verified Alpine APKINDEX + APK packages fetched via the Broker's `fetchFn`.
 */
export async function populateVerifiedBrowserCache(opts: {
  arch: "aarch64" | "x86_64";
  rootfsPackages: readonly string[];
  cacheDir: string;
  fetchFn: (url: string, signal?: AbortSignal) => Promise<Buffer>;
  signal?: AbortSignal;
  onProgress?: (info: BrowserAlpineProgress) => void;
  pinsPath?: string;
}): Promise<VerifiedBrowserCacheResult> {
  const { arch, rootfsPackages, cacheDir, fetchFn, signal, onProgress, pinsPath = DEFAULT_PINS_PATH } = opts;
  signal?.throwIfAborted();

  const pins = JSON.parse(fs.readFileSync(pinsPath, "utf8")) as AlpinePinsFile;
  const miniPin = pins.alpine?.minirootfs?.[arch];
  const krunPin = pins.libkrunfw?.archives?.[arch];
  if (!miniPin || !krunPin) {
    throw new Error(`No Alpine/libkrunfw pins configured for architecture ${arch}.`);
  }
  if (!SHA256_HEX.test(miniPin.sha256) || !SHA256_HEX.test(krunPin.sha256)) {
    throw new Error("Invalid pinned SHA-256 in alpine-pins.json.");
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const expectedFiles = new Set<string>();

  // 1. Download & SHA-256-verify Alpine minirootfs tarball.
  onProgress?.({ phase: "minirootfs", current: 0, total: 1, detail: "Downloading & verifying Alpine base…" });
  const miniUrl = `${pins.alpine.mirror}/${pins.alpine.branch}/releases/${arch}/${miniPin.filename}`;
  const miniBytes = await fetchFn(miniUrl, signal);
  if (sha256Buffer(miniBytes) !== miniPin.sha256) {
    throw new Error(`SHA-256 mismatch for ${miniPin.filename}.`);
  }
  fs.writeFileSync(path.join(cacheDir, miniPin.filename), miniBytes);
  expectedFiles.add(miniPin.filename);

  const { keys: trustedKeys, repos } = extractMinirootfsMetadata(miniBytes, miniPin.signingKeys);
  const expectedRepoPrefix = `${pins.alpine.mirror}/${pins.alpine.branch}/`;
  for (const repo of repos) {
    if (!repo.startsWith(expectedRepoPrefix)) {
      throw new Error(`Unexpected Alpine repository URL in minirootfs: ${repo}`);
    }
  }

  // 2. Fetch & RSA-verify each repository's APKINDEX.tar.gz.
  onProgress?.({ phase: "apkindex", current: 0, total: repos.length, detail: "Verifying signed Alpine package index…" });
  const pkgMeta = new Map<string, Record<string, string>>();
  const pkgRepo = new Map<string, string>();
  const provides = new Map<string, string>();
  let repoIdx = 0;
  for (const repo of repos) {
    signal?.throwIfAborted();
    const { indexName, tarName } = packageIndexCacheNames(repo, arch);
    const indexUrl = `${repo}/${arch}/APKINDEX.tar.gz`;
    const tarBytes = await fetchFn(indexUrl, signal);
    const indexContent = verifyApkIndexArchive(tarBytes, trustedKeys, indexUrl);
    fs.writeFileSync(path.join(cacheDir, tarName), tarBytes);
    fs.writeFileSync(path.join(cacheDir, indexName), indexContent);
    expectedFiles.add(tarName);
    expectedFiles.add(indexName);

    for (const pkg of parseApkIndex(indexContent)) {
      const name = pkg.P;
      if (!name || pkgMeta.has(name)) continue;
      pkgMeta.set(name, pkg);
      pkgRepo.set(name, repo);
      if (pkg.p) {
        for (const token of pkg.p.split(" ")) {
          const prov = token.split("=")[0];
          if (prov && !provides.has(prov)) provides.set(prov, name);
        }
      }
    }
    repoIdx++;
    onProgress?.({ phase: "apkindex", current: repoIdx, total: repos.length, detail: "Verified Alpine package index." });
  }

  // 3. Resolve exact dependency closure matching Gondolin's package resolver.
  const resolvePkg = (dep: string) => (pkgMeta.has(dep) ? dep : provides.get(dep));
  const normalizeDep = (dep: string) => dep.replace(/^!/, "").split(/[<>=~]/)[0] ?? "";
  const needed: string[] = [];
  const seen = new Set<string>();
  const queue = [...rootfsPackages];
  while (queue.length > 0) {
    const raw = queue.shift();
    if (!raw) continue;
    const dep = normalizeDep(raw);
    if (!dep) continue;
    const pkgName = resolvePkg(dep);
    if (!pkgName || seen.has(pkgName)) continue;
    seen.add(pkgName);
    needed.push(pkgName);
    const meta = pkgMeta.get(pkgName);
    if (meta?.D) {
      for (const token of meta.D.split(" ")) {
        if (token) queue.push(token);
      }
    }
  }

  // 4. Download & RSA/SHA-256-verify every required APK package (bounded concurrency = 4 for fast setup).
  const apkPackages: VerifiedBrowserApk[] = [];
  let nextIdx = 0;
  let completed = 0;
  const worker = async () => {
    while (true) {
      signal?.throwIfAborted();
      const idx = nextIdx++;
      if (idx >= needed.length) return;
      const pkgName = needed[idx]!;
      const meta = pkgMeta.get(pkgName)!;
      const repo = pkgRepo.get(pkgName)!;
      const apkFilename = `${pkgName}-${meta.V}.apk`;
      const cacheName = `${arch}-${apkFilename}`;
      const url = `${repo}/${arch}/${apkFilename}`;
      const apkBytes = await fetchFn(url, signal);
      const apkSha256 = verifyApkPackage(apkBytes, meta.C ?? "", trustedKeys, url);
      fs.writeFileSync(path.join(cacheDir, cacheName), apkBytes);
      expectedFiles.add(cacheName);
      apkPackages.push({ name: pkgName, version: meta.V ?? "", sha256: apkSha256 });
      completed++;
      onProgress?.({
        phase: "packages",
        current: completed,
        total: needed.length,
        detail: `Verified ${pkgName} (${completed}/${needed.length})…`,
      });
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  apkPackages.sort((a, b) => a.name.localeCompare(b.name));

  // 5. Download & SHA-256-verify pinned libkrunfw firmware archive.
  signal?.throwIfAborted();
  onProgress?.({ phase: "libkrunfw", current: 0, total: 1, detail: "Downloading & verifying VM kernel firmware…" });
  const krunRel = path.join("libkrunfw", "downloads", pins.libkrunfw.version, arch, krunPin.filename);
  const krunUrl = `${pins.libkrunfw.baseUrl}/${pins.libkrunfw.version}/${krunPin.filename}`;
  const krunBytes = await fetchFn(krunUrl, signal);
  if (sha256Buffer(krunBytes) !== krunPin.sha256) {
    throw new Error(`SHA-256 mismatch for ${krunPin.filename}.`);
  }
  const krunDest = path.join(cacheDir, krunRel);
  fs.mkdirSync(path.dirname(krunDest), { recursive: true });
  fs.writeFileSync(krunDest, krunBytes);
  expectedFiles.add(krunRel);
  onProgress?.({ phase: "libkrunfw", current: 1, total: 1, detail: "Verified all Browser VM packages." });

  return {
    alpineVersion: pins.alpine.version,
    minirootfsSha256: miniPin.sha256,
    libkrunfwVersion: pins.libkrunfw.version,
    libkrunfwSha256: krunPin.sha256,
    apkPackages,
    expectedFiles,
  };
}
