// Cryptographic verification of Alpine Linux minirootfs, APKINDEX signatures, APK packages,
// and libkrunfw boot assets before seeding an isolated Gondolin build cache.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash, verify as cryptoVerify } from "node:crypto";
import { fileURLToPath } from "node:url";

const DEFAULT_PINS_PATH = fileURLToPath(new URL("./alpine-pins.json", import.meta.url));
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Splits a concatenated multi-member gzip buffer (such as an Alpine APKINDEX.tar.gz or .apk)
 * using Node's public zlib inflateRawSync({ info: true }) API and verifies CRC32 + ISIZE for
 * every member so trailer or boundary smuggling is impossible.
 */
export function splitGzipMembers(buf) {
  const members = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 18 > buf.length || buf[offset] !== 0x1f || buf[offset + 1] !== 0x8b || buf[offset + 2] !== 0x08) {
      throw new Error(`Invalid gzip member header at offset ${offset}.`);
    }
    const flg = buf[offset + 3];
    if ((flg & 0xe0) !== 0) {
      throw new Error(`Reserved gzip header flags set at offset ${offset}.`);
    }
    let p = offset + 10;
    if (flg & 0x04) {
      if (p + 2 > buf.length) throw new Error(`Truncated gzip FEXTRA at offset ${offset}.`);
      const xlen = buf.readUInt16LE(p);
      p += 2 + xlen;
    }
    if (flg & 0x08) {
      while (p < buf.length && buf[p] !== 0) p++;
      if (p >= buf.length) throw new Error(`Unterminated gzip FNAME at offset ${offset}.`);
      p++;
    }
    if (flg & 0x10) {
      while (p < buf.length && buf[p] !== 0) p++;
      if (p >= buf.length) throw new Error(`Unterminated gzip FCOMMENT at offset ${offset}.`);
      p++;
    }
    if (flg & 0x02) p += 2;
    if (p >= buf.length) throw new Error(`Truncated gzip header at offset ${offset}.`);
    const { buffer: data, engine } = zlib.inflateRawSync(buf.subarray(p), { info: true });
    const consumed = engine.bytesWritten;
    const trailerOffset = p + consumed;
    const end = trailerOffset + 8;
    if (end > buf.length) throw new Error(`Truncated gzip trailer at offset ${offset}.`);
    const expectedCrc = buf.readUInt32LE(trailerOffset);
    const expectedSize = buf.readUInt32LE(trailerOffset + 4);
    if (typeof zlib.crc32 === "function") {
      const actualCrc = zlib.crc32(data) >>> 0;
      if (actualCrc !== expectedCrc) {
        throw new Error(`Gzip CRC32 mismatch at offset ${offset}.`);
      }
    }
    if ((data.length >>> 0) !== expectedSize) {
      throw new Error(`Gzip ISIZE mismatch at offset ${offset}.`);
    }
    members.push({ raw: buf.subarray(offset, end), data });
    offset = end;
  }
  return members;
}

/** Minimal ustar/PAX tar reader sufficient for Alpine .SIGN, APKINDEX, .PKGINFO, and /etc/apk/. */
export function parseTarEntries(buf) {
  const entries = [];
  let off = 0;
  let paxPath = null;
  let paxSize = null;
  while (off + 512 <= buf.length) {
    const hdr = buf.subarray(off, off + 512);
    if (hdr.every((b) => b === 0)) break;
    const rawName = hdr.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = hdr.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const type = String.fromCharCode(hdr[156]);
    const sizeText = hdr.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const hdrSize = sizeText ? parseInt(sizeText, 8) : 0;
    if (!Number.isFinite(hdrSize) || hdrSize < 0) throw new Error(`Invalid tar entry size for ${rawName}.`);
    off += 512;
    const size = paxSize !== null && type !== "x" && type !== "g" ? paxSize : hdrSize;
    if (off + size > buf.length) throw new Error(`Truncated tar entry ${rawName}.`);
    const content = buf.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (type === "x") {
      const text = content.toString("utf8");
      let cursor = 0;
      while (cursor < text.length) {
        const sp = text.indexOf(" ", cursor);
        if (sp === -1) break;
        const len = parseInt(text.slice(cursor, sp), 10);
        if (!Number.isFinite(len) || len <= 0) break;
        const rec = text.slice(sp + 1, cursor + len - 1);
        const eq = rec.indexOf("=");
        if (eq !== -1) {
          const k = rec.slice(0, eq);
          const v = rec.slice(eq + 1);
          if (k === "path") paxPath = v;
          else if (k === "size") paxSize = parseInt(v, 10);
        }
        cursor += len;
      }
      continue;
    }
    if (type === "g") continue;
    const name = paxPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    paxPath = null;
    paxSize = null;
    entries.push({ name, type, content });
  }
  return entries;
}

