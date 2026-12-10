// Small WAV helpers for the voice endpoints. No external dependencies.
// Encoding is shared with the browser via shared/wav.ts.

import { encodeWavBytes } from "../../shared/wav.ts";

export interface DecodedAudio {
  /** Mono samples in the range -1..1. */
  samples: Float32Array;
  sampleRate: number;
}

/** Reads a RIFF/WAVE file holding 16-bit PCM or 32-bit float audio, mixing to mono. */
export function decodeWav(bytes: Uint8Array, options: { maxFrames?: number } = {}): DecodedAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
  if (bytes.byteLength < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("That is not a WAV recording.");

  let format = 0;
  let channels = 1;
  let sampleRate = 16_000;
  let bits = 16;
  let dataStart = -1;
  let dataLength = 0;
  for (let offset = 12; offset + 8 <= bytes.byteLength; ) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > bytes.byteLength) {
        throw new Error("That recording header is incomplete or corrupted.");
      }
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
      // WAVE_FORMAT_EXTENSIBLE keeps the real format in the sub-format field.
      if (format === 0xfffe && size >= 26 && body + 26 <= bytes.byteLength) {
        format = view.getUint16(body + 24, true);
      }
    } else if (id === "data") {
      dataStart = body;
      dataLength = Math.min(size || bytes.byteLength - body, bytes.byteLength - body);
      break;
    }
    const nextOffset = body + size + (size % 2);
    if (nextOffset <= offset || nextOffset > bytes.byteLength) break;
    offset = nextOffset;
  }
  if (dataStart < 0) throw new Error("That recording has no audio in it.");
  if (channels < 1 || channels > 8 || sampleRate < 4_000 || sampleRate > 192_000 || ![8, 16, 24, 32].includes(bits)) {
    throw new Error("That recording is in a format that cannot be read.");
  }

  const frameBytes = (bits / 8) * channels;
  const frames = Math.floor(dataLength / frameBytes);
  const maxFrames = options.maxFrames ?? 60 * 192_000;
  if (frames > maxFrames) throw new Error("That recording is too long.");
  const samples = new Float32Array(frames);
  if (format === 1 && bits === 16) {
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) sum += view.getInt16(dataStart + i * frameBytes + ch * 2, true);
      samples[i] = sum / channels / 32768;
    }
  } else if (format === 3 && bits === 32) {
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) {
        const v = view.getFloat32(dataStart + i * frameBytes + ch * 4, true);
        sum += Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
      }
      samples[i] = sum / channels;
    }
  } else {
    throw new Error("Only 16-bit or 32-bit float WAV recordings can be read.");
  }
  return { samples, sampleRate };
}

/** Raw 16-bit little-endian PCM, mono. */
export function decodePcm16(bytes: Uint8Array, rate: number): DecodedAudio {
  const sampleRate = Number.isFinite(rate) ? Math.min(Math.max(Math.round(rate), 8_000), 96_000) : 16_000;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames = Math.floor(bytes.byteLength / 2);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
  return { samples, sampleRate };
}

/** Changes the sample rate. Averages when going down, interpolates when going up. */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const ratio = from / to;
  const length = Math.floor(samples.length / ratio);
  const out = new Float32Array(length);
  if (ratio > 1) {
    for (let i = 0; i < length; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j] ?? 0;
      out[i] = sum / (end - start);
    }
  } else {
    for (let i = 0; i < length; i++) {
      const pos = i * ratio;
      const a = Math.floor(pos);
      const b = Math.min(a + 1, samples.length - 1);
      const sa = samples[a] ?? 0;
      const sb = samples[b] ?? 0;
      out[i] = sa + (sb - sa) * (pos - a);
    }
  }
  return out;
}

/** Writes mono 16-bit PCM WAV as a Node Buffer. */
export function encodeWav(samples: Float32Array, sampleRate: number): Buffer {
  const bytes = encodeWavBytes(samples, sampleRate);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function rms(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    sum += s * s;
  }
  return Math.sqrt(sum / samples.length);
}

/** Loudest short stretch (~100 ms windows), telling speech from steady background noise. */
export function peakRms(samples: Float32Array, sampleRate: number): number {
  const window = Math.max(1, Math.floor(sampleRate / 10));
  let peak = 0;
  for (let start = 0; start < samples.length; start += window) {
    const value = rms(samples.subarray(start, Math.min(samples.length, start + window)));
    if (value > peak) peak = value;
  }
  return peak;
}
