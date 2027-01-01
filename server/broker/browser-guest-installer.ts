// Broker-owned automatic, OS-sandboxed Hosted Browser VM image installer.
//
// Security invariants:
// - Zero CLI commands required from the user; triggers automatically on plugin install/enable.
// - Every network byte is downloaded in the Broker via `isolatedFetch` (sandboxed `http-worker.mjs`,
//   SSRF DNS pinning, Web Policy checks, HTTPS-only strict host allowlist, manual redirect checks)
//   and cryptographically verified (pinned SHA-256 + Alpine RSA signing keys) BEFORE assembly.
// - Image assembly runs strictly OFFLINE inside `wrapBrowserBuildCommand` (Seatbelt `OFFLINE_NETWORK`
//   or Bubblewrap `--unshare-all`, zero Keychain/vault access, writable ONLY in ephemeral `workDir`).
// - Broker independently re-verifies the assembled bundle (`verifyBrowserImageBundle`) before
//   atomically moving it into `<DATA_DIR>/browser-guest/<platform>-<arch>`.
import { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseTarEntries,
  sha256Buffer,
  splitGzipMembers,
} from "../../packaging/guest/alpine-verify.mjs";
import browserGuestPins from "../../shared/browser-guest-pins.json" with { type: "json" };
import { isolatedFetch } from "../egress/dispatch.ts";
import { APP_ROOT } from "../files/paths.ts";
import { populateVerifiedBrowserCache } from "../guest/browser-alpine-cache.ts";
import {
  checkBrowserHardwareAccel,
  getBrowserImageStatus,
  verifyBrowserImageBundle,
  type BrowserHardwareAccelStatus,
  type BrowserImageStatus,
} from "../guest/browser-launch.ts";
import { guestBundlePath, resolveQemuBinary } from "../guest/launch.ts";
import { verifyGuestBundle } from "../guest/verify-bundle.mjs";
import { spawnWrapped, wrapBrowserBuildCommand } from "../security/process-sandbox.ts";
import { withoutEngine } from "../security/sandbox-platform.ts";
import { verifyMacAppSignatureSync } from "../security/sealed-binary.ts";
import { brokerDirectory, safeRmTree } from "../store/private.ts";
import { attachJsonLineReader } from "../workers/framing.mjs";
import type { BrokerWebPolicyOwner } from "./web-policy-owner.ts";

export type BrowserInstallState = "idle" | "downloading" | "assembling" | "verifying" | "ready" | "error";

