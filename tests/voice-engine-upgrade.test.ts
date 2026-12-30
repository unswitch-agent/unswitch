import "./setup-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, it } from "node:test";
import { DATA_DIR } from "../server/store/db.ts";
import { PINNED } from "../server/models/pinned.mjs";
import { KOKORO_MODEL, VOICE_CONFIG_KEY, VOICE_DOWNLOAD_MB, VOICE_MARKER_FILE, voiceConfigKey, WHISPER_MODEL } from "../server/voice/config.mjs";
import { prepareVoice, transcribe, voiceStatus } from "../server/voice/engine.ts";
import { deferred } from "./helpers/deferred.ts";
import { fakeWorkers } from "./helpers/fake-worker.ts";

const upgrade = deferred(), heardAs: unknown[] = [];
after(fakeWorkers(
  ({ op, args }) => {
    if (op !== "transcribe") return null;
    heardAs.push(args.answer);
    return { text: "What is next today?", language: "en" };
  },
  (count) => (count === 2 ? upgrade.promise : undefined),
));

/** Records which models are on this computer. */
function onDisk(config: string) {
  mkdirSync(join(DATA_DIR, "models"), { recursive: true });
  writeFileSync(join(DATA_DIR, "models", VOICE_MARKER_FILE), JSON.stringify({ config }));
}

it("after an update, only the download of the new model is announced", () => {
  assert.equal(voiceStatus("en").downloadMb, VOICE_DOWNLOAD_MB);
  onDisk("the version before tinyasr");
  const pins: Record<string, { files: Record<string, { size: number }> }> = PINNED, models = join(DATA_DIR, "models");
  for (const id of [WHISPER_MODEL, KOKORO_MODEL]) for (const [name, { size }] of Object.entries(pins[id]!.files)) {
    mkdirSync(dirname(join(models, id, name)), { recursive: true });
    writeFileSync(join(models, id, name), "");
    truncateSync(join(models, id, name), size);
  }
  const { stage, downloadMb } = voiceStatus("en");
  assert.deepEqual({ stage, downloadMb }, { stage: "not-downloaded", downloadMb: 105 });
  rmSync(models, { recursive: true });
});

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
  await transcribe(clip, undefined, "en", "en", true);
  assert.deepEqual(heardAs, [false, true], "the worker is told which clip answers a card");
  await ready;
  assert.equal(voiceStatus("en").stage, "ready");
});
