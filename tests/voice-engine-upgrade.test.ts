import "./setup-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, it } from "node:test";
import { DATA_DIR } from "../server/store/db.ts";
import { VOICE_CONFIG_KEY, VOICE_MARKER_FILE, voiceConfigKey } from "../server/voice/config.mjs";
import { prepareVoice, transcribe, voiceStatus } from "../server/voice/engine.ts";
import { deferred } from "./helpers/deferred.ts";
import { fakeWorkers } from "./helpers/fake-worker.ts";

const upgrade = deferred();
after(fakeWorkers(
  ({ op }) => (op === "transcribe" ? { text: "What is next today?", language: "en" } : null),
  (count) => (count === 2 ? upgrade.promise : undefined),
));

/** Records which models are on this computer. */
function onDisk(config: string) {
  mkdirSync(join(DATA_DIR, "models"), { recursive: true });
  writeFileSync(join(DATA_DIR, "models", VOICE_MARKER_FILE), JSON.stringify({ config }));
}

it("adding the local voice reports its progress and does not lose what is said meanwhile", async () => {
  onDisk(voiceConfigKey(false));
  await prepareVoice({ synthesis: false });
  assert.equal(voiceStatus("en", { requireSynthesis: false }).stage, "ready");
  assert.equal(voiceStatus("en").stage, "not-downloaded");

  onDisk(VOICE_CONFIG_KEY);
  assert.equal(voiceStatus("en").stage, "idle");
  const ready = prepareVoice();
  assert.equal(voiceStatus("en").stage, "loading");
  assert.equal(voiceStatus("en", { requireSynthesis: false }).stage, "ready", "listening goes on");

  const clip = Float32Array.from({ length: 16_000 }, (_, n) => Math.sin(n / 10) / 2);
  const heard = transcribe(clip, undefined, "en");
  upgrade.resolve();
  assert.equal((await heard).text, "What is next today?");
  await ready;
  assert.equal(voiceStatus("en").stage, "ready");
});
