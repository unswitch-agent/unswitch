// Types shared by the voice endpoints of the local runtime (server/voice) and the voice screen
// (src/features/voice). Speech is transcribed locally. The selected playback provider reads replies.

import { SUPPORTED_LOCALES, type Locale } from "./brand.ts";
import { labelsForLocale } from "./labels.ts";
import type { DisclosurePolicy, VoiceTtsProvider } from "./types/policy-primitives.ts";

export type { VoiceTtsProvider };

/** Public, fixed Settings sample. It contains no conversation or user-supplied content. */
export const voicePreviewText = (locale: Locale): string => labelsForLocale(locale)["speech.preview"];

// Whisper accepts language codes, independently of the smaller set of local voices.
export const SPEECH_LANGUAGES = [...new Set(SUPPORTED_LOCALES.map(({ code }) => new Intl.Locale(code).language))];

/** The languages spoken on this computer: English and Portuguese by Kokoro, the others by Supertonic. */
export const LOCAL_DEFAULT_VOICES = {
  en: "af_heart",
  "pt-BR": "pf_dora",
  fr: "fr_f1",
  de: "de_f1",
  it: "it_f1",
  es: "es_f1",
} as const satisfies Partial<Record<Locale, string>>;

/** Where a sentence comes from. The server checks it before ElevenLabs gets it: a reply, the sample in Settings, or a phrase of the app itself. */
export type VoicePlaybackSource = { chatId: string; messageId: string } | { preview: true } | { ownPhrase: true };

export type VoiceStage =
  /** The models are not on this computer yet. Nothing is downloaded until the person agrees. */
  | "not-downloaded"
  /** The models are on disk but not loaded into memory. Calling /prepare loads them; no download. */
  | "idle"
  | "downloading"
  | "loading"
  | "ready"
  | "error";

/** What the settings of the podcast, music and standup plugins have in common. */
export interface ElevenLabsPluginStatus {
  disclosurePolicy: DisclosurePolicy;
  elevenLabs: { connected: boolean; keyHint?: string };
}

export interface VoiceInfo {
  id: string;
  name: string;
  /** Locale for locale-specific local voices; omitted for multilingual cloud voices (ElevenLabs). */
  locale?: Locale;
}

export const VOICE_LOCAL_FALLBACK_REASONS = ["privacy", "key-unavailable", "unverified-reply"] as const;
export type VoiceLocalFallbackReason = (typeof VOICE_LOCAL_FALLBACK_REASONS)[number];

export function isVoiceLocalFallbackReason(v: unknown): v is VoiceLocalFallbackReason {
  return typeof v === "string" && (VOICE_LOCAL_FALLBACK_REASONS as readonly string[]).includes(v);
}

export interface VoiceStatus {
  ready: boolean;
  stage: VoiceStage;
  /** 0..1 for the current stage (download, then loading). */
  progress: number;
  /** Honest estimate of the one-time download, in megabytes. */
  downloadMb: number;
  /** The license of a voice that is still to download, when it has rules the person must accept. */
  terms?: string;
  /** True once the models are on disk, so preparing needs no network and no consent. */
  downloaded: boolean;
  error?: string;
  /** Active text-to-speech engine ("kokoro" local default, "elevenlabs" streaming, or "none" text-only). */
  provider: VoiceTtsProvider;
  /** Present when cloud TTS could not be used and voice mode is falling back to local synthesis. */
  fallbackReason?: VoiceLocalFallbackReason;
  /** True when the active TTS provider streams audio chunks live as they are synthesized. */
  streaming: boolean;
  voices: VoiceInfo[];
  /** The default voice for the active provider & locale. */
  voice: string;
}

export interface VoiceSettingsStatus {
  provider: VoiceTtsProvider;
  elevenLabs: {
    connected: boolean;
    keyHint?: string;
    voiceId: string;
    voices: VoiceInfo[];
    disclosurePolicy: DisclosurePolicy;
  };
  local: {
    available: boolean;
    downloaded: boolean;
    ready: boolean;
    terms?: string;
    voices: VoiceInfo[];
  };
}

export interface TranscribeReply {
  text: string;
  language?: string;
}

/** Audio sent to /transcribe: mono, 16-bit PCM, 16 kHz, as a WAV file. */
export const VOICE_SAMPLE_RATE = 16_000;
/** Longest clip the runtime accepts, in seconds. */
export const VOICE_MAX_SECONDS = 60;
/** Largest request body for /transcribe, in bytes (60 s of 16 kHz PCM16 plus header, with a little room). */
export const VOICE_MAX_BYTES = 2_100_000;
/** Longest text accepted by /speak, in characters. */
export const VOICE_MAX_SPEAK_CHARS = 600;
