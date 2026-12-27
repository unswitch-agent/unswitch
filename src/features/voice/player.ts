// Plays the assistant's reply aloud, one sentence at a time, in order.
// Supports both buffered audio (local Kokoro WAV / MP3 fallback) and live chunk-by-chunk
// S16LE PCM streaming (ElevenLabs v4 Turbo) so speech starts before a sentence finishes synthesizing.

import { t } from "@/lib/i18n";
import { KOKORO_DEFAULT_VOICES, type VoiceLocalFallbackReason, type VoicePlaybackSource, type VoiceTtsProvider } from "@shared/voice";
import { speak } from "./voiceApi";

const kokoroDefaults = new Map(Object.entries(KOKORO_DEFAULT_VOICES));

function localDeviceVoice(locale: string): SpeechSynthesisVoice | undefined {
  const voices = window.speechSynthesis?.getVoices().filter(v => v.localService) ?? [];
  const language = locale.split("-")[0].toLowerCase();
  return voices.find(v => v.lang.toLowerCase() === locale.toLowerCase()) ??
    voices.find(v => v.lang.split("-")[0].toLowerCase() === language);
}

export interface PlayerEvents {
  /** Capture must stop as soon as speech is queued, including while audio is being prepared. */
  onBusy?: () => void;
  /** A sentence has started playing (or, if its audio failed, is being shown instead). `byDevice`: the computer's own voice says it. */
  onSentence: (text: string, byDevice: boolean) => void;
  /** Sound is about to be played, for whoever has to tell it from what the microphone hears. */
  onSource?: (source: AudioBufferSourceNode) => void;
  /** Notifies when ElevenLabs falls back locally (`VoiceLocalFallbackReason`) or resumes cloud speech (`null`). */
  onLocalFallback?: (reason: VoiceLocalFallbackReason | null) => void;
  /** Everything queued has been said. */
  onIdle: () => void;
  /** A sentence could not be read aloud. Playback carries on with the next one. */
  onProblem: (message: string) => void;
}

type PreparedAudio =
  | { kind: "device"; voice: SpeechSynthesisVoice }
  | { kind: "buffer"; buffer: AudioBuffer }
  | { kind: "pcm-stream"; reader: ReadableStreamDefaultReader<Uint8Array>; sampleRate: number }
  | null;

interface PreparedEntry {
  audio: PreparedAudio;
  localFallback?: VoiceLocalFallbackReason | null;
}

interface Item {
  text: string;
  promptLocale?: string;
  source?: VoicePlaybackSource;
  messageId?: string;
  abort: AbortController;
  audio: Promise<PreparedEntry>;
}

/** How many sentences to have in flight at once. More would be wasted if the person interrupts. */
const LOOKAHEAD = 3;
/** Minimum PCM bytes to accumulate before scheduling a chunk (~80 ms at 24 kHz S16LE = 3840 bytes). */
const MIN_PCM_CHUNK_BYTES = 3840;

function sourceMessageId(source?: VoicePlaybackSource): string | undefined {
  return source && "messageId" in source ? source.messageId : undefined;
}

type Line = Pick<Item, "text" | "promptLocale" | "source">;
const lineOf = ({ text, promptLocale, source }: Line): Line => ({ text, promptLocale, source });

export class SpeechPlayer {
  private waiting: Line[] = [];
  private current?: Line;
  /** What is left to say while someone talks over it. */
  private held?: Line[];
  private readonly promptAudio = new Map<string, AudioBuffer>();
  private stopDeviceVoice?: () => void;
  private items: Item[] = [];
  private activeSources = new Set<AudioBufferSourceNode>();
  private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private playing = false;
  private generation = 0;
  private owner: string | null = null;
  private privateMessageId: string | null = null;
  private nextStart = 0;
  private closed = false;

  constructor(
    private readonly ctx: AudioContext,
    private readonly voice: (locale?: string) => string,
    private readonly events: PlayerEvents,
    private readonly provider?: VoiceTtsProvider,
    private readonly locale: () => string = () => "en",
  ) {}

