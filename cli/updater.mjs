// Self-updater and release verification helpers for `unswitch update`.
// Never makes background network requests; runs only when explicitly invoked by the user.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

async function fetchChecked(url, fetchImpl, allowLoopbackForTest = false, signal) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    assertAllowedReleaseUrl(current, allowLoopbackForTest);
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

async function downloadCheckedToFile(url, destPath, fetchImpl, allowLoopbackForTest = false, idleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS) {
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
    const res = await fetchChecked(url, fetchImpl, allowLoopbackForTest, controller.signal);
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

export async function checkForUpdate({
  currentVersion,
  manifestUrl = DEFAULT_MANIFEST_URL,
  fetchImpl = globalThis.fetch,
  allowLoopbackForTest = false,
} = {}) {
  const res = await fetchChecked(manifestUrl, fetchImpl, allowLoopbackForTest);
  if (!res.ok) {
    throw new Error(`Release check failed with HTTP ${res.status}`);
  }
  const manifest = await res.json();
  const latestVersion = String(manifest?.version ?? "").replace(/^v/, "").trim();
  if (!isValidReleaseVersion(latestVersion)) {
    throw new Error("Release manifest contained an invalid version string.");
  }
  const normalizedCurrent = String(currentVersion ?? "0.0.0").replace(/^v/, "").trim();
  const updateAvailable = compareSemver(normalizedCurrent, latestVersion) < 0;
  return {
    currentVersion: normalizedCurrent,
    latestVersion,
    updateAvailable,
    manifest,
    releaseUrl: typeof manifest?.releaseUrl === "string" ? manifest.releaseUrl : RELEASES_PAGE_URL,
  };
}

function listAndExtractTar(archivePath, destDir) {
  assertSafeTarArchive(archivePath);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
  execFileSync("tar", ["-xzf", archivePath, "-C", destDir], { stdio: "inherit" });
}

export function swapCurrentSymlink(installRoot, targetReleaseDir) {
  const linkPath = path.join(installRoot, "current");
  const tmpLink = path.join(installRoot, `.current.tmp.${process.pid}`);
  try {
    fs.rmSync(tmpLink, { force: true });
  } catch {
    // Ignore absent temporary link.
  }
  fs.symlinkSync(targetReleaseDir, tmpLink, process.platform === "win32" ? "junction" : "dir");
  if (process.platform === "win32") {
    let hasExisting = false;
    try {
      fs.lstatSync(linkPath);
      hasExisting = true;
    } catch {
      // No existing `current` junction/symlink yet.
    }
    if (hasExisting) {
      const prevLink = path.join(installRoot, `.current.prev.${process.pid}`);
      try {
        fs.rmSync(prevLink, { force: true });
      } catch {
        // Ignore absent backup link.
      }
      fs.renameSync(linkPath, prevLink);
      try {
        fs.renameSync(tmpLink, linkPath);
      } catch (err) {
        try {
          fs.renameSync(prevLink, linkPath);
        } catch {
          // Best-effort rollback of previous `current` link.
        }
        throw err;
      }
      try {
        fs.rmdirSync(prevLink);
      } catch {
        try {
          fs.unlinkSync(prevLink);
        } catch {
          // Best-effort cleanup of retired `current` junction/symlink.
        }
      }
      return;
    }
  }
  fs.renameSync(tmpLink, linkPath);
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
  managedWsl,
  onBeforePublish,
} = {}) {
  if (!installRoot) throw new Error("installRoot is required.");
  if (version && !isValidReleaseVersion(version)) {
    throw new Error(`Invalid target version: ${version}`);
  }

  const isManagedWslRuntime =
    managedWsl ??
    (process.env.UNSWITCH_WSL_HOST === "1" ||
      (platform === "linux" && path.resolve(installRoot) === "/opt/unswitch/app" && fs.existsSync("/opt/unswitch/guest")));

  if (fromSource) {
    const srcDir = path.join(installRoot, "src");
    const repoDir = fs.existsSync(path.join(srcDir, ".git"))
      ? srcDir
      : path.resolve(fileURLToPath(new URL("..", import.meta.url)));
    if (!fs.existsSync(path.join(repoDir, ".git"))) {
      throw new Error(`No git checkout found at ${repoDir} for --from-source update.`);
    }
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const runOpts = { cwd: repoDir, stdio: "inherit" };
    execFileSync("git", ["fetch", "--tags"], runOpts);
    if (onBeforePublish) await onBeforePublish();
    execFileSync("git", version ? ["checkout", "--", version] : ["pull", "--ff-only"], runOpts);
    execFileSync(npmCmd, ["ci"], { ...runOpts, env: { ...process.env, ONNXRUNTIME_NODE_INSTALL_CUDA: "skip" } });
    execFileSync(npmCmd, ["run", "build:guest"], runOpts);
    execFileSync(npmCmd, ["run", "build"], runOpts);
    if (!skipIconRefresh && !isManagedWslRuntime) refreshInstalledIcon(repoDir, installRoot, platform);
    return { ok: true, mode: "source", repoDir, updated: true };
  }

  const tag = version ? (version.startsWith("v") ? version : `v${version}`) : null;
  const baseUrl = manifestBaseUrl
    ? manifestBaseUrl.replace(/\/$/, "")
    : tag
      ? `https://github.com/${RELEASE_REPO}/releases/download/${tag}`
      : `https://github.com/${RELEASE_REPO}/releases/latest/download`;

  const check = await checkForUpdate({
    currentVersion,
    manifestUrl: `${baseUrl}/release-manifest.json`,
    fetchImpl,
    allowLoopbackForTest,
  });

  if (!force && !tag && !check.updateAvailable) {
    return { ok: true, updated: false, currentVersion: check.currentVersion, latestVersion: check.latestVersion };
  }

  const sumsRes = await fetchChecked(`${baseUrl}/SHA256SUMS.txt`, fetchImpl, allowLoopbackForTest);
  if (!sumsRes.ok) throw new Error(`Failed to fetch SHA256SUMS.txt (HTTP ${sumsRes.status})`);
  const checksums = parseSha256Sums(await sumsRes.text());

  const releasesDir = path.join(installRoot, "releases");
  fs.mkdirSync(releasesDir, { recursive: true, mode: 0o755 });
  const stageDownloadDir = fs.mkdtempSync(path.join(releasesDir, ".download-"));
  const stageDir = path.join(releasesDir, `${check.latestVersion}.staging.${process.pid}`);
  const finalDir = path.join(releasesDir, check.latestVersion);
  let previousRelease = null;
  try {
    const cur = path.join(installRoot, "current");
    if (fs.existsSync(cur)) previousRelease = fs.realpathSync(cur);
  } catch {
    // Ignore absent or broken `current` symlink before first publish.
  }

  try {
    const manifestAssets = check.manifest?.assets ?? {};
    // Inside the managed WSL2 runtime, keep root-owned `/opt/unswitch/guest` authoritative
    // by skipping `guest-linux-*` extraction into user-writable `releases/`.
    const wantedKeys = platformReleaseAssets(platform, arch).filter(
      (key) => !(isManagedWslRuntime && key.startsWith("guest-")),
    );
    const downloaded = new Map();

    for (const key of wantedKeys) {
      const entry = manifestAssets[key];
      if (!entry) {
        if (key === "app" || key.startsWith("guest-")) {
          throw new Error(`Release manifest is missing required asset "${key}".`);
        }
        continue;
      }
      const file = typeof entry === "string" ? entry : String(entry.file ?? "");
      if (!file || file.includes("/") || file.includes("\\") || file.includes("..")) {
        throw new Error(`Invalid asset filename in release manifest: ${file}`);
      }
      const sumExpected = checksums.get(file);
      const manifestExpected = typeof entry === "object" && typeof entry.sha256 === "string" ? entry.sha256.toLowerCase() : null;
      const expected = sumExpected ?? manifestExpected;
      if (!expected) throw new Error(`Missing SHA-256 checksum for ${file}.`);
      if (sumExpected && manifestExpected && sumExpected !== manifestExpected) {
        throw new Error(`Checksum mismatch between release-manifest.json and SHA256SUMS.txt for ${file}.`);
      }

      const archivePath = path.join(stageDownloadDir, file);
      await downloadCheckedToFile(`${baseUrl}/${encodeURIComponent(file)}`, archivePath, fetchImpl, allowLoopbackForTest);
      verifyFileSha256(archivePath, expected);
      downloaded.set(key, archivePath);
    }

    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o755 });
    listAndExtractTar(downloaded.get("app"), stageDir);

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

    if (!skipNpmInstall && fs.existsSync(path.join(stageDir, "package-lock.json"))) {
      const npmCli = path.join(path.dirname(nodeBin), "npm");
      const env = {
        ...process.env,
        PATH: `${path.dirname(nodeBin)}${path.delimiter}${process.env.PATH ?? ""}`,
        ONNXRUNTIME_NODE_INSTALL_CUDA: "skip",
      };
      execFileSync(fs.existsSync(npmCli) ? npmCli : "npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], {
        cwd: stageDir,
        env,
        stdio: "inherit",
      });
    }

    const verifyGuestScript = path.join(stageDir, "server", "guest", "verify-bundle.mjs");
    const stagedGuestDir = path.join(stageDir, "server", "guest", "build", `${platform}-${arch}`);
    if (fs.existsSync(verifyGuestScript) && fs.existsSync(stagedGuestDir)) {
      execFileSync(nodeBin, ["--disable-sigusr1", verifyGuestScript, "--sealed", stagedGuestDir], { stdio: "inherit" });
    }
    if (stagedQemuDir) {
      const qemuConfigDir = path.join(stageDir, "packaging", "qemu");
      verifyQemuBundle(stagedQemuDir, fs.existsSync(path.join(qemuConfigDir, "build.sh")) ? { qemuDir: qemuConfigDir } : {});
    }

    if (onBeforePublish) await onBeforePublish();

    if (stagedQemuDir) {
      const runtimeDir = path.join(installRoot, "runtime");
      const qemuDest = path.join(runtimeDir, "qemu");
      const qemuBackup = path.join(runtimeDir, `.qemu.backup.${process.pid}.${Date.now()}`);
      fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o755 });
      if (fs.existsSync(qemuDest)) fs.renameSync(qemuDest, qemuBackup);
      try {
        fs.renameSync(stagedQemuDir, qemuDest);
        fs.rmSync(qemuBackup, { recursive: true, force: true });
      } catch (err) {
        if (!fs.existsSync(qemuDest) && fs.existsSync(qemuBackup)) {
          fs.renameSync(qemuBackup, qemuDest);
        }
        throw err;
      }
    }

    const publishedDir = fs.existsSync(finalDir)
      ? path.join(releasesDir, `${check.latestVersion}-r${Date.now()}`)
      : finalDir;
    fs.renameSync(stageDir, publishedDir);
    swapCurrentSymlink(installRoot, publishedDir);
    if (fs.realpathSync(path.join(installRoot, "current")) !== fs.realpathSync(publishedDir)) {
      throw new Error("Updated symlink verification failed: current does not resolve to the newly installed release.");
    }
    if (fs.existsSync(finalDir) && previousRelease && path.dirname(previousRelease) === releasesDir && previousRelease === finalDir && publishedDir !== previousRelease) {
      fs.rmSync(previousRelease, { recursive: true, force: true });
      previousRelease = null;
    }

    fs.writeFileSync(
      path.join(installRoot, "release.json"),
      JSON.stringify({ version: check.latestVersion, installedAt: new Date().toISOString() }, null, 2) + "\n",
      { mode: 0o644 },
    );

    if (!skipIconRefresh && !isManagedWslRuntime) refreshInstalledIcon(publishedDir, installRoot, platform);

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
