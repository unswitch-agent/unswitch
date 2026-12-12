// Pure-JavaScript MP3 encoding for local podcast recordings and legacy WAV attachment fallback.
// Uses @breezystack/lamejs (LAME port, LGPL-3.0) with zero native/external binary dependencies.

import { setImmediate as yieldImmediate } from "node:timers/promises";
import { Mp3Encoder } from "@breezystack/lamejs";
import { decodeWav, resample } from "./wav.ts";

/** Default mono CBR bitrate for local spoken podcasts (~0.72 MB/min; ~10.3 MiB at the 15-min cap). */
export const MP3_DEFAULT_KBPS = 96;

/** MPEG-1 / MPEG-2 sample rates that cleanly accept 64–160 kbps mono CBR encoding. */
const SUPPORTED_MP3_RATES = new Set([16_000, 22_050, 24_000, 32_000, 44_100, 48_000]);
const FALLBACK_SAMPLE_RATE = 24_000;
const BLOCK_SAMPLES = 1152;
const YIELD_EVERY_BLOCKS = 128;

function prepareMonoPcm(samples: Float32Array, sampleRate: number): { pcm: Int16Array; rate: number } {
  const safeRate = Number.isFinite(sampleRate) && sampleRate >= 4_000 && sampleRate <= 192_000
    ? Math.round(sampleRate)
    : FALLBACK_SAMPLE_RATE;
  const rate = SUPPORTED_MP3_RATES.has(safeRate) ? safeRate : FALLBACK_SAMPLE_RATE;
  const mono = rate === safeRate ? samples : resample(samples, safeRate, rate);
  const pcm = new Int16Array(mono.length);
  for (let i = 0; i < mono.length; i++) {
    const v = mono[i] ?? 0;
    const clamped = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
    pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return { pcm, rate };
}

/** Encodes mono Float32 PCM samples (-1..1) into a deterministic MP3 Buffer. */
export function encodeMp3(samples: Float32Array, sampleRate: number, kbps = MP3_DEFAULT_KBPS): Buffer {
  const { pcm, rate } = prepareMonoPcm(samples, sampleRate);
  const encoder = new Mp3Encoder(1, rate, kbps);
  const chunks: Buffer[] = [];
  for (let i = 0; i < pcm.length; i += BLOCK_SAMPLES) {
    const out = encoder.encodeBuffer(pcm.subarray(i, i + BLOCK_SAMPLES));
    if (out.length > 0) chunks.push(Buffer.from(out));
  }
  const end = encoder.flush();
  if (end.length > 0) chunks.push(Buffer.from(end));
  return Buffer.concat(chunks);
}

/**
 * Encodes mono Float32 PCM samples into an MP3 Buffer while periodically yielding to the event loop
 * so multi-minute podcast recordings stay responsive and respect AbortSignal cancellation.
 */
export async function encodeMp3Async(
  samples: Float32Array,
  sampleRate: number,
  options: { kbps?: number; signal?: AbortSignal } = {},
): Promise<Buffer> {
  const { kbps = MP3_DEFAULT_KBPS, signal } = options;
  if (signal?.aborted) throw new Error("The recording was stopped.");
  const { pcm, rate } = prepareMonoPcm(samples, sampleRate);
  const encoder = new Mp3Encoder(1, rate, kbps);
  const chunks: Buffer[] = [];
  let blocks = 0;
  for (let i = 0; i < pcm.length; i += BLOCK_SAMPLES) {
    if (signal?.aborted) throw new Error("The recording was stopped.");
    const out = encoder.encodeBuffer(pcm.subarray(i, i + BLOCK_SAMPLES));
    if (out.length > 0) chunks.push(Buffer.from(out));
    blocks++;
    if (blocks % YIELD_EVERY_BLOCKS === 0) await yieldImmediate();
  }
  if (signal?.aborted) throw new Error("The recording was stopped.");
  const end = encoder.flush();
  if (end.length > 0) chunks.push(Buffer.from(end));
  return Buffer.concat(chunks);
}

/** Maximum PCM frames decoded when converting a stored podcast WAV (covers up to the 64 MiB file cap). */
const MAX_PODCAST_WAV_FRAMES = 34_000_000;

/** Decodes a WAV recording (16-bit PCM or 32-bit float) and re-encodes it as a compact mono MP3. */
export function convertWavToMp3(wavBytes: Uint8Array, kbps = MP3_DEFAULT_KBPS): Buffer {
  const { samples, sampleRate } = decodeWav(wavBytes, { maxFrames: MAX_PODCAST_WAV_FRAMES });
  return encodeMp3(samples, sampleRate, kbps);
}

/** Strips a leading ID3v2 header and trailing 128-byte ID3v1 tag so concatenated MP3 segments stay clean. */
export function stripId3Tags(data: Buffer): Buffer {
  let start = 0;
  if (data.length > 10 && data.subarray(0, 3).toString("latin1") === "ID3") {
    const b5 = data[5] ?? 0;
    const b6 = data[6] ?? 0;
    const b7 = data[7] ?? 0;
    const b8 = data[8] ?? 0;
    const b9 = data[9] ?? 0;
    // Reject invalid synchsafe bytes (MSB must be 0 in ID3v2 size header).
    if (((b6 | b7 | b8 | b9) & 0x80) === 0) {
      const size = ((b6 & 0x7f) << 21) | ((b7 & 0x7f) << 14) | ((b8 & 0x7f) << 7) | (b9 & 0x7f);
      const footer = (b5 & 0x10) !== 0 ? 10 : 0;
      const offset = 10 + size + footer;
      if (offset <= data.length) start = offset;
    }
  }
  let end = data.length;
  if (end - start >= 128 && data[end - 128] === 0x54 && data[end - 127] === 0x41 && data[end - 126] === 0x47) {
    end -= 128;
  }
  return start === 0 && end === data.length ? data : data.subarray(start, end);
}
