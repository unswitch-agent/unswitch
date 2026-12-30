// Voice worker. Runs Whisper and tinyasr (speech to text) and Kokoro-82M (text to speech) offline in its own process.
// Uses the shared offline fence and IPC runtime from server/workers/runtime.mjs.
// Zero GPL dependencies: direct @huggingface/transformers Kokoro runner + CMUdict EN + TugaPhone pt-BR.

import { ensureModel } from "../models/pinned.mjs";
import { installOfflineFence, lockTransformersEnv, sendToHost, serveWorker } from "../workers/runtime.mjs";
import { TINYASR_LANGUAGES, TINYASR_MODEL } from "./config.mjs";
import { LocalKokoroTTS } from "./kokoro.mjs";
import { loadTinyasr } from "./tinyasr.mjs";

const config = JSON.parse(process.argv[2]);
installOfflineFence("voice engine");

const { env, pipeline, Tensor } = await import("@huggingface/transformers");
lockTransformersEnv(env, config.cacheDir);

const session_options = { enableCpuMemArena: false, enableMemPattern: false };
let transcriber = null;
let speaker = null;

// Transformers.js defaults an unspecified Whisper language to English. In automatic mode,
// score the installed model's language tokens on the first 30 seconds of this clip.
async function detectLanguage(samples) {
  const { lang_to_id, decoder_start_token_id } = transcriber.model.generation_config;
  const entries = Object.entries(lang_to_id ?? {});
  if (!entries.length) return "en";
  const inputs = await transcriber.processor(samples.subarray(0, 30 * 16_000));
  let start = null;
  let result = null;
  try {
    start = new Tensor("int64", BigInt64Array.of(BigInt(decoder_start_token_id)), [1, 1]);
    result = await transcriber.model({ input_features: inputs.input_features, decoder_input_ids: start });
    const scores = result.logits.data;
    const [token] = entries.reduce((best, entry) => (scores[entry[1]] > scores[best[1]] ? entry : best));
    return token.slice(2, -2);
  } finally {
    if (result) for (const tensor of Object.values(result)) tensor?.dispose?.();
    inputs?.input_features?.dispose?.();
    start?.dispose?.();
  }
}

function whisperOptions(language) {
  return {
    language,
    task: "transcribe",
    chunk_length_s: 30,
    return_timestamps: false,
  };
}

const sentenceListeners = new Map();

/** What tinyasr hears in a sentence, or nothing when Whisper has to listen instead. */
function hearSentence(samples, language) {
  if (!Object.hasOwn(TINYASR_LANGUAGES, language)) return "";
  try {
    if (!sentenceListeners.has(language)) sentenceListeners.set(language, loadTinyasr(config.cacheDir, language));
    return sentenceListeners.get(language)(samples);
  } catch (err) {
    // After a failure its memory can't be trusted. The next sentence loads it again.
    sentenceListeners.delete(language);
    console.error("tinyasr failed, so Whisper listened:", err instanceof Error ? err.message : err);
    return "";
  }
}

async function synthesize(text, voice, signal) {
  return speaker.generate(text, { voice, signal });
}

async function verifyModels() {
  await ensureModel(config.cacheDir, config.whisperModel, { allowDownload: false });
  await ensureModel(config.cacheDir, TINYASR_MODEL, { allowDownload: false });
  if (config.kokoroModel) {
    await ensureModel(config.cacheDir, config.kokoroModel, { allowDownload: false });
  }
}

async function prepare() {
  if (transcriber && (!config.kokoroModel || speaker)) return;
  await verifyModels();

  transcriber = await pipeline("automatic-speech-recognition", config.whisperModel, {
    dtype: config.whisperDtype,
    device: "cpu",
    session_options,
  });
  if (config.kokoroModel) {
    speaker = await LocalKokoroTTS.load({
      modelId: config.kokoroModel,
      cacheDir: config.cacheDir,
      dtype: config.kokoroDtype,
      session_options,
    });
  }
  sendToHost({ type: "loaded" });

  // Warm up both models once so the first user turn is fast.
  await transcriber(new Float32Array(16_000), whisperOptions("en"));
  if (speaker) await synthesize("Ready.", config.defaultVoice);
}

serveWorker({
  prepare,
  async transcribe({ samples, language, answer }, { signal } = {}) {
    if (!transcriber) throw new Error("Voice is not ready yet.");
    if (signal?.aborted) throw new Error("Cancelled");
    const selected = language ?? config.language;
    const recognizedLanguage = selected === "auto" ? await detectLanguage(samples) : selected;
    if (signal?.aborted) throw new Error("Cancelled");
    // tinyasr often writes nothing for a single word, so Whisper hears the answer to a card, and whatever tinyasr left empty.
    const sentence = answer ? "" : hearSentence(samples, recognizedLanguage);
    if (sentence) return { language: recognizedLanguage, text: sentence };
    const out = await transcriber(samples, whisperOptions(recognizedLanguage));
    return { language: recognizedLanguage, text: Array.isArray(out) ? out.map((o) => o.text ?? "").join(" ") : (out.text ?? "") };
  },
  async speak({ text, voice }, { signal } = {}) {
    if (!speaker) throw new Error("Voice is not ready yet.");
    if (signal?.aborted) throw new Error("Cancelled");
    return synthesize(text, voice, signal);
  },
});
