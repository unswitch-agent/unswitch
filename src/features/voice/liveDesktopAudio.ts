// Live input stays on the signed HTTP route. The only authority of local speech detection is a
// temporary hold on desktop actions. It never transcribes, authorizes or submits a decision.
import { encodePcm16Base64 } from "@shared/pcm16";
import { Vad } from "./vad.ts";

// A 44.1 kHz fractional downsample can carry one sample into the next 20 ms callback.
const SPEECH_PACKET_SAMPLES = 640 - 1; // ~40 ms at 16 kHz during active speech / onset / tail
// During steady silence, coalesce to 200 ms so background tabs make 5x fewer signed HTTP round-trips.
const IDLE_PACKET_SAMPLES = 3_200; // 200 ms at 16 kHz
// Coalesce up to 3 s per request (~125 KB base64, well below the 192 KB broker limit) so a
// backgrounded tab or Chrome AX scan drains its backlog in one request instead of falling behind.
const MAX_PACKET_SAMPLES = 48_000;
// Buffer up to 5 s of 16 kHz audio to absorb background-tab throttling and macOS AX capture scans.
const MAX_PENDING_SAMPLES = 80_000;
// Abort a single hung HTTP request (e.g. half-open keep-alive socket or stalled proxy) and
// recover cleanly on fresh audio instead of letting one slow fetch pause the whole session.
const REQUEST_TIMEOUT_MS = 4_000;
const SILENCE_MS = 240;
const FAST_CADENCE_TAIL_MS = 800;
const ONSET_RMS_THRESHOLD = 0.008;
const HOLD_REFRESH_MS = 3_000;
const HOLD_TIMEOUT_MS = 5_500;
// Bounded retry backoff avoids burning through all failures during a brief proxy/network blip.
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 1_500;
// Pause the session only on a genuine sustained outage, never on momentary background-tab throttling.
const MAX_CONSECUTIVE_FAILURES = 6;
const SUSTAINED_TIMEOUT_FAILURES = 3;
const SUSTAINED_OUTAGE_MS = 10_000;
// After dropping stale mid-utterance speech, send a brief digital-silence separator once the
// user finishes speaking (or after a bounded wait) so Gemini never splices broken halves together.
const BREAK_SILENCE_SAMPLES = 4_800; // 300 ms
const BREAK_MAX_WAIT_MS = 2_000;
const DIAG_LOG_INTERVAL_MS = 5_000;

interface LiveAudioEvents {
  send: (data: string, signal: AbortSignal) => Promise<{ accepted: boolean }>;
  hold: (held: boolean) => void;
  stalled: (reason?: string) => void;
}

function hasAudioEnergy(samples: Float32Array): boolean {
  if (samples.length === 0) return false;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length) >= ONSET_RMS_THRESHOLD;
}

function describeTransportError(err: unknown): string {
  if (err && typeof err === "object" && "status" in err && typeof (err as { status?: unknown }).status === "number") {
    const status = (err as { status: number }).status;
    const code = "code" in err && typeof (err as { code?: unknown }).code === "string" ? `:${(err as { code: string }).code}` : "";
    return status > 0 ? `http_${status}${code}` : `network${code}`;
  }
  if (err instanceof DOMException && err.name === "AbortError") return "aborted";
  return "send_error";
}

export class LiveDesktopAudio {
  private readonly vad = new Vad({
    startMs: 80, endMs: SILENCE_MS, minSpeechMs: 100, preRollMs: 0, speechBandGuard: true,
  });
  private readonly queue = new Float32Array(MAX_PENDING_SAMPLES);
  private pending = 0;
  private speechTailSamples = 0;
  private sending?: AbortController;
  private sendingStartedAt?: number;
  private requestTimer?: ReturnType<typeof setTimeout>;
  private fastUntil?: number;
  private consecutiveFailures = 0;
  private failureStartedAt?: number;
  private retryAfter = 0;
  private awaitingSpeechBreak = false;
  private breakWaitUntil?: number;
  private lastDiagLogAt = Number.NEGATIVE_INFINITY;
  private heldAt?: number;
  private releaseTimer?: ReturnType<typeof setTimeout>;
  private speechEnd?: number;
  private readonly measured = new Set<"audio" | "action">();

  constructor(private readonly events: LiveAudioEvents) {}

