// Calls to the runtime's voice endpoints (server/voice).
// Speech-to-text always runs locally. Text-to-speech defaults to a local voice
// and optionally streams real-time audio chunks from ElevenLabs v4 Turbo.

import { apiFetch, apiRequest } from "@/lib/api";
import { t } from "@/lib/i18n";
import type { DisclosurePolicy } from "@shared/types";
import { encodeWavBytes } from "@shared/wav";
import {
  isVoiceLocalFallbackReason,
  VOICE_SAMPLE_RATE,
  type TranscribeReply,
  type VoiceLocalFallbackReason,
  type VoicePlaybackSource,
  type VoiceSettingsStatus,
  type VoiceStatus,
  type VoiceTtsProvider,
} from "@shared/voice";

const BASE = "/api/voice";

async function problem(res: Response, fallback: string): Promise<Error> {
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  return new Error(data?.error ?? fallback);
}

const inLanguage = (locale?: string) => locale ? `?locale=${encodeURIComponent(locale)}` : "";

/** `locale`: the spoken language, where it is another one than the interface's. */
export function voiceStatus(locale?: string, signal?: AbortSignal): Promise<VoiceStatus> {
  return apiRequest<VoiceStatus>("GET", `/voice/status${inLanguage(locale)}`, undefined, signal);
}

export function prepareVoice(locale?: string): Promise<VoiceStatus> {
  return apiRequest<VoiceStatus>("POST", `/voice/prepare${inLanguage(locale)}`);
}

export function getVoiceSettings(signal?: AbortSignal): Promise<VoiceSettingsStatus> {
  return apiRequest<VoiceSettingsStatus>("GET", "/voice/settings", undefined, signal);
}

export function saveVoiceSettings(body: {
  provider: VoiceTtsProvider;
  apiKey?: string;
  voiceId?: string;
  disclosurePolicy?: DisclosurePolicy;
}): Promise<{ ok: true; status: VoiceSettingsStatus }> {
  return apiRequest<{ ok: true; status: VoiceSettingsStatus }>("PUT", "/voice/settings", body);
}

export function removeElevenLabsVoiceKey(): Promise<VoiceSettingsStatus> {
  return apiRequest<VoiceSettingsStatus>("DELETE", "/voice/elevenlabs-key");
}

/** Immediately holds or releases broker desktop action dispatch during voice barge-in. */
export function setVoiceDesktopHold(
  chatId: string,
  held: boolean,
  opts: { cancelActive?: boolean } = {},
): Promise<{ ok: true; held: boolean }> {
  return apiRequest<{ ok: true; held: boolean }>("POST", `/chats/${encodeURIComponent(chatId)}/voice-hold`, {
    held,
    ...(opts.cancelActive ? { cancelActive: true } : {}),
  });
}

/** Cancels any active desktop action and redirects the running turn with completed-step context. */
export function redirectVoiceTurn(
  chatId: string,
  text: string,
): Promise<{ ok: true; mode: "steered" | "restarted" | "sent"; completedSteps: string[] }> {
  return apiRequest<{ ok: true; mode: "steered" | "restarted" | "sent"; completedSteps: string[] }>(
    "POST",
    `/chats/${encodeURIComponent(chatId)}/voice-redirect`,
    { text, viaVoice: true },
  );
}

/** Mono 16-bit PCM WAV, the format the runtime expects. */
export function encodeWav(samples: Float32Array, sampleRate = VOICE_SAMPLE_RATE): ArrayBuffer {
  return encodeWavBytes(samples, sampleRate).buffer;
}

/** Sends a clip (mono, 16 kHz) to be turned into text. An empty string means nothing was said. `answer`: it answers a card. */
export async function transcribe(samples: Float32Array, signal?: AbortSignal, language?: string, answer = false): Promise<TranscribeReply> {
  const query = new URLSearchParams({ ...(language && { language }), ...(answer && { answer: "1" }) }).toString();
  const res = await apiFetch(`${BASE}/transcribe${query && `?${query}`}`, {
    method: "POST",
    headers: { "Content-Type": "audio/wav" },
    body: encodeWav(samples),
    signal,
  });
  if (!res.ok) throw await problem(res, t("errors.voiceTranscribeFailed"));
  return (await res.json()) as TranscribeReply;
}

export type SpeakAudio =
  | { kind: "device"; fallbackReason?: VoiceLocalFallbackReason }
  | { kind: "pcm-stream"; reader: ReadableStreamDefaultReader<Uint8Array>; sampleRate: number }
  | { kind: "buffer"; data: ArrayBuffer };

/**
 * Asks for a sentence to be read aloud.
 * Returns a live PCM stream for ElevenLabs streaming mode, a decoded-ready audio buffer
 * for Kokoro WAV / MP3 fallback, or null when there is nothing to play.
 */
export async function speak(
  text: string,
  voice: string,
  signal?: AbortSignal,
  provider?: VoiceTtsProvider,
  source?: VoicePlaybackSource,
  localFallback = false,
): Promise<SpeakAudio | null> {
  const res = await apiFetch(`${BASE}/speak`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice, ...(localFallback ? { localFallback } : {}), ...source, ...(provider ? { provider } : {}) }),
    signal,
  });
  if (res.status === 204) {
    if (res.headers.get("x-voice-provider") !== "device") return null;
    const rawReason = res.headers.get("x-voice-fallback-reason");
    return isVoiceLocalFallbackReason(rawReason) ? { kind: "device", fallbackReason: rawReason } : { kind: "device" };
  }
  if (!res.ok) throw await problem(res, t("errors.voiceSpeakFailed"));

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("audio/pcm") && res.body) {
    const sampleRate = Number(res.headers.get("x-sample-rate")) || 24_000;
    return { kind: "pcm-stream", reader: res.body.getReader(), sampleRate };
  }
  return { kind: "buffer", data: await res.arrayBuffer() };
}
