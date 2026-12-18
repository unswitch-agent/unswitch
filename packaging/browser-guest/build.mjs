// Build an isolated, read-only Alpine Linux + Chromium + playwright-core Gondolin browser VM image.
// Reuses the existing pinned Gondolin source, RSA-verified Alpine 3.23.7 pipeline, and Zig guest helpers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { revision } from "../guest/revision.mjs";
import { populateVerifiedGondolinCache, verifyNoUnexpectedCacheFiles } from "../guest/alpine-verify.mjs";
import { sha256File } from "../../server/guest/build-inputs.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const source = path.resolve(process.env.GONDOLIN_BUILD_SOURCE || path.join(repo, ".cache", "gondolin", revision));
const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
if (!arch || !["linux", "darwin"].includes(process.platform)) {
  throw new Error("Build browser guest image inside Linux, WSL 2, or macOS.");
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
const e2fsDirs =
  process.platform === "darwin"
    ? [
        "/opt/homebrew/opt/e2fsprogs/sbin",
        "/opt/homebrew/opt/e2fsprogs/bin",
        "/usr/local/opt/e2fsprogs/sbin",
        "/usr/local/opt/e2fsprogs/bin",
      ]
    : ["/usr/sbin", "/sbin"];
for (const dir of e2fsDirs) {
  if (!pathDirs.includes(dir) && fs.existsSync(dir)) pathDirs.unshift(dir);
}
const buildEnv = { ...process.env, PATH: pathDirs.join(path.delimiter) };

function resolveZigBinary() {
  const zigRoot = process.env.ZIG_INSTALL_ROOT || path.join(os.homedir(), ".cache", "gondolin", "zig");
  const zigPlatform = `${arch}-${process.platform === "darwin" ? "macos" : "linux"}`;
  const cached = path.join(zigRoot, "0.17.0", zigPlatform, "zig");
  if (isExecutableFile(cached)) return cached;
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "zig");
    if (isExecutableFile(candidate)) return candidate;
  }
  throw new Error("Zig >= 0.17.0 is required to build the browser guest helpers.");
}

const zigBin = resolveZigBinary();
const playwrightPkgDir = path.join(repo, "node_modules", "playwright-core");
if (!fs.existsSync(path.join(playwrightPkgDir, "package.json"))) {
  throw new Error("Missing playwright-core in node_modules. Run `npm install` first.");
}
if (!fs.existsSync(source)) {
  throw new Error("Missing cached Gondolin source checkout. Run `npm run build:guest` first.");
}
const run = (command, args, cwd = source, env = buildEnv) => execFileSync(command, args, { cwd, env, stdio: "inherit" });

const parent = path.join(repo, "server/guest/build-browser");
fs.mkdirSync(parent, { recursive: true });
const out = fs.mkdtempSync(path.join(parent, ".build-"));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-browser-guest-build-"));

