// Verifies a prebuilt QEMU bundle against its release.json manifest, current build scripts,
// pinned QEMU version/tarball SHA-256, per-file digests, and dylib source pins (F17, F104).
// Broker-safe: zero runtime `store/db` or `broker/client` imports.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File } from "./build-inputs.mjs";

const DEFAULT_QEMU_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../packaging/qemu");
const SHA256_HEX = /^[0-9a-f]{64}$/;
const REQUIRED_FILES = [
  "qemu-system-aarch64",
  "qemu-bundle/usr/local/share/qemu/efi-virtio.rom",
  "notices/THIRD_PARTY_NOTICES.txt",
];
const SCRIPT_FILES = ["build.sh", "build-deps.sh", "dependencies.json", "bundle.py", "notices.py", "qemu.entitlements"];

function readPinnedQemuBuildConfig(qemuDir) {
  const buildSh = fs.readFileSync(path.join(qemuDir, "build.sh"), "utf8");
  const versionMatch = buildSh.match(/^version=([0-9.]+)$/m);
  const shaMatch = buildSh.match(/^tarball_sha256=([0-9a-f]{64})$/m);
  if (!versionMatch || !shaMatch) {
    throw new Error("Could not parse pinned QEMU version and tarball_sha256 from packaging/qemu/build.sh.");
  }
  return { version: versionMatch[1], tarballSha256: shaMatch[1].toLowerCase() };
}

function assertSafeRel(rel) {
  if (
    typeof rel !== "string" ||
    !rel ||
    rel.includes("\0") ||
    rel.startsWith("/") ||
    rel.includes("\\") ||
    rel.split("/").some((s) => s === "" || s === "." || s === "..")
  ) {
    throw new Error(`Invalid relative entry in QEMU release.json: ${String(rel)}`);
  }
}

