// Voice locale and voice-id resolution helpers shared by `useVoiceSession`.

import { normalizeLocale, type Locale } from "@shared/brand";
import type { VoiceStatus } from "@shared/voice";
import { readString, STORAGE_KEYS } from "@/lib/storage";

export const voiceKeyFor = (locale: string, provider = "kokoro") =>
  provider === "kokoro" ? `${STORAGE_KEYS.voice}.${locale}` : `${STORAGE_KEYS.voice}.${provider}`;

export function resolveVoiceLocale(speechLanguage: string, uiLocale: Locale): Locale {
  return speechLanguage === "default" || speechLanguage === "auto" ? uiLocale : normalizeLocale(speechLanguage);
}

export function compatibleVoicesFor(status: VoiceStatus | null, voiceLocale: Locale) {
  if (!status || status.provider === "none") return [];
  if (status.provider === "kokoro") return status.voices.filter((v) => v.locale === voiceLocale);
  return status.voices.filter((v) => !v.locale || v.locale === voiceLocale);
}

export function pickVoiceForLocale(voiceLocale: Locale, status: VoiceStatus | null): string {
  const provider = status?.provider ?? "kokoro";
  const allowed = compatibleVoicesFor(status, voiceLocale);
  // ElevenLabs voice is stored authoritatively on the server via Settings -> Voice.
  if (provider === "elevenlabs" && status?.voice && allowed.some((v) => v.id === status.voice)) {
    return status.voice;
  }
  const saved = readString(voiceKeyFor(voiceLocale, provider));
  if (saved && allowed.some((v) => v.id === saved)) return saved;
  if (status?.voice && allowed.some((v) => v.id === status.voice)) return status.voice;
  return allowed[0]?.id ?? "";
}