  push(samples: Float32Array): void {
    const now = performance.now();
    if (this.fastUntil === undefined) this.fastUntil = now + FAST_CADENCE_TAIL_MS;

    const events = this.vad.push(samples);
    const energetic = hasAudioEnergy(samples);

    if (this.awaitingSpeechBreak) {
      const ended = events.some((ev) => ev.type === "end" || ev.type === "discard");
      const timedOut = this.breakWaitUntil !== undefined && now >= this.breakWaitUntil;
      if (this.vad.speaking && !ended && !timedOut) {
        // Drop the remainder of an interrupted utterance so two broken halves can never splice.
        return;
      }
      if (timedOut && this.vad.speaking) this.vad.reset();
      this.awaitingSpeechBreak = false;
      this.breakWaitUntil = undefined;
      this.enqueueSilenceBreak(now);
      return;
    }

    for (const event of events) {
      if (event.type === "start") {
        this.speechEnd = undefined;
        this.measured.clear();
        this.fastUntil = now + FAST_CADENCE_TAIL_MS;
        this.hold(now);
      } else {
        this.release();
        this.fastUntil = now + FAST_CADENCE_TAIL_MS;
        if (event.type === "end" && event.reason === "silence") this.speechEnd = Math.max(0, now - SILENCE_MS);
      }
    }
    const speechActive = this.vad.speaking || this.heldAt !== undefined;
    if (speechActive || energetic) this.fastUntil = now + FAST_CADENCE_TAIL_MS;

    // Only renew on actual microphone input. A suspended tab can't hold actions indefinitely.
    if (this.heldAt !== undefined && now - this.heldAt >= HOLD_REFRESH_MS) {
      this.hold(now);
    }

    // Catch a hung in-flight request even if Chrome throttled setTimeout in a background tab.
    if (this.sending && this.sendingStartedAt !== undefined && now - this.sendingStartedAt >= REQUEST_TIMEOUT_MS) {
      if (this.handleSendFailure(this.sending, "timeout", now)) return;
    }

    if (this.pending + samples.length > this.queue.length) {
      const hadSpeech = speechActive || this.speechTailSamples > 0;
      if (hadSpeech) {
        // Speech backed up past 5 s: discard stale audio (never replay) and stay live unless
        // the transport is genuinely down across sustained failures.
        if (this.recoverFromDrop(now, "speech_overflow", true, true)) return;
        return;
      }
      // Background tab throttling during pure silence: drop stale silent samples and keep listening.
      this.pending = 0;
      this.speechTailSamples = 0;
      if (samples.length > this.queue.length) {
        return;
      }
    }

    this.queue.set(samples, this.pending);
    this.pending += samples.length;
    if (speechActive || energetic) this.speechTailSamples = this.pending;
    this.drain(now);
  }

  private minPacketSamples(now: number): number {
    if (this.consecutiveFailures > 0 || this.vad.speaking || this.heldAt !== undefined || this.speechTailSamples > 0) {
      return SPEECH_PACKET_SAMPLES;
    }
    if (this.fastUntil !== undefined && now < this.fastUntil) return SPEECH_PACKET_SAMPLES;
    return IDLE_PACKET_SAMPLES;
  }

  private enqueueSilenceBreak(now: number): void {
    this.queue.fill(0, 0, BREAK_SILENCE_SAMPLES);
    this.pending = BREAK_SILENCE_SAMPLES;
    this.speechTailSamples = 0;
    this.fastUntil = now + FAST_CADENCE_TAIL_MS;
    this.drain(now);
  }

  private clearSending(): void {
    if (this.requestTimer !== undefined) {
      clearTimeout(this.requestTimer);
      this.requestTimer = undefined;
    }
    this.sending = undefined;
    this.sendingStartedAt = undefined;
  }

  private abortSending(): void {
    const req = this.sending;
    this.clearSending();
    req?.abort();
  }

  private logRecovery(now: number, reason: string): void {
    if (now - this.lastDiagLogAt < DIAG_LOG_INTERVAL_MS) return;
    this.lastDiagLogAt = now;
    if (typeof console !== "undefined") {
      console.warn(`[live-desktop-audio] recovered from ${reason} (failures=${this.consecutiveFailures}); staying live`);
    }
  }

