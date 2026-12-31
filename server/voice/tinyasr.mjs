// Turns English, Bulgarian, French and German sentences into text with tinyasr, inside the offline voice worker.
// scripts/build-tinyasr.mjs builds tinyasr.wasm.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { PINNED } from "../models/pinned.mjs";
import { TINYASR_LANGUAGES, TINYASR_MODEL, TINYASR_VAD } from "./config.mjs";

/** Greedy. Wider beams are slightly more accurate, but can lose whole sentences of fast speech (dkaraush/tinyasr#91). */
const BEAM = 1;
const ERROR_BYTES = 512;

let program;

function modelFile(cacheDir, name) {
  const bytes = readFileSync(join(cacheDir, TINYASR_MODEL, name));
  if (createHash("sha256").update(bytes).digest("hex") !== PINNED[TINYASR_MODEL].files[name].sha256) {
    throw new Error(`A model file on this computer is not the one Unswitch expects (${name}), so it was not used.`);
  }
  return gunzipSync(bytes);
}

/** Loads one language. Returns a function from mono 16 kHz samples to text, which is empty when no words were heard. */
export function loadTinyasr(cacheDir, language) {
  program ??= new WebAssembly.Module(readFileSync(new URL("./tinyasr.wasm", import.meta.url)));
  const { exports: asr } = new WebAssembly.Instance(program, { env: { now: () => performance.now() / 1000 } });

  // The memory moves when it grows, so every access looks it up again.
  const put = (bytes) => {
    const at = asr.tinyasr_alloc(bytes.length);
    new Uint8Array(asr.memory.buffer).set(bytes, at);
    return at;
  };
  const text = (at) => {
    const memory = new Uint8Array(asr.memory.buffer);
    return new TextDecoder().decode(memory.subarray(at, memory.indexOf(0, at)));
  };
  const problem = asr.tinyasr_alloc(ERROR_BYTES);

  const speech = modelFile(cacheDir, TINYASR_LANGUAGES[language]);
  const pauses = modelFile(cacheDir, TINYASR_VAD);
  const speechAt = put(speech);
  const pausesAt = put(pauses);
  const models = asr.tinyasr_load(speechAt, speech.length, pausesAt, pauses.length, problem, ERROR_BYTES);
  asr.tinyasr_dealloc(speechAt, speech.length);
  asr.tinyasr_dealloc(pausesAt, pauses.length);
  if (!models) throw new Error(`tinyasr could not load its model: ${text(problem)}`);
  const code = put(new TextEncoder().encode(`${language}\0`));

  return (samples) => {
    const clip = asr.tinyasr_file_new(models, code, BEAM, problem, ERROR_BYTES);
    if (!clip) throw new Error(`tinyasr could not start: ${text(problem)}`);
    try {
      const at = put(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
      asr.tinyasr_file_push(clip, at, samples.length);
      asr.tinyasr_dealloc(at, samples.byteLength);
      asr.tinyasr_file_finish(clip);
      const words = [];
      for (let piece; (piece = asr.tinyasr_file_next(clip)); ) words.push(...JSON.parse(text(piece)).map((word) => word.text));
      return words.join(" ").trim();
    } finally {
      asr.tinyasr_file_free(clip);
    }
  };
}
