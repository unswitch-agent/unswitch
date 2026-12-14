import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { importChildFiles } from "../server/broker/child-volume-migration.ts";
import { prepareChildVolumes, requireChildVolume } from "../server/broker/child-volumes.ts";
import { subkey } from "../server/store/sealed.ts";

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
    assert.equal(requireChildVolume(root, "signal", false), false);
    assert.deepEqual(readdirSync(base), []);
  } finally { profile.close(); }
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
