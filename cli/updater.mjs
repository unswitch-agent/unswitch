// Self-updater and release verification helpers for `unswitch update`.
// Never makes background network requests; runs only when explicitly invoked by the user.
import childProcess, { spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyReleaseManifest } from "../shared/release-signature.mjs";
import { CUDA_ASSET, nvidiaCard, stageCudaRunner } from "./cuda-runner.mjs";
import { pinnedNode, updateShim } from "./node-runtime.mjs";
import { assertSeparateInstall, requireStorageReader, updateSourceCheckout, releaseAssets, publishRelease, pruneReleases, swapRuntime } from "./release-install.mjs";
import { verifyQemuBundle } from "../server/guest/verify-qemu.mjs";
import {
  DEFAULT_MANIFEST_URL,
  RELEASE_REPO,
  RELEASES_PAGE_URL,
  assertAllowedReleaseUrl,
  compareSemver,
  isValidReleaseVersion,
  parseSha256Sums,
  platformReleaseAssets,
} from "../shared/release-policy.mjs";
import { assertSafeTarArchive } from "../shared/tar-safety.mjs";
import { supportsNode } from "../shared/node-support.mjs";

export {
  DEFAULT_MANIFEST_URL,
  RELEASES_PAGE_URL,
  assertSafeTarArchive,
  compareSemver,
  parseSha256Sums,
  platformReleaseAssets,
};

const SHA256_RE = /^[a-f0-9]{64}$/i;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;

export function sha256FileHex(filePath) {
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export function verifyFileSha256(filePath, expectedHex) {
  if (!SHA256_RE.test(expectedHex)) throw new Error("Invalid expected SHA-256 digest.");
  const actual = sha256FileHex(filePath).toLowerCase();
  const expected = expectedHex.toLowerCase();
  if (!timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(expected, "utf8"))) {
    throw new Error(`SHA-256 verification failed for ${path.basename(filePath)} (expected ${expected}, got ${actual}).`);
  }
  return actual;
}

function assertNodeUrl(url) {
  if (new URL(url).origin !== "https://nodejs.org") throw new Error("Disallowed Node.js download origin.");
}

async function fetchChecked(url, fetchImpl, allowLoopbackForTest = false, signal, assertUrl = assertAllowedReleaseUrl) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    assertUrl(current, allowLoopbackForTest);
    const hopSignal = signal ?? AbortSignal.timeout(DOWNLOAD_IDLE_TIMEOUT_MS);
    const res = await fetchImpl(current, {
      redirect: "manual",
      headers: { Accept: "application/json, text/plain, */*", "User-Agent": "unswitch-updater" },
      signal: hopSignal,
    });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next) throw new Error(`Redirect missing Location from ${current}`);
      current = new URL(next, current).href;
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects while fetching release asset.");
}

