import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { BrowserGuestInstaller, resolveBrowserBuildTools } from "../server/broker/browser-guest-installer.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { BrokerWebPolicyOwner } from "../server/broker/web-policy-owner.ts";
import { DisclosureReviewer } from "../server/disclosure/service.ts";
import {
  buildBrowserBuildBwrapArgs,
  buildBrowserBuildMacProfile,
  wrapBrowserBuildCommand,
} from "../server/security/process-sandbox.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { deferred } from "./helpers/deferred.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Minimal ustar tar builder for synthetic verified Browser VM archive fixtures. */
function buildTarGz(files: Record<string, Buffer | string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, raw] of Object.entries(files)) {
    const content = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
    hdr.write("0000644\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(content.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    hdr.write("00000000000\0", 136, 12, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = 0x30; // regular file
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(hdr);
    if (content.length > 0) {
      blocks.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function makeFixtureBundleArchive(): { archive: Buffer; sha256: string; size: number } {
  const kernel = Buffer.from("synthetic-kernel-bytes");
  const initrd = Buffer.from("synthetic-initrd-bytes");
  const rootfs = Buffer.from("synthetic-rootfs-bytes");
  const manifest = JSON.stringify({
    assets: { kernel: "vmlinuz-virt", initramfs: "initramfs.cpio.lz4", rootfs: "rootfs.ext4" },
    checksums: {
      kernel: sha256(kernel),
      initramfs: sha256(initrd),
      rootfs: sha256(rootfs),
    },
  });
  const release = JSON.stringify({
    version: 12,
    platform: process.platform,
    arch: process.arch,
    chromiumVersion: "145.0.7632.116-r0",
    sums: {
      "image/manifest.json": sha256(manifest),
      "image/vmlinuz-virt": sha256(kernel),
      "image/initramfs.cpio.lz4": sha256(initrd),
      "image/rootfs.ext4": sha256(rootfs),
    },
  });
  const archive = buildTarGz({
    "release.json": release,
    "image/manifest.json": manifest,
    "image/vmlinuz-virt": kernel,
    "image/initramfs.cpio.lz4": initrd,
    "image/rootfs.ext4": rootfs,
  });
  return { archive, sha256: sha256(archive), size: archive.byteLength };
}

function makePolicy(tmpDir: string, blockedOrigin?: string): BrokerWebPolicyOwner {
  const vault = new EncryptedVaultStore(tmpDir, { requireOsKeyring: false }).markBrokerOwned();
  const direct = new DirectAccounts(vault, tmpDir, fetch);
  const reviewer = new DisclosureReviewer(tmpDir, () => {});
  const owner = new BrokerWebPolicyOwner(tmpDir, vault, direct, reviewer, () => {});
  owner.handleInitialize({ apps: [] });
  if (blockedOrigin) {
    owner.commitWebPolicy({
      webRules: [{ target: blockedOrigin, scope: "site", access: "read", decision: "deny" }],
    });
  }
  return owner;
}

test("browser-build sandbox profiles enforce strictly offline network and isolate writes to workDir", () => {
  const tmpDir = makeTempDir("unswitch-browser-build-profile-");
  const workDir = path.join(tmpDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const mac = buildBrowserBuildMacProfile({
      dataDir: tmpDir,
      workDir,
      baseBundleDir: tmpDir,
      mke2fsPath: "/opt/homebrew/opt/e2fsprogs/sbin/mke2fs",
      debugfsPath: "/opt/homebrew/opt/e2fsprogs/sbin/debugfs",
      lz4Path: "/opt/homebrew/bin/lz4",
    });
    assert.match(mac, /\(deny network\*\)/);
    assert.match(mac, /\(deny network-outbound\)/);
    assert.match(mac, /\(deny file-write\*\)/);
    assert.match(mac, /com\.apple\.SecurityServer/);
    assert.match(mac, /\[bB\]\[rR\]\[oO\]\[kK\]\[eE\]\[rR\]-\[pP\]\[rR\]\[iI\]\[vV\]\[aA\]\[tT\]\[eE\]/);

    const existing = new Set<string>([
      "/usr",
      "/lib",
      "/bin",
      "/sbin",
      "/usr/sbin",
      workDir,
      tmpDir,
      process.execPath,
      "/usr/sbin/mke2fs",
      "/usr/sbin/debugfs",
      "/usr/bin/lz4",
    ]);
    const bwrap = buildBrowserBuildBwrapArgs(
      path.resolve("server/guest/browser-image-assembler.mjs"),
      [path.join(workDir, "cfg.json")],
      { LANG: "C", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      {
        dataDir: tmpDir,
        workDir,
        baseBundleDir: tmpDir,
        mke2fsPath: "/usr/sbin/mke2fs",
        debugfsPath: "/usr/sbin/debugfs",
        lz4Path: "/usr/bin/lz4",
        existingPaths: existing,
      },
    );
    assert.ok(bwrap.includes("--unshare-all"));
    assert.ok(bwrap.includes("--remount-ro"));
    assert.ok(!bwrap.includes("DBUS_SESSION_BUS_ADDRESS"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function isolatedImageStatus(dataDir: string) {
  const key = `${process.platform}-${process.arch}`;
  const dir = path.join(dataDir, "browser-guest", key);
  const installed = fs.existsSync(path.join(dir, "release.json"));
  return {
    installed,
    ready: installed,
    disabled: false,
    imageDir: installed ? dir : null,
    hardwareAccel: { available: true, engine: "hvf" as const },
  };
}

// Native Windows runs the application through WSL2. The native process
// must refuse installation before it starts a download, even with mock hardware.
test("BrowserGuestInstaller directs native Windows to WSL2 without fetching an image", {
  skip: process.platform !== "win32",
}, async () => {
  const tmpDir = makeTempDir("unswitch-browser-installer-windows-");
  try {
    let attempted = false;
    const installer = new BrowserGuestInstaller(tmpDir, makePolicy(tmpDir), {
      getImageStatus: isolatedImageStatus,
      checkHardwareAccel: () => ({ available: true, engine: "kvm" }),
      resolveQemu: () => "/usr/bin/qemu",
      fetchBytes: async () => {
        attempted = true;
        throw new Error("Unexpected download on native Windows");
      },
    });
    const started = installer.startInstall();
    assert.equal(started.state, "error");
    assert.match(started.error ?? "", /WSL 2 with KVM/);
    assert.equal((await installer.whenIdle()).state, "error");
    assert.equal(attempted, false);
    assert.equal(fs.existsSync(path.join(tmpDir, "browser-guest")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const supportedHost = { skip: process.platform === "win32" ? "Image installation runs inside WSL2" : false };

test("offline browser setup extracts the base guest under Library/Application Support and rejects missing or empty helpers", supportedHost, t => {
  let tools: ReturnType<typeof resolveBrowserBuildTools>;
  try {
    tools = resolveBrowserBuildTools();
  } catch (err) {
    if (process.env.CI && process.platform === "linux") throw err;
    return t.skip("Requires the browser image tools e2fsprogs, lz4 and cpio.");
  }
  const root = fs.realpathSync(makeTempDir("unswitch-browser-setup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "Library", "Application Support", 'Browser "Fixture"');
  const baseBundleDir = path.join(root, "Base guest");
  const image = path.join(baseBundleDir, "image");
  const source = path.join(root, "rootfs");
  const bin = path.join(source, "usr", "bin");
  const helpers = ["sandboxd", "sandboxfs", "sandboxssh", "sandboxingress"];
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(image, { recursive: true });
  for (const name of helpers) fs.writeFileSync(path.join(bin, name), Buffer.from(name + "\0\xff", "latin1"));
  fs.writeFileSync(path.join(source, "init"), "# The host's settings when it sends them\n");
  // Stop after extracting the daemons and /init, before building a full Chromium image.
  fs.writeFileSync(path.join(image, "initramfs.cpio.lz4"),
    execFileSync(tools.lz4Path, ["-z", "-c"], { input: "invalid cpio fixture" }));
  const run = () => {
    execFileSync(tools.mke2fsPath, ["-q", "-F", "-t", "ext4", "-d", source, path.join(image, "rootfs.ext4"), "16M"]);
    const workDir = path.join(dataDir, "browser-guest", "browser-install-fixture");
    fs.mkdirSync(workDir, { recursive: true });
    const cfg = path.join(workDir, "config.json");
    fs.writeFileSync(cfg, JSON.stringify({ ...tools, baseBundleDir, workDir, outDir: path.join(workDir, "out") }));
    const wrapped = wrapBrowserBuildCommand(path.resolve("server/guest/browser-image-assembler.mjs"), [cfg],
      { LANG: "C", PATH: "/usr/bin:/bin" }, { ...tools, workDir, dataDir, baseBundleDir });
    const result = spawnSync(wrapped.command, wrapped.args, { cwd: workDir, env: wrapped.env, encoding: "utf8" });
    if (result.error) throw result.error;
    assert.equal(result.status, 1, result.stderr);
    return { workDir, stderr: result.stderr };
  };
  const assembled = run();
  assert.match(assembled.stderr, /not found in base initramfs/);
  for (const name of helpers) {
    const helper = path.join(assembled.workDir, "helpers", name);
    assert.deepEqual(fs.readFileSync(helper), fs.readFileSync(path.join(bin, name)));
    fs.accessSync(helper, fs.constants.X_OK);
  }
  assert.match(fs.readFileSync(path.join(assembled.workDir, "init", "rootfsInit"), "utf8"), /unprivileged_userns_clone/);
  for (const missing of [false, true]) {
    fs.rmSync(assembled.workDir, { recursive: true });
    const daemon = path.join(bin, "sandboxd");
    if (missing) fs.unlinkSync(daemon);
    else fs.truncateSync(daemon);
    assert.match(run().stderr, /Failed to extract \/usr\/bin\/sandboxd from base guest image/);
  }
});

test("the Windows setup brings every tool that builds the browser image and starts its VM", () => {
  const packages = /e2fsprogs lz4 cpio kmod/;
  for (const file of ["packaging/windows/wsl-runtime.Dockerfile", "packaging/windows/build-wsl-runtime.sh", "install.ps1"]) {
    assert.match(fs.readFileSync(file, "utf8"), packages, file);
  }
  const setup = fs.readFileSync("install.ps1", "utf8").split("$browserTools = @'")[1]?.split("'@")[0] ?? "";
  assert.match(setup, /for tool in mke2fs debugfs lz4 cpio modprobe; do/, "an existing installation gets them too");
});

test("the offline image build takes the verified kernel archive on each architecture", supportedHost, t => {
  const workDir = fs.realpathSync(makeTempDir("unswitch-browser-kernel-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const { libkrunfw } = JSON.parse(fs.readFileSync("packaging/guest/alpine-pins.json", "utf8")) as
    { libkrunfw: { version: string; archives: Record<string, { filename: string }> } };
  const folder = (arch: string) => path.join(workDir, "libkrunfw", "downloads", libkrunfw.version, arch);
  for (const [arch, { filename }] of Object.entries(libkrunfw.archives)) {
    fs.mkdirSync(folder(arch), { recursive: true });
    fs.writeFileSync(path.join(folder(arch), filename), "archive");
  }
  const script = path.join(workDir, "find.mjs");
  const find = (arch: string, offline: boolean) => {
    fs.writeFileSync(script, `${offline ? `import ${JSON.stringify(pathToFileURL(path.resolve("server/guest/offline-downloads.mjs")).href)};` : ""}
      import { __test } from ${JSON.stringify(pathToFileURL(path.resolve("node_modules/@earendil-works/gondolin/dist/src/build/native.js")).href)};
      const { archivePath } = await __test.downloadKrunArchive(${JSON.stringify(libkrunfw.version)}, ${JSON.stringify(arch)}, ${JSON.stringify(workDir)}, () => {});
      console.log(archivePath);`);
    const wrapped = wrapBrowserBuildCommand(script, [], { LANG: "C", PATH: "/usr/bin:/bin" },
      { workDir, dataDir: workDir, baseBundleDir: workDir, mke2fsPath: "/bin/sh", debugfsPath: "/bin/sh", lz4Path: "/bin/sh" });
    return spawnSync(wrapped.command, wrapped.args, { cwd: workDir, env: wrapped.env, encoding: "utf8" });
  };
  for (const [arch, { filename }] of Object.entries(libkrunfw.archives)) {
    const { stdout, stderr } = find(arch, true);
    assert.equal(stdout.trim(), path.join(folder(arch), filename), stderr);
  }
  // The sandbox has no network, so without the 404 the builder never gets to the archive for x86_64.
  assert.match(find("x86_64", false).stderr, /fetch failed/);
  // A file that is missing still stops the build.
  fs.rmSync(folder("x86_64"), { recursive: true });
  const missing = find("x86_64", true);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /404/);
  assert.match(fs.readFileSync("server/guest/browser-image-assembler.mjs", "utf8"), /"--import", new URL\("\.\/offline-downloads\.mjs", import\.meta\.url\)\.href, gondolinBin/);
});

test("BrowserGuestInstaller installs a verified prebuilt archive atomically, verifies checksums, and supports removal", supportedHost, async () => {
  const tmpDir = makeTempDir("unswitch-browser-installer-ok-");
  try {
    const webPolicy = makePolicy(tmpDir);
    const fixture = makeFixtureBundleArchive();
    const key = `${process.platform}-${process.arch}`;
    let fetchCalls = 0;

    const installer = new BrowserGuestInstaller(tmpDir, webPolicy, {
      getImageStatus: isolatedImageStatus,
      checkHardwareAccel: () => ({ available: true, engine: "hvf" }),
      resolveQemu: () => "/usr/bin/qemu",
      prebuiltImages: {
        [key]: {
          url: "https://github.com/unswitch-agent/unswitch/releases/download/v1/browser-vm.tar.gz",
          sha256: fixture.sha256,
          size: fixture.size,
        },
      },
      fetchBytes: async () => {
        fetchCalls++;
        return fixture.archive;
      },
    });

    const started = installer.startInstall();
    assert.equal(started.state, "downloading");
    // Single-flight deduplication: second call does not trigger a second download.
    const dup = installer.startInstall();
    assert.equal(dup.state, "downloading");

    const done = await installer.whenIdle();
    assert.equal(done.state, "ready", done.error);
    assert.equal(done.percent, 100);
    assert.equal(fetchCalls, 1);

    const installedRelease = path.join(tmpDir, "browser-guest", key, "release.json");
    assert.equal(fs.existsSync(installedRelease), true);
    // Work directory under child-work must be cleaned up automatically.
    const childWork = path.join(tmpDir, "child-work");
    const leftovers = fs.existsSync(childWork) ? fs.readdirSync(childWork) : [];
    assert.deepEqual(leftovers, []);

    const removed = installer.remove();
    assert.equal(removed.state, "idle");
    assert.equal(fs.existsSync(installedRelease), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BrowserGuestInstaller enforces Web Policy denies, rejects tampered archives, and supports cancellation", supportedHost, async () => {
  const tmpDir = makeTempDir("unswitch-browser-installer-sec-");
  try {
    const key = `${process.platform}-${process.arch}`;
    const fixture = makeFixtureBundleArchive();

    // 1. Web Policy deny blocks download before fetchBytes is ever called.
    const deniedPolicy = makePolicy(tmpDir, "https://github.com");
    let fetchAttempted = false;
    const blockedInstaller = new BrowserGuestInstaller(tmpDir, deniedPolicy, {
      getImageStatus: isolatedImageStatus,
      checkHardwareAccel: () => ({ available: true, engine: "hvf" }),
      resolveQemu: () => "/usr/bin/qemu",
      prebuiltImages: {
        [key]: {
          url: "https://github.com/unswitch-agent/unswitch/releases/download/v1/browser-vm.tar.gz",
          sha256: fixture.sha256,
          size: fixture.size,
        },
      },
      fetchBytes: async () => {
        fetchAttempted = true;
        return fixture.archive;
      },
    });
    blockedInstaller.startInstall();
    const blockedRes = await blockedInstaller.whenIdle();
    assert.equal(blockedRes.state, "error");
    assert.match(blockedRes.error ?? "", /Web Policies/i);
    assert.equal(fetchAttempted, false);

    // 2. Tampered archive fails SHA-256 verification and never installs.
    const tmpDir2 = makeTempDir("unswitch-browser-installer-tamper-");
    try {
      const okPolicy = makePolicy(tmpDir2);
      const tamperedInstaller = new BrowserGuestInstaller(tmpDir2, okPolicy, {
        getImageStatus: isolatedImageStatus,
        checkHardwareAccel: () => ({ available: true, engine: "hvf" }),
        resolveQemu: () => "/usr/bin/qemu",
        prebuiltImages: {
          [key]: {
            url: "https://github.com/unswitch-agent/unswitch/releases/download/v1/browser-vm.tar.gz",
            sha256: fixture.sha256,
            size: fixture.size,
          },
        },
        fetchBytes: async () => {
          const bad = Buffer.from(fixture.archive);
          bad[bad.length - 1] = (bad[bad.length - 1]! ^ 0xff) & 0xff;
          return bad;
        },
      });
      tamperedInstaller.startInstall();
      const tamperedRes = await tamperedInstaller.whenIdle();
      assert.equal(tamperedRes.state, "error");
      assert.match(tamperedRes.error ?? "", /SHA-256/i);
      assert.equal(fs.existsSync(path.join(tmpDir2, "browser-guest", key)), false);

      // 3. Cancellation aborts in-flight download cleanly.
      const cancelInstaller = new BrowserGuestInstaller(tmpDir2, okPolicy, {
        getImageStatus: isolatedImageStatus,
        checkHardwareAccel: () => ({ available: true, engine: "hvf" }),
        resolveQemu: () => "/usr/bin/qemu",
        prebuiltImages: {
          [key]: {
            url: "https://github.com/unswitch-agent/unswitch/releases/download/v1/browser-vm.tar.gz",
            sha256: fixture.sha256,
            size: fixture.size,
          },
        },
        fetchBytes: async (_url, signal) =>
          await new Promise<Buffer>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      });
      cancelInstaller.startInstall();
      cancelInstaller.cancel();
      const cancelledRes = await cancelInstaller.whenIdle();
      assert.equal(cancelledRes.state, "idle");
    } finally {
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BrowserGuestInstaller keeps the new setup running when a cancelled one finishes late", supportedHost, async () => {
  const tmpDir = makeTempDir("unswitch-browser-installer-restart-");
  try {
    const key = `${process.platform}-${process.arch}`;
    const fixture = makeFixtureBundleArchive();
    const fetches: ReturnType<typeof deferred<Buffer>>[] = [];
    const installer = new BrowserGuestInstaller(tmpDir, makePolicy(tmpDir), {
      getImageStatus: isolatedImageStatus,
      checkHardwareAccel: () => ({ available: true, engine: "hvf" }),
      resolveQemu: () => "/usr/bin/qemu",
      prebuiltImages: {
        [key]: {
          url: "https://github.com/unswitch-agent/unswitch/releases/download/v1/browser-vm.tar.gz",
          sha256: fixture.sha256,
          size: fixture.size,
        },
      },
      fetchBytes: async () => {
        const fetching = deferred<Buffer>();
        fetches.push(fetching);
        return await fetching.promise;
      },
    });

    installer.startInstall();
    const cancelled = installer.whenIdle();
    installer.cancel();
    assert.equal(installer.startInstall().state, "downloading");
    assert.equal(fetches.length, 2);

    fetches[0]!.resolve(fixture.archive);
    await cancelled;
    assert.equal(installer.getStatus().state, "downloading");
    assert.equal(installer.startInstall().state, "downloading");
    assert.equal(fetches.length, 2, "one setup at a time");

    fetches[1]!.resolve(fixture.archive);
    const done = await installer.whenIdle();
    assert.equal(done.state, "ready", done.error);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
