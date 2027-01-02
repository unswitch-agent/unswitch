// Broker-only launcher and hardware-acceleration verifier for disposable Browser Gondolin VMs.
// Uses HVF on Apple Silicon macOS and /dev/kvm on Linux/WSL 2. Where Linux has no usable /dev/kvm (Windows on ARM,
// Windows 10, a PC inside a VM), QEMU emulates the processor: the same VM in the same OS sandbox, only slower.
import { execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import browserGuestPins from "../../shared/browser-guest-pins.json" with { type: "json" };
import { requireChildVolume } from "../broker/child-volumes.ts";
import { brokerDirectory, safeRmTree } from "../store/private.ts";
import { spawnWrapped, wrapGuestCommand } from "../security/process-sandbox.ts";
import { withoutEngine } from "../security/sandbox-platform.ts";
import { verifyMacAppSignatureSync } from "../security/sealed-binary.ts";
import { sha256File } from "./build-inputs.mjs";
import { guestBundlePath, resolveQemuBinary } from "./launch.ts";
import { verifyGuestBundle } from "./verify-bundle.mjs";

const BROWSER_CONTROLLER_PATH = fileURLToPath(new URL("./browser-controller.mjs", import.meta.url));
const DEFAULT_DEV_BROWSER_IMAGE = fileURLToPath(
  new URL("./build-browser/" + process.platform + "-" + process.arch + "/", import.meta.url),
);

export interface BrowserHardwareAccelStatus {
  available: boolean;
  engine: "hvf" | "kvm" | "tcg" | "none";
  reason?: string;
}

export interface BrowserImageStatus {
  installed: boolean;
  ready: boolean;
  disabled: boolean;
  disabledReason?: string;
  imageDir: string | null;
  version?: number;
  chromiumVersion?: string;
  chromiumMajor?: number;
  hardwareAccel: BrowserHardwareAccelStatus;
  reason?: string;
}

export interface BrowserGuestHandle {
  child: ChildProcessWithoutNullStreams;
  proxyTunnel: Duplex;
  shutdownComplete: Promise<void>;
  kill: () => void;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

/** How this computer can run the VM: HVF on Apple Silicon macOS, KVM on Linux/WSL 2 with R/W /dev/kvm, emulation without it. */
export function checkBrowserHardwareAccel(
  opts: { platform?: string; arch?: string } = {},
): BrowserHardwareAccelStatus {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  if (platform === "darwin") {
    if (arch !== "arm64") {
      return {
        available: false,
        engine: "none",
        reason: "Hosted Browser requires Apple Silicon macOS with Hypervisor.framework.",
      };
    }
    try {
      const out = execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_support"], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: "/usr/bin:/bin" },
      }).trim();
      if (out === "1") return { available: true, engine: "hvf" };
      return {
        available: false,
        engine: "none",
        reason: "macOS Hypervisor.framework (kern.hv_support) is not available on this host.",
      };
    } catch {
      return {
        available: false,
        engine: "none",
        reason: "Unable to verify macOS Hypervisor.framework availability.",
      };
    }
  }
  if (platform === "linux") {
    if (!["arm64", "x64"].includes(arch)) {
      return { available: false, engine: "none", reason: "Unsupported CPU architecture for Hosted Browser." };
    }
    try {
      fs.accessSync("/dev/kvm", fs.constants.R_OK | fs.constants.W_OK);
      return { available: true, engine: "kvm" };
    } catch {
      return { available: true, engine: "tcg" };
    }
  }
  return {
    available: false,
    engine: "none",
    reason: "Hosted Browser requires macOS (Apple Silicon) or Linux/WSL 2.",
  };
}

/** Resolves the verified browser guest image directory (`<dataDir>/browser-guest/<platform>-<arch>` or dev checkout build). */
export function resolveBrowserImageDir(dataDir: string): string | null {
  const sub = `${process.platform}-${process.arch}`;
  const installed = path.join(dataDir, "browser-guest", sub);
  if (fs.existsSync(path.join(installed, "release.json")) && fs.existsSync(path.join(installed, "image", "manifest.json"))) {
    return installed;
  }
  if (
    fs.existsSync(path.join(DEFAULT_DEV_BROWSER_IMAGE, "release.json")) &&
    fs.existsSync(path.join(DEFAULT_DEV_BROWSER_IMAGE, "image", "manifest.json"))
  ) {
    return DEFAULT_DEV_BROWSER_IMAGE;
  }
  return null;
}