export async function downloadCheckedToFile(url, destPath, fetchImpl, allowLoopbackForTest = false, idleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS, assertUrl) {
  const controller = new AbortController();
  let timer = null;
  const resetIdle = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(new Error(`Timed out after ${Math.round(idleTimeoutMs / 1000)}s of download inactivity.`));
    }, idleTimeoutMs);
    timer.unref?.();
  };
  resetIdle();
  try {
    const res = await fetchChecked(url, fetchImpl, allowLoopbackForTest, controller.signal, assertUrl);
    if (!res.ok) throw new Error(`Failed to download ${path.basename(destPath)} (HTTP ${res.status})`);
    resetIdle();
    const fd = fs.openSync(destPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
    try {
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetIdle();
          if (value && value.byteLength > 0) {
            fs.writeSync(fd, value, 0, value.byteLength);
          }
        }
      } else {
        const bytes = Buffer.from(await res.arrayBuffer());
        resetIdle();
        fs.writeSync(fd, bytes, 0, bytes.length);
      }
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function checkForUpdate(options) {
  return fetchManifest(options);
}

async function fetchManifest({
  currentVersion,
  manifestUrl = DEFAULT_MANIFEST_URL,
  requestedVersion,
  fetchImpl = globalThis.fetch,
  allowLoopbackForTest = false,
} = {}) {
  const res = await fetchChecked(manifestUrl, fetchImpl, allowLoopbackForTest);
  if (!res.ok) {
    throw new Error(`Release check failed with HTTP ${res.status}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const signatureUrl = new URL(manifestUrl);
  signatureUrl.pathname += ".sig";
  const sig = await fetchChecked(signatureUrl.href, fetchImpl, allowLoopbackForTest);
  if (!sig.ok) throw new Error(`Failed to fetch release manifest signature (HTTP ${sig.status})`);
  const manifest = verifyReleaseManifest(bytes, Buffer.from(await sig.arrayBuffer()), requestedVersion);
  const latestVersion = manifest.version;
  const normalizedCurrent = String(currentVersion ?? "0.0.0").replace(/^v/, "").trim();
  const updateAvailable = compareSemver(normalizedCurrent, latestVersion) < 0;
  const check = {
    currentVersion: normalizedCurrent,
    latestVersion,
    updateAvailable,
    manifest,
    releaseUrl: `${RELEASES_PAGE_URL}/tag/${manifest.tag}`,
  };
  return check;
}

/**
 * Adds the local model program for NVIDIA cards to a staged release, on a computer with a card that can use it.
 * Models run on the processor without it, so a problem here is reported and never stops the installation.
 */
export async function addCudaRunner({
  stageDir,
  installRoot,
  manifestBaseUrl,
  version,
  release,
  fetchImpl = globalThis.fetch,
  allowLoopbackForTest = false,
  platform = process.platform,
  arch = process.arch,
  nvidiaTools,
}) {
  if (platform !== "linux" || arch !== "x64" || process.env.UNSWITCH_SKIP_GPU === "1") return "skipped";
  const card = nvidiaCard(nvidiaTools);
  if (card === "none") return "skipped";
  if (card === "old") {
    console.log("==> Local models will run on the processor. The graphics card needs a GTX 16, RTX 20 or newer model and NVIDIA driver 580 or newer.");
    return "skipped";
  }
  try {
    const base = manifestBaseUrl.replace(/\/$/, "");
    const { manifest, sumsText } = release ?? await fetchRelease(base, version, { fetchImpl, allowLoopbackForTest });
    const [asset] = releaseAssets(manifest, sumsText, platform, arch, false, [CUDA_ASSET]);
    if (!asset) return "skipped";
    const result = await stageCudaRunner({
      stageDir,
      installRoot,
      sha256: asset.sha256,
      download: async (file) => {
        console.log(`==> Downloading ${asset.file} for your NVIDIA graphics card (about 570 MB). This can take several minutes.`);
        await downloadCheckedToFile(`${base}/${asset.file}`, file, fetchImpl, allowLoopbackForTest);
        verifyFileSha256(file, asset.sha256);
      },
    });
    console.log("==> Local models can use your NVIDIA graphics card.");
    return result;
  } catch (err) {
    console.warn(`Warning: could not add NVIDIA graphics card support, so local models will run on the processor. Run setup again to retry. ${err instanceof Error ? err.message : err}`);
    return "failed";
  }
}

async function fetchRelease(base, version, options) {
  const { manifest } = await fetchManifest({ ...options, requestedVersion: version, manifestUrl: `${base}/release-manifest.json` });
  const sums = await fetchChecked(`${base}/SHA256SUMS.txt`, options.fetchImpl, options.allowLoopbackForTest);
  if (!sums.ok) throw new Error(`Failed to fetch SHA256SUMS.txt (HTTP ${sums.status})`);
  return { manifest, sumsText: await sums.text() };
}

function listAndExtractTar(archivePath, destDir) {
  assertSafeTarArchive(archivePath);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
  childProcess.execFileSync("tar", ["-xzf", archivePath, "-C", destDir], { stdio: "inherit" });
}

/** The Node.js that `app` pins. Releases before v0.1.1 name no supported versions and get what this updater came with. */
function nodePins(app, installedPins) {
  const file = path.join(app, "packaging", "toolchain-pins.json");
  const pins = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).node : null;
  return pins?.minimums ? pins : installedPins;
}

function requireCompatibleRuntime(pins, nodeBin) {
  const actual = childProcess.execFileSync(nodeBin, ["--version"], { encoding: "utf8" }).trim();
  if (!pins?.minimums || !supportsNode(actual, pins.minimums)) {
    throw new Error("The installed Node.js version is unsupported. Run the verified installer to upgrade the runtime.");
  }
}

/** Runs npm on `nodeBin`, so native modules are installed for the Node.js that loads them. */
function runNpm(nodeBin, cwd, ...args) {
  const dir = path.dirname(nodeBin);
  const name = process.platform === "win32" ? "npm.cmd" : "npm";
  const npm = path.join(dir, name);
  childProcess.execFileSync(fs.existsSync(npm) ? npm : name, args, {
    cwd,
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`, ONNXRUNTIME_NODE_INSTALL_CUDA: "skip" },
    stdio: "inherit",
  });
}

/**
 * Installs or updates Unswitch from verified GitHub release tarballs or `--from-source`.
 */
