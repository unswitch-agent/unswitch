// Trusted offline host controller for a disposable Gondolin Browser VM.
// Runs inside the OS-confined `"guest"` sandbox with zero IP network and zero vault access.
// - fd 3: CBOR transport to sibling `gondolind` monitor
// - fd 4: opaque binary multiplexed proxy tunnel to OS-sandboxed `browser-proxy-worker.mjs`
// - stdin / stdout: newline-delimited JSON control frames with Vault Broker (`BrowserAuthority`)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Socket } from "node:net";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";

const bundleDir = process.env.UNSWITCH_GUEST_BUNDLE;
const imageDir = process.env.UNSWITCH_BROWSER_IMAGE;
const scratch = process.env.TMPDIR;
const qemuPath = process.env.UNSWITCH_QEMU;
// The broker says so when the processor is emulated. Starting then takes several times as long.
const emulated = process.argv[2] === "emulated";

if (
  !bundleDir ||
  !imageDir ||
  !scratch ||
  !qemuPath ||
  !path.isAbsolute(bundleDir) ||
  !path.isAbsolute(imageDir) ||
  !path.isAbsolute(scratch) ||
  !path.isAbsolute(qemuPath)
) {
  throw new Error("Missing broker browser launch settings.");
}

process.chdir(scratch);
process.umask(0o077);
process.env.HOME = scratch;
process.env.XDG_CACHE_HOME = scratch;
process.env.TMPDIR = scratch;

// Root runs this in the guest before the browser starts, with the session certificate as its input:
// - Linux gives eth0 an IPv6 address and confirms it about two seconds after boot. Chromium takes that for a network
//   change, and a page that is connecting then fails with ERR_NETWORK_CHANGED. Pages only use the proxy on 127.0.0.1.
// - Chromium keeps canvases and layers in /dev/shm, and a full one crashes the tab even with memory free. Allow half of
//   the VM, the Linux default. It uses memory only for what is stored.
// - The public certificate goes into the `/run` tmpfs, where uid 1003 can only read it.
// tests/browser-launcher.test.ts reads this line and runs it in the image.
const PREPARE_GUEST = "(cd /proc/sys/net/ipv6/conf/eth0 2>/dev/null || exit 0; echo 1 > disable_ipv6) && mkdir -p /dev/shm /run/unswitch-browser && (grep -q ' /dev/shm tmpfs ' /proc/mounts || mount -t tmpfs -o mode=1777,size=50% tmpfs /dev/shm) && cat > /run/unswitch-browser/ca.crt && chmod 0644 /run/unswitch-browser/ca.crt";

let stopping = false;
let vm;
let proxyProc;
let browserProc;
let started = false;
const abort = new AbortController();
let ended;
const lifetime = new Promise((resolve) => {
  ended = resolve;
});

function stop() {
  if (stopping) return;
  stopping = true;
  abort.abort();
  ended();
}

// Hard 60-minute VM ceiling matching the base guest controller.
const deadline = setTimeout(stop, 60 * 60_000);
process.stdin.on("end", stop).on("error", stop);
process.stdout.on("error", stop);
process.on("SIGTERM", stop);

async function verifyFiles(base, names, hashes) {
  for (const name of names) {
    if (
      !name.split("/").every((part) => part && part !== "." && part !== ".." && !part.includes("\\")) ||
      !fs.lstatSync(path.join(base, name)).isFile()
    ) {
      throw new Error("Invalid browser guest distribution.");
    }
    const digest = createHash("sha256");
    for await (const part of fs.createReadStream(path.join(base, name))) digest.update(part);
    if (digest.digest("hex") !== hashes[name]) {
      throw new Error(`Browser guest integrity check failed for ${name}.`);
    }
  }
}

