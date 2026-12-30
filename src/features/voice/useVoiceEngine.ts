import { t } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { VoiceStatus } from "@shared/voice";
import { useCallback, useEffect, useState, type RefObject } from "react";
import { prepareVoice, voiceStatus } from "./voiceApi";

/** Loading an ordinary voice engine does not by itself authorize opening a microphone. */
export function useVoiceEngine(locale: string, voiceLocale: string, alive: RefObject<boolean>) {
  const spoken = voiceLocale === locale ? undefined : voiceLocale;
  const [engine, setEngine] = useState<VoiceStatus | null>(null);
  const [engineNote, setEngineNote] = useState<string | null>(null);
  const ttsProviderPref = useApp((s) => s.settings.voice?.ttsProvider);
  const elevenVoicePref = useApp((s) => s.settings.voice?.elevenLabsVoiceId);

  const refresh = useCallback(async () => {
    try {
      const status = await voiceStatus(spoken);
      if (alive.current) {
        setEngine(status);
        setEngineNote(null);
      }
      return status;
    } catch {
      if (alive.current) setEngineNote(t("voice.runtimeError"));
      return null;
    }
  }, [alive, spoken]);

  const prepare = useCallback(async () => {
    try {
      const status = await prepareVoice(spoken);
      if (alive.current) setEngine(status);
    } catch (err) {
      if (alive.current) setEngineNote(err instanceof Error ? err.message : t("voice.couldNotStart"));
    }
  }, [alive, spoken]);

  useEffect(() => {
    void refresh().then((status) => {
      if (status?.stage === "idle") void prepare();
    });
  }, [refresh, prepare, locale, ttsProviderPref, elevenVoicePref]);

  const stage = engine?.stage;
  useEffect(() => {
    if (stage !== "downloading" && stage !== "loading") return;
    const timer = window.setInterval(() => void refresh(), 700);
    return () => window.clearInterval(timer);
  }, [stage, refresh]);

  return { engine, engineNote, refresh, prepare };
}
