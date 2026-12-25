import { type ReactNode, useRef, useState } from "react";
import type { TilePlayer } from "@unswitch/cards/tiles/react";
import { pauseOthers, useQuietBehindVoice } from "@/features/chat/media";
import { useAudioUrl } from "@/features/chat/useAudioUrl";

/** Plays a recording from its tile. Nothing is fetched until it is pressed. */
export function TileAudio({ artifactId, children }: { artifactId: string; children: (player: TilePlayer) => ReactNode }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [wanted, setWanted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [played, setPlayed] = useState(0);
  const { src, refresh } = useAudioUrl(artifactId, wanted);
  useQuietBehindVoice(audio);
  const toggle = () => {
    if (!wanted) return setWanted(true);
    if (playing) audio.current?.pause();
    else void audio.current?.play();
  };
  return (
    <>
      {children({ playing, played, onToggle: toggle })}
      {src && (
        <audio ref={audio} src={src} autoPlay hidden onError={refresh}
          onPlay={event => { pauseOthers(event.currentTarget); setPlaying(true); }} onPause={() => setPlaying(false)} onEnded={() => { setPlaying(false); setPlayed(0); }}
          onTimeUpdate={({ currentTarget: { currentTime, duration } }) => setPlayed(duration ? currentTime / duration : 0)} />
      )}
    </>
  );
}
