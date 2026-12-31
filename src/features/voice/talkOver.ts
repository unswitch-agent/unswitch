// Someone starts to talk while the assistant is still talking. The browser takes most of the loudspeaker out of the microphone.
// What is left of it is quieter than a person, and it sounds like what was just played, so both are checked before speech
// counts as theirs. Pure, so it can be tested with made-up sound.
import { isNoiseTranscript } from "../../../shared/voice-barge-in.ts";
import { plain } from "../screen/match.ts";
import { Vad, type VadEvent } from "./vad.ts";

const RATE = 16;
/** Two voices are easily alike for 20 ms. Over 160 ms an echo stays alike and another person doesn't. */
const START_MS = 160;
/** How much later the microphone may hear what is played: the way to the speaker, through the room and back. */
const LATE_MS = 400;
/** The share of the sound that what was played explains. Measured with recorded voices: 0.53 and more for an echo, 0.37 and less for a person. */
const ECHO = 0.45;

export function soundsPlayed(heard: Float32Array, played: Float32Array): boolean {
  let power = 0;
  for (let i = 0; i < heard.length; i += 4) power += heard[i]! ** 2;
  if (!power) return false;
  for (let from = played.length - heard.length; from >= 0; from -= 2) {
    let both = 0, reference = 0;
    for (let i = 0; i < heard.length; i += 4) {
      const sample = played[from + i]!;
      both += sample * heard[i]!;
      reference += sample * sample;
    }
    if (reference > 0 && both * both >= ECHO * power * reference) return true;
  }
  return false;
}

/** The last of a stream of sound, however it arrives. */
class Recent {
  readonly samples: Float32Array;
  constructor(ms: number) { this.samples = new Float32Array(ms * RATE); }
  add(more: Float32Array): void {
    const { samples } = this, last = more.length > samples.length ? more.subarray(more.length - samples.length) : more;
    samples.copyWithin(0, last.length);
    samples.set(last, samples.length - last.length);
  }
}

export class TalkOver {
  private readonly vad = new Vad({ startMs: START_MS, minSpeechMs: 240, endMs: 700, minThreshold: 0.022, ratio: 3.6, speechBandGuard: true });
  private readonly heard = new Recent(START_MS);
  private readonly played = new Recent(START_MS + LATE_MS);

  get speaking(): boolean { return this.vad.speaking; }
  get level(): number { return this.vad.level; }
  /** Forgets what was said so far. What was played stays known, because its echo may still be on the way. */
  reset(): void { this.vad.reset(); this.heard.samples.fill(0); }

  /** Takes the microphone and the loudspeaker for the same moment. */
  push(mic: Float32Array, speaker?: Float32Array): VadEvent[] {
    const events: VadEvent[] = [], frame = 20 * RATE;
    for (let at = 0; at < mic.length; at += frame) {
      const part = mic.subarray(at, at + frame);
      this.heard.add(part);
      this.played.add(speaker?.subarray(at, at + frame) ?? new Float32Array(part.length));
      for (const event of this.vad.push(part)) {
        if (event.type === "start" && soundsPlayed(this.heard.samples, this.played.samples)) { this.reset(); break; }
        events.push(event);
      }
    }
    return events;
  }
}

/** Said to show that one is listening, and not to say something. */
const NODS = new Set(("mm|mhm|mm hmm|hmm|uh huh|aha|ah|oh|ok|okay|yeah|yep|right|i see|got it|sure|" +
  "uhum|aham|ta|ta bom|certo|entendi|sei|isso|" + "да|аха|ъхъ|добре|ясно|разбирам|така|" +
  "hum|euh|oui|ouais|d accord|daccord|je vois|compris|bien sur|tres bien|ja|genau|klar|alles klar|verstehe|stimmt|ach so|gut|" +
  "si|capito|ho capito|va bene|bene|esatto|vale|claro|entiendo|entendido|ya|ya veo|de acuerdo|muy bien").split("|").map(plain));

/** Whether what was heard over the assistant's voice means nothing to it: a noise, a nod, or its own words. */
export function saysNothing(text: string, saying: string): boolean {
  if (isNoiseTranscript(text)) return true;
  const said = plain(text), words = said.split(" ").filter(Boolean), own = plain(saying);
  if (!words.length) return true;
  // “Yes” to a question is an answer, also before the question is over.
  if (NODS.has(said)) return !/\?["”»)*_]*\s*$/.test(saying);
  return words.length > 2 && ` ${own} `.includes(` ${said} `);
}