export async function performUpdate({
  installRoot,
  currentVersion = "0.0.0",
  version,
  fromSource = false,
  force = false,
  manifestBaseUrl,
  fetchImpl = globalThis.fetch,
  allowLoopbackForTest = false,
  platform = process.platform,
  arch = process.arch,
  nodeBin = process.execPath,
  skipNpmInstall = false,
  skipIconRefresh = false,
  shim,
  managedWsl,
  nvidiaTools,
  onBeforePublish,
} = {}) {
  if (!installRoot) throw new Error("installRoot is required.");
  assertSeparateInstall(installRoot);
  if (version && !isValidReleaseVersion(version)) {
    throw new Error(`Invalid target version: ${version}`);
  }

  // Capture the current policy before a source checkout can replace it with an older pin format.
  const installedPins = JSON.parse(fs.readFileSync(new URL("../packaging/toolchain-pins.json", import.meta.url), "utf8")).node;
  const isManagedWslRuntime =
    managedWsl ??
    (process.env.UNSWITCH_WSL_HOST === "1" ||
      (platform === "linux" && path.resolve(installRoot) === "/opt/unswitch/app" && fs.existsSync("/opt/unswitch/guest")));

  // The Windows installer keeps the pinned Node.js of its WSL distribution up to date, outside this installation.
  const prepareNode = (pins, workDir) => isManagedWslRuntime ? { nodeBin, staged: null } : pinnedNode({
    installRoot, pins, platform, arch, workDir,
    download: async (url, file, sha256) => {
      await downloadCheckedToFile(url, file, fetchImpl, false, undefined, assertNodeUrl);
      verifyFileSha256(file, sha256);
    },
  });
  const refreshLaunchers = (appRoot) => {
    if (shim) updateShim(shim, installRoot);
    if (!skipIconRefresh && !isManagedWslRuntime) refreshInstalledIcon(appRoot, installRoot, platform);
  };
  const releasesDir = path.join(installRoot, "releases");

  if (fromSource) {
    const srcDir = path.join(installRoot, "src");
    const installed = fs.existsSync(path.join(srcDir, ".git"));
    const repoDir = installed ? srcDir : path.resolve(fileURLToPath(new URL("..", import.meta.url)));
    if (!fs.existsSync(path.join(repoDir, ".git"))) {
      throw new Error(`No git checkout found at ${repoDir} for --from-source update.`);
    }
    assertSeparateInstall(repoDir);
    childProcess.execFileSync("git", ["fetch", "--tags"], { cwd: repoDir, stdio: "inherit" });
    if (onBeforePublish) await onBeforePublish();
    updateSourceCheckout(childProcess.execFileSync, repoDir, version);
    requireStorageReader(repoDir);
    const pins = nodePins(repoDir, installedPins);
    const build = (node) => {
      requireCompatibleRuntime(pins, node);
      runNpm(node, repoDir, "ci");
      runNpm(node, repoDir, "run", "build:guest");
      runNpm(node, repoDir, "run", "build");
    };
    if (installed) {
      fs.mkdirSync(releasesDir, { recursive: true, mode: 0o755 });
      const workDir = fs.mkdtempSync(path.join(releasesDir, ".download-"));
      try {
        const node = await prepareNode(pins, workDir);
        build(node.nodeBin);
        swapRuntime(installRoot, { node: node.staged }).finish();
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    } else {
      // A checkout somewhere else belongs to a developer, who chooses its Node.js.
      build(nodeBin);
    }
    refreshLaunchers(repoDir);
    return { ok: true, mode: "source", repoDir, updated: true };
  }

  const tag = version ? (version.startsWith("v") ? version : `v${version}`) : null;
  const baseUrl = manifestBaseUrl
    ? manifestBaseUrl.replace(/\/$/, "")
    : tag
      ? `https://github.com/${RELEASE_REPO}/releases/download/${tag}`
      : `https://github.com/${RELEASE_REPO}/releases/latest/download`;

  const check = await fetchManifest({
    requestedVersion: tag,
    currentVersion,
    manifestUrl: `${baseUrl}/release-manifest.json`,
    fetchImpl,
    allowLoopbackForTest,
  });

  if (!tag && compareSemver(check.latestVersion, check.currentVersion) < 0) {
    throw new Error("Refusing to downgrade Unswitch from the latest feed. Specify a version explicitly.");
  }
  if (!force && !tag && !check.updateAvailable) {
    return { ok: true, updated: false, currentVersion: check.currentVersion, latestVersion: check.latestVersion };
  }

  const assetBase = manifestBaseUrl ? baseUrl : `${RELEASES_PAGE_URL}/download/${check.manifest.tag}`;
  const sumsRes = await fetchChecked(`${assetBase}/SHA256SUMS.txt`, fetchImpl, allowLoopbackForTest);
  if (!sumsRes.ok) throw new Error(`Failed to fetch SHA256SUMS.txt (HTTP ${sumsRes.status})`);
  const sumsText = await sumsRes.text();

  fs.mkdirSync(releasesDir, { recursive: true, mode: 0o755 });
  const stageDownloadDir = fs.mkdtempSync(path.join(releasesDir, ".download-"));
  const stageDir = fs.mkdtempSync(path.join(releasesDir, check.latestVersion + ".staging."));
  try {
    const assets = releaseAssets(check.manifest, sumsText, platform, arch, isManagedWslRuntime);
    const downloaded = new Map();
    for (const { key, file, sha256: expected } of assets) {
      const archivePath = path.join(stageDownloadDir, file);
      await downloadCheckedToFile(`${assetBase}/${encodeURIComponent(file)}`, archivePath, fetchImpl, allowLoopbackForTest);
      verifyFileSha256(archivePath, expected);
      downloaded.set(key, archivePath);
    }

    listAndExtractTar(downloaded.get("app"), stageDir);
    requireStorageReader(stageDir);

    const qemuStageParent = path.join(stageDownloadDir, "qemu-stage");
    let stagedQemuDir = null;
    for (const [key, archivePath] of downloaded.entries()) {
      if (key === "app") continue;
      if (key.startsWith("guest-")) {
        listAndExtractTar(archivePath, path.join(stageDir, "server", "guest", "build"));
      } else if (key.startsWith("qemu-")) {
        listAndExtractTar(archivePath, qemuStageParent);
        const extracted = path.join(qemuStageParent, "qemu");
        stagedQemuDir = fs.existsSync(extracted) ? extracted : qemuStageParent;
      } else if (key.startsWith("helpers-")) {
        listAndExtractTar(archivePath, path.join(stageDir, "server"));
      }
    }

    const pins = nodePins(stageDir, installedPins);
    const node = await prepareNode(pins, stageDownloadDir);
    requireCompatibleRuntime(pins, node.nodeBin);
    const verifyGuestScript = path.join(stageDir, "server", "guest", "verify-bundle.mjs");
    const stagedGuestDir = path.join(stageDir, "server", "guest", "build", `${platform}-${arch}`);
    if (isManagedWslRuntime) {
      try {
        childProcess.execFileSync(node.nodeBin, ["--disable-sigusr1", verifyGuestScript, "/opt/unswitch/guest"], { stdio: "inherit" });
      } catch (cause) {
        throw new Error("The installed WSL guest is incompatible. Use the verified Windows installer to update.", { cause });
      }
    } else if (fs.existsSync(verifyGuestScript) && fs.existsSync(stagedGuestDir)) {
      childProcess.execFileSync(node.nodeBin, ["--disable-sigusr1", verifyGuestScript, "--sealed", stagedGuestDir], { stdio: "inherit" });
    }
    if (stagedQemuDir) {
      const qemuConfigDir = path.join(stageDir, "packaging", "qemu");
      verifyQemuBundle(stagedQemuDir, fs.existsSync(path.join(qemuConfigDir, "build.sh")) ? { qemuDir: qemuConfigDir } : {});
    }

    if (!skipNpmInstall && fs.existsSync(path.join(stageDir, "package-lock.json"))) {
      runNpm(node.nodeBin, stageDir, "ci", "--omit=dev", "--no-audit", "--no-fund");
    }

    await addCudaRunner({
      stageDir, installRoot, manifestBaseUrl: assetBase, release: { manifest: check.manifest, sumsText },
      fetchImpl, allowLoopbackForTest, platform, arch, nvidiaTools,
    });

    if (onBeforePublish) await onBeforePublish();

    const { publishedDir, previousRelease } = publishRelease(
      installRoot, check.latestVersion, stageDir, { qemu: stagedQemuDir, node: node.staged },
    );

    refreshLaunchers(publishedDir);
    pruneReleases(childProcess.execFileSync, installRoot);

    return {
      ok: true,
      updated: true,
      currentVersion: check.currentVersion,
      latestVersion: check.latestVersion,
      previousRelease,
      currentPath: publishedDir,
    };
  } finally {
    fs.rmSync(stageDownloadDir, { recursive: true, force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export function refreshInstalledIcon(appRoot, installRoot, platform = process.platform) {
  if (platform === "darwin") {
    const script = path.join(appRoot, "packaging", "mac", "install-icon.sh");
    if (fs.existsSync(script)) {
      const res = spawnSync("bash", [script, installRoot], { stdio: "inherit" });
      if (res.status !== 0) throw new Error("Failed to refresh macOS Unswitch.app icon.");
    }
  } else if (platform === "linux") {
    const script = path.join(appRoot, "packaging", "linux", "install-icon.sh");
    if (fs.existsSync(script)) {
      const res = spawnSync("bash", [script, installRoot], { stdio: "inherit" });
      if (res.status !== 0) throw new Error("Failed to refresh Linux desktop icon.");
    }
  }
}
