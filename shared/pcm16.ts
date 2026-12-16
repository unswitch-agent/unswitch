// Pure S16LE PCM base64 codec shared between Live Desktop client audio streaming and tests.

/** Encodes mono Float32 samples into 16-bit little-endian PCM base64 (for 16 kHz Gemini Live audio input). */
export function encodePcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
  }
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/** Decodes 16-bit little-endian PCM base64 (24 kHz Gemini Live output) into mono Float32 samples. */
export function decodePcm16ToFloat32(base64: string): Float32Array<ArrayBuffer> {
  const binary = atob(base64);
  const len = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const count = len / 2;
  const out = new Float32Array(new ArrayBuffer(count * 4));
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}
