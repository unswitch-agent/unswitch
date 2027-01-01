import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import { removeRetiredPluginData } from "../server/store/retired-plugins.ts";

const folder = (t: { after(done: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-retired-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

it("deletes what the next-clicks experiment left behind, and nothing beside it", t => {
  const dir = folder(t), gone = ["fastforward/next-clicks/2026-01-01.enc", "models/sathiskumarjothi0/Beveridge-Large-C/model.safetensors", "models/next-clicks-ready.json"];
  const kept = ["fastforward/other.json", "models/voice-ready.json", "models/Xenova/model.onnx"];
  for (const file of [...gone, ...kept]) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), "x");
  }
  removeRetiredPluginData(dir);
  assert.deepEqual([...gone, ...kept].filter(file => existsSync(join(dir, file))), kept);
  removeRetiredPluginData(dir);
});

it("forgets the permission to record clicks and keeps the others", async t => {
  const dir = folder(t), sign = (data: string) => createHash("sha256").update("fixture:" + data).digest("hex");
  const open = () => new HostPermissions(dir, () => {}, async () => {}, async () => {}, sign);
  await open().setCapabilities(undefined, { prompt: true });
  const file = join(dir, "permissions.json"), { mac: _mac, ...saved } = JSON.parse(readFileSync(file, "utf8"));
  saved.payload.observer.clicks = true;
  const { version, machine, generation, payload } = saved;
  writeFileSync(file, JSON.stringify({ ...saved, mac: sign(JSON.stringify({ version, machine, generation, payload })) }));
  const { observer } = open().capabilities;
  assert.equal(observer.prompt, true);
  assert.equal("clicks" in observer, false);
});
