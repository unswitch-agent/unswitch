// Local podcast recording using the voices on this computer (see server/voice/).

import { writeAudioFile } from "../../server/store/audio.ts";
import { hasSynthesisReady, localVoiceLocale, PODCAST_VOICES_BY_LOCALE, prepareVoice, speak, voiceStatus } from "../../server/voice/engine.ts";
import { encodeMp3Async } from "../../server/voice/mp3.ts";
import { splitSentences } from "../../shared/voice-speech.ts";
import { cleanSpokenText } from "./sanitize.ts";
import type { Recording, Turn } from "./types.ts";

type PodcastLocale = keyof typeof PODCAST_VOICES_BY_LOCALE;

/** Whether both hosts have a local voice for this language. */
export const isPodcastLocale = (code: string): code is PodcastLocale => Object.hasOwn(PODCAST_VOICES_BY_LOCALE, code);

export function hostsForLocale(locale?: string | null): Record<string, { voice: string; role: string }> {
  const voices = PODCAST_VOICES_BY_LOCALE[localVoiceLocale(locale)];
  return {
    Alex: { voice: voices.Alex, role: "the guide" },
    Sam: { voice: voices.Sam, role: "the curious one" },
  };
}

export const HOSTS = hostsForLocale("en");

/** Common words that tell the languages apart, and letters that only that language uses. */
const SIGNS: Record<PodcastLocale, { words: RegExp; letters?: RegExp }> = {
  en: { words: /\b(?:the|and|that|with|this|about|what|they|from|have|your|really|just|like|into|would|there|their|which|when|how|here|yeah|right|wait)\b/gi },
  de: {
    words: /(?<!\p{L})(?:der|das|und|ist|nicht|ich|wir|sie|ein|eine|mit|für|auf|auch|aber|wie|heute|schon|noch|dann|genau|oder|wenn|haben|sind|zum|vom)(?!\p{L})/giu,
    letters: /[äß]/gi,
  },
  "pt-BR": {
    words: /(?<!\p{L})(?:você|vocês|não|para|isso|também|então|porque|muito|aqui|sobre|como|mais|agora|esse|essa|está|são|pode|fazer|tudo|gente|ainda|mesmo|nossa|olha|vamos|pelo|pela)(?!\p{L})/giu,
    letters: /[ãõ]/gi,
  },
  fr: {
    words: /(?<!\p{L})(?:les|des|est|une|dans|pour|avec|vous|nous|mais|c’est|c'est|pas|très|aussi|qui|sur|cette|sont|plus|ça|aujourd’hui|aujourd'hui|alors|même|être|fait|bien|du)(?!\p{L})/giu,
    letters: /[èêëœùû]/gi,
  },
  it: {
    words: /(?<!\p{L})(?:il|gli|che|di|della|del|sono|è|per|non|una|questo|questa|più|anche|perché|oggi|molto|come|cosa|allora|ciao|nel|nella|dei|delle|così|abbiamo)(?!\p{L})/giu,
    letters: /[ìò]/gi,
  },
  es: {
    words: /(?<!\p{L})(?:el|los|las|que|una|para|con|pero|muy|está|más|también|cómo|como|hoy|por|del|esto|esta|entonces|porque|bueno|vamos|hay|aquí|sobre|y)(?!\p{L})/giu,
    letters: /[ñ¿¡]/gi,
  },
};

/** Picks the best local locale for a podcast script, honoring an explicit choice first. */
export function detectPodcastLocale(turns: Turn[], fallbackLocale?: string | null, explicitLanguage?: string): PodcastLocale {
  if (explicitLanguage && explicitLanguage.trim()) return localVoiceLocale(explicitLanguage);
  const sample = turns.map((t) => t.text).join(" ");
  const count = (sign?: RegExp) => sign ? sample.match(sign)?.length ?? 0 : 0;
  const [best, second] = (Object.keys(SIGNS) as PodcastLocale[])
    .map(locale => ({ locale, score: count(SIGNS[locale].words) + count(SIGNS[locale].letters) * 0.5 }))
    .sort((a, b) => b.score - a.score);
  return best.score >= 3 && best.score > second.score * 1.2 ? best.locale : localVoiceLocale(fallbackLocale);
}

const MAX_CHARS = 14_000;
const CHUNK_CHARS = 260;
const PAUSE_SENTENCE_MS = 140;
const PAUSE_TURN_MS = 380;

/** Splits one turn into pieces short enough to be spoken cleanly, preferring sentence boundaries. */
export function chunks(text: string): string[] {
  const out: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) out.push(current.trim());
    current = "";
  };
  for (const sentence of splitSentences(text)) {
    if (sentence.length > CHUNK_CHARS) {
      push();
      let rest = sentence;
      while (rest.length > CHUNK_CHARS) {
        const window = rest.slice(0, CHUNK_CHARS);
        const cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(" - "));
        const at = cut > 80 ? cut + 1 : window.lastIndexOf(" ");
        out.push(rest.slice(0, at > 0 ? at : CHUNK_CHARS).trim());
        rest = rest.slice(at > 0 ? at : CHUNK_CHARS).trim();
      }
      current = rest;
      continue;
    }
    if (current && current.length + sentence.length + 1 > CHUNK_CHARS) push();
    current = current ? `${current} ${sentence}` : sentence;
  }
  push();
  return out;
}

