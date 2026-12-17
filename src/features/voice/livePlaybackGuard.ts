// The two inputs are aligned 16 kHz worklet blocks, after browser echo cancellation.
// A second, local check rejects scaled, delayed and polarity-inverted speaker echoes.
import { Vad } from "./vad.ts";

const LEAD_IN = 1_600; // 100 ms of consecutive speech
const HISTORY = 6_720; // One 20 ms frame plus up to 400 ms of acoustic/output delay

function echoesSpeaker(mic: Float32Array, speaker: Float32Array): boolean {
  // Subsample the dot products to bound main-thread work. Search every other lag
  // sample (0.125 ms). Normalization makes the test independent of playback volume.
  let power = 0;
  for (let i = 0; i < mic.length; i += 4) power += mic[i] * mic[i];
  if (power === 0) return false;
  for (let offset = speaker.length - mic.length; offset >= 0; offset -= 2) {
    let dot = 0, referencePower = 0;
    for (let i = 0; i < mic.length; i += 4) {
      const sample = speaker[offset + i];
      dot += sample * mic[i];
      referencePower += sample * sample;
    }
    if (referencePower > 0 && dot * dot >= 0.25 * power * referencePower) return true;
  }
  return false;
}

export class LivePlaybackGuard {
  private readonly vad = new Vad({
    startMs: 100, preRollMs: 0, minThreshold: 0.022, ratio: 3.6, speechBandGuard: true,
  });
  private readonly reference = new Float32Array(HISTORY);
  private readonly candidate = new Float32Array(LEAD_IN);
  private tail = 0;

  /** During playback the only possible result is an independently voiced lead-in. */
  detect(mic: Float32Array, speaker: Float32Array): Float32Array | null {
    if (mic.length !== speaker.length || !mic.length || mic.length > LEAD_IN) {
      this.clearCandidate();
      return null;
    }
    this.reference.copyWithin(0, speaker.length);
    this.reference.set(speaker, HISTORY - speaker.length);
    this.tail = HISTORY;
    if (!this.reference.some((value) => value !== 0) || echoesSpeaker(mic, this.reference)) {
      this.clearCandidate();
      return null;
    }
    this.candidate.copyWithin(0, mic.length);
    this.candidate.set(mic, LEAD_IN - mic.length);
    if (!this.vad.push(mic).some((event) => event.type === "start")) return null;
    const confirmed = this.candidate.slice();
    this.clearCandidate();
    return confirmed;
  }

  /** After playback, replace any residual speaker echo with silence until the reference expires. */
  filterTail(mic: Float32Array): Float32Array {
    if (this.tail <= 0) return mic;
    const echo = echoesSpeaker(mic, this.reference);
    this.tail -= mic.length;
    if (this.tail <= 0) this.reference.fill(0);
    return echo ? new Float32Array(mic.length) : mic;
  }

  clearCandidate(): void {
    this.candidate.fill(0);
    this.vad.reset();
  }
}