  /** True while anything is queued or playing. */
  get active(): boolean {
    return this.playing || this.items.length > 0 || this.waiting.length > 0;
  }

  enqueue(text: string, promptLocale?: string, source?: VoicePlaybackSource, owner?: string): void {
    if (this.closed || !text.trim()) return;
    if (this.held) { this.held.push({ text, promptLocale, source }); return; }
    if (!this.active) this.events.onBusy?.();
    this.owner = owner ?? null;
    this.waiting.push({ text, promptLocale, source });
    this.fill();
    if (!this.playing) void this.run();
  }

  /** Stops playback only when the current queue belongs to `owner` (e.g. an approval prompt). */
  stopIfOwner(owner: string): boolean {
    if (this.owner !== owner) return false;
    this.stop();
    return true;
  }

  /** Falls silent at once, and keeps what is left to say, from the start of this sentence. */
  hold(): void {
    if (this.held || this.closed) return;
    const rest = [...this.current ? [this.current] : [], ...this.items, ...this.waiting].map(lineOf), owner = this.owner;
    this.stop();
    this.owner = owner;
    this.held = rest;
  }

  /** Goes on where it was held. */
  resume(): void {
    const rest = this.held, owner = this.owner ?? undefined;
    this.held = undefined;
    for (const { text, promptLocale, source } of rest ?? []) this.enqueue(text, promptLocale, source, owner);
  }

  /** ElevenLabs is trusted from here on. What is ready but not yet heard was decided before that, so it is asked for again. */
  resetPrivacyFallback(): void {
    this.privateMessageId = null;
    for (const item of this.items) {
      if (!item.messageId) continue;
      item.abort.abort();
      Object.assign(item, this.request(item));
    }
  }