try {
  const tree = path.join(scratch, "source");
  fs.mkdirSync(tree);
  const archive = path.join(scratch, "source.tar");
  run("git", ["archive", "--format=tar", "--output=" + archive, revision]);
  run("tar", ["-xf", archive], tree);
  const helperSource = path.join(tree, "guest");
  run("patch", ["-p1", "-i", path.join(repo, "packaging/guest/multi-user-fuse.patch")], helperSource);
  run("patch", ["-p1", "-i", path.join(repo, "packaging/guest/object-ownership.patch")], tree);
  run("patch", ["-p1", "-i", path.join(repo, "packaging/guest/private-sockets.patch")], tree);
  run(zigBin, ["build", "-Dtarget=" + arch + "-linux-musl", "-Doptimize=ReleaseSmall"], helperSource);

  const pkg = path.join(tree, "host/src");
  const initScripts = await import(pathToFileURL(path.join(pkg, "alpine/init-scripts.ts")).href);
  const init = {};
  for (const [name, content] of [["rootfsInit", initScripts.ROOTFS_INIT_SCRIPT], ["initramfsInit", initScripts.INITRAMFS_INIT_SCRIPT]]) {
    init[name] = path.join(scratch, name);
    fs.writeFileSync(init[name], content, { mode: 0o755 });
  }
  const rootInit = initScripts.ROOTFS_INIT_SCRIPT;
  const marker = "# The host's settings when it sends them";
  if (!rootInit.includes(marker)) throw new Error("Review Gondolin network initialization for this revision.");
  // Bind writable /etc/resolv.conf, prepare /run/unswitch-browser, and enable unprivileged userns
  // (where supported by the kernel sysctl) so Chromium's own Linux sandbox activates cleanly.
  const initPatch = [
    "touch /run/resolv.conf",
    "mount -o bind /run/resolv.conf /etc/resolv.conf || exit 1",
    "mkdir -p /run/unswitch-browser && chmod 0755 /run/unswitch-browser",
    "if [ -w /proc/sys/kernel/unprivileged_userns_clone ]; then echo 1 > /proc/sys/kernel/unprivileged_userns_clone || true; fi",
    marker,
  ].join("\n");
  fs.writeFileSync(init.rootfsInit, rootInit.replace(marker, initPatch));

  const empty = path.join(scratch, "empty");
  fs.mkdirSync(empty);
  const resolver = path.join(scratch, "resolv.conf");
  fs.writeFileSync(resolver, "");
  const helpers = path.join(helperSource, "zig-out/bin");

  // Stage minimal playwright-core package without host docs or TypeScript declarations.
  const pwStage = path.join(scratch, "playwright-core");
  fs.cpSync(playwrightPkgDir, pwStage, {
    recursive: true,
    filter: (src) => !src.endsWith(".d.ts") && !src.endsWith(".map"),
  });

  const rootfsPackages = [
    "linux-virt",
    "bash",
    "ca-certificates",
    "nodejs",
    "python3",
    "chromium",
    "nss",
    "nss-tools",
    "freetype",
    "harfbuzz",
    "ttf-freefont",
    "font-noto",
  ];

  const xdgCache = path.join(scratch, "xdg-cache");
  const verifiedCacheDir = path.join(xdgCache, "gondolin", "build");
  const defaultSeedCache = path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "gondolin", "build");
  const verifiedAlpine = await populateVerifiedGondolinCache({
    arch,
    rootfsPackages,
    cacheDir: verifiedCacheDir,
    seedCacheDirs: fs.existsSync(defaultSeedCache) ? [defaultSeedCache] : [],
  });

  const config = {
    arch,
    init,
    distro: "alpine",
    alpine: { version: verifiedAlpine.alpineVersion, rootfsPackages },
    rootfs: { label: "unswitch-browser", sizeMb: 1600 },
    runtimeDefaults: { rootfsMode: "readonly" },
    postBuild: {
      copy: [
        { src: resolver, dest: "/etc/resolv.conf" },
        { src: path.join(repo, "packaging/browser-guest/browser-launcher.py"), dest: "/opt/unswitch/browser-launcher.py" },
        { src: path.join(repo, "packaging/browser-guest/browser-proxy-bridge.mjs"), dest: "/opt/unswitch/browser-proxy-bridge.mjs" },
        { src: path.join(repo, "packaging/browser-guest/browser-worker.mjs"), dest: "/opt/unswitch/browser-worker.mjs" },
        { src: path.join(repo, "packaging/browser-guest/browser-storage.mjs"), dest: "/opt/unswitch/browser-storage.mjs" },
        { src: path.join(repo, "packaging/browser-guest/browser-snapshot.mjs"), dest: "/opt/unswitch/browser-snapshot.mjs" },
        { src: pwStage, dest: "/opt/unswitch/node_modules/playwright-core" },
        ...["/work", "/proxy", "/data", "/dev/shm", "/etc/gondolin"].map((dest) => ({ src: empty, dest })),
      ],
    },
    ...Object.fromEntries(["sandboxd", "sandboxfs", "sandboxssh", "sandboxingress"].map((name) => [name + "Path", path.join(helpers, name)])),
  };

  const spec = path.join(scratch, "image.json");
  fs.writeFileSync(spec, JSON.stringify(config));
  run(
    process.execPath,
    [path.join(repo, "node_modules/@earendil-works/gondolin/dist/bin/gondolin.js"), "build", "--config", spec, "--output", path.join(out, "image")],
    repo,
    { ...buildEnv, XDG_CACHE_HOME: xdgCache },
  );
  verifyNoUnexpectedCacheFiles(verifiedCacheDir, verifiedAlpine.expectedFiles);

  const imageManifestPath = path.join(out, "image/manifest.json");
  const imageManifest = JSON.parse(fs.readFileSync(imageManifestPath, "utf8"));
  if (imageManifest?.config && typeof imageManifest.config === "object") {
    const cfg = imageManifest.config;
    if (cfg.init && typeof cfg.init === "object") {
      for (const k of Object.keys(cfg.init)) cfg.init[k] = path.basename(String(cfg.init[k]));
    }
    if (Array.isArray(cfg.postBuild?.copy)) {
      cfg.postBuild.copy = cfg.postBuild.copy.map((entry) => ({ ...entry, src: path.basename(String(entry.src)) }));
    }
    for (const key of ["sandboxdPath", "sandboxfsPath", "sandboxsshPath", "sandboxingressPath"]) {
      if (typeof cfg[key] === "string") cfg[key] = path.basename(cfg[key]);
    }
    fs.writeFileSync(imageManifestPath, JSON.stringify(imageManifest, null, 2) + "\n");
  }

  const chromiumPkg = verifiedAlpine.apkPackages.find((p) => p.name === "chromium");
  const chromiumVersion = chromiumPkg?.version ?? "unknown";
  const sums = {
    "image/manifest.json": sha256File(imageManifestPath),
  };
  for (const [key, name] of Object.entries(imageManifest.assets ?? {})) {
    sums["image/" + name] = sha256File(path.join(out, "image", String(name)));
    if (imageManifest.checksums?.[key] && imageManifest.checksums[key] !== sums["image/" + name]) {
      throw new Error(`Browser guest asset checksum mismatch for ${name}.`);
    }
  }

  const release = {
    version: 10,
    platform: process.platform,
    arch: process.arch,
    revision,
    chromiumVersion,
    alpine: {
      version: verifiedAlpine.alpineVersion,
      minirootfsSha256: verifiedAlpine.minirootfsSha256,
      libkrunfwVersion: verifiedAlpine.libkrunfwVersion,
      libkrunfwSha256: verifiedAlpine.libkrunfwSha256,
      apkPackages: verifiedAlpine.apkPackages,
    },
    sums,
  };
  fs.writeFileSync(path.join(out, "release.json"), JSON.stringify(release, null, 2) + "\n");

  const target = path.join(parent, process.platform + "-" + process.arch);
  const previous = out + ".previous";
  if (fs.existsSync(target)) fs.renameSync(target, previous);
  try {
    fs.renameSync(out, target);
  } catch (err) {
    if (fs.existsSync(previous)) fs.renameSync(previous, target);
    throw err;
  }
  fs.rmSync(previous, { recursive: true, force: true });
  console.log(`Built browser guest image: ${target} (Chromium ${chromiumVersion})`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(out, { recursive: true, force: true });
}