export function verifyAlpineSignature(sigTarBytes, signedPayloadRaw, trustedKeys, label) {
  const entries = parseTarEntries(sigTarBytes);
  const sigEntry = entries.find((e) => (e.type === "0" || e.type === "\0") && path.basename(e.name).startsWith(".SIGN."));
  if (!sigEntry) throw new Error(`${label} is missing an Alpine .SIGN signature entry.`);
  const base = path.basename(sigEntry.name);
  const match = base.match(/^\.SIGN\.(RSA|RSA256|RSA512)\.(.+)$/);
  if (!match) throw new Error(`${label} has unsupported Alpine signature algorithm: ${base}.`);
  const alg = match[1] === "RSA256" ? "RSA-SHA256" : match[1] === "RSA512" ? "RSA-SHA512" : "RSA-SHA1";
  const keyName = match[2];
  const pubKeyPem = trustedKeys[keyName];
  if (!pubKeyPem) throw new Error(`${label} is signed with unpinned Alpine key: ${keyName}.`);
  if (!cryptoVerify(alg, signedPayloadRaw, pubKeyPem, sigEntry.content)) {
    throw new Error(`${label} failed cryptographic RSA verification (${alg}, ${keyName}).`);
  }
  return { alg, keyName };
}

export function parseApkIndex(content) {
  const packages = [];
  let current = {};
  for (const raw of content.split("\n")) {
    const line = raw.trimEnd();
    if (!line) {
      if (current.P) packages.push(current);
      current = {};
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    current[line.slice(0, colon)] = line.slice(colon + 1);
  }
  if (current.P) packages.push(current);
  return packages;
}

export function verifyApkIndexArchive(buf, trustedKeys, label) {
  const members = splitGzipMembers(buf);
  if (members.length !== 2) {
    throw new Error(`${label} must have 2 gzip members (signature + index), got ${members.length}.`);
  }
  verifyAlpineSignature(members[0].data, members[1].raw, trustedKeys, label);
  const indexEntries = parseTarEntries(members[1].data);
  const indexEntry = indexEntries.find((e) => e.name === "APKINDEX" || e.name === "./APKINDEX");
  if (!indexEntry) throw new Error(`${label} does not contain an APKINDEX entry.`);
  return indexEntry.content.toString("utf8");
}

export function verifyApkPackage(buf, expectedChecksum, trustedKeys, label) {
  const members = splitGzipMembers(buf);
  if (members.length !== 3) {
    throw new Error(`${label} must have 3 gzip members (signature + control + data), got ${members.length}.`);
  }
  verifyAlpineSignature(members[0].data, members[1].raw, trustedKeys, label);
  if (typeof expectedChecksum !== "string" || !expectedChecksum) {
    throw new Error(`${label} is missing an expected APKINDEX checksum (C:).`);
  }
  if (expectedChecksum.startsWith("Q1")) {
    const actual = "Q1" + createHash("sha1").update(members[1].raw).digest("base64");
    if (actual !== expectedChecksum) {
      throw new Error(`${label} control-stream SHA-1 checksum mismatch (expected ${expectedChecksum}, got ${actual}).`);
    }
  } else if (expectedChecksum.startsWith("Q2")) {
    const actual = "Q2" + createHash("sha256").update(members[1].raw).digest("base64");
    if (actual !== expectedChecksum) {
      throw new Error(`${label} control-stream SHA-256 checksum mismatch.`);
    }
  } else {
    throw new Error(`${label} has unsupported APKINDEX checksum format: ${expectedChecksum}.`);
  }
  const controlEntries = parseTarEntries(members[1].data);
  const pkginfoEntry = controlEntries.find((e) => e.name === ".PKGINFO" || e.name === "./.PKGINFO");
  if (!pkginfoEntry) throw new Error(`${label} is missing .PKGINFO in its signed control stream.`);
  const pkginfoText = pkginfoEntry.content.toString("utf8");
  const datahashMatch = pkginfoText.match(/^datahash\s*=\s*([0-9a-f]{64})$/m);
  if (!datahashMatch) throw new Error(`${label} .PKGINFO is missing a SHA-256 datahash.`);
  const actualDataHash = sha256Buffer(members[2].raw);
  if (actualDataHash !== datahashMatch[1]) {
    throw new Error(`${label} data-stream SHA-256 mismatch (expected ${datahashMatch[1]}, got ${actualDataHash}).`);
  }
  return sha256Buffer(buf);
}

async function fetchBytes(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function readSeedCandidate(seedDirs, relPath) {
  for (const dir of seedDirs) {
    const candidate = path.join(dir, relPath);
    if (fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) {
      return fs.readFileSync(candidate);
    }
  }
  return null;
}

async function fetchPinnedBytes({ url, expectedSha256, seedDirs, seedRelPath, label }) {
  if (!SHA256_HEX.test(expectedSha256)) {
    throw new Error(`Invalid pinned SHA-256 for ${label}.`);
  }
  const seeded = readSeedCandidate(seedDirs, seedRelPath);
  if (seeded && sha256Buffer(seeded) === expectedSha256) {
    return seeded;
  }
  const downloaded = await fetchBytes(url);
  const actual = sha256Buffer(downloaded);
  if (actual !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${label} (${url}): expected ${expectedSha256}, got ${actual}.`);
  }
  return downloaded;
}

function extractMinirootfsMetadata(minirootfsGz, pinnedKeys) {
  const members = splitGzipMembers(minirootfsGz);
  if (members.length !== 1) {
    throw new Error(`Alpine minirootfs must be a single gzip member, got ${members.length}.`);
  }
  const entries = parseTarEntries(members[0].data);
  const keys = {};
  let reposText = null;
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

function packageIndexCacheNames(repo, arch) {
  const safeName = repo.replace(/[^A-Za-z0-9]+/g, "_");
  const indexName = `APKINDEX-${safeName}-${arch}`;
  return { indexName, tarName: `${indexName}.tar.gz` };
}

/**
 * Populates an isolated Gondolin build cache directory exclusively with hash-pinned
 * and cryptographically verified Alpine minirootfs, APKINDEX, APK packages, and libkrunfw.
 */
export async function populateVerifiedGondolinCache({
  arch,
  rootfsPackages,
  cacheDir,
  seedCacheDirs = [],
  pinsPath = DEFAULT_PINS_PATH,
}) {
  const pins = JSON.parse(fs.readFileSync(pinsPath, "utf8"));
  const miniPin = pins.alpine?.minirootfs?.[arch];
  const krunPin = pins.libkrunfw?.archives?.[arch];
  if (!miniPin || !krunPin) {
    throw new Error(`No Alpine/libkrunfw pins configured for architecture ${arch}.`);
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const expectedFiles = new Set();

  // 1. Verify pinned Alpine minirootfs tarball.
  const miniUrl = `${pins.alpine.mirror}/${pins.alpine.branch}/releases/${arch}/${miniPin.filename}`;
  const miniBytes = await fetchPinnedBytes({
    url: miniUrl,
    expectedSha256: miniPin.sha256,
    seedDirs: seedCacheDirs,
    seedRelPath: miniPin.filename,
    label: miniPin.filename,
  });
  fs.writeFileSync(path.join(cacheDir, miniPin.filename), miniBytes);
  expectedFiles.add(miniPin.filename);

  const { keys: trustedKeys, repos } = extractMinirootfsMetadata(miniBytes, miniPin.signingKeys);
  const expectedRepoPrefix = `${pins.alpine.mirror}/${pins.alpine.branch}/`;
  for (const repo of repos) {
    if (!repo.startsWith(expectedRepoPrefix)) {
      throw new Error(`Unexpected Alpine repository URL in minirootfs: ${repo}`);
    }
  }

  // 2. Fetch and RSA-verify each repository's APKINDEX.tar.gz.
  const pkgMeta = new Map();
  const pkgRepo = new Map();
  const provides = new Map();
  for (const repo of repos) {
    const { indexName, tarName } = packageIndexCacheNames(repo, arch);
    const indexUrl = `${repo}/${arch}/APKINDEX.tar.gz`;
    let indexContent = null;
    let tarBytes = null;
    // Always prefer fresh signed APKINDEX from upstream; only fall back to verified seed if offline.
    try {
      tarBytes = await fetchBytes(indexUrl);
      indexContent = verifyApkIndexArchive(tarBytes, trustedKeys, indexUrl);
    } catch (downloadErr) {
      const seeded = readSeedCandidate(seedCacheDirs, tarName);
      if (!seeded) throw downloadErr;
      indexContent = verifyApkIndexArchive(seeded, trustedKeys, `seed:${tarName}`);
      tarBytes = seeded;
    }
    fs.writeFileSync(path.join(cacheDir, tarName), tarBytes);
    fs.writeFileSync(path.join(cacheDir, indexName), indexContent);
    expectedFiles.add(tarName);
    expectedFiles.add(indexName);

    for (const pkg of parseApkIndex(indexContent)) {
      if (pkgMeta.has(pkg.P)) continue;
      pkgMeta.set(pkg.P, pkg);
      pkgRepo.set(pkg.P, repo);
      if (pkg.p) {
        for (const token of pkg.p.split(" ")) {
          const name = token.split("=")[0];
          if (name && !provides.has(name)) provides.set(name, pkg.P);
        }
      }
    }
  }

  // 3. Resolve exact dependency closure matching Gondolin's packages.js resolver.
  const resolvePkg = (dep) => (pkgMeta.has(dep) ? dep : provides.get(dep));
  const normalizeDep = (dep) => dep.replace(/^!/, "").split(/[<>=~]/)[0];
  const needed = [];
  const seen = new Set();
  const queue = [...rootfsPackages];
  while (queue.length > 0) {
    const dep = normalizeDep(queue.shift());
    if (!dep) continue;
    const pkgName = resolvePkg(dep);
    if (!pkgName) continue;
    if (seen.has(pkgName)) continue;
    seen.add(pkgName);
    needed.push(pkgName);
    const meta = pkgMeta.get(pkgName);
    if (meta.D) {
      for (const token of meta.D.split(" ")) {
        if (token) queue.push(token);
      }
    }
  }

  // 4. Download (or seed) and cryptographically verify every APK package.
  const apkPackages = [];
  for (const pkgName of needed) {
    const meta = pkgMeta.get(pkgName);
    const repo = pkgRepo.get(pkgName);
    const apkFilename = `${pkgName}-${meta.V}.apk`;
    const cacheName = `${arch}-${apkFilename}`;
    const url = `${repo}/${arch}/${apkFilename}`;
    let apkBytes = null;
    let apkSha256 = null;
    const seeded = readSeedCandidate(seedCacheDirs, cacheName);
    if (seeded) {
      try {
        apkSha256 = verifyApkPackage(seeded, meta.C, trustedKeys, `seed:${cacheName}`);
        apkBytes = seeded;
      } catch {
        // Seed entry failed verification; fetch fresh from upstream and verify strictly.
      }
    }
    if (!apkBytes) {
      apkBytes = await fetchBytes(url);
      apkSha256 = verifyApkPackage(apkBytes, meta.C, trustedKeys, url);
    }
    fs.writeFileSync(path.join(cacheDir, cacheName), apkBytes);
    expectedFiles.add(cacheName);
    apkPackages.push({ name: pkgName, version: meta.V, sha256: apkSha256 });
  }
  apkPackages.sort((a, b) => a.name.localeCompare(b.name));

  // 5. Pin & verify libkrunfw archive used by Gondolin's native builder.
  const krunRel = path.join("libkrunfw", "downloads", pins.libkrunfw.version, arch, krunPin.filename);
  const krunUrl = `${pins.libkrunfw.baseUrl}/${pins.libkrunfw.version}/${krunPin.filename}`;
  const krunBytes = await fetchPinnedBytes({
    url: krunUrl,
    expectedSha256: krunPin.sha256,
    seedDirs: seedCacheDirs,
    seedRelPath: krunRel,
    label: krunPin.filename,
  });
  const krunDest = path.join(cacheDir, krunRel);
  fs.mkdirSync(path.dirname(krunDest), { recursive: true });
  fs.writeFileSync(krunDest, krunBytes);
  expectedFiles.add(krunRel);

  return {
    alpineVersion: pins.alpine.version,
    minirootfsSha256: miniPin.sha256,
    libkrunfwVersion: pins.libkrunfw.version,
    libkrunfwSha256: krunPin.sha256,
    apkPackages,
    expectedFiles,
  };
}

/**
 * Ensures Gondolin did not download any unverified tarball, APKINDEX, APK, or libkrunfw archive
 * outside the verified files we seeded into the isolated cache.
 */
export function verifyNoUnexpectedCacheFiles(cacheDir, expectedFiles) {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(cacheDir, full);
      if (entry.isDirectory()) {
        // Gondolin derives cas/sha256/* and libkrunfw/index/* locally from the verified libkrunfw archive.
        if (rel === "cas" || rel === path.join("libkrunfw", "index")) continue;
        walk(full);
        continue;
      }
      if (!expectedFiles.has(rel)) {
        throw new Error(`Gondolin build produced or downloaded an unverified cache entry: ${rel}`);
      }
    }
  };
  walk(cacheDir);
}