  /** Discards stale PCM without replaying or splicing. Returns true only when a sustained outage pauses the mic. */
  private recoverFromDrop(now: number, reason: string, hadSpeech: boolean, countFailure: boolean): boolean {
    this.abortSending();
    this.queue.fill(0);
    this.pending = 0;
    this.speechTailSamples = 0;
    this.release();

    if (countFailure) {
      this.consecutiveFailures++;
      this.failureStartedAt ??= now;
      const outageMs = now - this.failureStartedAt;
      if (
        this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ||
        (this.consecutiveFailures >= SUSTAINED_TIMEOUT_FAILURES && outageMs >= SUSTAINED_OUTAGE_MS)
      ) {
        this.reset();
        this.events.stalled(reason);
        return true;
      }
      const backoffMs = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(4, this.consecutiveFailures - 1));
      this.retryAfter = now + backoffMs;
      this.fastUntil = this.retryAfter + FAST_CADENCE_TAIL_MS;
      this.logRecovery(now, reason);
    }

    if (hadSpeech) {
      if (this.vad.speaking) {
        this.awaitingSpeechBreak = true;
        this.breakWaitUntil = now + BREAK_MAX_WAIT_MS;
      } else {
        this.awaitingSpeechBreak = false;
        this.breakWaitUntil = undefined;
        this.queue.fill(0, 0, BREAK_SILENCE_SAMPLES);
        this.pending = BREAK_SILENCE_SAMPLES;
      }
    }
    return false;
  }

  private handleSendFailure(request: AbortController, reason: string, now = performance.now()): boolean {
    if (this.sending !== request) return false;
    const hadSpeech = this.vad.speaking || this.heldAt !== undefined || this.speechTailSamples > 0;
    return this.recoverFromDrop(now, reason, hadSpeech, true);
  }

  private drain(now = performance.now()): void {
    if (this.sending || now < this.retryAfter || this.pending < this.minPacketSamples(now)) return;
    const count = Math.min(this.pending, MAX_PACKET_SAMPLES);
    const data = encodePcm16Base64(this.queue.subarray(0, count));
    this.queue.copyWithin(0, count, this.pending);
    this.pending -= count;
    this.speechTailSamples = this.pending === 0 ? 0 : Math.max(0, this.speechTailSamples - count);
    const request = new AbortController();
    this.sending = request;
    this.sendingStartedAt = now;
    this.requestTimer = setTimeout(() => {
      this.handleSendFailure(request, "timeout");
    }, REQUEST_TIMEOUT_MS);
    void this.events.send(data, request.signal).then(
      (res) => {
        if (this.sending !== request) return;
        this.clearSending();
        this.consecutiveFailures = 0;
        this.failureStartedAt = undefined;
        this.retryAfter = 0;
        if (!res.accepted) {
          // The broker has paused, reconnected or replaced this session. Never retry old PCM.
          this.reset();
          return;
        }
        this.drain();
      },
      (err: unknown) => {
        this.handleSendFailure(request, describeTransportError(err));
      },
    );
  }

  private hold(now: number): void {
    this.heldAt = now;
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => this.release(), HOLD_TIMEOUT_MS);
    this.events.hold(true);
  }

  private release(): void {
    if (this.heldAt === undefined) return;
    this.heldAt = undefined;
    clearTimeout(this.releaseTimer);
    this.events.hold(false);
  }

  /** Local duration only. For playback, account for the scheduled Web Audio start and output latency. */
  measure(kind: "audio" | "action", leadMs = 0): void {
    if (this.speechEnd === undefined || this.measured.has(kind)) return;
    this.measured.add(kind);
    const name = `unswitch.live.speech-end-to-first-${kind}`;
    try {
      if (performance.getEntriesByName(name, "measure").length >= 100) performance.clearMeasures(name);
      performance.measure(name, { start: this.speechEnd, end: performance.now() + leadMs });
    } catch {
      // Timing details are optional in browsers without User Timing Level 3.
    }
  }

  reset(keepTimings = false): void {
    this.abortSending();
    this.consecutiveFailures = 0;
    this.failureStartedAt = undefined;
    this.retryAfter = 0;
    this.fastUntil = undefined;
    this.awaitingSpeechBreak = false;
    this.breakWaitUntil = undefined;
    this.queue.fill(0);
    this.pending = 0;
    this.speechTailSamples = 0;
    this.vad.reset();
    this.release();
    if (!keepTimings) this.speechEnd = undefined;
  }
}
