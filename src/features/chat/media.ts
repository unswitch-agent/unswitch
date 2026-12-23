import { useEffect, useRef, type RefObject } from "react";
import { useApp } from "@/lib/store";

/** Starting one recording or video pauses any other, wherever it is shown. */
export function pauseOthers(playing: HTMLMediaElement): void {
  for (const media of document.querySelectorAll<HTMLMediaElement>("audio, video")) if (media !== playing) media.pause();
}

/** Voice Mode listens, so nothing behind it may keep playing. */
export function useQuietBehindVoice(player: RefObject<HTMLMediaElement | null>): void {
  const voice = useApp((s) => s.voiceFor !== null);
  useEffect(() => {
    if (voice && !player.current?.closest('[role="dialog"]')) player.current?.pause();
  }, [player, voice]);
}

/**
 * A recording's address stops working after a while, and a Canvas panel can stay open for hours. When a new
 * address arrives, playback continues from where it was.
 */
export function useResume(player: RefObject<HTMLMediaElement | null>, src: string | undefined) {
  const from = useRef<{ at: number; playing: boolean } | null>(null);
  useEffect(() => {
    if (src && from.current?.playing) void player.current?.play().catch(() => { from.current = null; });
  }, [player, src]);
  return {
    remember: (media: HTMLMediaElement) => { from.current ??= { at: media.currentTime, playing: !media.paused }; },
    restore: (media: HTMLMediaElement) => {
      if (from.current) media.currentTime = from.current.at;
      from.current = null;
    },
  };
}
