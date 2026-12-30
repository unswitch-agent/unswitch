// Direct GPL-free Kokoro-82M ONNX synthesizer built on @huggingface/transformers.
//
// Replaces kokoro-js + phonemizer (which bundled GPL-3.0 eSpeak NG WASM) with:
//   - @huggingface/transformers (Apache-2.0): StyleTextToSpeech2Model, AutoTokenizer, Tensor
//   - SHA-256-pinned Kokoro voice embeddings loaded directly from the local model cache
//   - Pure-JS CMUdict English G2P (./en-g2p.mjs, ISC / Public Domain)
//   - Pure-JS TugaPhone Brazilian Portuguese G2P (./pt-br.mjs, Apache-2.0)
//   - Pure-JS spelling rules for French, Italian and Spanish (./fr-g2p.mjs, ./it-g2p.mjs, ./es-g2p.mjs)

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { phonemizeEnglish } from "./en-g2p.mjs";
import { splitPunctuation } from "./g2p-shared.mjs";
import { getPortuguesePhonemizer, isPortugueseVoice } from "./pt-br.mjs";
import { writeOut } from "./romance-text.mjs";

/** Voices named for a language that has its own spelling rules here: ff_siwis, if_sara, ef_dora. */
const RULE_LANGUAGES = {
  f: { language: "fr", sounds: () => import("./fr-g2p.mjs").then(rules => rules.frenchToIpa) },
  i: { language: "it", sounds: () => import("./it-g2p.mjs").then(rules => rules.italianToIpa) },
  e: { language: "es", sounds: () => import("./es-g2p.mjs").then(rules => rules.spanishToIpa) },
};

/** Kokoro has one French voice. For a second podcast host, the Brazilian Alex speaks with French sounds. */
export const BORROWED_VOICES = { fm_alex: "pm_alex" };

const MAX_TOKENS = 510;
export const MAX_PHONEME_CHARS = MAX_TOKENS - 2;
const VOICE_DIM = 256;
const SAMPLE_RATE = 24_000;
const PAUSE_SAMPLES = Math.floor(SAMPLE_RATE * 0.14);

const VOICE_ID_RE = /^[a-z]{2}_[a-z0-9_]+$/;

