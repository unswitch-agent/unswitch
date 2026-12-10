// Pure worker-frame serialization codec (plain zero-dependency ESM, side-effect-free).
// Separated from runtime.mjs so importing frame codecs inside the main runtime server never
// mutates global `console.log`.

import { encodeJsonLine } from "./framing.mjs";

export const MAX_WORKER_FRAME_BYTES = 64 * 1024 * 1024;
const FRAME_PREFIX = "__UNSWITCH_IPC__:";

function encodeValue(_key, value) {
  if (value instanceof Float32Array) {
    return {
      __unswitch_f32: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64"),
    };
  }
  return value;
}

function decodeValue(_key, value) {
  if (value && typeof value === "object" && typeof value.__unswitch_f32 === "string" && Object.keys(value).length === 1) {
    const buf = Buffer.from(value.__unswitch_f32, "base64");
    if (buf.byteLength % 4 !== 0) {
      throw new Error("Invalid Float32Array byte length in worker frame.");
    }
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return new Float32Array(copy.buffer);
  }
  return value;
}

export function encodeWorkerFrame(message) {
  return `${FRAME_PREFIX}${encodeJsonLine(message, encodeValue)}`;
}

export function decodeWorkerFrame(line) {
  if (!line.startsWith(FRAME_PREFIX)) return null;
  return JSON.parse(line.slice(FRAME_PREFIX.length), decodeValue);
}
