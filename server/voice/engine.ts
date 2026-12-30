// Local voice engine: Whisper and tinyasr for listening and Kokoro for speaking, running in a shared WorkerHost.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { envName, normalizeLocale } from "../../shared/brand.ts";
import { KOKORO_DEFAULT_VOICES, type VoiceInfo, type VoiceStage, type VoiceStatus } from "../../shared/voice.ts";
import { DATA_DIR } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { plainWorkerError, WorkerHost } from "../workers/host.ts";
import {
  KOKORO_DTYPE,
  KOKORO_MODEL,
  LOCAL_SYNTHESIS,
  VOICE_CONFIG_KEY,
  VOICE_DOWNLOAD_MB,
  VOICE_MARKER_FILE,
  VOICE_MODEL_IDS,
  voiceConfigKey,
  WHISPER_DTYPE,
  WHISPER_MODEL,
} from "./config.mjs";
import { peakRms } from "./wav.ts";

const WORKER = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const MODELS_DIR = join(DATA_DIR, "models");
const MARKER = join(MODELS_DIR, VOICE_MARKER_FILE);
// In packaged builds (e.g. Unswitch.app/Contents/Resources/app/server/voice -> Contents/Resources/models),
// voice models are shipped read-only beside the app bundle; the launcher (not `.env`) sets UNSWITCH_BUNDLED_MODELS_DIR.
const BUNDLED_MODELS_DIR =
  process.env[envName("BUNDLED_MODELS_DIR")]?.trim() || resolve(dirname(WORKER), "../../..", "models");

/** Optional env override for Whisper language ("en", "pt", "auto", etc.). Defaults to the user's app locale. */
const LANGUAGE_OVERRIDE = process.env[envName("VOICE_LANGUAGE")]?.trim() || "";

const CONFIG_KEY = VOICE_CONFIG_KEY;
const IDLE_MS = Number(process.env[envName("VOICE_IDLE_MS")]) || 10 * 60_000;

// Curated Kokoro-82M voices ordered by quality per language, aligned 1:1 with the SHA-256-pinned
// embeddings in `server/models/pinned.mjs` (`af_heart` Grade A for English, `pf_dora` for PT-BR), plus `BORROWED_VOICES`.
export const VOICES: VoiceInfo[] = [
  { id: "af_heart", name: "Heart (US, warm)", locale: "en" },
  { id: "af_bella", name: "Bella (US, bright)", locale: "en" },
  { id: "bf_emma", name: "Emma (British)", locale: "en" },
  { id: "af_nova", name: "Nova (US, clear)", locale: "en" },
  { id: "af_sarah", name: "Sarah (US, soft)", locale: "en" },
  { id: "am_fenrir", name: "Fenrir (US, deep)", locale: "en" },
  { id: "am_michael", name: "Michael (US)", locale: "en" },
  { id: "am_puck", name: "Puck (US, lively)", locale: "en" },
  { id: "bm_george", name: "George (British)", locale: "en" },
  { id: "pf_dora", name: "Dora (PT-BR)", locale: "pt-BR" },
  { id: "pm_alex", name: "Alex (PT-BR)", locale: "pt-BR" },
  { id: "pm_santa", name: "Santa (PT-BR)", locale: "pt-BR" },
  { id: "ff_siwis", name: "Siwis (FR)", locale: "fr" },
  { id: "fm_alex", name: "Alex (FR)", locale: "fr" },
  { id: "if_sara", name: "Sara (IT)", locale: "it" },
  { id: "im_nicola", name: "Nicola (IT)", locale: "it" },
  { id: "ef_dora", name: "Dora (ES)", locale: "es" },
  { id: "em_alex", name: "Alex (ES)", locale: "es" },
  { id: "em_santa", name: "Santa (ES)", locale: "es" },
];
export const DEFAULT_VOICE = KOKORO_DEFAULT_VOICES.en;
export const DEFAULT_VOICE_PT_BR = KOKORO_DEFAULT_VOICES["pt-BR"];

/** Standard two-host Kokoro voice pairs per language, using the highest-quality pinned voices. */
export const PODCAST_VOICES_BY_LOCALE = {
  en: { Alex: "am_fenrir", Sam: DEFAULT_VOICE },
  "pt-BR": { Alex: "pm_alex", Sam: DEFAULT_VOICE_PT_BR },
  fr: { Alex: "fm_alex", Sam: KOKORO_DEFAULT_VOICES.fr },
  it: { Alex: "im_nicola", Sam: KOKORO_DEFAULT_VOICES.it },
  es: { Alex: "em_alex", Sam: KOKORO_DEFAULT_VOICES.es },
} as const;

/** The set of installed voices is independent of the interface languages. */
export function localVoiceLocale(locale?: string | null): keyof typeof PODCAST_VOICES_BY_LOCALE {
  const code = normalizeLocale(locale);
  return Object.hasOwn(PODCAST_VOICES_BY_LOCALE, code) ? code as keyof typeof PODCAST_VOICES_BY_LOCALE : "en";
}

