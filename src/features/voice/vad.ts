// Voice activity detection: decides when someone starts and stops talking, from loudness alone.
// Pure and dependency-free so it can be unit-tested with made-up signals.
//
// How it works: audio is cut into 20 ms frames and each frame's loudness (RMS) is compared with
// a threshold that sits a few times above a slowly adapting estimate of the room's background
// noise. Speech starts after about 150 ms of loud frames and ends after about 800 ms of quiet.
// A little audio from just before the start is kept so the first syllable is not clipped.

export interface VadOptions {
  sampleRate?: number;
  frameMs?: number;
  /** Loud audio needed before a clip starts. */
  startMs?: number;
  /** Quiet needed before a clip ends. */
  endMs?: number;
  /** Clips with less loud audio than this are thrown away (coughs, clicks, taps). */
  minSpeechMs?: number;
  /** A clip is cut off at this length no matter what. */
  maxMs?: number;
  /** Audio kept from before the start. */
  preRollMs?: number;
  /** Supply the missing lead-in when speech starts immediately after the microphone opens. */
  padPreRoll?: boolean;
  /** The threshold never goes below this, however quiet the room. */
  minThreshold?: number;
  /** How far above the background noise the threshold sits. */
  ratio?: number;
  /** Rejects non-speech low-frequency rumble and high-frequency chimes/clicks using frame zero-crossing rate. */
  speechBandGuard?: boolean;
}

export type VadEvent =
  | { type: "start" }
  | { type: "end"; audio: Float32Array; voicedMs: number; reason: "silence" | "max" }
  | { type: "discard"; voicedMs: number };

const DEFAULTS: Required<VadOptions> = {
  sampleRate: 16_000,
  frameMs: 20,
  startMs: 150,
  endMs: 800,
  minSpeechMs: 300,
  maxMs: 30_000,
  preRollMs: 300,
  padPreRoll: false,
  minThreshold: 0.012,
  ratio: 3,
  speechBandGuard: false,
};

export class Vad {
  private readonly o: Required<VadOptions>;
  private readonly frameSize: number;
  private pending = new Float32Array(0);
  private preRoll: Float32Array[] = [];
  private clip: Float32Array[] = [];
  private inSpeech = false;
  private loudRun = 0;
  private quietMs = 0;
  private voicedFrames = 0;
  private clipFrames = 0;
  private floor = 0.004;
  private shown = 0;

  constructor(options: VadOptions = {}) {
    this.o = { ...DEFAULTS, ...options };
    this.frameSize = Math.round((this.o.sampleRate * this.o.frameMs) / 1000);
  }

  /** True while a clip is being recorded. */
  get speaking(): boolean {
    return this.inSpeech;
  }

  /** Recent loudness from 0 to 1, for drawing a level meter. */
  get level(): number {
    return this.shown;
  }

  /** The current estimate of background noise (RMS). */
  get noiseFloor(): number {
    return this.floor;
  }

  /** Forgets any clip in progress. The background-noise estimate is kept. */
  reset(): void {
    this.pending = new Float32Array(0);
    this.preRoll = [];
    this.clip = [];
    this.inSpeech = false;
    this.loudRun = 0;
    this.quietMs = 0;
    this.voicedFrames = 0;
    this.clipFrames = 0;
    this.shown = 0;
  }

  /** Feeds more audio (any length) and returns what happened in it, in order. */
  push(samples: Float32Array): VadEvent[] {
    const events: VadEvent[] = [];
    let data = samples;
    if (this.pending.length) {
      data = new Float32Array(this.pending.length + samples.length);
      data.set(this.pending);
      data.set(samples, this.pending.length);
    }
    let offset = 0;
    for (; offset + this.frameSize <= data.length; offset += this.frameSize) {
      this.frame(data.slice(offset, offset + this.frameSize), events);
    }
    this.pending = data.slice(offset);
    return events;
  }

