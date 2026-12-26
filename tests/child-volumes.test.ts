import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { importChildFiles } from "../server/broker/child-volume-migration.ts";
import { prepareChildVolumes, requireChildVolume } from "../server/broker/child-volumes.ts";
import { encryptRecord, subkey } from "../server/store/sealed.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "unswitch-volumes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const broker = join(root, "broker-private");
  const work = join(root, "child-work");
  mkdirSync(broker);
  mkdirSync(work);
  return { root, broker, work, key: randomBytes(32), base: join(broker, "child-volumes") };
}

it("leaves unused child profiles detached without installing a CLI or initializing a volume", t => {
  const { root, key, base } = fixture(t);
  const profile = prepareChildVolumes(root, key);
  try {
    assert.equal(requireChildVolume(root, "work", false), false);
    assert.deepEqual(readdirSync(base), []);
  } finally { profile.close(); }
});

// Reproduce an attached but unmounted volume with a small private test image.
function macVolume(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "unswitch-apfs-test-"));
  const broker = join(root, "broker-private");
  const point = join(root, "child-work");
  const base = join(broker, "child-volumes", "work");
  const image = join(base, "disk.sparsebundle");
  const key = randomBytes(32);
  const volumeKey = subkey(key, "volume/work");
  const id = Buffer.concat([Buffer.from([0]), randomBytes(32)]);
  const input = Buffer.from(subkey(volumeKey, "password", id).toString("hex") + "\0");
  const mounted = () => existsSync(point) && lstatSync(point).dev !== lstatSync(root).dev;
  const disk = (args: string[]) => execFileSync("/usr/bin/hdiutil", args, {
    input: args.includes("-stdinpass") ? input : undefined, stdio: "pipe", timeout: 60_000,
  });
  // The disk this image is attached as, such as /dev/disk8, and never one of its volumes.
  const attachedDisk = (): string | undefined => {
    const info = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], { input: disk(["info", "-plist"]), encoding: "utf8" });
    const { images } = JSON.parse(info) as { images: { "image-path": string; "system-entities": { "dev-entry": string }[] }[] };
    const devices = images.find(entry => entry["image-path"] === image)?.["system-entities"].map(entity => entity["dev-entry"]) ?? [];
    return devices.filter(device => /^\/dev\/disk\d+$/.test(device)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))[0];
  };
  // macOS can unmount the volume and still find its disk busy for a moment. The mount
  // point is gone by then, so eject the disk itself and wait for whatever is using it.
  const eject = async () => {
    const deadline = Date.now() + 30_000;
    for (let target = attachedDisk(); target; target = attachedDisk()) {
      try { disk(["detach", target]); }
      catch (error) {
        if (Date.now() > deadline || !(error instanceof Error && error.message.includes("Resource busy"))) throw error;
        await sleep(500);
      }
    }
  };
  mkdirSync(base, { recursive: true, mode: 0o700 });
  writeFileSync(join(base, "identity"), encryptRecord(volumeKey, "volume", "identity", id));
  disk(["create", "-size", "256m", "-type", "SPARSEBUNDLE", "-fs", "APFS",
    "-uid", String(process.getuid?.()), "-gid", String(process.getgid?.()), "-mode", "0700",
    "-volname", "UnswitchTest", "-encryption", "AES-256", "-stdinpass", image]);
  const profile = prepareChildVolumes(root, key);
  t.after(async () => {
    // An assertion can fail with the fixture still attached but unmounted.
    // Recover only our own mount point and never remove a live volume.
    if (!mounted()) {
      mkdirSync(point, { recursive: true, mode: 0o700 });
      disk(["attach", "-owners", "on", "-nobrowse", "-noautoopen", "-mountpoint", point, "-stdinpass", image]);
    }
    assert.ok(mounted());
    await eject();
    profile.close();
    assert.ok(!mounted());
    rmSync(root, { recursive: true });
  });
  const open = () => requireChildVolume(root, "work");
  const unmount = () => {
    assert.ok(mounted());
    execFileSync("/usr/sbin/diskutil", ["unmount", point], { stdio: "pipe", timeout: 60_000 });
    assert.ok(!mounted());
  };
  assert.equal(open(), true);
  return { open, point, base, mounted, unmount };
}