/** Splits long prose into sentences so every chunk stays well within Kokoro's 510-token window. */
export function splitSentences(text) {
  const cleaned = String(text ?? "")
    .replace(/\s+/g, " ")
    // Keep spaced time markers like "7 A. M." together until phonemization.
    .replace(/(?<![a-z])([ap])\. (?=m\b)/gi, "$1.")
    .trim();
  if (!cleaned) return [];
  const raw = cleaned.split(/(?<=[.!?…])\s+(?=[A-ZÀ-Ý0-9"“'(«¿¡])|\n+/);
  const out = [];
  for (const part of raw) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.length <= 260) {
      out.push(trimmed);
      continue;
    }
    // Further split very long sentences on clause boundaries, then whitespace / hard slices if unpunctuated.
    const clauses = trimmed.split(/(?<=[,;:])\s+/);
    const pushBounded = (chunk) => {
      let rest = [...chunk.trim()];
      while (rest.length > 260) {
        const window = rest.slice(0, 260);
        const space = window.lastIndexOf(" ");
        const cut = space > 60 ? space : 260;
        const piece = rest.slice(0, cut).join("").trim();
        if (piece) out.push(piece);
        rest = [...rest.slice(cut).join("").trim()];
      }
      const tail = rest.join("").trim();
      if (tail) out.push(tail);
    };
    let buf = "";
    for (const clause of clauses) {
      if (buf && buf.length + clause.length + 1 > 260) {
        pushBounded(buf);
        buf = clause;
      } else {
        buf = buf ? `${buf} ${clause}` : clause;
      }
    }
    if (buf) pushBounded(buf);
  }
  return out;
}

/** Splits post-G2P phoneme strings so expanded numbers/dates/acronyms never exceed Kokoro's 510-token window. */
export function splitPhonemeChunks(phonemes, maxChars = MAX_PHONEME_CHARS) {
  const cleaned = String(phonemes ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.min(Math.floor(maxChars), MAX_PHONEME_CHARS)) : MAX_PHONEME_CHARS;
  const chars = [...cleaned];
  if (chars.length <= limit) return [cleaned];
  const out = [];
  let start = 0;
  while (start < chars.length) {
    if (chars.length - start <= limit) {
      const tail = chars.slice(start).join("").trim();
      if (tail) out.push(tail);
      break;
    }
    const end = start + limit;
    const minPreferred = start + Math.floor(limit * 0.4);
    let cut = -1;
    for (let i = end - 1; i >= minPreferred; i--) {
      if (/[.!?;,…]/.test(chars[i])) {
        cut = i + 1;
        break;
      }
    }
    if (cut < 0) {
      for (let i = end - 1; i >= minPreferred; i--) {
        if (chars[i] === " ") {
          cut = i;
          break;
        }
      }
    }
    if (cut <= start) cut = end;
    // Never leave an orphan combining mark (e.g. NFD Portuguese nasal tilde U+0303) at the start of the next chunk.
    while (cut > start + 1 && cut < chars.length && /\p{Mn}/u.test(chars[cut])) cut--;
    const piece = chars.slice(start, cut).join("").trim();
    if (piece) out.push(piece);
    start = cut;
    while (start < chars.length && chars[start] === " ") start++;
  }
  return out;
}

export class LocalKokoroTTS {
  constructor(model, tokenizer, Tensor, voiceDir) {
    this.model = model;
    this.tokenizer = tokenizer;
    this.Tensor = Tensor;
    this.voiceDir = voiceDir;
    this.voiceCache = new Map();
  }

  static async load({ modelId, cacheDir, dtype = "q8", session_options }) {
    const { AutoTokenizer, StyleTextToSpeech2Model, Tensor } = await import("@huggingface/transformers");
    const [model, tokenizer] = await Promise.all([
      StyleTextToSpeech2Model.from_pretrained(modelId, { dtype, device: "cpu", session_options }),
      AutoTokenizer.from_pretrained(modelId),
    ]);
    return new LocalKokoroTTS(model, tokenizer, Tensor, join(cacheDir, modelId, "voices"));
  }

  async loadVoice(voiceId) {
    if (!VOICE_ID_RE.test(voiceId)) {
      throw new Error(`Unsupported Kokoro voice "${voiceId}".`);
    }
    const cached = this.voiceCache.get(voiceId);
    if (cached) return cached;
    const file = Object.hasOwn(BORROWED_VOICES, voiceId) ? BORROWED_VOICES[voiceId] : voiceId;
    const buf = await readFile(join(this.voiceDir, `${file}.bin`));
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    const floats = new Float32Array(copy.buffer);
    this.voiceCache.set(voiceId, floats);
    return floats;
  }

  async phonemize(text, voiceId) {
    if (isPortugueseVoice(voiceId)) {
      const phonemizePt = await getPortuguesePhonemizer();
      return phonemizePt(text);
    }
    if (Object.hasOwn(RULE_LANGUAGES, voiceId[0])) {
      const { language, sounds } = RULE_LANGUAGES[voiceId[0]], toIpa = await sounds();
      return splitPunctuation(writeOut(text, language))
        .map(({ punct, text: part }) => punct ? part : ` ${toIpa(part)} `).join("")
        .replace(/\s+/g, " ").replace(/\s+([;:,.!?…])/g, "$1").trim();
    }
    const accent = voiceId.startsWith("b") ? "b" : "a";
    return phonemizeEnglish(text, accent);
  }

  async synthesizePhonemes(phonemes, voiceId, speed = 1.0) {
    const { input_ids } = this.tokenizer(phonemes, { truncation: true, max_length: MAX_TOKENS });
    if ((input_ids?.dims?.at(-1) ?? 0) <= 2) {
      input_ids?.dispose?.();
      return new Float32Array(0);
    }
    const numTokens = Math.min(Math.max(input_ids.dims.at(-1) - 2, 0), MAX_TOKENS - 1);
    const voiceData = await this.loadVoice(voiceId);
    const offset = numTokens * VOICE_DIM;
    const style = new this.Tensor("float32", voiceData.slice(offset, offset + VOICE_DIM), [1, VOICE_DIM]);
    const speedTensor = new this.Tensor("float32", Float32Array.of(speed), [1]);
    let result = null;
    try {
      result = await this.model({ input_ids, style, speed: speedTensor });
      const data = result.waveform.data;
      return new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    } finally {
      input_ids?.dispose?.();
      style?.dispose?.();
      speedTensor?.dispose?.();
      if (result) for (const tensor of Object.values(result)) tensor?.dispose?.();
    }
  }

  async generate(text, { voice = "af_heart", speed = 1.0, signal } = {}) {
    const sentences = splitSentences(text);
    if (sentences.length === 0) {
      return { samples: new Float32Array(0), sampleRate: SAMPLE_RATE };
    }
    const chunks = [];
    for (const sentence of sentences) {
      if (signal?.aborted) throw new Error("Cancelled");
      const phonemes = await this.phonemize(sentence, voice);
      if (!phonemes) continue;
      for (const piece of splitPhonemeChunks(phonemes)) {
        if (signal?.aborted) throw new Error("Cancelled");
        const pcm = await this.synthesizePhonemes(piece, voice, speed);
        if (pcm.length > 0) chunks.push(pcm);
      }
    }
    if (chunks.length === 0) {
      return { samples: new Float32Array(0), sampleRate: SAMPLE_RATE };
    }
    if (chunks.length === 1) {
      return { samples: chunks[0], sampleRate: SAMPLE_RATE };
    }
    const total = chunks.reduce((sum, c) => sum + c.length, 0) + PAUSE_SAMPLES * (chunks.length - 1);
    const merged = new Float32Array(total);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      merged.set(chunks[i], offset);
      offset += chunks[i].length;
      if (i < chunks.length - 1) offset += PAUSE_SAMPLES;
    }
    return { samples: merged, sampleRate: SAMPLE_RATE };
  }
}
