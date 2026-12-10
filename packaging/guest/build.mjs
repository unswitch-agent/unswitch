// Build on macOS or Linux (including the dedicated WSL build distribution).
// The SDK, daemon and guest helpers must implement the same commit-on-close protocol.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

import { revision } from "./revision.mjs";
import { populateVerifiedGondolinCache, verifyNoUnexpectedCacheFiles } from "./alpine-verify.mjs";
import { computeGuestSourceHashes, sha256File } from "../../server/guest/build-inputs.mjs";
const repo = fileURLToPath(new URL("../../", import.meta.url));
const source = path.resolve(process.env.GONDOLIN_BUILD_SOURCE || path.join(repo, ".cache", "gondolin", revision));
const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
if (!arch || !["linux", "darwin"].includes(process.platform)) throw new Error("Build inside Linux, WSL 2, or macOS.");
function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
const cargoBinDir = path.join(os.homedir(), ".cargo", "bin");
if (fs.existsSync(cargoBinDir) && !pathDirs.includes(cargoBinDir)) {
  pathDirs.unshift(cargoBinDir);
}
if (process.platform === "linux") {
  for (const sbinDir of ["/usr/sbin", "/sbin"]) {
    if (
      !pathDirs.includes(sbinDir) &&
      (isExecutableFile(path.join(sbinDir, "mke2fs")) || isExecutableFile(path.join(sbinDir, "mkfs.ext4")))
    ) {
      pathDirs.push(sbinDir);
    }
  }
}
const buildEnv = { ...process.env, PATH: pathDirs.join(path.delimiter) };
function hasCommand(cmd, extraDirs = []) {
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (dir && isExecutableFile(path.join(dir, cmd))) return true;
  }
  return false;
}
function readCommandVersion(cmd, args = ["--version"]) {
  try {
    return execFileSync(cmd, args, { env: buildEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}
function versionAtLeast(versionText, reqMajor, reqMinor) {
  const m = /(\d+)\.(\d+)/.exec(versionText || "");
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > reqMajor || (major === reqMajor && minor >= reqMinor);
}
function resolveZigBinary() {
  const zigRoot = process.env.ZIG_INSTALL_ROOT || path.join(os.homedir(), ".cache", "gondolin", "zig");
  const zigPlatform = `${arch}-${process.platform === "darwin" ? "macos" : "linux"}`;
  const cached = path.join(zigRoot, "0.17.0", zigPlatform, "zig");
  if (isExecutableFile(cached)) {
    const cachedVer = readCommandVersion(cached, ["version"]);
    if (!cachedVer || versionAtLeast(cachedVer, 0, 17)) return { bin: cached, foundVersion: cachedVer };
  }
  if (hasCommand("zig")) {
    const sysVer = readCommandVersion("zig", ["version"]);
    if (versionAtLeast(sysVer, 0, 17)) return { bin: "zig", foundVersion: sysVer };
    return { bin: null, foundVersion: sysVer };
  }
  return { bin: null, foundVersion: "" };
}
const e2fsDirs =
  process.platform === "darwin"
    ? [
        "/opt/homebrew/opt/e2fsprogs/sbin",
        "/opt/homebrew/opt/e2fsprogs/bin",
        "/usr/local/opt/e2fsprogs/sbin",
        "/usr/local/opt/e2fsprogs/bin",
      ]
    : ["/usr/sbin", "/sbin"];
const missingTools = ["git", "tar", "patch", "cpio", "lz4"].filter((t) => !hasCommand(t));
if (
  (!hasCommand("mke2fs", e2fsDirs) && !hasCommand("mkfs.ext4", e2fsDirs)) ||
  !hasCommand("debugfs", e2fsDirs)
) {
  missingTools.push("e2fsprogs (mke2fs/debugfs)");
}
if (!hasCommand("cc") && !hasCommand("gcc") && !hasCommand("clang")) {
  missingTools.push("C compiler (cc/gcc/clang)");
}
if (!hasCommand("cargo") || !hasCommand("rustc")) {
  missingTools.push("cargo/rustc (>= 1.85)");
} else {
  const rustcVer = readCommandVersion("rustc", ["--version"]);
  if (!versionAtLeast(rustcVer, 1, 85)) {
    missingTools.push(`rustc >= 1.85 (found ${rustcVer || "unknown"})`);
  }
}
const zigResolved = resolveZigBinary();
const zigBin = zigResolved.bin;
if (!zigBin) {
  missingTools.push(zigResolved.foundVersion ? `zig >= 0.17.0 (found ${zigResolved.foundVersion})` : "zig (>= 0.17.0)");
}
if (missingTools.length > 0) {
  let installHint;
  if (process.platform === "darwin") {
    installHint =
      "Install missing tools on macOS with `brew install e2fsprogs lz4 rust` and re-run `sh ./install.sh --local-repo .` " +
      "(or install Zig 0.17.0 via Gondolin's scripts/install-zig.sh).";
  } else if (hasCommand("pacman")) {
    installHint =
      "On Arch/Omarchy Linux, run `sh ./install.sh --local-repo .` to install missing dependencies automatically, " +
      "or run `sudo pacman -S --needed base-devel git tar patch cpio lz4 e2fsprogs rust` and install Zig 0.17.0 via Gondolin's scripts/install-zig.sh.";
  } else if (hasCommand("apt-get")) {
    installHint =
      "On Debian/Ubuntu, run `sh ./install.sh --local-repo .` to install missing dependencies automatically, " +
      "or run `sudo apt-get install -y build-essential git tar patch cpio lz4 e2fsprogs rustup && rustup toolchain install 1.95.0 --profile minimal` and install Zig 0.17.0 via Gondolin's scripts/install-zig.sh.";
  } else if (hasCommand("dnf")) {
    installHint =
      "On Fedora, run `sh ./install.sh --local-repo .` to install missing dependencies automatically, " +
      "or run `sudo dnf install -y gcc gcc-c++ make git tar patch cpio lz4 e2fsprogs rust cargo` and install Zig 0.17.0 via Gondolin's scripts/install-zig.sh.";
  } else {
    installHint =
      "Run `sh ./install.sh --local-repo .` to install missing dependencies automatically, or install Git, tar, patch, cpio, lz4, e2fsprogs, a C compiler, Rust >= 1.85, and Zig 0.17.0.";
  }
  throw new Error(`Missing required guest build tool(s): ${missingTools.join(", ")}. ${installHint}`);
}
function run(command, args, cwd = source, env = buildEnv) { execFileSync(command, args, { cwd, env, stdio: "inherit" }); }
if (!fs.existsSync(source)) {
  fs.mkdirSync(source, { recursive: true });
  run("git", ["init", "--quiet"]);
  run("git", ["fetch", "--depth", "1", "https://github.com/earendil-works/gondolin.git", revision]);
  run("git", ["checkout", "--detach", "--quiet", revision]);
}
if (execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim() !== revision) throw new Error("Unexpected Gondolin source revision.");
run("git", ["diff", "--exit-code", "HEAD"]);

const parent = path.join(repo, "server/guest/build");
fs.mkdirSync(parent, { recursive: true });
const out = fs.mkdtempSync(path.join(parent, ".build-"));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-gondolin-build-"));
try {
  // Build only tracked source from the locked commit, including in developer checkouts.
  const tree = path.join(scratch, "source");
  fs.mkdirSync(tree);
  const archive = path.join(scratch, "source.tar");
  run("git", ["archive", "--format=tar", "--output=" + archive, revision]);
  run("tar", ["-xf", archive], tree);
  const helperSource = path.join(tree, "guest");
  run("patch", ["-p1", "-i", path.join(repo, "packaging/guest/multi-user-fuse.patch")], helperSource);
  run("patch", ["-p1", "-i", path.join(repo, "packaging/guest/object-ownership.patch")], tree);
  run("patch", ["-p1", "-i", path.join(repo, "packaging/guest/private-sockets.patch")], tree);
  const targetDir = path.join(source, "native/target");
  run("cargo", ["build", "--locked", "--release", "--no-default-features", "-p", "gondolind", "--target-dir", targetDir], path.join(tree, "native"));
  run(zigBin, ["build", "-Dtarget=" + arch + "-linux-musl", "-Doptimize=ReleaseSmall"], helperSource);
  const pkg = path.join(tree, "host/src");
  await build({ stdin: { contents: 'export { VM, createObjectMount } from "./index.ts"', resolveDir: pkg },
    nodePaths: [path.join(repo, "node_modules")], platform: "node", format: "esm", target: "node22", bundle: true,
    banner: { js: 'import { createRequire as __makeRequire } from "node:module"; const require = __makeRequire(import.meta.url);' },
    outfile: path.join(out, "sdk.mjs") });
  // Stop Node's CommonJS package-scope lookup at the signed distribution.
  fs.writeFileSync(path.join(out, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const vendored = "vendored-node-vfs";
  fs.cpSync(path.join(pkg, "vfs/node", vendored), path.join(out, vendored), { recursive: true });
  const vfsFiles = fs.readdirSync(path.join(out, vendored), { recursive: true }).map(n => path.join(vendored, n)).filter(n => fs.statSync(path.join(out, n)).isFile());
  const pi = path.join(scratch, "pi.mjs");
  await build({ entryPoints: [path.join(repo, "server/engine/pi-worker.mjs")], outfile: pi, bundle: true, platform: "node", format: "esm", target: "node22" });
  const empty = path.join(scratch, "empty");
  fs.mkdirSync(empty);
  const initScripts = await import(pathToFileURL(path.join(pkg, "alpine/init-scripts.ts")).href);
  const init = {};
  for (const [name, content] of [["rootfsInit", initScripts.ROOTFS_INIT_SCRIPT], ["initramfsInit", initScripts.INITRAMFS_INIT_SCRIPT]]) {
    init[name] = path.join(scratch, name);
    fs.writeFileSync(init[name], content, { mode: 0o755 });
  }
  // Gondolin configures the synthetic resolver at boot. Bind a writable guest-only
  // file before network setup so the root image itself can stay read-only.
  const rootInit = initScripts.ROOTFS_INIT_SCRIPT;
  const marker = "# The host's settings when it sends them";
  if (!rootInit.includes(marker)) throw new Error("Review Gondolin network initialization for this revision.");
  fs.writeFileSync(init.rootfsInit, rootInit.replace(marker, "touch /run/resolv.conf\nmount -o bind /run/resolv.conf /etc/resolv.conf || exit 1\n" + marker));
  const helpers = path.join(helperSource, "zig-out/bin");
  const resolver = path.join(scratch, "resolv.conf");
  fs.writeFileSync(resolver, "");
  const rootfsPackages = ["linux-virt", "bash", "ca-certificates", "curl", "nodejs", "npm", "python3", "py3-pip", "build-base"];
  // Populate a fresh isolated cache strictly from SHA-256-pinned minirootfs/libkrunfw and RSA-verified Alpine packages (F103).
  const xdgCache = path.join(scratch, "xdg-cache");
  const verifiedCacheDir = path.join(xdgCache, "gondolin", "build");
  const defaultSeedCache = path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "gondolin", "build");
  const verifiedAlpine = await populateVerifiedGondolinCache({
    arch,
    rootfsPackages,
    cacheDir: verifiedCacheDir,
    seedCacheDirs: fs.existsSync(defaultSeedCache) ? [defaultSeedCache] : [],
  });
  const config = { arch, init, distro: "alpine", alpine: { version: verifiedAlpine.alpineVersion, rootfsPackages },
    rootfs: { label: "unswitch", sizeMb: 896 }, runtimeDefaults: { rootfsMode: "readonly" },
    postBuild: { copy: [{ src: resolver, dest: "/etc/resolv.conf" }, { src: pi, dest: "/opt/unswitch/pi.mjs" }, { src: path.join(repo, "packaging/guest/worker.py"), dest: "/opt/unswitch/worker.py" },
      ...["/work", "/agent", "/shared", "/data", "/etc/gondolin"].map(dest => ({ src: empty, dest }))] },
    ...Object.fromEntries(["sandboxd", "sandboxfs", "sandboxssh", "sandboxingress"].map(name => [name + "Path", path.join(helpers, name)])) };
  const spec = path.join(scratch, "image.json");
  fs.writeFileSync(spec, JSON.stringify(config));
  run(
    process.execPath,
    [path.join(repo, "node_modules/@earendil-works/gondolin/dist/bin/gondolin.js"), "build", "--config", spec, "--output", path.join(out, "image")],
    repo,
    { ...buildEnv, XDG_CACHE_HOME: xdgCache },
  );
  verifyNoUnexpectedCacheFiles(verifiedCacheDir, verifiedAlpine.expectedFiles);
  // Strip local builder host paths (e.g. /Users/... or temp build dirs) from image/manifest.json before hashing.
  const imageManifestPath = path.join(out, "image/manifest.json");
  const imageManifest = JSON.parse(fs.readFileSync(imageManifestPath, "utf8"));
  if (imageManifest && typeof imageManifest === "object" && imageManifest.config && typeof imageManifest.config === "object") {
    const cfg = imageManifest.config;
    if (cfg.init && typeof cfg.init === "object") {
      for (const k of Object.keys(cfg.init)) cfg.init[k] = path.basename(String(cfg.init[k]));
    }
    if (Array.isArray(cfg.postBuild?.copy)) {
      cfg.postBuild.copy = cfg.postBuild.copy.map(entry => ({ ...entry, src: path.basename(String(entry.src)) }));
    }
    for (const key of ["sandboxdPath", "sandboxfsPath", "sandboxsshPath", "sandboxingressPath"]) {
      if (typeof cfg[key] === "string") cfg[key] = path.basename(cfg[key]);
    }
    fs.writeFileSync(imageManifestPath, JSON.stringify(imageManifest, null, 2) + "\n");
  }
  fs.copyFileSync(path.join(source, "native/target/release/gondolind"), path.join(out, "gondolind"));
  fs.copyFileSync(path.join(source, "LICENSE"), path.join(out, "Gondolin-LICENSE"));
  fs.copyFileSync(path.join(repo, "server/guest/controller.mjs"), path.join(out, "controller.mjs"));
  fs.copyFileSync(path.join(repo, "server/workers/framing.mjs"), path.join(out, "framing.mjs"));
  // Record source + bundled-npm lockfile hashes via shared build-inputs.mjs so verifyGuestBundle detects drift (F16).
  const sources = computeGuestSourceHashes(repo);
  const sums = {};
  for (const name of ["controller.mjs", "framing.mjs", "gondolind", "sdk.mjs", "package.json", "image/manifest.json", ...vfsFiles]) {
    sums[name] = sha256File(path.join(out, name));
  }
  const alpine = {
    version: verifiedAlpine.alpineVersion,
    minirootfsSha256: verifiedAlpine.minirootfsSha256,
    libkrunfwVersion: verifiedAlpine.libkrunfwVersion,
    libkrunfwSha256: verifiedAlpine.libkrunfwSha256,
    apkPackages: verifiedAlpine.apkPackages,
  };
  fs.writeFileSync(
    path.join(out, "release.json"),
    JSON.stringify({ platform: process.platform, arch: process.arch, revision, alpine, sources, sums }, null, 2),
  );
  const target = path.join(parent, process.platform + "-" + process.arch);
  const previous = out + ".previous";
  if (fs.existsSync(target)) fs.renameSync(target, previous);
  try { fs.renameSync(out, target); } catch (err) { if (fs.existsSync(previous)) fs.renameSync(previous, target); throw err; }
  fs.rmSync(previous, { recursive: true, force: true });
  console.log("Built " + target);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(out, { recursive: true, force: true });
}
