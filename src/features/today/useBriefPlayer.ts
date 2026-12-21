import { useEffect, useRef, useState } from "react";
import type { TodayItem } from "@shared/types";
import { KOKORO_DEFAULT_VOICES } from "@shared/voice";
import { toSpokenSentences } from "@shared/voice-speech";
import { SpeechPlayer } from "@/features/voice/player";
import { readString, STORAGE_KEYS } from "@/lib/storage";
import { useApp } from "@/lib/store";
import { useLocale, useT } from "@/lib/i18n";

// A briefing is private. Only enqueue its summary, and always select local speech.
export function useBriefPlayer(open: readonly TodayItem[]) {
  const voiceOpen = useApp(s => s.voiceFor !== null);
  const locale = useLocale();
  const t = useT();
  const ref = useRef<{ player: SpeechPlayer; ctx: AudioContext } | undefined>(undefined);
  const [active, setActive] = useState("");
  const stop = () => {
    const playback = ref.current;
    if (!playback) return;
    ref.current = undefined;
    playback.player.close();
    void playback.ctx.close();
    setActive("");
  };
  // Stop private audio when its control leaves the feed, including on completion.
  const available = !active || open.some(item => item.id === active);
  useEffect(() => () => stop(), [voiceOpen, locale, available]);
  const speak = async (id: string, summary: string) => {
    const wasPlaying = id === active;
    stop();
    if (voiceOpen || wasPlaying) return;
    const failed = () => {
      stop();
      useApp.getState().toast(t("today.voiceError"), "bad");
    };
    try {
      const sentences = toSpokenSentences(summary, true, locale).sentences;
      const localVoice = new Map(Object.entries(KOKORO_DEFAULT_VOICES)).get(locale);
      if (!sentences.length || (!localVoice && !window.speechSynthesis?.getVoices().some(v =>
        v.localService && v.lang.split("-")[0] === locale.split("-")[0]))) return failed();
      const ctx = new AudioContext();
      const voice = readString(`${STORAGE_KEYS.voice}.${locale}`) || localVoice || "";
      const player = new SpeechPlayer(ctx, () => voice, {
        onIdle: stop, onSentence: () => undefined, onProblem: failed,
      }, "kokoro", () => locale);
      ref.current = { ctx, player };
      setActive(id);
      await ctx.resume();
      if (ref.current?.player !== player) return;
      for (const line of sentences) player.enqueue(line, locale);
    } catch {
      failed();
    }
  };
  return { active, speak, voiceOpen };
}
