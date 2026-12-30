// Which language is listened for, and which voice reads the replies.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Locale } from "@shared/brand";
import type { VoiceStatus } from "@shared/voice";
import { readString, STORAGE_KEYS, writeString } from "@/lib/storage";
import { saveVoiceSettings } from "./voiceApi";
import { compatibleVoicesFor, pickVoiceForLocale, resolveVoiceLocale, voiceKeyFor } from "./voiceSelection";

const LANGUAGE = `${STORAGE_KEYS.voice}.inputLanguage`;

export function useSpeechLanguage(locale: Locale) {
  const [speechLanguage, setSpeechLanguage] = useState(() => readString(LANGUAGE) || "default");
  return {
    speechLanguage, voiceLocale: resolveVoiceLocale(speechLanguage, locale),
    chooseSpeechLanguage: (code: string) => { setSpeechLanguage(code); writeString(LANGUAGE, code); },
  };
}

export function useVoiceChoice(engine: VoiceStatus | null, voiceLocale: Locale) {
  const [voice, setVoice] = useState(() => readString(voiceKeyFor(voiceLocale)));
  const latest = useRef({ engine, voice, voiceLocale });
  latest.current = { engine, voice, voiceLocale };
  const compatibleVoices = useMemo(() => compatibleVoicesFor(engine, voiceLocale), [engine, voiceLocale]);

  useEffect(() => {
    if (engine) setVoice(pickVoiceForLocale(voiceLocale, engine));
  }, [voiceLocale, engine]);

  /** The voice for a sentence, which can be in another language than the rest. */
  const voiceForSpeech = useCallback((language?: string) => {
    const { engine, voice, voiceLocale } = latest.current;
    if (engine?.provider !== "kokoro") return voice;
    const target = language ?? voiceLocale;
    if (voice && engine.voices.some((v) => v.id === voice && v.locale === target)) return voice;
    return engine.voices.find((v) => v.locale === target)?.id ?? "";
  }, []);
  const speechLocale = useCallback(() => latest.current.voiceLocale, []);

  const [trusting, setTrusting] = useState(false);
  /** Lets ElevenLabs read everything. False when there was nothing to do. */
  const trust = async () => {
    if (trusting || engine?.provider !== "elevenlabs") return false;
    setTrusting(true);
    try { await saveVoiceSettings({ provider: "elevenlabs", voiceId: voice || engine.voice || undefined, disclosurePolicy: "trust" }); }
    finally { setTrusting(false); }
    return true;
  };

  return {
    trust, trusting,
    voice, compatibleVoices, voiceForSpeech, speechLocale,
    chooseVoice: (id: string) => {
      if (!compatibleVoices.some((v) => v.id === id)) return;
      setVoice(id);
      const provider = engine?.provider ?? "kokoro";
      writeString(voiceKeyFor(voiceLocale, provider), id);
      if (provider === "elevenlabs") void saveVoiceSettings({ provider: "elevenlabs", voiceId: id }).catch(() => undefined);
    },
  };
}
