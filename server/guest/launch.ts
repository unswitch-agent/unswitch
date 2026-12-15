// Only the broker chooses executables, writable storage and the host sandbox.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { requireChildVolume } from "../broker/child-volumes.ts";
import { WORK_VOLUME_UNAVAILABLE } from "../broker/protocol.ts";
import { brokerDirectory, safeRmTree } from "../store/private.ts";
import { wrapGuestCommand, spawnWrapped, type WrappedSpawn } from "../security/process-sandbox.ts";
import { withoutEngine } from "../security/sandbox-platform.ts";
import { resolveTrustedExecutable, verifyMacAppSignatureSync, verifySealedMacAppBundleSync } from "../security/sealed-binary.ts";

import { verifyGuestBundle } from "./verify-bundle.mjs";
import { verifyQemuBundle } from "./verify-qemu.mjs";

const defaultBundle = fileURLToPath(new URL("./build/" + process.platform + "-" + process.arch + "/", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Resolves the host's Gondolin guest bundle directory.
 * On Linux/WSL when `server/guest/build/linux-<arch>` is not bundled inside the app archive,
 * falls back strictly to a verified root-owned non-symlink `/opt/unswitch/guest`.
 */
export function resolveGuestBundlePath(opts: {
  platform?: NodeJS.Platform | string;
  defaultBundle?: string;
  wslGuestDir?: string;
  allowNonRootForTest?: boolean;
} = {}): string {
  const platform = opts.platform ?? process.platform;
  const primary = opts.defaultBundle ?? defaultBundle;
  if (fs.existsSync(path.join(primary, "release.json"))) return primary;
  if (platform === "linux") {
    const wslGuest = opts.wslGuestDir ?? "/opt/unswitch/guest";
    try {
      const st = fs.lstatSync(wslGuest);
      const ownerOk = opts.allowNonRootForTest === true || st.uid === 0;
      if (st.isDirectory() && !st.isSymbolicLink() && ownerOk && (st.mode & 0o022) === 0 && fs.existsSync(path.join(wslGuest, "release.json"))) {
        return wslGuest;
      }
    } catch {
      // Absent or inaccessible; fall through to default path (fails availability/verify checks).
    }
  }
  return primary;
}

/** Absolute path to the host platform's expected Gondolin guest bundle directory. */
export function guestBundlePath(): string {
  return resolveGuestBundlePath();
}

export function resolveQemuBinary(opts: {
  platform?: NodeJS.Platform | string;
  arch?: string;
  rootDir?: string;
  resourcesDir?: string;
} = {}): string | undefined {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const rootDir = (opts.rootDir ?? root).replace(/[\\/]+$/, "");
  const resources = opts.resourcesDir ?? path.dirname(rootDir);
  const name = arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
  const trustedOpts = { requireTrustedOwner: true, allowedBasenames: new Set([name]) };

  const installedApp =
    platform === "darwin" &&
    path.basename(resources) === "Resources" &&
    path.basename(path.dirname(resources)) === "Contents";
  if (installedApp) {
    const qemu = resolveTrustedExecutable([path.join(resources, "runtime", "qemu", name)], trustedOpts);
    if (!qemu) return undefined;
    const digestFile = path.join(resources, "qemu.sha256");
    // Seal verification covers the digest, its location and both code signatures together.
    let bundleReal: string;
    try {
      bundleReal = fs.realpathSync(path.dirname(path.dirname(resources)));
    } catch {
      return undefined;
    }
    if (!verifySealedMacAppBundleSync({ bundleReal, binaryReal: qemu, digestFile })) {
      return undefined;
    }
    return qemu;
  }

  const releasesDir = path.dirname(rootDir);
  const installRoot = path.dirname(releasesDir);
  const isCliRelease =
    path.basename(releasesDir) === "releases" && fs.existsSync(path.join(installRoot, "release.json"));
  if (isCliRelease) {
    if (platform !== "darwin") {
      return resolveTrustedExecutable(["/usr/local/bin", "/usr/bin"].map((d) => path.join(d, name)), trustedOpts) ?? undefined;
    }
    const cliQemuDir = path.join(installRoot, "runtime", "qemu");
    const qemuConfigDir = path.join(rootDir, "packaging", "qemu");
    try {
      if (fs.existsSync(path.join(qemuConfigDir, "build.sh"))) {
        verifyQemuBundle(cliQemuDir, { qemuDir: qemuConfigDir });
      }
    } catch {
      return undefined;
    }
    return resolveTrustedExecutable([path.join(cliQemuDir, name)], trustedOpts) ?? undefined;
  }

  if (platform === "darwin") {
    const checkoutQemuDir = path.join(rootDir, "packaging", "qemu", "build", "qemu");
    if (fs.existsSync(checkoutQemuDir)) {
      try {
        verifyQemuBundle(checkoutQemuDir, { qemuDir: path.join(rootDir, "packaging", "qemu") });
      } catch {
        return undefined;
      }
      return resolveTrustedExecutable([path.join(checkoutQemuDir, name)], trustedOpts) ?? undefined;
    }
    return resolveTrustedExecutable(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map((d) => path.join(d, name)), trustedOpts) ?? undefined;
  }

  return resolveTrustedExecutable(["/usr/local/bin", "/usr/bin"].map((d) => path.join(d, name)), trustedOpts) ?? undefined;
}

function hasGuestFiles(bundleDir: string): boolean {
  if (!["arm64", "x64"].includes(process.arch)) return false;
  if (!["darwin", "linux"].includes(process.platform)) return false;
  return ["controller.mjs", "gondolind", "sdk.mjs", "release.json", "image/manifest.json"].every(file => fs.existsSync(path.join(bundleDir, file)));
}

export function guestAvailable() {
  return hasGuestFiles(guestBundlePath()) && !!resolveQemuBinary();
}

export function launchGuest(dataDir: string) {
  let work: string | undefined;
  let monitor: ChildProcessWithoutNullStreams | undefined;
  const cleanup = () => { if (work) safeRmTree(work); };
  try {
    if (process.platform === "win32") withoutEngine("run-guest", "The Gondolin host");
    const bundleDir = guestBundlePath();
    if (!hasGuestFiles(bundleDir)) throw new Error("The Gondolin runtime is unavailable. Check the guest bundle and host platform.");
    verifyGuestBundle(bundleDir, {
      verifyMacApp: (appReal: string) => {
        if (!verifyMacAppSignatureSync(appReal).ok) {
          throw new Error("The signed macOS app bundle failed code-signature verification.");
        }
      },
    });
    const qemu = resolveQemuBinary();
    if (!qemu) throw new Error("The trusted QEMU binary is unavailable.");
    try {
      requireChildVolume(dataDir, "work");
    } catch (cause) {
      // Keep OS paths and authentication failures inside the broker. The runtime
      // only needs to distinguish storage from other guest startup failures.
      throw new Error(WORK_VOLUME_UNAVAILABLE, { cause });
    }
    const parent = brokerDirectory(path.join(fs.realpathSync(dataDir), "child-work"));
    work = fs.mkdtempSync(path.join(parent, "vm-"));
    const controllerDir = brokerDirectory(path.join(work, "controller"));
    const monitorDir = brokerDirectory(path.join(work, "monitor"));
    const assets = fs.realpathSync(bundleDir);
    const spec: WrappedSpawn = wrapGuestCommand(assets, qemu, controllerDir, false, dataDir);
    monitor = spawnWrapped(wrapGuestCommand(assets, qemu, monitorDir, true, dataDir),
      { cwd: monitorDir, stdio: ["pipe", "pipe", "pipe"], detached: true, windowsHide: true }) as ChildProcessWithoutNullStreams;
    const killMonitor = (daemon: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) => {
      if (process.platform !== "win32" && daemon.pid) {
        try { process.kill(-daemon.pid, signal); return; } catch { /* Group already exited. */ }
      }
      try { daemon.kill(signal); } catch { /* Already exited. */ }
    };
    const child = spawnWrapped(spec, { cwd: work ? path.join(work, "controller") : undefined, stdio: monitor ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"], windowsHide: true }) as ChildProcessWithoutNullStreams;
    const controllerClosed = new Promise<void>(resolve => child.once("close", () => resolve()));
    let allClosed = controllerClosed;
    if (monitor) {
      const daemon = monitor;
      const channel = child.stdio[3 as number] as import("node:stream").Duplex;
      channel.on("error", () => killMonitor(daemon, "SIGTERM"));
      daemon.stdin.on("error", () => channel.end());
      daemon.stderr.resume();
      channel.pipe(daemon.stdin);
      daemon.stdout.pipe(channel);
      const finished = new Promise<void>(resolve => daemon.once("close", () => { channel.end(); resolve(); }));
      const onProcessExit = () => killMonitor(daemon, "SIGKILL");
      process.once("exit", onProcessExit);
      daemon.on("error", () => child.kill());
      allClosed = controllerClosed.then(async () => {
        // Give the monitor time to reap QEMU after its control channel closes, then unconditionally
        // SIGKILL the monitor's process group so QEMU cannot survive an abrupt gondolind crash.
        daemon.stdin.end();
        const timer = setTimeout(() => killMonitor(daemon, "SIGKILL"), 3000);
        try {
          await finished;
        } finally {
          clearTimeout(timer);
          killMonitor(daemon, "SIGKILL");
          process.off("exit", onProcessExit);
        }
      });
    }
    return Object.assign(child, { shutdownComplete: allClosed.then(cleanup) });
  } catch (error) {
    if (monitor) {
      if (process.platform !== "win32" && monitor.pid) {
        try { process.kill(-monitor.pid, "SIGKILL"); } catch { /* Group already exited. */ }
      }
      try { monitor.kill("SIGKILL"); } catch { /* Already exited. */ }
    }
    cleanup();
    throw error;
  }
}

const GUEST_GREETING = Buffer.from("UNSWITCH-GUEST/1\n");

/**
 * Consumes the exact guest protocol greeting from `stdout` using `"readable"` mode
 * without touching any trailing payload bytes, then removes the `"readable"` listener
 * so downstream `"data"` consumers can resume the stream cleanly.
 */
export function consumeGuestGreeting(
  stdout: import("node:stream").Readable,
  lifecycle: Pick<import("node:events").EventEmitter, "once" | "off">,
  startup: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      stdout.off("readable", read);
      stdout.off("end", closed);
      lifecycle.off("close", closed);
      lifecycle.off("error", onError);
      startup.removeEventListener("abort", aborted);
      if (error) reject(error); else resolve();
    }
    function closed() { finish(new Error("The isolated MCP guest could not start.")); }
    function onError(err: unknown) { finish(err instanceof Error ? err : new Error(String(err))); }
    function aborted() { finish(new Error("MCP guest startup stopped.")); }
    function read() {
      const bytes = stdout.read(GUEST_GREETING.length) as Buffer | null;
      if (bytes) finish(bytes.equals(GUEST_GREETING) ? undefined : new Error("Unexpected guest protocol."));
    }
    stdout.on("readable", read);
    stdout.once("end", closed);
    lifecycle.once("close", closed);
    lifecycle.once("error", onError);
    startup.addEventListener("abort", aborted, { once: true });
    if (startup.aborted) aborted();
  });
}

/** Select a single offline stdio program before handing any stream to its caller. */
export async function launchStdioGuest(dataDir: string, argv: string[], signal: AbortSignal) {
  const child = launchGuest(dataDir);
  const startup = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  try {
    await consumeGuestGreeting(child.stdout, child, startup);
    child.stdin.on("error", () => {});
    child.stdin.write("M" + JSON.stringify(argv) + "\n");
    return child;
  } catch (error) {
    child.kill("SIGKILL");
    await child.shutdownComplete;
    throw error;
  }
}
