import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { promisify } from "node:util";

// The broker keeps the volume it identified for the life of the process, so this needs a file of its own.
it("shares a folder when the first volume lookup times out and the next one succeeds", { skip: process.platform !== "darwin" }, async t => {
  const uuid = "00000000-0000-4000-8000-000000000005";
  const plist = `<dict><key>MountPoint</key><string>/System/Volumes/Data</string><key>VolumeUUID</key><string>${uuid}</string></dict>`;
  const original = childProcess.execFile;
  let lookups = 0;
  const lookup = async (command: string) => {
    assert.equal(command, "/usr/sbin/diskutil");
    if (++lookups === 1) throw Object.assign(new Error("Command failed: diskutil"), { killed: true, signal: "SIGTERM" });
    return { stdout: plist, stderr: "" };
  };
  Object.defineProperty(childProcess, "execFile", {
    configurable: true, writable: true, value: Object.assign(() => assert.fail("Unexpected command."), { [promisify.custom]: lookup }),
  });
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(childProcess, "execFile", { configurable: true, writable: true, value: original });
    syncBuiltinESMExports();
  });
  const { HostPermissions } = await import("../server/broker/host-permissions.ts");

  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-volume-lookup-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "Share");
  mkdirSync(path);
  let prompts = 0;
  const host = new HostPermissions(root, () => {}, async () => { prompts++; }, undefined, () => "test-mac");
  await host.setFolder(path, "write");
  assert.equal(lookups, 2);
  assert.equal(prompts, 1);
  const saved = JSON.parse(readFileSync(join(root, "permissions.json"), "utf8"));
  assert.equal(saved.payload.folders[0].volumeUuid, uuid);
  assert.deepEqual(await host.checkFoldersAsync([{ path, mode: "write" }]), [{ path, mode: "write" }]);
});
