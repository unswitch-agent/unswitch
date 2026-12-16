// Self-contained guest bundle verifier.
// Keep top-level imports restricted to `node:*` so this file can also be shipped standalone
// inside the Windows WSL2 distribution (`packaging/windows/wsl-controller`, F18).
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const runtimeInputs = {
  "controller.mjs": new URL("./controller.mjs", import.meta.url),
  "framing.mjs": new URL("../workers/framing.mjs", import.meta.url),
};
const REQUIRED_BUNDLE_ENTRIES = [
  "package.json",
  "sdk.mjs",
  "gondolind",
  "controller.mjs",
  "framing.mjs",
  "image/manifest.json",
];
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const verifiedImageCache = new Set();

function sha256(filePath) {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let read = 0;
    while ((read = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function sameHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a.toLowerCase(), "utf8");
  const bb = Buffer.from(b.toLowerCase(), "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function assertSafeRelativeEntry(name, label) {
  if (
    typeof name !== "string" ||
    !name ||
    name.includes("\0") ||
    name.startsWith("/") ||
    name.includes("\\") ||
    name.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new Error(`The guest bundle ${label} contains an invalid path entry (${String(name)}). Rebuild it with npm run build:guest.`);
  }
}

function assertContainedRegularFile(realBaseDir, relPath, label) {
  assertSafeRelativeEntry(relPath, label);
  const target = join(realBaseDir, relPath);
  if (!existsSync(target)) {
    throw new Error(`The guest bundle is missing ${relPath}. Rebuild it with npm run build:guest.`);
  }
  const st = lstatSync(target);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`The guest bundle entry ${relPath} is not a regular file. Rebuild it with npm run build:guest.`);
  }
  const realTarget = realpathSync(target);
  if (realTarget !== target || !realTarget.startsWith(realBaseDir + sep)) {
    throw new Error(`The guest bundle entry ${relPath} escapes the bundle directory. Rebuild it with npm run build:guest.`);
  }
  return { target: realTarget, stat: st };
}

