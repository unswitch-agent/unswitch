// Optional hyper-realistic podcast recording via ElevenLabs v4 Turbo (`eleven_v4_turbo`).

import { writeAudioFile } from "../../server/store/audio.ts";
import { DEFAULT_ELEVENLABS_VOICE, ELEVENLABS_VOICE_MODEL, ELEVENLABS_VOICES, getAvailableElevenLabsVoices } from "../../server/voice/elevenlabs.ts";
import { mp3Seconds, recordingBudget, speak } from "../../server/voice/elevenlabs-recording.ts";
import type { Recording, Turn } from "./types.ts";

const PIECE_CHARS = 3000;
const AT_ONCE = 2;
const TIMEOUT_MS = 120_000;
const STOPPED = "The recording was stopped.";

const DEFAULT_SAM_VOICE = ELEVENLABS_VOICES.find((v) => v.id === DEFAULT_ELEVENLABS_VOICE) ?? ELEVENLABS_VOICES[0];
const DEFAULT_ALEX_VOICE = ELEVENLABS_VOICES.find((v) => v.id === "6WwXjDDEMyNmFG95zycZ") ?? ELEVENLABS_VOICES[1] ?? DEFAULT_SAM_VOICE;

export const ELEVEN_VOICES: Record<string, { id: string; name: string }> = {
  Alex: { id: DEFAULT_ALEX_VOICE.id, name: DEFAULT_ALEX_VOICE.name.split(" ")[0] },
  Sam: { id: DEFAULT_SAM_VOICE.id, name: DEFAULT_SAM_VOICE.name.split(" ")[0] },
};

export function pieces(script: Turn[]): Turn[] {
  const out: Turn[] = [];
  for (const turn of script) {
    let rest = turn.text;
    while (rest.length > PIECE_CHARS) {
      const window = rest.slice(0, PIECE_CHARS);
      const cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
      const at = cut > PIECE_CHARS / 2 ? cut + 1 : window.lastIndexOf(" ");
      out.push({ speaker: turn.speaker, text: rest.slice(0, at > 0 ? at : PIECE_CHARS).trim() });
      rest = rest.slice(at > 0 ? at : PIECE_CHARS).trim();
    }
    if (rest) out.push({ speaker: turn.speaker, text: rest });
  }
  return out;
}

async function resolvePodcastVoices(key?: string, signal?: AbortSignal): Promise<Record<string, string>> {
  const voices = await getAvailableElevenLabsVoices(key, signal);
  const alex = voices.find((v) => v.id === ELEVEN_VOICES.Alex.id)?.id ?? voices[0]?.id ?? ELEVEN_VOICES.Alex.id;
  const sam =
    voices.find((v) => v.id === ELEVEN_VOICES.Sam.id && v.id !== alex)?.id ??
    voices.find((v) => v.id !== alex)?.id ??
    ELEVEN_VOICES.Sam.id;
  return { Alex: alex, Sam: sam };
}

export async function recordWithElevenLabs(id: string, script: Turn[], signal?: AbortSignal): Promise<Recording> {
  const voices = await resolvePodcastVoices(undefined, signal);
  const list = pieces(script);
  const parts: Buffer[] = Array.from({ length: list.length });
  const stop = new AbortController();
  const request = { signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal, timeoutMs: TIMEOUT_MS, stopped: STOPPED, context: "podcast" as const };
  const withinBudget = recordingBudget("podcast");
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const index = next++;
      const { speaker, text } = list[index];
      const voice = encodeURIComponent(voices[speaker] ?? voices.Alex);
      parts[index] = withinBudget(await speak(`/text-to-speech/${voice}`, { text, model_id: ELEVENLABS_VOICE_MODEL }, request));
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.length) }, worker));
  } catch (err) {
    stop.abort();
    throw signal?.aborted ? new Error(STOPPED) : err;
  }
  const audio = Buffer.concat(parts);
  return { file: writeAudioFile(id, "mp3", audio), seconds: mp3Seconds(audio.length), bytes: audio.length, format: "mp3" };
}
