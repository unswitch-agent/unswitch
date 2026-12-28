// Optional hyper-realistic podcast recording via ElevenLabs Text to Dialogue (`eleven_v4`).

import { writeAudioFile } from "../../server/store/audio.ts";
import { DEFAULT_ELEVENLABS_VOICE, ELEVENLABS_VOICES, getAvailableElevenLabsVoices } from "../../server/voice/elevenlabs.ts";
import { batchDialogueInputs, type DialogueInput, recordDialogue, splitOversizedText } from "../../server/voice/elevenlabs-dialogue.ts";
import { mp3Seconds } from "../../server/voice/elevenlabs-recording.ts";
import type { Recording, Turn } from "./types.ts";

/** ElevenLabs asks for no more than this in one Text to Dialogue request. A longer one can end early. */
const REQUEST_CHARS = 2_000;

const DEFAULT_SAM_VOICE = ELEVENLABS_VOICES.find((v) => v.id === DEFAULT_ELEVENLABS_VOICE) ?? ELEVENLABS_VOICES[0];
const DEFAULT_ALEX_VOICE = ELEVENLABS_VOICES.find((v) => v.id === "6WwXjDDEMyNmFG95zycZ") ?? ELEVENLABS_VOICES[1] ?? DEFAULT_SAM_VOICE;

export const ELEVEN_VOICES: Record<string, { id: string; name: string }> = {
  Alex: { id: DEFAULT_ALEX_VOICE.id, name: DEFAULT_ALEX_VOICE.name.split(" ")[0] },
  Sam: { id: DEFAULT_SAM_VOICE.id, name: DEFAULT_SAM_VOICE.name.split(" ")[0] },
};

/**
 * Divides the conversation into as few requests as possible, joined where a turn ends. They are about equally long,
 * because a goodbye left alone in the last request would be spoken without what came before it.
 */
function conversationRequests(script: Turn[], voices: Record<string, string>): DialogueInput[][] {
  const inputs = script.flatMap(({ speaker, text }) =>
    splitOversizedText(text, REQUEST_CHARS).map((part) => ({ text: part, voice_id: voices[speaker] ?? voices.Alex })));
  const fewest = batchDialogueInputs(inputs, REQUEST_CHARS);
  const total = inputs.reduce((sum, { text }) => sum + text.length, 0);
  for (let limit = Math.ceil(total / fewest.length); limit < REQUEST_CHARS; limit += 20) {
    const even = batchDialogueInputs(inputs, limit);
    if (even.length === fewest.length) return even;
  }
  return fewest;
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
  const audio = await recordDialogue(conversationRequests(script, voices), {
    signal, timeoutMs: 240_000, stopped: "The recording was stopped.", context: "podcast", what: "podcast", atOnce: 2,
  });
  return { file: writeAudioFile(id, "mp3", audio), seconds: mp3Seconds(audio.length), bytes: audio.length, format: "mp3" };
}
