// Local podcast recording using the on-device Kokoro voice (see server/voice/).

import { type Locale, normalizeLocale } from "../../shared/brand.ts";
import { writeAudioFile } from "../../server/store/audio.ts";
import { hasSynthesisReady, PODCAST_VOICES_BY_LOCALE, prepareVoice, speak, voiceStatus } from "../../server/voice/engine.ts";
import { encodeMp3Async } from "../../server/voice/mp3.ts";
import { cleanSpokenText } from "./sanitize.ts";
import type { Recording, Turn } from "./types.ts";

export const HOSTS: Record<string, { voice: string; role: string }> = {
  Alex: { voice: PODCAST_VOICES_BY_LOCALE.en.Alex, role: "the guide" },
  Sam: { voice: PODCAST_VOICES_BY_LOCALE.en.Sam, role: "the curious one" },
};

const HOSTS_BY_LOCALE: Record<Locale, Record<string, { voice: string; role: string }>> = {
  en: HOSTS,
  "pt-BR": {
    Alex: { voice: PODCAST_VOICES_BY_LOCALE["pt-BR"].Alex, role: "the guide" },
    Sam: { voice: PODCAST_VOICES_BY_LOCALE["pt-BR"].Sam, role: "the curious one" },
  },
};

export function hostsForLocale(locale?: string | null): Record<string, { voice: string; role: string }> {
  return HOSTS_BY_LOCALE[normalizeLocale(locale)];
}

const PT_WORDS = /\b(?:você|vocês|não|para|isso|também|então|porque|muito|aqui|sobre|como|mais|agora|esse|essa|está|são|pode|fazer|tudo|gente|ainda|mesmo|nossa|olha|vamos|pelo|pela)\b/gi;
const PT_DIACRITICS = /[ãõçáéíóúâêôà]/gi;
const EN_WORDS = /\b(?:the|and|that|with|this|about|what|they|from|have|your|really|just|like|into|would|there|their|which|when|how|here|yeah|right|wait)\b/gi;

/** Picks the best local Kokoro locale for a podcast script, honoring an explicit choice first. */
export function detectPodcastLocale(turns: Turn[], fallbackLocale?: string | null, explicitLanguage?: string): Locale {
  if (explicitLanguage && explicitLanguage.trim()) return normalizeLocale(explicitLanguage);
  const sample = turns.map((t) => t.text).join(" ");
  const ptWords = sample.match(PT_WORDS)?.length ?? 0;
  const ptChars = sample.match(PT_DIACRITICS)?.length ?? 0;
  const enWords = sample.match(EN_WORDS)?.length ?? 0;
  const ptScore = ptWords + ptChars * 0.5;
  if (ptScore >= 3 && ptScore > enWords * 1.2) return "pt-BR";
  if (enWords >= 3 && enWords > ptScore * 1.2) return "en";
  return normalizeLocale(fallbackLocale);
}

const MAX_CHARS = 14_000;
const CHUNK_CHARS = 260;
const PAUSE_SENTENCE_MS = 140;
const PAUSE_TURN_MS = 380;

/** Splits one turn into pieces short enough to be spoken cleanly, preferring sentence boundaries. */
export function chunks(text: string): string[] {
  const sentences = text.match(/[^.!?…]+[.!?…]+["')\]]*|[^.!?…]+$/g) ?? [text];
  const out: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) out.push(current.trim());
    current = "";
  };
  for (const sentence of sentences.map((s) => s.trim()).filter(Boolean)) {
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
  const status = voiceStatus(locale, { requireSynthesis: true });
  if (status.provider === "none") throw new Error("Local podcast recording is unavailable in this installation.");
  if (!status.downloaded) {
    throw new Error("The voice for podcasts is not on this computer yet. Ask the user to open voice mode once (the waveform button in the message box), which downloads it, and then to ask again.");
  }
  if (!hasSynthesisReady()) await prepareVoice({ synthesis: true });
  if (!hasSynthesisReady()) throw new Error(voiceStatus(locale, { requireSynthesis: true }).error ?? "The voice on this computer could not be started. Try again in a moment.");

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
