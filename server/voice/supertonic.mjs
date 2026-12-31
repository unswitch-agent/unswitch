// Supertonic 3 speaks French, German, Italian and Spanish with onnxruntime-node (MIT).
// Follows the published inference steps of https://github.com/supertone-inc/supertonic (sample code: MIT).
// The model has its own license, OpenRAIL-M. See THIRD_PARTY_NOTICES.md.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SUPERTONIC_MODEL } from "./config.mjs";
import { splitSentences } from "./sentences.mjs";
import { writeOut } from "./written-out.mjs";

const MAX_CHUNK_CHARS = 260;
const STEPS = 8;
const SPEED = 1.05;
const PAUSE_SECONDS = 0.2;

/** The text as the model expects it: figures in words, plain punctuation and accents apart from their letters. */
export function modelText(text) {
  const plain = text.normalize("NFKD")
    .replace(/\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\uFE0F|\u200D/gu, "")
    .replace(/[–—‑]/g, "-").replace(/[“”«»„]/g, '"').replace(/[‘’´`]/g, "'")
    .replace(/[¯_[\]|/#→←<>{}\\♥☆♡©]/g, " ")
    .replace(/ +(?=[,.!?;:'])/g, "").replace(/(["'])\1+/g, "$1").replace(/\s+/g, " ").trim();
  return !/[\p{L}\p{N}]/u.test(plain) || /[.!?;:,'")}…]$/.test(plain) ? plain : `${plain}.`;
}

/** Pieces short enough for the model. Short sentences stay together, because they sound better in one breath. */
export function speechPieces(text, language) {
  const pieces = [];
  // Written out first: the dot in "Dr. Weber" doesn't end a sentence.
  for (const sentence of splitSentences(writeOut(text, language))) {
    const last = pieces.at(-1);
    if (last && last.length + sentence.length < MAX_CHUNK_CHARS) pieces[pieces.length - 1] = `${last} ${sentence}`;
    else pieces.push(sentence);
  }
  return pieces.map(modelText).filter(piece => /[\p{L}\p{N}]/u.test(piece));
}

/** Always the same numbers, so a sentence always sounds the same. */
function noise(length) {
  let state = 0x5eed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Float32Array.from({ length }, () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()));
}

export class SupertonicTTS {
  constructor(parts) {
    Object.assign(this, parts);
    this.styles = new Map();
  }

  static async load(cacheDir, { InferenceSession, Tensor }) {
    const dir = join(cacheDir, SUPERTONIC_MODEL);
    const json = async name => JSON.parse(await readFile(join(dir, name), "utf8"));
    const open = name => InferenceSession.create(join(dir, "onnx", `${name}.onnx`), { enableCpuMemArena: false, enableMemPattern: false });
    const [settings, indexer] = [await json("onnx/tts.json"), await json("onnx/unicode_indexer.json")];
    const [duration, encoder, estimator, vocoder] = await Promise.all(["duration_predictor", "text_encoder", "vector_estimator", "vocoder"].map(open));
    return new SupertonicTTS({
      Tensor, json, indexer, duration, encoder, estimator, vocoder,
      sampleRate: settings.ae.sample_rate,
      frame: settings.ae.base_chunk_size * settings.ttl.chunk_compress_factor,
      channels: settings.ttl.latent_dim * settings.ttl.chunk_compress_factor,
    });
  }

  /** `voice` is a language and one of the model's own voices, such as "de_f1". */
  async style(voice) {
    const name = /^[a-z]{2}_([fm]1)$/.exec(voice)?.[1].toUpperCase();
    if (!name) throw new Error(`Unsupported Supertonic voice "${voice}".`);
    if (!this.styles.has(name)) {
      const { style_ttl, style_dp } = await this.json(`voice_styles/${name}.json`);
      const tensor = ({ data, dims }) => new this.Tensor("float32", Float32Array.from(data.flat(Infinity)), dims);
      this.styles.set(name, { sound: tensor(style_ttl), pace: tensor(style_dp) });
    }
    return this.styles.get(name);
  }

  async piece(text, language, { sound, pace }) {
    const float = (data, dims) => new this.Tensor("float32", data, dims);
    // A letter the model has never seen would be read as another one, so it is left out.
    const ids = [...`<${language}>${text}</${language}>`].map(char => this.indexer[char.codePointAt(0)] ?? -1).filter(id => id >= 0);
    const text_ids = new this.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);
    const text_mask = float(new Float32Array(ids.length).fill(1), [1, 1, ids.length]);
    const { data: [spoken] } = Object.values(await this.duration.run({ text_ids, style_dp: pace, text_mask }))[0];
    const samples = Math.floor(spoken / SPEED * this.sampleRate), frames = Math.ceil(samples / this.frame);
    const [text_emb] = Object.values(await this.encoder.run({ text_ids, style_ttl: sound, text_mask }));
    const latent_mask = float(new Float32Array(frames).fill(1), [1, 1, frames]);
    let latent = float(noise(this.channels * frames), [1, this.channels, frames]);
    for (let step = 0; step < STEPS; step++) {
      [latent] = Object.values(await this.estimator.run({
        noisy_latent: latent, text_emb, style_ttl: sound, text_mask, latent_mask,
        current_step: float(Float32Array.of(step), [1]), total_step: float(Float32Array.of(STEPS), [1]),
      }));
    }
    const [wave] = Object.values(await this.vocoder.run({ latent }));
    return Float32Array.from(wave.data.subarray(0, samples));
  }

  async generate(text, voice, signal) {
    const { sampleRate } = this, language = voice.slice(0, 2), style = await this.style(voice), parts = [];
    for (const piece of speechPieces(text, language)) {
      if (signal?.aborted) throw new Error("Cancelled");
      if (parts.length) parts.push(new Float32Array(Math.round(PAUSE_SECONDS * sampleRate)));
      parts.push(await this.piece(piece, language, style));
    }
    const samples = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      samples.set(part, offset);
      offset += part.length;
    }
    return { samples, sampleRate };
  }
}