/** Default Kokoro voice matching the active UI locale. */
export function defaultVoiceForLocale(locale?: string | null): string {
  return PODCAST_VOICES_BY_LOCALE[localVoiceLocale(locale)].Sam;
}

/** Lists Kokoro voices with the active locale's voices first. */
export function voicesForLocale(locale?: string | null): VoiceInfo[] {
  const active = localVoiceLocale(locale);
  return [...VOICES].sort((a, b) => Number(b.locale === active) - Number(a.locale === active));
}

/** Whisper language code for the active locale (honors UNSWITCH_VOICE_LANGUAGE when explicitly set). */
export function whisperLanguageForLocale(locale?: string | null): string {
  if (LANGUAGE_OVERRIDE) return LANGUAGE_OVERRIDE;
  return new Intl.Locale(normalizeLocale(locale)).language;
}

let stage: VoiceStage = "not-downloaded";
let progress = 0;
let failure: string | undefined;
/** What the next download fetches, or the running one does. */
let downloadMb = VOICE_DOWNLOAD_MB;
let preparing: Promise<void> | null = null;
let preparingSynthesis = false;
let whisperLoaded = false;
let synthesisLoaded = false;

const WHISPER_ONLY_CONFIG_KEY = voiceConfigKey(false);

const host = new WorkerHost({
  tag: "voice",
  label: "voice engine",
  scriptPath: WORKER,
  modelsDir: MODELS_DIR,
  modelIds: VOICE_MODEL_IDS,
  bundledModelsDir: BUNDLED_MODELS_DIR,
  markerFile: MARKER,
  configKey: CONFIG_KEY,
  downloadMb: VOICE_DOWNLOAD_MB,
  idleMs: IDLE_MS,
  onStopped: () => {
    whisperLoaded = false;
    synthesisLoaded = false;
    if (stage === "ready") {
      stage = "not-downloaded";
      progress = 0;
    }
  },
});

/** True when local Whisper speech recognition models are already available on disk or pre-bundled. */
export function hasWhisperOnDisk(): boolean {
  return host.onDisk() || host.hasMarkerForConfig(WHISPER_ONLY_CONFIG_KEY);
}

/** True when local synthesis (Kokoro) is loaded in the active voice worker. */
export function hasSynthesisReady(): boolean {
  return stage === "ready" && host.running && synthesisLoaded;
}

export function voiceStatus(locale?: string | null, opts: { requireSynthesis?: boolean } = {}): VoiceStatus {
  const downloaded = host.onDisk();
  const requireSynthesis = (opts.requireSynthesis ?? true) && LOCAL_SYNTHESIS;
  let current: VoiceStage = stage === "not-downloaded" && downloaded ? "idle" : stage;
  if (current === "ready" && requireSynthesis && !synthesisLoaded) {
    // Listening already works while the voice for speaking is on its way.
    if (preparingSynthesis) current = downloaded ? "loading" : "downloading";
    else current = downloaded ? "idle" : "not-downloaded";
  }
  if (current === "not-downloaded") downloadMb = host.missingMb() || VOICE_DOWNLOAD_MB;
  return {
    ready: current === "ready",
    stage: current,
    progress: current === "ready" ? 1 : progress,
    downloadMb,
    downloaded,
    error: current === "error" ? failure : undefined,
    provider: LOCAL_SYNTHESIS ? "kokoro" : "none",
    streaming: false,
    voices: LOCAL_SYNTHESIS ? voicesForLocale(locale) : [],
    voice: LOCAL_SYNTHESIS ? defaultVoiceForLocale(locale) : "",
  };
}

/** Downloads models if missing, then loads them into memory. Concurrent calls share one run. */
export function prepareVoice(options: { synthesis?: boolean } = {}): Promise<void> {
  const wantSynthesis = (options.synthesis ?? true) && LOCAL_SYNTHESIS;
  if (stage === "ready" && host.running && (!wantSynthesis || synthesisLoaded)) {
    host.touch();
    return Promise.resolve();
  }
  if (preparing) {
    if (wantSynthesis && !preparingSynthesis) {
      return preparing.then(() => prepareVoice({ synthesis: true }));
    }
    return preparing;
  }

  const fullOnDisk = host.onDisk();
  const whisperOnlyTarget = !wantSynthesis && !fullOnDisk ? host.cacheTargetForConfig(WHISPER_ONLY_CONFIG_KEY) : null;
  const alreadyDownloaded = fullOnDisk || Boolean(whisperOnlyTarget);
  const loadSynthesis = wantSynthesis || fullOnDisk;
  const upgradingFromWhisper = whisperLoaded && host.running && loadSynthesis && !synthesisLoaded;
  if (!upgradingFromWhisper) {
    stage = alreadyDownloaded ? "loading" : "downloading";
  }
  progress = 0;
  failure = undefined;
  preparingSynthesis = loadSynthesis;

  const config = {
    whisperModel: WHISPER_MODEL,
    whisperDtype: WHISPER_DTYPE,
    kokoroModel: loadSynthesis ? KOKORO_MODEL : null,
    kokoroDtype: KOKORO_DTYPE,
    language: LANGUAGE_OVERRIDE || "auto",
    defaultVoice: DEFAULT_VOICE,
  };

  preparing = host
    .prepare(config, {
      offline: alreadyDownloaded,
      ...(whisperOnlyTarget ? { overrideTarget: whisperOnlyTarget } : {}),
      ...(alreadyDownloaded ? { timeoutMs: 60_000 } : {}),
      onProgress: (p) => {
        progress = p;
      },
      onLoaded: () => {
        if (!upgradingFromWhisper) stage = "loading";
        progress = 0.9;
      },
    })
    .then(() => {
      whisperLoaded = true;
      synthesisLoaded = loadSynthesis;
      stage = "ready";
      progress = 1;
    })
    .catch((err) => {
      synthesisLoaded = false;
      failure = plainWorkerError("Voice", "voice models", err);
      console.warn("[voice]", scrubLogMessage(err));
      if (upgradingFromWhisper && host.running) {
        // Keep live Whisper transcription available if optional Kokoro download fails.
        stage = "ready";
      } else {
        whisperLoaded = false;
        host.stop();
        stage = "error";
      }
    })
    .finally(() => {
      preparing = null;
      preparingSynthesis = false;
    });
  return preparing;
}