  private frame(frame: Float32Array, events: VadEvent[]): void {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const loudness = Math.sqrt(sum / frame.length);
    this.shown = Math.max(Math.min(1, loudness / 0.12), this.shown * 0.82);

    const { frameMs, startMs, endMs, minThreshold, ratio, speechBandGuard } = this.o;
    const on = Math.max(minThreshold, this.floor * ratio);
    // Lower bar for staying in a clip than for starting one, so soft word endings are not cut.
    const off = Math.max(minThreshold * 0.7, this.floor * ratio * 0.6);

    let speechBandOk = true;
    if (speechBandGuard && loudness > off && frame.length > 1) {
      let crossings = 0;
      for (let i = 1; i < frame.length; i++) {
        if ((frame[i]! >= 0) !== (frame[i - 1]! >= 0)) crossings++;
      }
      const zcr = crossings / (frame.length - 1);
      // Human voice at 16 kHz sits comfortably in ~0.01..0.42 ZCR; reject DC/fan hum and sharp high-freq chimes.
      speechBandOk = zcr >= 0.01 && zcr <= 0.42;
    }

    if (!this.inSpeech) {
      this.preRoll.push(frame);
      const keep = Math.ceil((this.o.preRollMs + startMs) / frameMs);
      if (this.preRoll.length > keep) this.preRoll.shift();

      if (loudness > on && speechBandOk) {
        this.loudRun++;
      } else {
        this.loudRun = 0;
        // Follow the room: quickly when it gets quieter, slowly when it gets louder,
        // without letting loud out-of-band chimes or low-frequency rumble poison the noise floor.
        if (loudness <= on) {
          this.floor += (loudness - this.floor) * (loudness < this.floor ? 0.2 : 0.05);
        }
      }
      if (this.loudRun * frameMs >= startMs) {
        this.inSpeech = true;
        this.clip = this.preRoll;
        if (this.o.padPreRoll && this.clip.length < keep) {
          this.clip = [...Array.from({ length: keep - this.clip.length }, () => new Float32Array(this.frameSize)), ...this.clip];
        }
        this.clipFrames = this.clip.length;
        this.preRoll = [];
        this.voicedFrames = this.loudRun;
        this.loudRun = 0;
        this.quietMs = 0;
        events.push({ type: "start" });
      }
      return;
    }

    this.clip.push(frame);
    this.clipFrames++;
    if (loudness > off && speechBandOk) {
      this.quietMs = 0;
      if (loudness > on) this.voicedFrames++;
    } else {
      this.quietMs += frameMs;
    }

    if (this.quietMs >= endMs) this.finish("silence", events);
    else if (this.clipFrames * frameMs >= this.o.maxMs) this.finish("max", events);
  }

  private finish(reason: "silence" | "max", events: VadEvent[]): void {
    const { frameMs, minSpeechMs } = this.o;
    const voicedMs = this.voicedFrames * frameMs;
    // Keep a short tail of the closing quiet; the rest only slows transcription down.
    const tailFrames = reason === "silence" ? Math.max(0, Math.round(this.quietMs / frameMs) - Math.round(200 / frameMs)) : 0;
    const frames = this.clip.slice(0, this.clip.length - tailFrames);

    if (voicedMs >= minSpeechMs) {
      const audio = new Float32Array(frames.length * this.frameSize);
      frames.forEach((f, i) => audio.set(f, i * this.frameSize));
      events.push({ type: "end", audio, voicedMs, reason });
    } else {
      events.push({ type: "discard", voicedMs });
    }

    if (reason === "max") {
      // Thirty seconds of unbroken "speech" is usually steady noise: raise the bar so it stops triggering.
      let total = 0;
      for (const f of this.clip) for (let i = 0; i < f.length; i++) total += f[i] * f[i];
      this.floor = Math.max(this.floor, Math.sqrt(total / (this.clip.length * this.frameSize)) * 0.8);
    }

    this.clip = [];
    this.preRoll = [];
    this.inSpeech = false;
    this.loudRun = 0;
    this.quietMs = 0;
    this.voicedFrames = 0;
    this.clipFrames = 0;
  }
}

/**
 * Lowers the sample rate of a live stream to 16 kHz, one chunk at a time. Each output sample is
 * the average of the input samples it covers, which also filters out the highest frequencies.
 */
export class Downsampler {
  private readonly ratio: number;
  private carry = new Float32Array(0);
  private position = 0;

  constructor(inputRate: number, outputRate = 16_000) {
    this.ratio = inputRate / outputRate;
  }

  process(input: Float32Array): Float32Array {
    if (this.ratio === 1) return input.slice();
    const data = new Float32Array(this.carry.length + input.length);
    data.set(this.carry);
    data.set(input, this.carry.length);

    const out: number[] = [];
    while (this.position + this.ratio <= data.length) {
      const start = Math.floor(this.position);
      const end = Math.max(start + 1, Math.floor(this.position + this.ratio));
      let sum = 0;
      for (let i = start; i < end; i++) sum += data[i];
      out.push(sum / (end - start));
      this.position += this.ratio;
    }
    const used = Math.floor(this.position);
    this.carry = data.slice(used);
    this.position -= used;
    return Float32Array.from(out);
  }
}