  /** Stops speaking at once and forgets everything queued. */
  stop(): void {
    this.generation++;
    this.owner = null;
    this.held = undefined;
    this.current = undefined;
    this.stopDeviceVoice?.();
    for (const item of this.items) item.abort.abort();
    this.items = [];
    this.waiting = [];
    if (this.activeReader) {
      void this.activeReader.cancel().catch(() => undefined);
      this.activeReader = null;
    }
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // Already stopped or not started yet.
      }
    }
    this.activeSources.clear();
    this.playing = false;
    this.nextStart = 0;
  }

  close(): void {
    this.stop();
    this.promptAudio.clear();
    this.closed = true;
  }

  /** Says it on this computer. Someone who chose ElevenLabs hears the natural voice first, and the computer's own only where that one can't speak. */
  private async localPlayback(text: string, locale: string, signal: AbortSignal): Promise<PreparedAudio> {
    const natural = this.provider === "elevenlabs" ? kokoroDefaults.get(locale) : undefined;
    const voice = localDeviceVoice(locale);
    if (natural) {
      try {
        const audio = await speak(text, natural, signal, "kokoro", undefined, true);
        if (audio?.kind === "buffer") return { kind: "buffer", buffer: await this.ctx.decodeAudioData(audio.data) };
      } catch (err) {
        if (signal.aborted || !voice) throw err;
      }
    }
    return voice ? { kind: "device", voice } : null;
  }

  /** A line without a source is one of the app's own, such as a question. ElevenLabs says it when the server knows the phrase. */
  private async ownPhrase(text: string, promptLocale: string | undefined, locale: string, signal: AbortSignal): Promise<PreparedAudio> {
    try {
      const said = await speak(text, this.voice(promptLocale), signal, "elevenlabs", { ownPhrase: true });
      if (said?.kind === "pcm-stream") return said;
      if (said?.kind === "buffer") return { kind: "buffer", buffer: await this.ctx.decodeAudioData(said.data) };
    } catch (err) {
      // A question has to be heard, also without a connection.
      if (signal.aborted) throw err;
    }
    return this.localPlayback(text, locale, signal);
  }

  private async prepare(text: string, promptLocale: string | undefined, signal: AbortSignal, source?: VoicePlaybackSource): Promise<PreparedEntry> {
    const locale = promptLocale ?? this.locale();
    if (
      (promptLocale && this.provider === "none") ||
      (this.provider === "kokoro" && !kokoroDefaults.has(locale))
    ) {
      return { audio: await this.localPlayback(text, locale, signal) };
    }
    if (this.provider === "elevenlabs" && !source) return { audio: await this.ownPhrase(text, promptLocale, locale, signal) };
    const msgId = sourceMessageId(source);
    if (this.provider === "elevenlabs" && msgId && this.privateMessageId === msgId) {
      return { audio: await this.localPlayback(text, locale, signal), localFallback: "privacy" };
    }
    const selected = this.voice(promptLocale);
    // Cache only app prompts for the lifetime of this voice session.
    const key = promptLocale && this.provider === "kokoro" ? JSON.stringify([promptLocale, selected, text]) : undefined;
    const cached = key && this.promptAudio.get(key);
    if (cached) return { audio: { kind: "buffer", buffer: cached } };
    const result = await speak(text, selected, signal, this.provider, source);
    if (result?.kind === "device") {
      const localFallback = this.provider === "elevenlabs" && source && result.fallbackReason ? result.fallbackReason : undefined;
      if (localFallback === "privacy" && msgId) this.privateMessageId = msgId;
      return { audio: await this.localPlayback(text, locale, signal), localFallback };
    }
    if (!result) return { audio: null };
    const cloudFallbackReset = this.provider === "elevenlabs" && source ? null : undefined;
    if (result.kind === "pcm-stream") return { audio: result, localFallback: cloudFallbackReset };
    const buffer = await this.ctx.decodeAudioData(result.data);
    if (key && !signal.aborted && !this.closed) {
      if (this.promptAudio.size >= 8) this.promptAudio.delete(this.promptAudio.keys().next().value!);
      this.promptAudio.set(key, buffer);
    }
    return { audio: { kind: "buffer", buffer }, localFallback: cloudFallbackReset };
  }

  private request({ text, promptLocale, source }: Line): Pick<Item, "abort" | "audio"> {
    const abort = new AbortController();
    const audio = this.prepare(text, promptLocale, abort.signal, source).catch((err: unknown) => {
      if (!abort.signal.aborted) this.events.onProblem(err instanceof Error ? err.message : t("errors.voiceSpeakFailed"));
      return { audio: null };
    });
    return { abort, audio };
  }

  private fill(): void {
    const limit = this.provider === "elevenlabs" ? 1 : LOOKAHEAD;
    while (this.items.length < limit && this.waiting.length) {
      const line = this.waiting.shift()!;
      this.items.push({ ...line, ...this.request(line), messageId: sourceMessageId(line.source) });
    }
  }

  private async run(): Promise<void> {
    const generation = this.generation;
    this.playing = true;
    while (this.items.length) {
      const item = this.items[0], { audio } = item;
      const entry = await audio;
      if (generation !== this.generation || audio !== item.audio) {
        if (entry.audio?.kind === "pcm-stream") void entry.audio.reader.cancel().catch(() => undefined);
        if (generation !== this.generation) return;
        continue;
      }
      this.items.shift();
      let prepared = entry.audio;
      let localFallback = entry.localFallback;
      if (localFallback === "privacy" && item.messageId) {
        this.privateMessageId = item.messageId;
      } else if (this.provider === "elevenlabs" && item.messageId && this.privateMessageId === item.messageId && localFallback === null) {
        if (prepared?.kind === "pcm-stream") {
          void prepared.reader.cancel().catch(() => undefined);
        }
        prepared = await this.localPlayback(item.text, this.locale(), item.abort.signal).catch(() => null);
        if (generation !== this.generation) return;
        localFallback = "privacy";
      } else if (localFallback === null && this.privateMessageId && item.messageId !== this.privateMessageId) {
        this.privateMessageId = null;
      }
      this.fill();
      if (localFallback !== undefined) this.events.onLocalFallback?.(localFallback);
      this.current = lineOf(item);
      this.events.onSentence(item.text, prepared?.kind === "device");
      try {
        if (prepared?.kind === "device") {
          await new Promise<void>(resolve => {
            const utterance = new SpeechSynthesisUtterance(item.text);
            utterance.voice = prepared.voice;
            utterance.lang = prepared.voice.lang;
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              utterance.onend = utterance.onerror = null;
              this.stopDeviceVoice = undefined;
              resolve();
            };
            utterance.onend = finish;
            utterance.onerror = (e) => {
              if (!settled && e.error !== "canceled" && e.error !== "interrupted") {
                this.events.onProblem(t("errors.voicePlaybackFailed"));
              }
              finish();
            };
            this.stopDeviceVoice = () => {
              finish();
              window.speechSynthesis.cancel();
            };
            window.speechSynthesis.speak(utterance);
          });
        } else if (prepared?.kind === "buffer") {
          await this.playBuffer(prepared.buffer, generation);
        } else if (prepared?.kind === "pcm-stream") {
          await this.playPcmStream(prepared.reader, prepared.sampleRate, generation);
        } else if (!item.promptLocale) {
          // No audio for this one: leave the words on screen long enough to read, then move on.
          await new Promise((resolve) => setTimeout(resolve, Math.min(3500, 600 + item.text.length * 45)));
        }
      } catch {
        this.events.onProblem(t("errors.voicePlaybackFailed"));
      }
      if (generation !== this.generation) return;
      this.current = undefined;
    }
    this.playing = false;
    this.owner = null;
    this.nextStart = 0;
    this.events.onIdle();
  }

  private scheduleBuffer(buffer: AudioBuffer): Promise<void> {
    return new Promise((resolve) => {
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.ctx.destination);
      this.events.onSource?.(source);
      const at = Math.max(this.ctx.currentTime + 0.02, this.nextStart);
      this.nextStart = at + buffer.duration;
      this.activeSources.add(source);
      source.onended = () => {
        this.activeSources.delete(source);
        resolve();
      };
      source.start(at);
    });
  }

  private async playBuffer(buffer: AudioBuffer, generation: number): Promise<void> {
    if (generation !== this.generation) return;
    await this.scheduleBuffer(buffer);
  }

  private decodeS16LeChunk(bytes: Uint8Array, sampleRate: number): AudioBuffer {
    const sampleCount = Math.floor(bytes.byteLength / 2);
    const buffer = this.ctx.createBuffer(1, sampleCount, sampleRate);
    const channel = buffer.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }
    return buffer;
  }

  private async playPcmStream(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    sampleRate: number,
    generation: number,
  ): Promise<void> {
    this.activeReader = reader;
    let pending = new Uint8Array(0);
    let lastChunkEnded: Promise<void> = Promise.resolve();

    const flush = (force: boolean) => {
      const evenLen = pending.byteLength - (pending.byteLength % 2);
      if (evenLen === 0) return;
      if (!force && evenLen < MIN_PCM_CHUNK_BYTES) return;
      const slice = pending.subarray(0, evenLen);
      pending = pending.slice(evenLen);
      const buffer = this.decodeS16LeChunk(slice, sampleRate);
      lastChunkEnded = this.scheduleBuffer(buffer);
    };

    try {
      while (generation === this.generation) {
        const { done, value } = await reader.read();
        if (generation !== this.generation) break;
        if (done) break;
        if (value && value.byteLength > 0) {
          const merged = new Uint8Array(pending.byteLength + value.byteLength);
          merged.set(pending, 0);
          merged.set(value, pending.byteLength);
          pending = merged;
          flush(false);
        }
      }
      if (generation === this.generation) {
        flush(true);
        await lastChunkEnded;
      }
    } catch {
      // The connection broke mid-sentence. What already arrived still plays to its end before the
      // microphone may open. After a stop the generation has moved on, and there is nothing to say.
      if (generation === this.generation) {
        flush(true);
        await lastChunkEnded;
      }
      if (generation === this.generation) this.events.onProblem(t("errors.voicePlaybackFailed"));
    } finally {
      if (this.activeReader === reader) this.activeReader = null;
      void reader.cancel().catch(() => undefined);
    }
  }
}
