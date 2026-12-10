import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeWav, encodeWav, peakRms, resample, rms } from "../server/voice/wav.ts";
import { encodeWavBytes } from "../shared/wav.ts";

describe("shared WAV encoding and voice audio helpers", () => {
  it("round-trips mono 16-bit PCM WAV samples accurately", () => {
    const input = new Float32Array([0, 0.25, 0.5, -0.5, -0.25, 0]);
    const bytes = encodeWavBytes(input, 16_000);
    assert.equal(bytes.byteLength, 44 + input.length * 2);

    const decoded = decodeWav(bytes);
    assert.equal(decoded.sampleRate, 16_000);
    assert.equal(decoded.samples.length, input.length);
    for (let i = 0; i < input.length; i++) {
      assert.ok(Math.abs(decoded.samples[i] - input[i]) < 0.001, `sample ${i} mismatch`);
    }

    // Server Buffer wrapper produces identical bytes.
    const buf = encodeWav(input, 16_000);
    assert.deepEqual(new Uint8Array(buf), bytes);
  });

  it("rejects malformed WAV input", () => {
    assert.throws(() => decodeWav(new Uint8Array([1, 2, 3, 4])), /WAV/);
  });

  it("resamples audio cleanly both down and up", () => {
    const tone48k = new Float32Array(480).fill(0.5);
    const down16k = resample(tone48k, 48_000, 16_000);
    assert.equal(down16k.length, 160);
    assert.ok(Math.abs(down16k[10] - 0.5) < 1e-5);

    const up32k = resample(down16k, 16_000, 32_000);
    assert.equal(up32k.length, 320);
    assert.ok(Math.abs(up32k[10] - 0.5) < 1e-5);
  });

  it("computes RMS and peak RMS across windows", () => {
    const silent = new Float32Array(1600);
    assert.equal(rms(silent), 0);
    const burst = new Float32Array(3200);
    burst.fill(0.4, 1600, 3200);
    assert.ok(peakRms(burst, 16_000) > 0.39);
    assert.ok(rms(burst) < peakRms(burst, 16_000));
  });
});