try {
  const baseRelease = JSON.parse(fs.readFileSync(path.join(bundleDir, "release.json"), "utf8"));
  await verifyFiles(
    bundleDir,
    [
      "package.json",
      "sdk.mjs",
      "gondolind",
      "framing.mjs",
      ...Object.keys(baseRelease.sums).filter((n) => n.startsWith("vendored-node-vfs/")),
    ],
    baseRelease.sums,
  );

  const browserRelease = JSON.parse(fs.readFileSync(path.join(imageDir, "release.json"), "utf8"));
  const image = path.join(imageDir, "image");
  await verifyFiles(image, ["manifest.json"], { "manifest.json": browserRelease.sums["image/manifest.json"] });
  const manifest = JSON.parse(fs.readFileSync(path.join(image, "manifest.json"), "utf8"));
  const assetHashes = Object.fromEntries(
    Object.entries(manifest.assets).map(([key, name]) => [name, manifest.checksums[key]]),
  );
  await verifyFiles(image, Object.keys(assetHashes), assetHashes);

  if (stopping) throw new Error("Stopped.");
  process.env.GONDOLIN_GUEST_DIR = image;
  process.env.GONDOLIN_VIRTIOFS = "0";

  const { attachJsonLineReader, encodeJsonLine } = await import(pathToFileURL(path.join(bundleDir, "framing.mjs")).href);
  const { VM } = await import(pathToFileURL(path.join(bundleDir, "sdk.mjs")).href);

  const send = (frame) => {
    if (!stopping) process.stdout.write(encodeJsonLine(frame));
  };

  const created = await Promise.race([
    VM.create({
      startTimeoutMs: emulated ? 300_000 : 120_000,
      native: {
        image,
        remote: true,
        connect: () => {
          const stream = new Socket({ fd: 3, readable: true, writable: true });
          const exited = new Promise((resolve) => stream.once("close", () => resolve({ code: null })));
          stream.on("error", () => stream.destroy());
          return {
            write: (data) => stream.write(data),
            onStdout: (listener) => stream.on("data", listener),
            close: () => stream.end(),
            kill: () => stream.destroy(),
            exited,
          };
        },
      },
      // An emulated ARM processor signs pointers with a slow cipher unless told otherwise.
      sandbox: { vmm: "qemu", qemuPath, ...(emulated && process.arch === "arm64" ? { cpu: "max,pauth-impdef=on" } : {}) },
      cpus: emulated ? Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 2))) : 2,
      // Chromium sizes each tab from the VM. With 2G, a heavy site crashes its tab near 1 GB.
      memory: os.totalmem() >= 15 * 1024 ** 3 ? "4G" : "2G",
      rootfs: { mode: "readonly" },
      tmpfs: {
        "/tmp": { size: "128m" },
        "/work": { size: "256m" },
        "/proxy": { size: "8m" },
        "/root": { size: "4m", mode: "0700" },
      },
      dns: { mode: "synthetic" },
      allowWebSockets: false,
      httpHooks: { isRequestAllowed: () => false, isIpAllowed: () => false },
      vfs: { mounts: {} },
    }),
    lifetime.then(() => null),
  ]);

  if (!created || stopping) {
    await created?.close().catch(() => {});
    throw new Error("Stopped.");
  }
  vm = created;
  await Promise.race([vm.start(), lifetime]);
  if (stopping) throw new Error("Stopped.");

  const proxyTunnel = new Socket({ fd: 4, readable: true, writable: true });
  proxyTunnel.on("error", stop);
  proxyTunnel.on("close", stop);

  async function bootWorkers(caPem) {
    if (started || stopping) return;
    started = true;
    if (typeof caPem !== "string" || !caPem.includes("BEGIN CERTIFICATE") || caPem.length > 16_384) {
      throw new Error("Invalid browser session CA certificate.");
    }
    const prepared = await vm.exec(["/bin/sh", "-c", PREPARE_GUEST], {
      stdin: caPem, stdout: "ignore", stderr: "ignore", signal: abort.signal,
    });
    if (prepared.exitCode !== 0) {
      throw new Error("Failed to prepare the browser VM and its session certificate.");
    }

    const launcherCmd = ["/usr/bin/python3", "-IS", "/opt/unswitch/browser-launcher.py"];

    // 1. Start unprivileged proxy bridge (uid 1002) piped directly to fd 4 binary mux tunnel.
    const proxyStdout = new PassThrough();
    proxyStdout.on("data", (chunk) => {
      if (!stopping) proxyTunnel.write(chunk);
    });
    proxyProc = vm.exec([...launcherCmd, "proxy"], {
      stdin: true,
      stdout: proxyStdout,
      stderr: "ignore",
      signal: abort.signal,
    });
    proxyTunnel.on("data", (chunk) => {
      if (!stopping && proxyProc) {
        try {
          proxyProc.write(chunk);
        } catch {
          stop();
        }
      }
    });
    Promise.resolve(proxyProc).then(stop, stop);

    // 2. Start unprivileged Playwright/Chromium driver (uid 1003) on JSON-line control pipe.
    const browserStdout = new PassThrough();
    const browserStderr = new PassThrough();
    let stderrTail = "";
    browserStderr.on("data", (chunk) => {
      if (stderrTail.length < 1024) {
        stderrTail += Buffer.from(chunk).toString("utf8").slice(0, 1024 - stderrTail.length);
      }
    });
    attachJsonLineReader(
      browserStdout,
      (line) => {
        try {
          send(JSON.parse(line));
        } catch {
          stop();
        }
      },
      { maxFrameBytes: 8 * 1024 * 1024, onOverflow: stop },
    );
    browserProc = vm.exec([...launcherCmd, "browser", ...(emulated ? ["emulated"] : [])], {
      stdin: true,
      stdout: browserStdout,
      stderr: browserStderr,
      signal: abort.signal,
    });
    Promise.resolve(browserProc).then(
      (res) => {
        if (!stopping && res?.exitCode !== 0 && stderrTail) {
          send({ op: "fatal", error: stderrTail.replace(/[\r\n\t]+/g, " ").trim().slice(0, 400) });
        }
        stop();
      },
      stop,
    );
  }

  attachJsonLineReader(
    process.stdin,
    (line) => {
      try {
        const frame = JSON.parse(line);
        if (frame.op === "boot") {
          void bootWorkers(frame.caPem).catch((err) => {
            send({ op: "fatal", error: err instanceof Error ? err.message : "Browser worker boot failed." });
            stop();
          });
        } else if (frame.op === "close") {
          if (browserProc) {
            try {
              browserProc.write(JSON.stringify({ op: "close" }) + "\n");
            } catch {
              // Ignore write error while shutting down.
            }
          }
          stop();
        } else if (browserProc) {
          const bytes = Buffer.from(line + "\n");
          for (let i = 0; i < bytes.length; i += 256 * 1024) {
            browserProc.write(bytes.subarray(i, i + 256 * 1024));
          }
        }
      } catch {
        stop();
      }
    },
    { maxFrameBytes: 17 * 1024 * 1024, onOverflow: stop },
  );

  process.stdout.write("UNSWITCH-BROWSER-GUEST/1\n");
  await lifetime;
} catch (error) {
  const detail = String(error?.message ?? "unknown browser startup error")
    .replace(/[\p{C}\n]/gu, " ")
    .slice(0, 400);
  process.stderr.write("Gondolin could not verify or start the browser VM: " + detail + "\n");
  process.exitCode = 1;
} finally {
  stop();
  clearTimeout(deadline);
  await vm?.close().catch(() => {});
  process.stdin.destroy();
}
