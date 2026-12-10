// Single source of truth for guest bundle build inputs (repo files + bundled npm lockfile closure).
// Imported by both packaging/guest/build.mjs and server/guest/verify-bundle.mjs.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

export const BUILD_SOURCE_INPUTS = [
  "server/guest/controller.mjs",
  "server/workers/framing.mjs",
  "server/engine/pi-worker.mjs",
  "server/guest/build-inputs.mjs",
  "packaging/guest/worker.py",
  "packaging/guest/revision.mjs",
  "packaging/guest/build.mjs",
  "packaging/guest/alpine-pins.json",
  "packaging/guest/alpine-verify.mjs",
  "packaging/guest/multi-user-fuse.patch",
  "packaging/guest/object-ownership.patch",
  "packaging/guest/private-sockets.patch",
];

// Top-level npm packages bundled into pi.mjs, sdk.mjs, or driving the Gondolin image build.
export const BUNDLED_NPM_ROOTS = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/gondolin",
];

export const BUNDLED_NPM_SOURCE_KEY = "npm:bundled-packages";

const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

export function sha256File(filePath) {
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

function resolveLockPackageKey(packages, fromKey, depName) {
  const parts = fromKey ? fromKey.split("/node_modules/") : [];
  for (let depth = parts.length; depth >= 1; depth--) {
    const prefix = parts.slice(0, depth).join("/node_modules/");
    const candidate = `${prefix}/node_modules/${depName}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
  }
  const rootCandidate = `node_modules/${depName}`;
  return Object.hasOwn(packages, rootCandidate) ? rootCandidate : null;
}

/**
 * Computes a deterministic SHA-256 over the resolved version, integrity, and tarball URL of
 * every npm package in the transitive closure of BUNDLED_NPM_ROOTS from package-lock.json.
 */
export function computeBundledNpmParity(repoRoot) {
  const lockPath = join(repoRoot, "package-lock.json");
  if (!existsSync(lockPath) || !statSync(lockPath).isFile()) {
    throw new Error("Missing package-lock.json required for guest npm parity check.");
  }
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const packages = lock?.packages;
  if (!packages || typeof packages !== "object") {
    throw new Error("Invalid package-lock.json (missing packages map).");
  }
  const visited = new Map();
  const queue = [];
  for (const rootPkg of BUNDLED_NPM_ROOTS) {
    const key = `node_modules/${rootPkg}`;
    if (!Object.hasOwn(packages, key)) {
      throw new Error(`Missing bundled guest dependency ${rootPkg} in package-lock.json.`);
    }
    queue.push(key);
  }
  while (queue.length > 0) {
    const key = queue.shift();
    if (visited.has(key)) continue;
    const meta = packages[key];
    if (!meta || typeof meta !== "object") continue;
    visited.set(key, {
      version: typeof meta.version === "string" ? meta.version : "",
      integrity: typeof meta.integrity === "string" ? meta.integrity : "",
      resolved: typeof meta.resolved === "string" ? meta.resolved : "",
    });
    for (const depMap of [meta.dependencies, meta.optionalDependencies]) {
      if (!depMap || typeof depMap !== "object") continue;
      for (const depName of Object.keys(depMap)) {
        const depKey = resolveLockPackageKey(packages, key, depName);
        if (depKey && !visited.has(depKey)) queue.push(depKey);
      }
    }
  }
  const canonical = Object.fromEntries([...visited.entries()].sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Computes the complete guest source-parity map recorded in release.json and rechecked on launch. */
export function computeGuestSourceHashes(repoRoot) {
  const sources = {};
  for (const rel of BUILD_SOURCE_INPUTS) {
    const full = join(repoRoot, rel);
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw new Error(`Missing guest build input ${rel}.`);
    }
    sources[rel] = sha256File(full);
  }
  sources[BUNDLED_NPM_SOURCE_KEY] = computeBundledNpmParity(repoRoot);
  return sources;
}
