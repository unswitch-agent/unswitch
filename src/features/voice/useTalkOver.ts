// Interrupting the assistant by talking. Its voice falls silent as soon as someone talks over it. When that was only a noise or
// a nod, it goes on with the sentence it was in. See docs/memory-and-voice.md.
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "@/lib/store";
import type { ListenMode, MicCapture } from "./capture";
import type { SpeechPlayer } from "./player";

/** A turn that was stopped takes a moment to end, and what is said next starts a new one. */
const ENDS_MS = 4_000, LOOK_AGAIN = 40;
/** The window hears a moment after the server that a turn has begun. */
const BEGINS_MS = 1_000;

export function useTalkOver(player: RefObject<SpeechPlayer | null>, capture: RefObject<MicCapture | null>) {
  const [over, setOver] = useState(false);
  /** Counts the sentences, because the microphone has to be looked at again with each. */
  const [sentence, setSentence] = useState(0);
  const monitored = useRef(false), saying = useRef("");

  const onSentence = useCallback((text: string, byDevice: boolean) => {
    saying.current = text;
    // A voice of the computer itself can't be taken out of what the microphone hears.
    monitored.current = !byDevice;
    if (byDevice) capture.current?.setListening(false);
    setSentence(count => count + 1);
  }, [capture]);
  const canHear = useCallback(() => monitored.current && !!capture.current?.hearsOver, [capture]);
  const onStart = useCallback((mode: ListenMode) => { if (mode === "over") { player.current?.hold(); setOver(true); } }, [player]);
  /** It was nothing, so the assistant goes on. */
  const goOn = useCallback(() => { setOver(false); player.current?.resume(); }, [player]);
  const onDiscard = useCallback((mode: ListenMode) => { if (mode === "over") goOn(); }, [goOn]);
  const done = useCallback(() => setOver(false), []);

  return { over, sentence, saying, canHear, onSentence, onStart, onDiscard, goOn, done };
}

/** Whatever closes the microphone in the middle of a sentence, the assistant isn't left silent. */
export function useNotStuck(stuck: boolean, goOn: () => void): void {
  useEffect(() => { if (stuck) goOn(); }, [stuck, goOn]);
}

/** `begun`: a message was sent just now, and its turn may not show here yet. */
export async function turnEnded(chatId: string | null, signal: AbortSignal, begun = false): Promise<void> {
  const running = () => !!useApp.getState().chats.find(({ id }) => id === chatId)?.running;
  const until = async (ready: () => boolean, patience: number) => {
    for (const end = Date.now() + patience; chatId && !signal.aborted && !ready() && Date.now() < end;) await new Promise(done => setTimeout(done, LOOK_AGAIN));
  };
  if (begun) await until(running, BEGINS_MS);
  await until(() => !running(), ENDS_MS);
}