/** How many times longer than with hardware virtualization each step may take. */
export function browserPace(engine = checkBrowserHardwareAccel().engine): number {
  return engine === "tcg" ? 4 : 1;
}

function parseChromiumMajor(versionText: unknown): number {
  const m = /(\d+)\./.exec(String(versionText ?? ""));
  return m ? Number(m[1]) : 0;
}

interface BrowserImageVersion {
  version: number;
  chromiumVersion: string;
  chromiumMajor: number;
}

/**
 * Verifies browser guest image integrity, minimum image version, minimum safe Chromium version, and emergency disable switch.
 * Yields each file to hash and takes its SHA-256 back, so one set of checks serves both ways of reading.
 */
function* imageChecks(imageDir: string, emulated = checkBrowserHardwareAccel().engine === "tcg"): Generator<string, BrowserImageVersion, string> {
  if (browserGuestPins.disabled) {
    throw new Error(browserGuestPins.disabledReason || "Hosted Browser image is disabled by security policy.");
  }
  const realDir = fs.realpathSync(imageDir);
  const releasePath = path.join(realDir, "release.json");
  const manifestPath = path.join(realDir, "image", "manifest.json");
  if (!fs.lstatSync(releasePath).isFile() || !fs.lstatSync(manifestPath).isFile()) {
    throw new Error("Browser guest image is incomplete.");
  }
  const release = JSON.parse(fs.readFileSync(releasePath, "utf8")) as {
    version?: number;
    platform?: string;
    arch?: string;
    chromiumVersion?: string;
    sums?: Record<string, string>;
  };
  if (release.platform !== process.platform || release.arch !== process.arch) {
    throw new Error("Browser guest image does not match this host platform.");
  }
  const version = Number(release.version ?? 0);
  if (!Number.isInteger(version) || version < (emulated ? browserGuestPins.minEmulatedVersion : browserGuestPins.minVersion)) {
    throw new Error("Browser guest image is below the minimum required version.");
  }
  const chromiumVersion = String(release.chromiumVersion ?? "");
  const chromiumMajor = parseChromiumMajor(chromiumVersion);
  if (chromiumMajor < browserGuestPins.minChromiumMajor) {
    throw new Error(
      `Browser guest Chromium (${chromiumVersion || "unknown"}) is below the minimum safe major version (${browserGuestPins.minChromiumMajor}).`,
    );
  }
  const sums = release.sums ?? {};
  const expectedManifestHash = sums["image/manifest.json"];
  if (!expectedManifestHash || !SHA256_HEX.test(expectedManifestHash)) {
    throw new Error("Browser guest release manifest hash is missing.");
  }
  if ((yield manifestPath) !== expectedManifestHash) {
    throw new Error("Browser guest image manifest checksum mismatch.");
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    assets?: Record<string, string>;
    checksums?: Record<string, string>;
  };
  const assets = manifest.assets ?? {};
  const checksums = manifest.checksums ?? {};
  for (const [key, filename] of Object.entries(assets)) {
    if (
      typeof filename !== "string" ||
      !filename ||
      filename.includes("/") ||
      filename.includes("\\") ||
      filename === "." ||
      filename === ".."
    ) {
      throw new Error("Invalid browser guest asset filename.");
    }
    const assetPath = path.join(realDir, "image", filename);
    if (!fs.lstatSync(assetPath).isFile()) throw new Error(`Missing browser guest asset ${filename}.`);
    // Without cpio, older builds wrote an empty archive here, and the VM never booted.
    if (key === "initramfs" && fs.statSync(assetPath).size < 16) throw new Error("Browser guest image cannot boot.");
    const actual = yield assetPath;
    if (checksums[key] !== actual || sums[`image/${filename}`] !== actual) {
      throw new Error(`Browser guest checksum mismatch for ${filename}.`);
    }
  }
  return { version, chromiumVersion, chromiumMajor };
}

