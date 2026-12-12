// Standup Comedy synthesis via ElevenLabs Text-to-Dialogue (`eleven_v4`).

import { boundedBody } from "../../server/connectors/bounded-http.ts";
import { abortableDelay } from "../../server/core/delay.ts";
import { writeAudioFile } from "../../server/store/audio.ts";
import {
  DEFAULT_ELEVENLABS_VOICE,
  ELEVENLABS_DIALOGUE_MODEL,
  ELEVENLABS_VOICES,
  explainElevenLabsError,
  fetchElevenLabs,
  getAvailableElevenLabsVoices,
  isValidElevenLabsVoiceId,
  readElevenLabsError,
} from "../../server/voice/elevenlabs.ts";
import { stripId3Tags } from "../../server/voice/mp3.ts";
import { batchDialogueInputs, DEFAULT_STANDUP_VOICE_ID, prepareStandupScript } from "./script.ts";
import type { StandupDialogueInput, StandupRecording } from "./types.ts";

export const STANDUP_MODEL = ELEVENLABS_DIALOGUE_MODEL;
const OUTPUT_FORMAT = "mp3_44100_128";
const BITS_PER_SECOND = 128_000;
const TIMEOUT_MS = 240_000;
const MAX_ATTEMPTS = 4;
const MAX_BATCH_BYTES = 16 * 1024 * 1024;
const MAX_STANDUP_BYTES = 64 * 1024 * 1024;
const FALLBACK_COMEDIAN_VOICE_ID =
  ELEVENLABS_VOICES.find((v) => v.id === "6WwXjDDEMyNmFG95zycZ")?.id ?? DEFAULT_ELEVENLABS_VOICE;

async function request(path: string, key: string | undefined, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetchElevenLabs(path, key, init, signal, TIMEOUT_MS);
  } catch (err) {
    if (signal?.aborted) throw new Error("The standup recording was stopped.");
    throw new Error("ElevenLabs could not be reached. Check your internet connection and try again.", { cause: err });
  }
}

async function readBoundedAudio(response: Response): Promise<Buffer> {
  try {
    return await boundedBody(response, MAX_BATCH_BYTES);
  } catch {
    throw new Error("ElevenLabs returned an unexpectedly large audio segment.");
  }
}

/** Resolves the comedian voice against the account's live ElevenLabs voices with safe 2026 defaults. */
export async function resolveStandupVoice(preferredVoiceId?: string, key?: string, signal?: AbortSignal): Promise<string> {
  const voices = await getAvailableElevenLabsVoices(key, signal);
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

async function synthesizeBatch(
  inputs: readonly StandupDialogueInput[],
  key: string | undefined,
  signal?: AbortSignal,
): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw new Error("The standup recording was stopped.");
    const response = await request(
      `/text-to-dialogue?output_format=${OUTPUT_FORMAT}`,
      key,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "audio/mpeg" },
        body: JSON.stringify({ inputs, model_id: STANDUP_MODEL }),
      },
      signal,
    );
    if (response.ok) {
      const data = stripId3Tags(await readBoundedAudio(response));
      if (!data.length) throw new Error("ElevenLabs returned no audio. Try again.");
      return data;
    }
    const err = await readElevenLabsError(response);
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) {
      throw new Error(explainElevenLabsError(response.status, err, "standup"));
    }
    const wait = Number(response.headers.get("retry-after"));
    if (Number.isFinite(wait) && wait > 30) {
      throw new Error(explainElevenLabsError(429, err, "standup"));
    }
    const delayMs = (Number.isFinite(wait) && wait > 0 ? wait : 2 ** attempt) * 1000;
    await abortableDelay(delayMs, signal, () => new Error("The standup recording was stopped."));
  }
}

export async function recordStandupWithElevenLabs(
  id: string,
  rawScript: string,
  options: { voiceId?: string; key?: string; signal?: AbortSignal } = {},
): Promise<{ recording: StandupRecording; lines: string[] }> {
  const { voiceId: preferredVoiceId, key, signal } = options;
  const resolvedVoice = await resolveStandupVoice(preferredVoiceId, key, signal);
  const prepared = prepareStandupScript(rawScript, resolvedVoice);
  const batches = batchDialogueInputs(prepared.inputs);
  const parts: Buffer[] = [];
  let totalBytes = 0;

  for (const batch of batches) {
    const segment = await synthesizeBatch(batch, key, signal);
    totalBytes += segment.length;
    if (totalBytes > MAX_STANDUP_BYTES) {
      throw new Error("The recorded standup comedy act exceeded the maximum allowed audio size.");
    }
    parts.push(segment);
  }

  const audio = Buffer.concat(parts, totalBytes);
  const file = writeAudioFile(id, "mp3", audio);
  return {
    recording: {
      file,
      seconds: Math.max(1, (audio.length * 8) / BITS_PER_SECOND),
      bytes: audio.length,
      format: "mp3",
    },
    lines: prepared.lines,
  };
}
