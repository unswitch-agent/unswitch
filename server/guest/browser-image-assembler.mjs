// Strictly OFFLINE OS-sandboxed Browser VM image assembler.
// Invoked exclusively by the Vault Broker inside `wrapBrowserBuildCommand` (zero network,
// zero vault/Keychain access, writes allowed ONLY inside `workDir`).
// All Alpine packages, minirootfs, and libkrunfw were downloaded and cryptographically verified
// beforehand by the Broker into `xdgCacheDir`.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { verifyNoUnexpectedCacheFiles } from "../../packaging/guest/alpine-verify.mjs";
import { revision } from "../../packaging/guest/revision.mjs";
import { sha256File } from "./build-inputs.mjs";

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

/** Pure-JS SVR4 newc (`070701`) cpio extractor — works identically on macOS and Linux. */
function extractCpioFile(buf, targetName) {
  const normalizedTarget = targetName.replace(/^\.\//, "");
  let offset = 0;
  while (offset + 110 <= buf.length) {
    const magic = buf.subarray(offset, offset + 6).toString("ascii");
    if (magic !== "070701" && magic !== "070702") {
      throw new Error(`Unexpected cpio magic "${magic}" at offset ${offset}.`);
    }
    const filesize = parseInt(buf.subarray(offset + 54, offset + 62).toString("ascii"), 16);
    const namesize = parseInt(buf.subarray(offset + 94, offset + 102).toString("ascii"), 16);
    if (!Number.isFinite(filesize) || !Number.isFinite(namesize) || namesize <= 0) {
      throw new Error(`Corrupt cpio header at offset ${offset}.`);
    }
    const nameStart = offset + 110;
    const nameEnd = nameStart + namesize;
    if (nameEnd > buf.length) throw new Error("Truncated cpio filename.");
    const rawName = buf.subarray(nameStart, nameEnd).toString("utf8").replace(/\0+$/, "");
    const dataStart = (nameEnd + 3) & ~3;
    const dataEnd = dataStart + filesize;
    if (dataEnd > buf.length) throw new Error(`Truncated cpio entry ${rawName}.`);
    if (rawName === "TRAILER!!!") break;
    if (rawName.replace(/^\.\//, "") === normalizedTarget) {
      return buf.subarray(dataStart, dataEnd);
    }
    offset = (dataEnd + 3) & ~3;
  }
  throw new Error(`Entry "${targetName}" not found in base initramfs.`);
}

function dumpExt4File(debugfsPath, ext4Path, guestPath, destPath) {
  // debugfs parses -R itself and can exit successfully after a usage error.
  // Keep host directories (including macOS "Application Support") out of
  // that command. Both the guest path and output filename are fixed below.
  execFileSync(debugfsPath, ["-R", `dump ${guestPath} ${path.basename(destPath)}`, ext4Path], {
    cwd: path.dirname(destPath),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 4 * 1024 * 1024,
  });
  if (!fs.existsSync(destPath) || fs.statSync(destPath).size === 0) {
    throw new Error(`Failed to extract ${guestPath} from base guest image.`);
  }
}

function runGondolinBuild(gondolinBin, specPath, outputDir, env, onLine) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--disable-sigusr1", "--import", new URL("./offline-downloads.mjs", import.meta.url).href, gondolinBin, "build", "--config", specPath, "--output", outputDir],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let tail = "";
    const handleChunk = (chunk) => {
      const text = chunk.toString("utf8");
      tail = (tail + text).slice(-4096);
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) onLine(trimmed);
      }
    };
    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Browser VM image builder exited (${code ?? signal}): ${tail.trim().slice(-320)}`));
    });
  });
}

async function main() {
  const cfgPath = process.argv[2];
  if (!cfgPath) throw new Error("Missing assembler configuration path.");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));

  const {
    repoRoot,
    baseBundleDir,
    workDir,
    xdgCacheDir,
    outDir,
    arch,
    platform,
    nodeArch,
    alpine,
    rootfsPackages,
    mke2fsPath,
    debugfsPath,
    lz4Path,
  } = cfg;

  const tmpDir = path.join(workDir, "tmp");
  const helpersDir = path.join(workDir, "helpers");
  const initDir = path.join(workDir, "init");
  const emptyDir = path.join(workDir, "empty");
  const pwStage = path.join(workDir, "playwright-core");
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(helpersDir, { recursive: true });
  fs.mkdirSync(initDir, { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const baseRootfs = path.join(baseBundleDir, "image", "rootfs.ext4");
  const baseInitramfs = path.join(baseBundleDir, "image", "initramfs.cpio.lz4");
  if (!fs.existsSync(baseRootfs) || !fs.existsSync(baseInitramfs)) {
    throw new Error("Base Gondolin guest image files are missing.");
  }

  // 1. Extract patched guest daemons and rootfs /init from the verified base guest image.
  emit({ type: "progress", percent: 68, detail: "Preparing guest VM daemons…" });
  for (const name of ["sandboxd", "sandboxfs", "sandboxssh", "sandboxingress"]) {
    const dest = path.join(helpersDir, name);
    dumpExt4File(debugfsPath, baseRootfs, `/usr/bin/${name}`, dest);
    fs.chmodSync(dest, 0o755);
  }

  const rootfsInitPath = path.join(initDir, "rootfsInit");
  dumpExt4File(debugfsPath, baseRootfs, "/init", rootfsInitPath);
  const baseRootInit = fs.readFileSync(rootfsInitPath, "utf8");
  const marker = "# The host's settings when it sends them";
  if (!baseRootInit.includes(marker)) {
    throw new Error("Base guest init script does not match expected Gondolin network marker.");
  }
  const browserInitExtra = [
    "mkdir -p /run/unswitch-browser && chmod 0755 /run/unswitch-browser",
    "if [ -w /proc/sys/kernel/unprivileged_userns_clone ]; then echo 1 > /proc/sys/kernel/unprivileged_userns_clone || true; fi",
    marker,
  ].join("\n");
  fs.writeFileSync(rootfsInitPath, baseRootInit.replace(marker, browserInitExtra), { mode: 0o755 });

  // 2. Extract patched initramfs /init from base initramfs.cpio.lz4.
  emit({ type: "progress", percent: 71, detail: "Preparing guest boot loader…" });
  const cpioBytes = execFileSync(lz4Path, ["-dc", baseInitramfs], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  const initramfsInitBytes = extractCpioFile(cpioBytes, "init");
  const initramfsInitPath = path.join(initDir, "initramfsInit");
  fs.writeFileSync(initramfsInitPath, initramfsInitBytes, { mode: 0o755 });

  // 3. Stage playwright-core (without TypeScript declarations or source maps).
  emit({ type: "progress", percent: 74, detail: "Staging Playwright runtime…" });
  const playwrightPkgDir = path.join(repoRoot, "node_modules", "playwright-core");
  if (!fs.existsSync(path.join(playwrightPkgDir, "package.json"))) {
    throw new Error("Bundled playwright-core runtime is missing.");
  }
  fs.cpSync(playwrightPkgDir, pwStage, {
    recursive: true,
    filter: (src) => !src.endsWith(".d.ts") && !src.endsWith(".map"),
  });

  const resolverPath = path.join(workDir, "resolv.conf");
  fs.writeFileSync(resolverPath, "");

  const gondolinConfig = {
    arch,
    init: { rootfsInit: rootfsInitPath, initramfsInit: initramfsInitPath },
    distro: "alpine",
    alpine: { version: alpine.version, rootfsPackages },
    rootfs: { label: "unswitch-browser", sizeMb: 1600 },
    runtimeDefaults: { rootfsMode: "readonly" },
    postBuild: {
      copy: [
        { src: resolverPath, dest: "/etc/resolv.conf" },
        { src: path.join(repoRoot, "packaging/browser-guest/browser-launcher.py"), dest: "/opt/unswitch/browser-launcher.py" },
        { src: path.join(repoRoot, "packaging/browser-guest/browser-proxy-bridge.mjs"), dest: "/opt/unswitch/browser-proxy-bridge.mjs" },
        { src: path.join(repoRoot, "packaging/browser-guest/browser-worker.mjs"), dest: "/opt/unswitch/browser-worker.mjs" },
        { src: path.join(repoRoot, "packaging/browser-guest/browser-storage.mjs"), dest: "/opt/unswitch/browser-storage.mjs" },
        { src: path.join(repoRoot, "packaging/browser-guest/browser-snapshot.mjs"), dest: "/opt/unswitch/browser-snapshot.mjs" },
        { src: pwStage, dest: "/opt/unswitch/node_modules/playwright-core" },
        ...["/work", "/proxy", "/data", "/dev/shm", "/etc/gondolin"].map((dest) => ({ src: emptyDir, dest })),
      ],
    },
    sandboxdPath: path.join(helpersDir, "sandboxd"),
    sandboxfsPath: path.join(helpersDir, "sandboxfs"),
    sandboxsshPath: path.join(helpersDir, "sandboxssh"),
    sandboxingressPath: path.join(helpersDir, "sandboxingress"),
  };

  const specPath = path.join(workDir, "image.json");
  fs.writeFileSync(specPath, JSON.stringify(gondolinConfig));

  const pathDirs = [
    ...new Set([
      path.dirname(mke2fsPath),
      path.dirname(debugfsPath),
      path.dirname(lz4Path),
      "/usr/sbin",
      "/sbin",
      "/usr/bin",
      "/bin",
    ]),
  ];
  const buildEnv = {
    LANG: "C",
    PATH: pathDirs.join(path.delimiter),
    HOME: tmpDir,
    TMPDIR: tmpDir,
    XDG_CACHE_HOME: xdgCacheDir,
  };

  emit({ type: "progress", percent: 76, detail: "Building read-only Chromium rootfs…" });
  const gondolinBin = path.join(repoRoot, "node_modules/@earendil-works/gondolin/dist/bin/gondolin.js");
  let lastPercent = 76;
  await runGondolinBuild(gondolinBin, specPath, path.join(outDir, "image"), buildEnv, (line) => {
    if (line.includes("Creating ext4") || line.includes("rootfs")) {
      lastPercent = Math.max(lastPercent, 84);
      emit({ type: "progress", percent: lastPercent, detail: "Formatting read-only Chromium filesystem…" });
    } else if (line.includes("initramfs")) {
      lastPercent = Math.max(lastPercent, 87);
      emit({ type: "progress", percent: lastPercent, detail: "Compressing VM boot initramfs…" });
    } else if (line.includes("libkrunfw") || line.includes("Copying assets")) {
      lastPercent = Math.max(lastPercent, 89);
      emit({ type: "progress", percent: lastPercent, detail: "Finalizing VM kernel and assets…" });
    }
  });

  const unpacked = execFileSync(lz4Path, ["-dc", path.join(outDir, "image", "initramfs.cpio.lz4")], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
  extractCpioFile(unpacked, "init");

  // 4. Verify Gondolin did not create or pull any unexpected cache files.
  emit({ type: "progress", percent: 91, detail: "Auditing verified package cache…" });
  verifyNoUnexpectedCacheFiles(path.join(xdgCacheDir, "gondolin", "build"), new Set(alpine.expectedFiles));

  // 5. Strip temp host paths from image/manifest.json and compute release SHA-256 sums.
  emit({ type: "progress", percent: 93, detail: "Computing cryptographic image checksums…" });
  const imageManifestPath = path.join(outDir, "image", "manifest.json");
  const imageManifest = JSON.parse(fs.readFileSync(imageManifestPath, "utf8"));
  if (imageManifest?.config && typeof imageManifest.config === "object") {
    const c = imageManifest.config;
    if (c.init && typeof c.init === "object") {
      for (const k of Object.keys(c.init)) c.init[k] = path.basename(String(c.init[k]));
    }
    if (Array.isArray(c.postBuild?.copy)) {
      c.postBuild.copy = c.postBuild.copy.map((entry) => ({ ...entry, src: path.basename(String(entry.src)) }));
    }
    for (const key of ["sandboxdPath", "sandboxfsPath", "sandboxsshPath", "sandboxingressPath"]) {
      if (typeof c[key] === "string") c[key] = path.basename(c[key]);
    }
    fs.writeFileSync(imageManifestPath, JSON.stringify(imageManifest, null, 2) + "\n");
  }

  const chromiumPkg = alpine.apkPackages.find((p) => p.name === "chromium");
  const chromiumVersion = chromiumPkg?.version ?? "unknown";
  const sums = { "image/manifest.json": sha256File(imageManifestPath) };
  for (const [key, name] of Object.entries(imageManifest.assets ?? {})) {
    sums["image/" + name] = sha256File(path.join(outDir, "image", String(name)));
    if (imageManifest.checksums?.[key] && imageManifest.checksums[key] !== sums["image/" + name]) {
      throw new Error(`Browser guest asset checksum mismatch for ${name}.`);
    }
  }

  const release = {
    version: 12,
    platform,
    arch: nodeArch,
    revision,
    chromiumVersion,
    alpine: {
      version: alpine.version,
      minirootfsSha256: alpine.minirootfsSha256,
      libkrunfwVersion: alpine.libkrunfwVersion,
      libkrunfwSha256: alpine.libkrunfwSha256,
      apkPackages: alpine.apkPackages,
    },
    sums,
  };
  fs.writeFileSync(path.join(outDir, "release.json"), JSON.stringify(release, null, 2) + "\n");
  emit({ type: "done", chromiumVersion });
}

main().catch((err) => {
  process.stderr.write((err instanceof Error ? err.message : String(err)) + "\n");
  process.exit(1);
});
