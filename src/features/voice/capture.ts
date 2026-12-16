// Microphone capture for voice mode: microphone -> 16 kHz mono -> voice activity detection.
// Hands back each finished clip of speech; nothing is recorded or kept otherwise.

import { Downsampler, Vad } from "./vad.ts";

export type MicProblem = "denied" | "unavailable" | "failed";

export class MicError extends Error {
  constructor(
    readonly kind: MicProblem,
    message: string,
  ) {
    super(message);
  }
}

export type ListenMode = "conversation" | "decision" | "barge-in";

export interface CaptureEvents {
  /** Called often with the input level (0..1) and whether speech is being recorded. */
  onLevel: (level: number, hearing: boolean) => void;
  /** A finished clip of speech: mono samples at 16 kHz, tagged with the capture mode that recorded it. */
  onUtterance: (audio: Float32Array, mode: ListenMode) => void;
  /** Fires immediately when VAD detects speech onset (e.g. ~80 ms in barge-in mode to hold desktop actions). */
  onSpeechStart?: (mode: ListenMode) => void;
  /** Fires when VAD discards a brief noise burst (releases any speculative barge-in hold). */
  onSpeechDiscard?: (mode: ListenMode) => void;
}

const WORKLET_URL = "/voice-capture-worklet.js?v=2";

export class MicCapture {
  private stream: MediaStream | null = null;
  private source?: MediaStreamAudioSourceNode;
  private sink?: GainNode;
  private worklet?: AudioWorkletNode;
  private fallback?: ScriptProcessorNode;
  private generation = 0;
  private ready = false;
  private readonly conversationVad = new Vad();
  // A complete one-syllable answer often has less than 300 ms of voiced audio.
  private readonly decisionVad = new Vad({ startMs: 60, minSpeechMs: 100, endMs: 600, padPreRoll: true });
  // Fast speech-start detection (80 ms) + shorter silence tail (500 ms) + speech-band guard for desktop barge-in.
  private readonly bargeInVad = new Vad({
    startMs: 80,
    minSpeechMs: 160,
    endMs: 500,
    minThreshold: 0.022,
    ratio: 3.6,
    padPreRoll: true,
    maxMs: 12_000,
    speechBandGuard: true,
  });
  private vad = this.conversationVad;
  private mode: ListenMode = "conversation";
  private downsampler: Downsampler;
  private listening = false;
  private stopped = false;

  constructor(
    private readonly ctx: AudioContext,
    private readonly events: CaptureEvents,
  ) {
    this.downsampler = new Downsampler(ctx.sampleRate);
  }

  /** Asks for the microphone and starts capturing. Throws MicError with a plain reason. */
  async start(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) throw new MicError("unavailable", "This browser cannot use a microphone here.");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") throw new MicError("denied", "The microphone is blocked for this page.");
      if (name === "NotFoundError" || name === "OverconstrainedError") throw new MicError("unavailable", "No microphone was found.");
      throw new MicError("failed", "The microphone could not be started.");
    }
    if (this.stopped) return this.release();
    for (const track of this.stream.getAudioTracks()) track.enabled = false;

    this.source = this.ctx.createMediaStreamSource(this.stream);
    // Processing nodes only run when they lead to the output, so end in a silent gain.
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0;
    this.sink.connect(this.ctx.destination);

    if (this.ctx.audioWorklet) try {
      await this.ctx.audioWorklet.addModule(WORKLET_URL);
      if (this.stopped) return;
      const node = new AudioWorkletNode(this.ctx, "unswitch-capture", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      this.worklet = node;
      node.port.onmessage = (e: MessageEvent<{ generation: number; samples: Float32Array }>) => this.feed(e.data.samples, e.data.generation);
      this.source.connect(node);
      node.connect(this.sink);
    } catch {
      // Browsers without AudioWorklet create a fresh processing node for each listening period.
    }
    if (!this.stopped) {
      this.ready = true;
      this.updateSource();
    }
  }

  /** While off, microphone audio is dropped and any clip in progress is forgotten. */
  setListening(on: boolean, modeOrDecision: boolean | ListenMode = "conversation"): void {
    const mode: ListenMode =
      modeOrDecision === true ? "decision" : modeOrDecision === false ? "conversation" : modeOrDecision;
    const vad = mode === "decision" ? this.decisionVad : mode === "barge-in" ? this.bargeInVad : this.conversationVad;
    if (on === this.listening && vad === this.vad && mode === this.mode) return;
    this.vad.reset();
    this.listening = on;
    this.mode = mode;
    this.vad = vad;
    this.generation++;
    this.downsampler = new Downsampler(this.ctx.sampleRate);
    this.updateSource();
    if (!on) this.events.onLevel(0, false);
  }

  private updateSource(): void {
    if (!this.ready || !this.stream || !this.source || !this.sink) return;
    for (const track of this.stream.getAudioTracks()) track.enabled = this.listening;
    if (this.worklet) {
      this.worklet.port.postMessage({ generation: this.generation, listening: this.listening });
      return;
    }
    if (this.fallback) {
      this.source.disconnect(this.fallback);
      this.fallback.disconnect();
      this.fallback.onaudioprocess = null;
      this.fallback = undefined;
    }
    if (this.listening) {
      const generation = this.generation;
      const node = this.ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = (e) => this.feed(e.inputBuffer.getChannelData(0), generation);
      this.source.connect(node);
      node.connect(this.sink);
      this.fallback = node;
    }
  }

  private feed(input: Float32Array, generation: number): void {
    if (this.stopped || !this.listening || this.generation !== generation) return;
    this.process(this.downsampler.process(input));
  }

  /** For tests: feeds audio that is already mono at 16 kHz, as if it came from the microphone. */
  inject(samples16k: Float32Array): void {
    for (let i = 0; i < samples16k.length; i += 640) this.process(samples16k.subarray(i, i + 640));
  }

  private process(samples: Float32Array): void {
    if (!this.listening || this.stopped) return;
    const activeMode = this.mode;
    for (const event of this.vad.push(samples)) {
      if (event.type === "start") this.events.onSpeechStart?.(activeMode);
      else if (event.type === "discard") this.events.onSpeechDiscard?.(activeMode);
      else if (event.type === "end") this.events.onUtterance(event.audio, activeMode);
    }
    this.events.onLevel(this.vad.level, this.vad.speaking);
  }

  private release(): void {
    this.worklet?.port.close();
    this.source?.disconnect();
    this.worklet?.disconnect();
    this.fallback?.disconnect();
    this.sink?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
  }

  stop(): void {
    this.stopped = true;
    this.listening = false;
    this.release();
  }
}
