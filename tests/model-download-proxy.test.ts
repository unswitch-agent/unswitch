import { decideWebDestination } from "../server/security/web-policy.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { VOICE_MODEL_IDS, VOICE_CONFIG_KEY, VOICE_MARKER_FILE } from "../server/voice/config.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureModel, PINNED } from "../server/models/pinned.mjs";
import { openModelFile } from "../server/models/download-adapter.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";

test("model preparation checks the storage redirect, verifies delivered bytes and leaves inference offline", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "model-proxy-"));
  const id = "fixture/speech";
  const expected = Buffer.from([0, 255, 1, 2]);
  PINNED[id] = { revision: "fixture", files: { "model.bin": { size: expected.length, sha256: createHash("sha256").update(expected).digest("hex") } } };
  user().settings.webRules = [{ decision: "deny", scope: "site", access: "read", target: "https://storage.hf.co" }];
  try {
    const pathInCache = path.join(root, id, "model.bin");
    await assert.rejects(ensureModel(root, id, { allowDownload: true, openFile: async (url, signal) => {
      if (url.hostname === "huggingface.co") return new Response(null, { status: 302, headers: { location: "https://storage.hf.co/content" } });
      return openModelFile(url, signal, target => {
        const rule = decideWebDestination(LOCAL_USER, target.href, "GET");
        if (rule.decision === "deny") throw new Error(rule.reason);
      });
    } }), /Web Policies/);
    assert.equal(fs.existsSync(pathInCache), false);
    await assert.rejects(ensureModel(root, id, { allowDownload: true, openFile: async () => new Response(new Uint8Array(4)) }), /expected contents/);
    assert.equal(fs.existsSync(pathInCache), false);
    await ensureModel(root, id, { allowDownload: true, openFile: async () => new Response(expected) });
    assert.deepEqual(fs.readFileSync(pathInCache), expected);
    await ensureModel(root, id, { allowDownload: false, openFile: async () => assert.fail("A verified inference cache must stay offline") });
  } finally { delete PINNED[id]; fs.rmSync(root, { recursive: true, force: true }); }
});

test("the installer accepts verified offline voice models and rejects an incomplete or damaged set", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "installer-voice-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const content = Buffer.from("offline model fixture");
  const entry = { revision: "fixture", files: { "model.bin": { size: content.length, sha256: createHash("sha256").update(content).digest("hex") } } };
  const preload = path.join(root, "fixture.mjs");
  const manifest = pathToFileURL(path.resolve("server/models/pinned.mjs")).href;
  fs.writeFileSync(preload, "import { PINNED } from " + JSON.stringify(manifest) + "; Object.assign(PINNED, " +
    JSON.stringify(Object.fromEntries(VOICE_MODEL_IDS.map(id => [id, entry]))) + ");");
  fs.writeFileSync(path.join(root, VOICE_MARKER_FILE), JSON.stringify({ config: VOICE_CONFIG_KEY, bundled: true }));
  for (const id of VOICE_MODEL_IDS) {
    fs.mkdirSync(path.join(root, id), { recursive: true });
    fs.writeFileSync(path.join(root, id, "model.bin"), content);
  }
  const check = () => spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "scripts/verify-installer-voice.mjs", ".", root], { encoding: "utf8" });
  const complete = check();
  assert.equal(complete.status, 0, complete.stderr);
  const last = path.join(root, VOICE_MODEL_IDS.at(-1)!, "model.bin");
  fs.writeFileSync(last, Buffer.alloc(content.length));
  assert.match(check().stderr, /not the one Unswitch expects/);
  fs.unlinkSync(last);
  assert.match(check().stderr, /model file is missing/);
});
