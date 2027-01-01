// People pause in the middle of a sentence. What they say while its beginning is turned into text or sent is kept, and joined to it.
import { useMemo, useRef, useState } from "react";

export function useWholeSentence() {
  /** Goes up whenever something was dealt with, and the clip that waited can be. */
  const [dealtWith, setDealtWith] = useState(0);
  const begun = useRef(""), waiting = useRef<Float32Array | null>(null);
  return useMemo(() => ({
    dealtWith,
    /** Whether a beginning waits for its end. */
    get begun() { return !!begun.current; },
    /** Another clip is there before the last one is dealt with. */
    keep(audio: Float32Array) {
      const before = waiting.current ?? new Float32Array(0), both = new Float32Array(before.length + audio.length);
      both.set(before);
      both.set(audio, before.length);
      waiting.current = both;
    },
    take() {
      const audio = waiting.current;
      waiting.current = null;
      return audio;
    },
    /** All that was said so far, or nothing yet when the person talks on. */
    join(text: string, talksOn: boolean): string | undefined {
      const all = [begun.current, text.trim()].filter(Boolean).join(" "), more = talksOn || !!waiting.current;
      begun.current = more ? all : "";
      return more ? undefined : all;
    },
    forgetBeginning() { begun.current = ""; },
    forget() { begun.current = ""; waiting.current = null; },
    next() { setDealtWith(count => count + 1); },
  }), [dealtWith]);
}