function verifyImageAssets(realDir) {
  const imageDir = join(realDir, "image");
  if (!existsSync(imageDir) || !lstatSync(imageDir).isDirectory() || lstatSync(imageDir).isSymbolicLink()) {
    throw new Error("The guest bundle image directory is invalid. Rebuild it with npm run build:guest.");
  }
  const realImageDir = realpathSync(imageDir);
  if (realImageDir !== join(realDir, "image")) {
    throw new Error("The guest bundle image directory escapes the bundle directory. Rebuild it with npm run build:guest.");
  }
  const manifestRaw = readFileSync(join(realImageDir, "manifest.json"), "utf8");
  const imageManifest = JSON.parse(manifestRaw);
  const assets = imageManifest?.assets;
  const checksums = imageManifest?.checksums;
  if (!assets || typeof assets !== "object" || Array.isArray(assets) || !checksums || typeof checksums !== "object" || Array.isArray(checksums)) {
    throw new Error("The guest bundle image/manifest.json is missing assets or checksums. Rebuild it with npm run build:guest.");
  }
  for (const requiredAsset of ["kernel", "initramfs", "rootfs"]) {
    if (typeof assets[requiredAsset] !== "string" || typeof checksums[requiredAsset] !== "string") {
      throw new Error(`The guest bundle image/manifest.json is missing required asset ${requiredAsset}. Rebuild it with npm run build:guest.`);
    }
  }
  const fingerprints = [realImageDir, createHash("sha256").update(manifestRaw).digest("hex")];
  const entries = [];
  for (const [assetKey, filename] of Object.entries(assets)) {
    const expected = checksums[assetKey];
    if (typeof filename !== "string" || filename.includes("/") || typeof expected !== "string" || !SHA256_HEX.test(expected)) {
      throw new Error(`The guest bundle image/manifest.json contains an invalid asset entry (${assetKey}). Rebuild it with npm run build:guest.`);
    }
    const { target, stat } = assertContainedRegularFile(realImageDir, filename, "image/manifest.json");
    fingerprints.push(`${filename}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
    entries.push({ filename, target, expected: expected.toLowerCase() });
  }
  const cacheKey = fingerprints.join("|");
  if (verifiedImageCache.has(cacheKey)) return;
  for (const { filename, target, expected } of entries) {
    if (sha256(target) !== expected) {
      throw new Error(`The guest bundle image checksum mismatch for image/${filename}. Rebuild it with npm run build:guest.`);
    }
  }
  verifiedImageCache.add(cacheKey);
}

/**
 * Self-contained sealed-bundle verification (no repository checkout required).
 * Shared between host verification and standalone WSL2 distribution checks (F18).
 */
export function verifySealedGuestBundle(directory, opts = {}) {
  const realDir = realpathSync(directory);
  const manifestPath = join(realDir, "release.json");
  if (!existsSync(manifestPath) || !lstatSync(manifestPath).isFile() || lstatSync(manifestPath).isSymbolicLink()) {
    throw new Error("The guest bundle is missing release.json. Rebuild it with npm run build:guest.");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("The guest bundle manifest is malformed. Rebuild it with npm run build:guest.");
  }
  if (opts.expectedPlatform && manifest.platform && manifest.platform !== opts.expectedPlatform) {
    throw new Error(`The guest bundle platform (${manifest.platform}) does not match ${opts.expectedPlatform}. Rebuild it with npm run build:guest.`);
  }
  if (opts.expectedArch && manifest.arch && manifest.arch !== opts.expectedArch) {
    throw new Error(`The guest bundle architecture (${manifest.arch}) does not match ${opts.expectedArch}. Rebuild it with npm run build:guest.`);
  }
  if (!manifest.sums || typeof manifest.sums !== "object" || Array.isArray(manifest.sums) || Object.keys(manifest.sums).length === 0) {
    throw new Error("The guest bundle manifest is missing file checksums. Rebuild it with npm run build:guest.");
  }
  for (const required of REQUIRED_BUNDLE_ENTRIES) {
    if (typeof manifest.sums[required] !== "string") {
      throw new Error(`The guest bundle manifest is missing required checksum entry (${required}). Rebuild it with npm run build:guest.`);
    }
  }
  if (!Object.keys(manifest.sums).some((k) => k.startsWith("vendored-node-vfs/"))) {
    throw new Error("The guest bundle manifest is missing vendored-node-vfs entries. Rebuild it with npm run build:guest.");
  }
  for (const [name, expected] of Object.entries(manifest.sums)) {
    if (typeof expected !== "string" || !SHA256_HEX.test(expected)) {
      throw new Error(`The guest bundle manifest contains an invalid checksum entry (${String(name)}). Rebuild it with npm run build:guest.`);
    }
    const { target } = assertContainedRegularFile(realDir, name, "manifest");
    if (sha256(target) !== expected.toLowerCase()) {
      throw new Error(`The guest bundle checksum mismatch for ${name}. Rebuild it with npm run build:guest.`);
    }
  }
  verifyImageAssets(realDir);
  return manifest;
}

function resolveMacAppBundle(realDir) {
  if (process.platform !== "darwin") return null;
  const envApp = process.env.UNSWITCH_APP_PATH;
  if (envApp && existsSync(envApp)) {
    try {
      const appReal = realpathSync(envApp);
      if (realDir.startsWith(appReal + sep)) return appReal;
    } catch {
      return null;
    }
  }
  const match = realDir.match(/^(.+\.app)\/Contents\/Resources\//);
  return match ? match[1] : null;
}

/**
 * Verifies guest manifest revision and build-source hashes (including bundled npm lockfile parity)
 * against a source checkout. Used by verifyGuestBundle and Windows WSL host parity checks (F16, F71).
 */
export async function verifySourceParity(manifest, root = repoRoot) {
  verifySourceParitySync(manifest, root);
}

function verifySourceParitySync(manifest, root) {
  const revisionFile = join(root, "packaging/guest/revision.mjs");
  if (!existsSync(revisionFile)) return;
  const revMatch = readFileSync(revisionFile, "utf8").match(/revision\s*=\s*["']([0-9a-f]{40})["']/i);
  if (!revMatch || manifest.revision !== revMatch[1]) {
    throw new Error("The guest bundle revision does not match packaging/guest/revision.mjs. Rebuild it with npm run build:guest.");
  }
  if (!manifest.sources || typeof manifest.sources !== "object" || Array.isArray(manifest.sources)) {
    throw new Error("The guest bundle is missing source parity hashes. Rebuild it with npm run build:guest.");
  }
  if (!buildInputs) throw new Error("Missing guest source verification module.");
  const expectedSources = buildInputs.computeGuestSourceHashes(root);
  for (const [key, expectedHash] of Object.entries(expectedSources)) {
    if (manifest.sources[key] !== expectedHash) {
      throw new Error(`The guest bundle is stale (${key} changed). Rebuild it with npm run build:guest.`);
    }
  }
}

// Lazily load build-inputs.mjs only when present alongside verify-bundle.mjs (present in source checkouts,
// absent in standalone WSL2 distribution where only verifySealedGuestBundle runs).
const buildInputsUrl = new URL("./build-inputs.mjs", import.meta.url);
const buildInputs = existsSync(fileURLToPath(buildInputsUrl)) ? await import(buildInputsUrl.href) : null;

export function verifyGuestBundle(directory, opts = {}) {
  const realDir = realpathSync(directory);
  const manifest = verifySealedGuestBundle(realDir, {
    expectedPlatform: process.platform,
    expectedArch: process.arch,
  });
  for (const [name, source] of Object.entries(runtimeInputs)) {
    const expected = sha256(fileURLToPath(source));
    if (manifest.sums[name] !== expected || sha256(join(realDir, name)) !== expected) {
      throw new Error("The guest bundle is stale. Rebuild it with npm run build:guest.");
    }
  }
  // Inside a signed macOS .app bundle, run caller-supplied code-signature verification (if provided)
  // BEFORE trusting `Resources/guest-release.sha256` (F189, F219).
  const appReal = resolveMacAppBundle(realDir);
  if (appReal) {
    if (typeof opts.verifyMacApp === "function") {
      opts.verifyMacApp(appReal);
    }
    const sealedPath = join(appReal, "Contents", "Resources", "guest-release.sha256");
    const st = lstatSync(sealedPath);
    if (!st.isFile() || st.isSymbolicLink() || realpathSync(sealedPath) !== sealedPath) {
      throw new Error("The sealed guest-release.sha256 file in the app bundle is invalid.");
    }
    const expectedRelease = readFileSync(sealedPath, "utf8").trim().split(/\s+/)[0] ?? "";
    if (!SHA256_HEX.test(expectedRelease) || !sameHex(sha256(join(realDir, "release.json")), expectedRelease)) {
      throw new Error("The guest bundle release.json does not match the signed app bundle digest.");
    }
  }
  // In source checkouts (where packaging/guest/ exists), verify every guest build input, bundled npm closure, and Gondolin revision (F16).
  verifySourceParitySync(manifest, repoRoot);
  return manifest;
}

// The WSL installer invokes this through the app/current symlink. Node resolves
// the module URL but preserves the symlink in argv[1].
if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "--sealed") {
    verifySealedGuestBundle(process.argv[3], {
      expectedPlatform: process.platform,
      expectedArch: process.arch,
    });
  } else if (mode === "--status-json") {
    const manifest = verifySealedGuestBundle(process.argv[3], {
      expectedPlatform: process.platform,
      expectedArch: process.arch,
    });
    process.stdout.write(
      JSON.stringify({
        platform: manifest.platform ?? process.platform,
        arch: manifest.arch ?? process.arch,
        revision: manifest.revision ?? null,
        sources: manifest.sources ?? null,
      }) + "\n",
    );
  } else if (mode === "--verify-status-json") {
    const raw = process.argv[3] ?? readFileSync(0, "utf8");
    const status = JSON.parse(raw);
    await verifySourceParity(status, repoRoot);
  } else {
    verifyGuestBundle(mode);
  }
}