// One model call at a time to keep sentences ordered and avoid CPU contention.
let queue: Promise<unknown> = Promise.resolve();
function inOrder<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

const NON_SPEECH = /\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪+/g;
const HALLUCINATIONS = new Set([
  "",
  "you",
  "thank you",
  "thanks",
  "thank you very much",
  "thanks for watching",
  "thank you for watching",
  "merci",
  "merci beaucoup",
  "merci d avoir regardé cette vidéo",
  "sous titres réalisés par la communauté d amara org",
  "sous titrage st 501",
  "vielen dank",
  "danke",
  "danke schön",
  "vielen dank fürs zuschauen",
  "untertitel der amara org community",
  "untertitelung des zdf 2020",
  "grazie",
  "grazie mille",
  "grazie a tutti",
  "grazie per la visione",
  "sottotitoli creati dalla comunità amara org",
  "gracias",
  "muchas gracias",
  "gracias por ver el video",
  "gracias por ver",
  "subtítulos realizados por la comunidad de amara org",
  "obrigado",
  "obrigada",
  "muito obrigado",
  "muito obrigada",
  "obrigado por assistir",
  "tchau",
  "tchau tchau",
  "bye",
  "bye bye",
  "okay",
  "so",
  "the",
  "i",
  "hmm",
  "uh",
  "um",
  "subtitles by the amara org community",
  "legendas pela comunidade amaraorg",
  "please subscribe",
]);

/** Turns a clip (mono, 16 kHz) into text. Returns an empty string for silence and noise. `answer`: it answers a card, often in one word. */
export function transcribe(samples: Float32Array, signal?: AbortSignal, locale?: string | null, spokenLanguage?: string, answer = false): Promise<{ text: string; language?: string }> {
  return inOrder(async () => {
    // Adding the voice for speaking restarts the engine. A clip from that moment waits for it.
    if (!host.running && preparing) await preparing;
    if (signal?.aborted) return { text: "" };
    if (stage !== "ready" && !whisperLoaded) throw new Error("Voice is not ready yet.");
    host.touch();
    const seconds = samples.length / 16_000;
    const loudest = peakRms(samples, 16_000);
    if (seconds < 0.25 || loudest < 0.004) return { text: "" };

    const language = spokenLanguage ?? whisperLanguageForLocale(locale);
    let out: { text: string; language: string };
    try {
      out = await host.call<{ text: string; language: string }>("transcribe", { samples, language, answer }, 90_000, signal);
    } catch (err) {
      if (signal?.aborted) return { text: "" };
      throw err;
    }
    const text = out.text.replace(/\s+/g, " ").trim();
    // Noise filtering may discard a whole clip. It must never remove a qualifier from a decision.
    const words = text.replace(NON_SPEECH, " ");
    const bare = words.toLowerCase().replace(/[^\p{L}' ]/gu, "").replace(/\s+/g, " ").trim();
    if (HALLUCINATIONS.has(bare) && loudest < 0.02) return { text: "" };
    if (!/[\p{L}\p{N}]/u.test(words)) return { text: "" };
    return { text, language: out.language };
  });
}

/** Reads one or two sentences aloud. Returns mono samples at the model's sample rate. */
export function speak(
  text: string,
  voice: string,
  signal?: AbortSignal,
  locale?: string | null,
): Promise<{ samples: Float32Array; sampleRate: number } | null> {
  return inOrder(async () => {
    if (signal?.aborted) return null;
    if (stage !== "ready") throw new Error("Voice is not ready yet.");
    host.touch();
    const chosen = VOICES.some((v) => v.id === voice) ? voice : defaultVoiceForLocale(locale);
    try {
      const out = await host.call<{ samples: Float32Array; sampleRate: number }>(
        "speak",
        { text, voice: chosen, locale: localVoiceLocale(locale) },
        120_000,
        signal,
      );
      return out.samples.length > 0 ? out : null;
    } catch (err) {
      if (signal?.aborted) return null;
      throw err;
    }
  });
}