export interface BrowserInstallStatus {
  state: BrowserInstallState;
  percent: number;
  detail: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface BrowserBuildTools {
  mke2fsPath: string;
  debugfsPath: string;
  lz4Path: string;
}

interface PinnedPrebuiltImage {
  url: string;
  sha256: string;
  size: number;
}

export interface BrowserInstallerTestHooks {
  fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
  runAssembler?: (cfgPath: string, opts: {
    workDir: string;
    outDir: string;
    signal: AbortSignal;
    onProgress: (percent: number, detail: string) => void;
  }) => Promise<void>;
  getImageStatus?: (dataDir: string) => BrowserImageStatus;
  checkHardwareAccel?: () => BrowserHardwareAccelStatus;
  resolveQemu?: () => string | null | undefined;
  resolveBuildTools?: () => BrowserBuildTools;
  verifyBaseBundle?: () => string;
  verifyImageBundle?: (imageDir: string) => { version: number; chromiumVersion: string; chromiumMajor: number };
  prebuiltImages?: Record<string, PinnedPrebuiltImage>;
}

export const BROWSER_ROOTFS_PACKAGES: readonly string[] = [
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

const ASSEMBLER_SCRIPT_PATH = fileURLToPath(new URL("../guest/browser-image-assembler.mjs", import.meta.url));
const BASE_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "dl-cdn.alpinelinux.org",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const MAX_REDIRECTS = 5;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_PREBUILT_BYTES = 2 * 1024 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findExecutable(names: readonly string[], extraDirs: readonly string[]): string | null {
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const searchDirs = [...new Set([...extraDirs, ...pathDirs])];
  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveBrowserBuildTools(): BrowserBuildTools {
  const extraDirs =
    process.platform === "darwin"
      ? [
          "/opt/homebrew/opt/e2fsprogs/sbin",
          "/opt/homebrew/opt/e2fsprogs/bin",
          "/opt/homebrew/bin",
          "/usr/local/opt/e2fsprogs/sbin",
          "/usr/local/opt/e2fsprogs/bin",
          "/usr/local/bin",
        ]
      : ["/usr/sbin", "/sbin", "/usr/bin", "/bin"];
  const mke2fsPath = findExecutable(["mke2fs", "mkfs.ext4"], extraDirs);
  const debugfsPath = findExecutable(["debugfs"], extraDirs);
  const lz4Path = findExecutable(["lz4"], extraDirs);
  const missing: string[] = [];
  if (!mke2fsPath) missing.push("e2fsprogs (mke2fs)");
  if (!debugfsPath) missing.push("e2fsprogs (debugfs)");
  if (!lz4Path) missing.push("lz4");
  // The image builder pipes files into cpio and does not notice when it is missing. The VM then never boots.
  if (!findExecutable(["cpio"], ["/usr/bin", "/bin"])) missing.push("cpio");
  if (missing.length > 0) {
    throw new Error(`Missing required system image tool(s): ${missing.join(", ")}.`);
  }
  return { mke2fsPath: mke2fsPath!, debugfsPath: debugfsPath!, lz4Path: lz4Path! };
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

function safeExtractVerifiedTarGz(archiveBytes: Buffer, destDir: string): void {
  const members = splitGzipMembers(archiveBytes);
  if (members.length !== 1) {
    throw new Error(`Browser image archive must be a single gzip stream (got ${members.length}).`);
  }
  const entries = parseTarEntries(members[0]!.data);
  const rootReal = fs.realpathSync(destDir);
  for (const entry of entries) {
    const cleaned = entry.name.replace(/^\.\//, "").replace(/^\/+/, "");
    if (!cleaned || cleaned === ".") continue;
    const parts = cleaned.split("/");
    if (parts.some((p) => p === "" || p === "." || p === "..")) {
      throw new Error(`Unsafe path in browser image archive: ${entry.name}`);
    }
    const target = path.resolve(rootReal, cleaned);
    if (target !== rootReal && !target.startsWith(rootReal + path.sep)) {
      throw new Error(`Archive entry escapes target directory: ${entry.name}`);
    }
    if (entry.type === "5") {
      fs.mkdirSync(target, { recursive: true });
    } else if (entry.type === "0" || entry.type === "\0") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, entry.content);
    } else {
      throw new Error(`Unsupported tar entry type "${entry.type}" in browser image archive.`);
    }
  }
}

export class BrowserGuestInstaller {
  private statusState: BrowserInstallStatus = {
    state: "idle",
    percent: 0,
    detail: "",
  };
  private activeAbort: AbortController | null = null;
  private activeTask: Promise<BrowserInstallStatus> | null = null;
  private readonly getImageStatusImpl: (dataDir: string) => BrowserImageStatus;
  private readonly checkHardwareAccelImpl: () => BrowserHardwareAccelStatus;
  private readonly resolveQemuImpl: () => string | null | undefined;
  private readonly resolveBuildToolsImpl: () => BrowserBuildTools;
  private readonly verifyBaseBundleImpl: () => string;
  private readonly verifyImageBundleImpl: (dir: string) => {
    version: number;
    chromiumVersion: string;
    chromiumMajor: number;
  };
  private readonly customFetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
  private readonly customRunAssembler?: BrowserInstallerTestHooks["runAssembler"];
  private readonly prebuiltImages: Record<string, PinnedPrebuiltImage>;

  constructor(
    private readonly dataDir: string,
    private readonly webPolicy: Pick<BrokerWebPolicyOwner, "webRule">,
    hooks: BrowserInstallerTestHooks = {},
  ) {
    this.getImageStatusImpl = hooks.getImageStatus ?? getBrowserImageStatus;
    this.checkHardwareAccelImpl = hooks.checkHardwareAccel ?? checkBrowserHardwareAccel;
    this.resolveQemuImpl = hooks.resolveQemu ?? resolveQemuBinary;
    this.resolveBuildToolsImpl = hooks.resolveBuildTools ?? resolveBrowserBuildTools;
    this.verifyBaseBundleImpl =
      hooks.verifyBaseBundle ??
      (() => {
        const baseBundle = guestBundlePath();
        verifyGuestBundle(baseBundle, {
          verifyMacApp: (appReal: string) => {
            if (!verifyMacAppSignatureSync(appReal).ok) {
              throw new Error("The signed macOS app bundle failed code-signature verification.");
            }
          },
        });
        return fs.realpathSync(baseBundle);
      });
    this.verifyImageBundleImpl = hooks.verifyImageBundle ?? verifyBrowserImageBundle;
    this.customFetchBytes = hooks.fetchBytes;
    this.customRunAssembler = hooks.runAssembler;
    this.prebuiltImages =
      hooks.prebuiltImages ??
      (browserGuestPins.images as Record<string, PinnedPrebuiltImage>);
  }

  private setProgress(patch: Partial<BrowserInstallStatus>): BrowserInstallStatus {
    this.statusState = { ...this.statusState, ...patch };
    return { ...this.statusState };
  }

  imageStatus() {
    return this.getImageStatusImpl(this.dataDir);
  }

  requireReady(): BrowserImageStatus {
    if (this.isInstalling()) {
      const inst = this.getStatus();
      throw new Error(`Hosted Browser VM is installing in the background (${inst.percent}% — ${inst.detail}). Try again once ready.`);
    }
    const img = this.imageStatus();
    if (!img.ready) {
      if (!img.disabled && img.hardwareAccel.available) {
        this.startInstall();
        throw new Error("Started automatic sandboxed setup of the Hosted Browser VM. Check Hosted Browser details for progress and retry when ready.");
      }
      throw new Error(img.reason || "Hosted Browser VM is not ready.");
    }
    return img;
  }

  isInstalling(): boolean {
    return (
      this.statusState.state === "downloading" ||
      this.statusState.state === "assembling" ||
      this.statusState.state === "verifying"
    );
  }

  getStatus(image?: BrowserImageStatus): BrowserInstallStatus {
    if (this.isInstalling()) return { ...this.statusState };
    const img = image ?? this.imageStatus();
    if (img.ready) {
      return {
        state: "ready",
        percent: 100,
        detail: img.chromiumVersion
          ? `Installed Chromium ${img.chromiumVersion}.`
          : "Browser VM image is installed and verified.",
        ...(this.statusState.finishedAt ? { finishedAt: this.statusState.finishedAt } : {}),
      };
    }
    if (this.statusState.state === "error") {
      return { ...this.statusState };
    }
    return {
      state: "idle",
      percent: 0,
      detail: img.disabled
        ? img.disabledReason || "Hosted Browser is disabled by security policy."
        : img.hardwareAccel.available
          ? "Ready for automatic sandboxed setup."
          : img.hardwareAccel.reason || "Hardware virtualization is unavailable.",
    };
  }

  /** Awaits any in-flight install to settle (useful for deterministic tests and shutdown). */
  async whenIdle(): Promise<BrowserInstallStatus> {
    if (this.activeTask) return await this.activeTask;
    return this.getStatus();
  }

  /** Starts automatic, sandboxed installation in the background (idempotent single-flight). */
  startInstall(): BrowserInstallStatus {
    if (this.isInstalling()) return { ...this.statusState };

    const img = this.imageStatus();
    if (img.disabled) {
      return this.setProgress({
        state: "error",
        percent: 0,
        detail: img.disabledReason || "Hosted Browser is disabled by security policy.",
        error: img.disabledReason || "Hosted Browser is disabled by security policy.",
        finishedAt: Date.now(),
      });
    }
    if (img.ready) {
      return this.setProgress({
        state: "ready",
        percent: 100,
        detail: img.chromiumVersion
          ? `Installed Chromium ${img.chromiumVersion}.`
          : "Browser VM image is installed and verified.",
        error: undefined,
        finishedAt: Date.now(),
      });
    }
    if (process.platform === "win32") {
      return this.setProgress({
        state: "error",
        percent: 0,
        detail: "Hosted Browser requires macOS (Apple Silicon) or Linux/WSL 2.",
        error: "Hosted Browser requires macOS (Apple Silicon) or Linux/WSL 2.",
        finishedAt: Date.now(),
      });
    }
    const accel = this.checkHardwareAccelImpl();
    if (!accel.available) {
      const msg = accel.reason || "Hosted Browser cannot run on this computer.";
      return this.setProgress({ state: "error", percent: 0, detail: msg, error: msg, finishedAt: Date.now() });
    }
    if (!this.resolveQemuImpl()) {
      const msg = "Trusted QEMU runtime is unavailable on this host.";
      return this.setProgress({ state: "error", percent: 0, detail: msg, error: msg, finishedAt: Date.now() });
    }

    const abort = new AbortController();
    this.activeAbort = abort;
    this.setProgress({
      state: "downloading",
      percent: 2,
      detail: "Starting sandboxed Browser VM setup…",
      error: undefined,
      startedAt: Date.now(),
      finishedAt: undefined,
    });

    const task = this.runInstall(abort.signal).finally(() => {
      if (this.activeAbort === abort) this.activeAbort = null;
      if (this.activeTask === task) this.activeTask = null;
    });
    this.activeTask = task;
    return { ...this.statusState };
  }

  cancel(): BrowserInstallStatus {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    return this.setProgress({
      state: "idle",
      percent: 0,
      detail: "Setup cancelled.",
      error: undefined,
      finishedAt: Date.now(),
    });
  }

  remove(): BrowserInstallStatus {
    this.cancel();
    const target = path.join(this.dataDir, "browser-guest", `${process.platform}-${process.arch}`);
    if (fs.existsSync(target)) {
      safeRmTree(target);
    }
    return this.setProgress({
      state: "idle",
      percent: 0,
      detail: "Browser VM image removed.",
      error: undefined,
      finishedAt: Date.now(),
    });
  }

  private async fetchCheckedBytes(
    rawUrl: string,
    allowedHosts: ReadonlySet<string>,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Buffer> {
    if (this.customFetchBytes) {
      const target = new URL(rawUrl);
      this.assertAllowedDownloadUrl(target, allowedHosts);
      return await this.customFetchBytes(rawUrl, signal);
    }
    const doFetch = isolatedFetch(this.dataDir, {
      authorize: (url) => this.assertAllowedDownloadUrl(url, allowedHosts),
      responseLimit: maxBytes,
      timeoutMs: 10 * 60_000,
      idleTimeoutMs: 60_000,
      skipProviderPolicy: true,
    });

    let currentUrl = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      signal.throwIfAborted();
      const target = new URL(currentUrl);
      this.assertAllowedDownloadUrl(target, allowedHosts);
      const res = await doFetch(target.href, { method: "GET", redirect: "manual", signal });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new Error(`Download redirect missing Location header (${target.hostname}).`);
        currentUrl = new URL(loc, target).href;
        continue;
      }
      if (!res.ok) {
        throw new Error(`Failed to download ${target.hostname}${target.pathname}: HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error(`Download from ${target.hostname} exceeded size limit.`);
      }
      return buf;
    }
    throw new Error("Too many redirects while downloading Browser VM package.");
  }

  private assertAllowedDownloadUrl(url: URL, allowedHosts: ReadonlySet<string>): void {
    if (url.protocol !== "https:" || url.port || url.username || url.password) {
      throw new Error("Browser VM installer only allows plain HTTPS downloads on port 443.");
    }
    if (!allowedHosts.has(url.hostname.toLowerCase())) {
      throw new Error(`Blocked unexpected download host: ${url.hostname}`);
    }
    if (this.webPolicy.webRule({ url: url.href, method: "GET" }) === "deny") {
      throw new Error(`Web Policies blocks downloading Browser VM assets from ${url.hostname}.`);
    }
  }

  private async runInstall(signal: AbortSignal): Promise<BrowserInstallStatus> {
    let workDir: string | null = null;
    try {
      if (process.platform === "win32") withoutEngine("browser-build", "The Hosted Browser image installer");
      // Public image assets only. Keep them on the destination filesystem for atomic publication.
      const guestParent = brokerDirectory(path.join(fs.realpathSync(this.dataDir), "browser-guest"));
      workDir = fs.mkdtempSync(path.join(guestParent, "browser-install-"));
      const outDir = path.join(workDir, "out");
      fs.mkdirSync(outDir, { recursive: true });

      const platformKey = `${process.platform}-${process.arch}`;
      const prebuilt = this.prebuiltImages[platformKey];

      if (prebuilt && typeof prebuilt.url === "string" && SHA256_HEX.test(prebuilt.sha256)) {
        await this.installFromPrebuilt(prebuilt, outDir, signal);
      } else {
        await this.installFromVerifiedPackages(workDir, outDir, signal);
      }

      signal.throwIfAborted();
      this.setProgress({
        state: "verifying",
        percent: 96,
        detail: "Verifying installed Browser VM checksums…",
      });
      const verified = this.verifyImageBundleImpl(outDir);

      // Atomically install into `<DATA_DIR>/browser-guest/<platform>-<arch>`.
      const target = path.join(guestParent, platformKey);
      const previous = path.join(guestParent, `.${platformKey}.previous-${Date.now()}`);
      if (fs.existsSync(target)) fs.renameSync(target, previous);
      try {
        fs.renameSync(outDir, target);
      } catch (err) {
        if (fs.existsSync(previous)) fs.renameSync(previous, target);
        throw err;
      }
      if (fs.existsSync(previous)) safeRmTree(previous);

      return this.setProgress({
        state: "ready",
        percent: 100,
        detail: `Installed Chromium ${verified.chromiumVersion}.`,
        error: undefined,
        finishedAt: Date.now(),
      });
    } catch (err) {
      // cancel() already set the status, and another setup may have started since.
      if (signal.aborted) return { ...this.statusState };
      const msg = err instanceof Error ? err.message : "Browser VM setup failed.";
      return this.setProgress({
        state: "error",
        percent: 0,
        detail: msg,
        error: msg,
        finishedAt: Date.now(),
      });
    } finally {
      if (workDir) safeRmTree(workDir);
    }
  }

  private async installFromPrebuilt(
    prebuilt: PinnedPrebuiltImage,
    outDir: string,
    signal: AbortSignal,
  ): Promise<void> {
    const prebuiltUrl = new URL(prebuilt.url);
    const allowedHosts = new Set([...BASE_ALLOWED_HOSTS, prebuiltUrl.hostname.toLowerCase()]);
    this.setProgress({
      state: "downloading",
      percent: 10,
      detail: "Downloading verified Browser VM image…",
    });
    const archive = await this.fetchCheckedBytes(prebuilt.url, allowedHosts, MAX_PREBUILT_BYTES, signal);
    signal.throwIfAborted();
    if (Number.isFinite(prebuilt.size) && prebuilt.size > 0 && archive.byteLength !== prebuilt.size) {
      throw new Error("Downloaded Browser VM archive size does not match pinned manifest.");
    }
    if (sha256Buffer(archive) !== prebuilt.sha256) {
      throw new Error("Downloaded Browser VM archive failed SHA-256 verification.");
    }
    this.setProgress({
      state: "assembling",
      percent: 72,
      detail: "Extracting verified Browser VM image…",
    });
    safeExtractVerifiedTarGz(archive, outDir);
  }

  private async installFromVerifiedPackages(
    workDir: string,
    outDir: string,
    signal: AbortSignal,
  ): Promise<void> {
    const alpineArch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : null;
    if (!alpineArch) throw new Error(`Unsupported CPU architecture: ${process.arch}`);

    const tools = this.resolveBuildToolsImpl();
    const baseBundleDir = this.verifyBaseBundleImpl();
    const repoRoot = fs.realpathSync(APP_ROOT);
    if (!this.customRunAssembler) {
      const gondolinEntry = path.join(repoRoot, "node_modules/@earendil-works/gondolin/dist/bin/gondolin.js");
      const pwPkg = path.join(repoRoot, "node_modules/playwright-core/package.json");
      if (!fs.existsSync(gondolinEntry) || !fs.existsSync(pwPkg)) {
        throw new Error("Browser VM builder runtime packages are unavailable in this installation.");
      }
    }

    // Stage 1: Broker downloads & cryptographically verifies all Alpine/Chromium packages.
    const xdgCacheDir = path.join(workDir, "xdg-cache");
    const verifiedCacheDir = path.join(xdgCacheDir, "gondolin", "build");
    const verifiedAlpine = await populateVerifiedBrowserCache({
      arch: alpineArch,
      rootfsPackages: BROWSER_ROOTFS_PACKAGES,
      cacheDir: verifiedCacheDir,
      fetchFn: (url, fetchSignal) =>
        this.fetchCheckedBytes(url, BASE_ALLOWED_HOSTS, MAX_DOWNLOAD_BYTES, fetchSignal ?? signal),
      signal,
      onProgress: (info) => {
        if (signal.aborted) return;
        let percent = 5;
        if (info.phase === "minirootfs") percent = 5;
        else if (info.phase === "apkindex") percent = 10;
        else if (info.phase === "packages") {
          const frac = info.total > 0 ? info.current / info.total : 0;
          percent = 12 + Math.round(frac * 48);
        } else if (info.phase === "libkrunfw") {
          percent = info.current >= info.total ? 64 : 61;
        }
        this.setProgress({ state: "downloading", percent, detail: info.detail });
      },
    });
    signal.throwIfAborted();

    // Stage 2: Strictly OFFLINE OS-sandboxed assembly inside `wrapBrowserBuildCommand`.
    this.setProgress({
      state: "assembling",
      percent: 66,
      detail: "Assembling Browser VM inside offline sandbox…",
    });

    const cfgPath = path.join(workDir, "assemble-config.json");
    const assembleCfg = {
      repoRoot,
      baseBundleDir,
      workDir,
      xdgCacheDir,
      outDir,
      arch: alpineArch,
      platform: process.platform,
      nodeArch: process.arch,
      alpine: {
        version: verifiedAlpine.alpineVersion,
        minirootfsSha256: verifiedAlpine.minirootfsSha256,
        libkrunfwVersion: verifiedAlpine.libkrunfwVersion,
        libkrunfwSha256: verifiedAlpine.libkrunfwSha256,
        apkPackages: verifiedAlpine.apkPackages,
        expectedFiles: Array.from(verifiedAlpine.expectedFiles),
      },
      rootfsPackages: Array.from(BROWSER_ROOTFS_PACKAGES),
      mke2fsPath: tools.mke2fsPath,
      debugfsPath: tools.debugfsPath,
      lz4Path: tools.lz4Path,
    };
    fs.writeFileSync(cfgPath, JSON.stringify(assembleCfg));

    if (this.customRunAssembler) {
      await this.customRunAssembler(cfgPath, {
        workDir,
        outDir,
        signal,
        onProgress: (percent, detail) => {
          if (!signal.aborted) this.setProgress({ state: "assembling", percent, detail });
        },
      });
      return;
    }

    const wrapped = wrapBrowserBuildCommand(
      fs.realpathSync(ASSEMBLER_SCRIPT_PATH),
      [cfgPath],
      {
        LANG: "C",
        HOME: path.join(workDir, "tmp"),
        TMPDIR: path.join(workDir, "tmp"),
        PATH: "/usr/bin:/bin",
      },
      {
        workDir,
        baseBundleDir,
        mke2fsPath: tools.mke2fsPath,
        debugfsPath: tools.debugfsPath,
        lz4Path: tools.lz4Path,
        dataDir: this.dataDir,
        appRoot: repoRoot,
      },
    );

    await new Promise<void>((resolve, reject) => {
      const child = spawnWrapped(wrapped, {
        cwd: workDir,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        windowsHide: true,
      });
      let stderrFull = "";
      const onAbort = () => killProcessGroup(child, "SIGKILL");
      signal.addEventListener("abort", onAbort, { once: true });

      if (child.stdout) {
        attachJsonLineReader(child.stdout, (line) => {
          try {
            const msg = JSON.parse(line) as { type?: string; percent?: number; detail?: string };
            if (msg.type === "progress" && typeof msg.percent === "number" && typeof msg.detail === "string") {
              if (!signal.aborted) {
                this.setProgress({
                  state: "assembling",
                  percent: Math.min(94, Math.max(66, Math.round(msg.percent))),
                  detail: msg.detail,
                });
              }
            }
          } catch {
            // Ignore non-JSON stdout noise.
          }
        });
      }
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrFull.length < 8192) stderrFull += chunk.toString("utf8");
      });
      child.once("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.once("close", (code, sig) => {
        signal.removeEventListener("abort", onAbort);
        if (code === 0) resolve();
        else if (signal.aborted) reject(new Error("Setup cancelled."));
        else {
          const lines = stderrFull.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const errLine = lines.find((l) => /Error:|EPERM|EACCES|ENOENT|failed/i.test(l));
          const reason = (errLine ?? lines.slice(0, 4).join(" ")).slice(0, 320);
          reject(new Error(reason || `Sandboxed Browser VM assembler failed (${code ?? sig}).`));
        }
      });
    });
  }
}
