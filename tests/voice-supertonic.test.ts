import "./setup-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, it } from "node:test";
import { DATA_DIR } from "../server/store/db.ts";
import { pinnedSize } from "../server/models/pinned.mjs";
import { KOKORO_MODEL, LISTENING_MODEL_IDS, SUPERTONIC_CONFIG_KEY, SUPERTONIC_LICENSE, SUPERTONIC_MARKER_FILE, SUPERTONIC_MODEL, VOICE_MARKER_FILE, VOICE_MODEL_IDS, voiceConfigKey } from "../server/voice/config.mjs";
import { hasSynthesisReady, prepareVoice, speak, voiceStatus } from "../server/voice/engine.ts";
import { fakeWorkers } from "./helpers/fake-worker.ts";

const said: unknown[] = [];
let started = 0;
after(fakeWorkers(({ op, args }) => {
  if (op !== "speak") return null;
  said.push(args.voice);
  return { samples: new Float32Array(100).fill(0.1), sampleRate: 44_100 };
}, (count) => { started = count; }));

const models = join(DATA_DIR, "models");
const mark = (file: string, config: string) => {
  mkdirSync(models, { recursive: true });
  writeFileSync(join(models, file), JSON.stringify({ config }));
};
const mb = (ids: readonly string[]) => ids.reduce((sum, id) => sum + pinnedSize(id), 0) / 1_000_000;

it("only offers the Supertonic download, with its license, for the languages it speaks", () => {
  assert.equal((VOICE_MODEL_IDS as readonly string[]).includes(SUPERTONIC_MODEL), false, "never in an installer");
  for (const locale of ["fr", "de", "it", "es"]) {
    const { stage, downloadMb, terms, downloaded } = voiceStatus(locale);
    assert.deepEqual({ stage, terms, downloaded }, { stage: "not-downloaded", terms: SUPERTONIC_LICENSE, downloaded: false });
    assert.ok(Math.abs(downloadMb - mb([...LISTENING_MODEL_IDS, SUPERTONIC_MODEL])) < 3, "Kokoro's voice isn't needed for these");
  }
  for (const locale of ["en", "pt-BR", "bg"]) {
    const { downloadMb, terms } = voiceStatus(locale);
    assert.equal(terms, undefined);
    assert.ok(Math.abs(downloadMb - mb(VOICE_MODEL_IDS)) < 3);
  }
  const listening = voiceStatus("de", { requireSynthesis: false });
  assert.equal(listening.terms, undefined, "ElevenLabs speaks, so nothing of Supertonic is downloaded");
  assert.ok(Math.abs(listening.downloadMb - mb(LISTENING_MODEL_IDS)) < 3);
});

it("loads hearing and speaking side by side, and picks the engine by the voice", async () => {
  mark(VOICE_MARKER_FILE, voiceConfigKey(false));
  assert.equal(voiceStatus("de").stage, "not-downloaded");
  assert.ok(Math.abs(voiceStatus("de").downloadMb - mb([SUPERTONIC_MODEL])) < 2, "hearing is there already");
  assert.ok(Math.abs(voiceStatus("en").downloadMb - mb([...LISTENING_MODEL_IDS, KOKORO_MODEL])) < 3);

  mark(SUPERTONIC_MARKER_FILE, SUPERTONIC_CONFIG_KEY);
  assert.deepEqual([voiceStatus("de").stage, voiceStatus("de").terms, voiceStatus("de").downloaded], ["idle", undefined, true]);
  const ready = prepareVoice({ locale: "de" });
  assert.equal(voiceStatus("de").stage, "loading");
  await ready;
  assert.equal(started, 2);
  assert.equal(voiceStatus("de").stage, "ready");
  assert.equal(hasSynthesisReady("de"), true);
  assert.equal(hasSynthesisReady("en"), false);
  assert.equal(voiceStatus("en").stage, "not-downloaded", "Kokoro is still to download");

  assert.equal((await speak("Hallo.", "de_m1", undefined, "de"))?.sampleRate, 44_100);
  await speak("Bonjour.", "", undefined, "fr");
  await speak("Hola.", "ef_dora", undefined, "es");
  assert.deepEqual(said, ["de_m1", "fr_f1", "es_f1"], "a voice that is gone is replaced by the one of its language");
  await assert.rejects(speak("Hello.", "af_heart", undefined, "en"), /not ready/);
  rmSync(models, { recursive: true });
});