export function verifyBrowserImageBundle(imageDir: string): BrowserImageVersion {
  const checks = imageChecks(imageDir);
  let step = checks.next();
  while (!step.done) step = checks.next(sha256File(step.value));
  return step.value;
}

/** The last image that passed, so showing its status does not read more than 1 GB again. Failures are never kept. */
let lastVerified: { identity: string; image: BrowserImageVersion } | undefined;

/** Changes when any image file is added, removed, replaced or written. */
function imageIdentity(imageDir: string): string {
  const dir = fs.realpathSync(imageDir);
  const files = ["release.json", ...fs.readdirSync(path.join(dir, "image")).sort().map(name => path.join("image", name))];
  return JSON.stringify([dir, ...files.map(file => {
    const { dev, ino, size, mtimeNs, ctimeNs } = fs.lstatSync(path.join(dir, file), { bigint: true });
    return [file, ...[dev, ino, size, mtimeNs, ctimeNs].map(String)];
  })]);
}

function verifiedImageVersion(imageDir: string): BrowserImageVersion {
  const identity = imageIdentity(imageDir);
  if (lastVerified?.identity === identity) return lastVerified.image;
  lastVerified = undefined;
  const image = verifyBrowserImageBundle(imageDir);
  if (imageIdentity(imageDir) === identity) lastVerified = { identity, image };
  return image;
}