it("remounts the authenticated macOS work image without sweeping live scratch", { skip: process.platform !== "darwin" }, t => {
  const { open, point, base, mounted, unmount } = macVolume(t);
  const scratch = join(point, "vm-fixture");
  mkdirSync(scratch);
  writeFileSync(join(scratch, "marker"), "active turn");
  unmount();
  mkdirSync(point, { recursive: true, mode: 0o700 });
  const unexpected = join(point, "unmounted-fixture");
  writeFileSync(unexpected, "preserve me");
  try {
    assert.throws(open, /encrypted child storage/);
    assert.ok(!mounted());
    assert.equal(readFileSync(unexpected, "utf8"), "preserve me");
  } finally {
    if (!mounted()) rmSync(unexpected);
  }
  assert.equal(open(), true);
  assert.ok(mounted());
  assert.equal(readFileSync(join(scratch, "marker"), "utf8"), "active turn");

  const tag = join(point, ".unswitch-volume");
  const original = readFileSync(tag);
  writeFileSync(tag, "invalid");
  unmount();
  assert.throws(open);
  assert.ok(mounted());
  writeFileSync(tag, original);
  unmount();
  for (const file of ["active", "identity", "disk.sparsebundle"]) {
    const path = join(base, file);
    renameSync(path, path + "-saved");
    try {
      assert.throws(open);
      assert.ok(!mounted() && !existsSync(path));
      if (file === "disk.sparsebundle") mkdirSync(path);
      else writeFileSync(path, "invalid");
      assert.throws(open, /encrypted child storage|encrypted record/);
      assert.ok(!mounted());
      rmSync(path, { recursive: true });
    } finally { renameSync(path + "-saved", path); }
  }
  assert.equal(open(), true);
});

it("leaves retired encrypted device storage detached and untouched on startup", t => {
  const { root, key, base, broker } = fixture(t);
  const oldVolume = join(base, "signal");
  mkdirSync(oldVolume, { recursive: true });
  mkdirSync(join(broker, "signal-mount"));
  writeFileSync(join(oldVolume, "identity"), "opaque retired data");
  prepareChildVolumes(root, key).close();
  assert.equal(readFileSync(join(oldVolume, "identity"), "utf8"), "opaque retired data");
  assert.deepEqual(readdirSync(join(broker, "signal-mount")), []);
});

it("verifies a detached, encrypted Claude and Signal snapshot before deleting its old files, and resumes a partial import", t => {
  const { root, key, work, base, broker } = fixture(t);
  const login = "synthetic login marker";
  const device = "synthetic Signal marker";
  const nested = join(work, "claude-config");
  mkdirSync(nested);
  mkdirSync(join(nested, "empty"));
  const original = Buffer.from(login.repeat(55_000));
  writeFileSync(join(nested, ".credentials.json"), original);
  const oldSignal = join(broker, "signal-device");
  mkdirSync(oldSignal);
  writeFileSync(join(oldSignal, "device-file"), device);
  prepareChildVolumes(root, key).close();
  assert.equal(existsSync(oldSignal), false);
  assert.equal(existsSync(nested), false);
  for (const kind of ["work", "signal"]) {
    const pending = join(base, kind, "pending");
    const files = readdirSync(pending);
    assert.ok(files.length >= 2);
    for (const name of files) {
      const cipher = readFileSync(join(pending, name));
      for (const token of [login, device, "device-file", ".credentials.json"]) assert.equal(cipher.includes(token), false);
    }
  }
  assert.throws(() => prepareChildVolumes(root, randomBytes(32)));
  const pending = join(base, "work", "pending");
  renameSync(pending, pending + "-moved");
  assert.throws(() => prepareChildVolumes(root, key), /encrypted child storage/);
  renameSync(pending + "-moved", pending);
  prepareChildVolumes(root, key).close();
  // The real call site mounts an encrypted filesystem here. Exercise its import
  // separately on synthetic data so ordinary unit checks need no OS mounts.
  const target = join(root, "test-mount");
  mkdirSync(target);
  for (const kind of ["work", "signal"]) {
    const restore = () => importChildFiles(target, join(base, kind), subkey(key, "volume/" + kind));
    restore();
    restore();
  }
  assert.ok(readFileSync(join(target, "claude-config", ".credentials.json")).equals(original));
  assert.equal(existsSync(join(target, "claude-config", "empty")), true);
  assert.equal(readFileSync(join(target, "device", "device-file"), "utf8"), device);
  const manifest = join(base, "work", "pending", "manifest");
  writeFileSync(manifest, readFileSync(manifest).subarray(1));
  assert.throws(() => prepareChildVolumes(root, key));
});

it("refuses linked or divergent CLI profiles and never changes the target of an external link", { skip: process.platform === "win32" }, t => {
  const { root, work, key } = fixture(t);
  const external = join(root, "external");
  mkdirSync(external);
  const file = join(external, "file");
  writeFileSync(file, "synthetic external marker");
  symlinkSync(external, join(work, "claude-config"));
  assert.throws(() => prepareChildVolumes(root, key));
  assert.equal(readFileSync(file, "utf8"), "synthetic external marker");
});
