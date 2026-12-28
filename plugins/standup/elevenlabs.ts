// Standup Comedy synthesis via ElevenLabs Text-to-Dialogue (`eleven_v4`).

import { writeAudioFile } from "../../server/store/audio.ts";
import {
  DEFAULT_ELEVENLABS_VOICE,
  ELEVENLABS_VOICES,
  getAvailableElevenLabsVoices,
  isValidElevenLabsVoiceId,
} from "../../server/voice/elevenlabs.ts";
import { batchDialogueInputs, recordDialogue } from "../../server/voice/elevenlabs-dialogue.ts";
import { mp3Seconds } from "../../server/voice/elevenlabs-recording.ts";
import { DEFAULT_STANDUP_VOICE_ID, ELEVENLABS_MAX_BATCH_CHARS, prepareStandupScript } from "./script.ts";
import type { StandupRecording } from "./types.ts";

const FALLBACK_COMEDIAN_VOICE_ID =
  ELEVENLABS_VOICES.find((v) => v.id === "6WwXjDDEMyNmFG95zycZ")?.id ?? DEFAULT_ELEVENLABS_VOICE;

/** Resolves the comedian voice against the account's live ElevenLabs voices with safe 2026 defaults. */
async function resolveStandupVoice(preferredVoiceId?: string, signal?: AbortSignal): Promise<string> {
  const voices = await getAvailableElevenLabsVoices(undefined, signal);
  const trimmed = preferredVoiceId?.trim();
  if (trimmed && isValidElevenLabsVoiceId(trimmed) && voices.some((v) => v.id === trimmed)) {
    return trimmed;
  }
  if (voices.some((v) => v.id === DEFAULT_STANDUP_VOICE_ID)) {
    return DEFAULT_STANDUP_VOICE_ID;
  }
  if (voices.some((v) => v.id === FALLBACK_COMEDIAN_VOICE_ID)) {
    return FALLBACK_COMEDIAN_VOICE_ID;
  }
  return voices[0]?.id ?? DEFAULT_ELEVENLABS_VOICE;
}

export async function recordStandupWithElevenLabs(
  id: string,
  rawScript: string,
  { voiceId, signal }: { voiceId?: string; signal?: AbortSignal } = {},
): Promise<{ recording: StandupRecording; lines: string[] }> {
  const prepared = prepareStandupScript(rawScript, await resolveStandupVoice(voiceId, signal));
  const audio = await recordDialogue(batchDialogueInputs(prepared.inputs, ELEVENLABS_MAX_BATCH_CHARS), {
    signal, timeoutMs: 240_000, stopped: "The standup recording was stopped.", context: "standup", what: "standup comedy act",
  });
  return {
    recording: { file: writeAudioFile(id, "mp3", audio), seconds: Math.max(1, mp3Seconds(audio.length)), bytes: audio.length, format: "mp3" },
    lines: prepared.lines,
  };
}