/** Reads and checks the whole image for one launch, in small steps so the broker keeps answering. @internal */
export async function verifyImageForLaunch(imageDir: string): Promise<void> {
  lastVerified = undefined;
  const identity = imageIdentity(imageDir);
  const checks = imageChecks(imageDir);
  let step = checks.next();
  while (!step.done) {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(step.value, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
    step = checks.next(hash.digest("hex"));
  }
  if (imageIdentity(imageDir) !== identity) throw new Error("The Hosted Browser image changed while it was being checked. Try again.");
  lastVerified = { identity, image: step.value };
}

export function getBrowserImageStatus(dataDir: string): BrowserImageStatus {
  const hardwareAccel = checkBrowserHardwareAccel();
  if (browserGuestPins.disabled) {
    return {
      installed: false,
      ready: false,
      disabled: true,
      disabledReason: browserGuestPins.disabledReason || "Hosted Browser is disabled by security policy.",
      imageDir: null,
      hardwareAccel,
      reason: browserGuestPins.disabledReason || "Hosted Browser is disabled.",
    };
  }
  const imageDir = resolveBrowserImageDir(dataDir);
  if (!imageDir) {
    return {
      installed: false,
      ready: false,
      disabled: false,
      imageDir: null,
      hardwareAccel,
      reason: hardwareAccel.available
        ? "Browser VM image is not installed yet."
        : hardwareAccel.reason,
    };
  }
  try {
    const verified = verifiedImageVersion(imageDir);
    const qemu = resolveQemuBinary();
    const ready = hardwareAccel.available && Boolean(qemu);
    return {
      installed: true,
      ready,
      disabled: false,
      imageDir,
      version: verified.version,
      chromiumVersion: verified.chromiumVersion,
      chromiumMajor: verified.chromiumMajor,
      hardwareAccel,
      ...(!ready ? { reason: !hardwareAccel.available ? hardwareAccel.reason : "Trusted QEMU binary is unavailable." } : {}),
    };
  } catch (err) {
    return {
      installed: true,
      ready: false,
      disabled: false,
      imageDir,
      hardwareAccel,
      reason: err instanceof Error ? err.message : "Browser guest image verification failed.",
    };
  }
}

/**
 * Spawns one disposable, OS-confined Browser Gondolin VM (monitor + browser-controller).
 * Returns the controller child handle and its dedicated `fd 4` duplex proxy tunnel.
 */
export async function launchBrowserGuest(dataDir: string): Promise<BrowserGuestHandle> {
  let work: string | undefined;
  let monitor: ChildProcessWithoutNullStreams | undefined;
  const cleanup = () => {
    if (work) safeRmTree(work);
  };
  try {
    if (process.platform === "win32") withoutEngine("browser-guest", "The Hosted Browser VM");
    const accel = checkBrowserHardwareAccel();
    if (!accel.available) {
      throw new Error(accel.reason || "Hardware virtualization is required for the Hosted Browser VM.");
    }
    const imageDir = resolveBrowserImageDir(dataDir);
    if (!imageDir) {
      throw new Error("Hosted Browser VM image is not installed yet.");
    }
    // Everything after this wait runs in one go, so the checked files are the ones that start.
    await verifyImageForLaunch(imageDir);
    const baseBundle = guestBundlePath();
    verifyGuestBundle(baseBundle, {
      verifyMacApp: (appReal: string) => {
        if (!verifyMacAppSignatureSync(appReal).ok) {
          throw new Error("The signed macOS app bundle failed code-signature verification.");
        }
      },
    });
    const qemu = resolveQemuBinary();
    if (!qemu) throw new Error("The trusted QEMU binary is unavailable.");

    requireChildVolume(dataDir, "work");
    const parent = brokerDirectory(path.join(fs.realpathSync(dataDir), "child-work"));
    work = fs.mkdtempSync(path.join(parent, "browser-"));
    const controllerDir = brokerDirectory(path.join(work, "controller"));
    const monitorDir = brokerDirectory(path.join(work, "monitor"));
    const assets = fs.realpathSync(baseBundle);
    const realImageDir = fs.realpathSync(imageDir);
    const realController = fs.realpathSync(BROWSER_CONTROLLER_PATH);

    const monitorSpec = wrapGuestCommand(assets, qemu, monitorDir, true, dataDir, {
      imageDir: realImageDir,
    });
    const controllerSpec = wrapGuestCommand(assets, qemu, controllerDir, false, dataDir, {
      imageDir: realImageDir,
      controllerEntry: realController,
      emulated: accel.engine === "tcg",
    });

    monitor = spawnWrapped(monitorSpec, {
      cwd: monitorDir,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    const killMonitor = (daemon: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) => {
      if (process.platform !== "win32" && daemon.pid) {
        try {
          process.kill(-daemon.pid, signal);
          return;
        } catch {
          // Process group already exited.
        }
      }
      try {
        daemon.kill(signal);
      } catch {
        // Already exited.
      }
    };

    // stdio[3] -> gondolind CBOR channel; stdio[4] -> raw binary mux tunnel to browser-proxy-worker.
    const child = spawnWrapped(controllerSpec, {
      cwd: controllerDir,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    const controllerClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const daemon = monitor;
    const channel = child.stdio[3 as number] as Duplex;
    const proxyTunnel = child.stdio[4 as number] as Duplex;

    channel.on("error", () => killMonitor(daemon, "SIGTERM"));
    daemon.stdin.on("error", () => channel.end());
    daemon.stderr.resume();
    channel.pipe(daemon.stdin);
    daemon.stdout.pipe(channel);

    const finished = new Promise<void>((resolve) =>
      daemon.once("close", () => {
        channel.end();
        resolve();
      }),
    );
    const onProcessExit = () => killMonitor(daemon, "SIGKILL");
    process.once("exit", onProcessExit);
    daemon.on("error", () => child.kill("SIGKILL"));

    const shutdownComplete = controllerClosed.then(async () => {
      daemon.stdin.end();
      const timer = setTimeout(() => killMonitor(daemon, "SIGKILL"), 2_500);
      try {
        await finished;
      } finally {
        clearTimeout(timer);
        killMonitor(daemon, "SIGKILL");
        process.off("exit", onProcessExit);
        cleanup();
      }
    });

    return {
      child,
      proxyTunnel,
      shutdownComplete,
      kill: () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        killMonitor(daemon, "SIGKILL");
      },
    };
  } catch (error) {
    if (monitor) {
      if (process.platform !== "win32" && monitor.pid) {
        try {
          process.kill(-monitor.pid, "SIGKILL");
        } catch {
          // Group already exited.
        }
      }
      try {
        monitor.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
    cleanup();
    throw error;
  }
}
