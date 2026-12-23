import { useRef, type ComponentProps } from "react";
import { pauseOthers, useQuietBehindVoice, useResume } from "./media";

export function AudioPlayer({ src, onExpired, ...props }: Pick<ComponentProps<"audio">, "src" | "preload" | "className" | "aria-label"> & { onExpired?: () => void }) {
  const player = useRef<HTMLAudioElement>(null);
  const { remember, restore } = useResume(player, src);
  useQuietBehindVoice(player);
  return (
    <audio {...props} ref={player} controls src={src} onPlay={(e) => pauseOthers(e.currentTarget)}
      onError={(e) => { remember(e.currentTarget); onExpired?.(); }} onLoadedMetadata={(e) => restore(e.currentTarget)} />
  );
}