/** Sanitizes and validates a two-host script before recording. */
export function prepareScript(turns: unknown, clean: (text: string) => string = cleanSpokenText): Turn[] {
  const list = (Array.isArray(turns) ? turns : [])
    .map((t): Turn => ({ speaker: String((t as Turn)?.speaker ?? "").trim(), text: clean(String((t as Turn)?.text ?? "")) }))
    .filter((t) => /[\p{L}\p{N}]/u.test(t.text.replace(/\[[^\]]*\]/g, "")));
  if (list.length < 2) throw new Error("A podcast needs a conversation: give at least two turns, each with a speaker and what they say.");
  const names = [...new Set(list.map((t) => t.speaker))];
  const hosts = Object.keys(HOSTS);
  const known = new Map<string, string>(hosts.map((h) => [h.toLowerCase(), h]));
  let next = 0;
  for (const name of names) {
    if (known.has(name.toLowerCase())) continue;
    known.set(name.toLowerCase(), hosts[next++ % hosts.length]);
  }
  const script = list.map((t) => ({ speaker: known.get(t.speaker.toLowerCase())!, text: t.text }));
  const total = script.reduce((sum, t) => sum + t.text.length, 0);
  if (total > MAX_CHARS) {
    throw new Error(`That script is too long to record in one go (${total.toLocaleString()} characters; the limit is ${MAX_CHARS.toLocaleString()}, about fifteen minutes). Shorten it, or split it into episodes.`);
  }
  return script;
}

/** Encodes synthesized mono PCM samples as MP3 and writes them to private audio storage. */
export async function saveLocalPodcastAudio(
  id: string,
  samples: Float32Array,
  sampleRate: number,
  signal?: AbortSignal,
): Promise<Recording> {
  const mp3 = await encodeMp3Async(samples, sampleRate, { signal });
  const file = writeAudioFile(id, "mp3", mp3);
  return { file, seconds: samples.length / sampleRate, bytes: mp3.length, format: "mp3" };
}

/** Speaks the script locally and writes one MP3 file in private audio storage. */
export async function recordPodcastLocally(
  id: string,
  script: Turn[],
  options: { locale?: string | null; signal?: AbortSignal; progress?: (done: number) => void } = {},
): Promise<Recording> {
  const { locale, signal, progress } = options;
  const needs = { requireSynthesis: true, listening: false };
  const status = voiceStatus(locale, needs);
  if (status.provider === "none") throw new Error("Local podcast recording is unavailable in this installation.");
  if (!status.downloaded) {
    const language = new Intl.DisplayNames(["en"], { type: "language" }).of(localVoiceLocale(locale));
    throw new Error(`The ${language} voice for podcasts is not on this computer yet. Ask the user to open voice mode once (the waveform button in the message box) with ${language} as the spoken language, which offers to download it, and then to ask again.`);
  }
  if (!hasSynthesisReady(locale)) await prepareVoice({ synthesis: true, locale, listening: false });
  if (!hasSynthesisReady(locale)) throw new Error(voiceStatus(locale, needs).error ?? "The voice on this computer could not be started. Try again in a moment.");

  const hosts = hostsForLocale(locale);
  const pieces: Float32Array[] = [];
  let sampleRate = 24_000;
  const silence = (ms: number) => new Float32Array(Math.round((sampleRate * ms) / 1000));
  const work = script.flatMap((turn, i) =>
    chunks(turn.text).map((text, j, all) => ({
      text,
      voice: hosts[turn.speaker].voice,
      lastOfTurn: j === all.length - 1,
      lastOfAll: i === script.length - 1 && j === all.length - 1,
    })),
  );

  for (let i = 0; i < work.length; i++) {
    if (signal?.aborted) throw new Error("The recording was stopped.");
    const item = work[i];
    const audio = await speak(item.text, item.voice, signal, locale);
    if (!audio) throw new Error("The recording was stopped.");
    sampleRate = audio.sampleRate;
    pieces.push(audio.samples);
    if (!item.lastOfAll) pieces.push(silence(item.lastOfTurn ? PAUSE_TURN_MS : PAUSE_SENTENCE_MS));
    progress?.((i + 1) / work.length);
  }

  const length = pieces.reduce((sum, p) => sum + p.length, 0);
  const samples = new Float32Array(length);
  let offset = 0;
  for (const piece of pieces) {
    samples.set(piece, offset);
    offset += piece.length;
  }
  return saveLocalPodcastAudio(id, samples, sampleRate, signal);
}