function collectActualFiles(realDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in QEMU bundle: ${path.relative(realDir, full)}`);
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(realDir, full).split(path.sep).join("/");
        if (rel !== "release.json") files.push(rel);
      } else {
        throw new Error(`Unexpected non-regular file in QEMU bundle: ${path.relative(realDir, full)}`);
      }
    }
  };
  walk(realDir);
  return files.sort();
}

export function verifyQemuBundle(bundleDir, opts = {}) {
  const qemuDir = opts.qemuDir ?? DEFAULT_QEMU_DIR;
  const realDir = fs.realpathSync(bundleDir);
  const manifestPath = path.join(realDir, "release.json");
  if (!fs.existsSync(manifestPath) || !fs.lstatSync(manifestPath).isFile() || fs.lstatSync(manifestPath).isSymbolicLink()) {
    throw new Error("QEMU bundle is missing release.json. Rebuild it with packaging/qemu/build.sh.");
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("QEMU release.json is malformed. Rebuild it with packaging/qemu/build.sh.");
  }

  const pinned = readPinnedQemuBuildConfig(qemuDir);
  if (manifest.version !== pinned.version || String(manifest.tarballSha256 ?? "").toLowerCase() !== pinned.tarballSha256) {
    throw new Error(
      `QEMU bundle version/tarball (${manifest.version}/${manifest.tarballSha256}) does not match packaging/qemu/build.sh (${pinned.version}/${pinned.tarballSha256}). Rebuild with packaging/qemu/build.sh.`,
    );
  }

  // Verify build script provenance parity so stale builds from earlier commits are rejected (F17).
  if (!manifest.scripts || typeof manifest.scripts !== "object" || Array.isArray(manifest.scripts)) {
    throw new Error("QEMU release.json is missing build script digests. Rebuild with packaging/qemu/build.sh.");
  }
  for (const script of SCRIPT_FILES) {
    const expected = sha256File(path.join(qemuDir, script));
    if (manifest.scripts[script] !== expected) {
      throw new Error(`QEMU bundle is stale (packaging/qemu/${script} changed). Rebuild with packaging/qemu/build.sh.`);
    }
  }

  // Verify every file in sums and ensure no unlisted files exist.
  if (!manifest.sums || typeof manifest.sums !== "object" || Array.isArray(manifest.sums)) {
    throw new Error("QEMU release.json is missing file sums. Rebuild with packaging/qemu/build.sh.");
  }
  for (const req of REQUIRED_FILES) {
    if (typeof manifest.sums[req] !== "string") {
      throw new Error(`QEMU release.json is missing required entry ${req}. Rebuild with packaging/qemu/build.sh.`);
    }
  }
  const actualFiles = collectActualFiles(realDir);
  const expectedFiles = Object.keys(manifest.sums).sort();
  if (actualFiles.length !== expectedFiles.length || actualFiles.some((f, i) => f !== expectedFiles[i])) {
    throw new Error("QEMU bundle files do not match release.json sums inventory. Rebuild with packaging/qemu/build.sh.");
  }
  for (const [rel, digest] of Object.entries(manifest.sums)) {
    assertSafeRel(rel);
    if (typeof digest !== "string" || !SHA256_HEX.test(digest.toLowerCase())) {
      throw new Error(`Invalid digest for ${rel} in QEMU release.json.`);
    }
    const full = path.join(realDir, rel);
    if (sha256File(full) !== digest.toLowerCase()) {
      throw new Error(`QEMU bundle checksum mismatch for ${rel}. Rebuild with packaging/qemu/build.sh.`);
    }
  }

  // Verify every relocated dylib is inventoried with component, version, upstream source SHA-256, and binary digest (F104).
  if (!manifest.dylibs || typeof manifest.dylibs !== "object" || Array.isArray(manifest.dylibs)) {
    throw new Error("QEMU release.json is missing dylib inventory. Rebuild with packaging/qemu/build.sh.");
  }
  const actualDylibs = actualFiles.filter((f) => f.endsWith(".dylib") && !f.includes("/")).sort();
  const recordedDylibs = Object.keys(manifest.dylibs).sort();
  if (actualDylibs.length !== recordedDylibs.length || actualDylibs.some((d, i) => d !== recordedDylibs[i])) {
    throw new Error("QEMU bundle dylibs do not match release.json dylib inventory.");
  }
  const sources = JSON.parse(fs.readFileSync(path.join(qemuDir, "dependencies.json"), "utf8"));
  for (const name of actualDylibs) {
    const info = manifest.dylibs[name];
    if (
      !info ||
      typeof info.component !== "string" ||
      !sources[info.component] ||
      ["version", "sourceUrl", "sourceSha256"].some((key) => sources[info.component][key] !== info[key]) ||
      !SHA256_HEX.test(String(info.sourceSha256 ?? "").toLowerCase()) ||
      !SHA256_HEX.test(String(info.originalSha256 ?? "").toLowerCase()) ||
      String(info.sha256 ?? "").toLowerCase() !== manifest.sums[name].toLowerCase()
    ) {
      throw new Error(`QEMU release.json has incomplete or mismatched dylib metadata for ${name}.`);
    }
  }

  // If an explicit dylib pins file is supplied (or packaging/qemu/dylib-pins.json exists), enforce exact version + digests.
  const pinsPath = opts.dylibPinsPath ?? process.env.QEMU_DYLIB_PINS ?? path.join(qemuDir, "dylib-pins.json");
  if (pinsPath && fs.existsSync(pinsPath)) {
    const pins = JSON.parse(fs.readFileSync(pinsPath, "utf8"));
    for (const [name, info] of Object.entries(manifest.dylibs)) {
      const pin = pins[name];
      if (!pin) throw new Error(`Unpinned QEMU dylib ${name} is not listed in ${pinsPath}.`);
      if (pin.version && info.version !== pin.version) {
        throw new Error(`QEMU dylib ${name} version ${info.version} does not match pinned ${pin.version}.`);
      }
      if (pin.sourceSha256 && info.sourceSha256.toLowerCase() !== pin.sourceSha256.toLowerCase()) {
        throw new Error(`QEMU dylib ${name} sourceSha256 does not match pin.`);
      }
      if (pin.originalSha256 && info.originalSha256.toLowerCase() !== pin.originalSha256.toLowerCase()) {
        throw new Error(`QEMU dylib ${name} originalSha256 does not match pin.`);
      }
    }
  }
  return manifest;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  verifyQemuBundle(process.argv[2]);
}
