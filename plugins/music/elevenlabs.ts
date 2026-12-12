// Music generation via ElevenLabs Music API (`POST /v1/music`, model `music_v2_5`).
// Includes single-attempt `bad_prompt` recovery when ElevenLabs supplies a `prompt_suggestion`.

import { boundedBody } from "../../server/connectors/bounded-http.ts";
import { writeAudioFile } from "../../server/store/audio.ts";
import {
  ELEVENLABS_MUSIC_MODEL,
  explainElevenLabsError,
  fetchElevenLabs,
} from "../../server/voice/elevenlabs.ts";
import { stripId3Tags } from "../../server/voice/mp3.ts";
import { ELEVENLABS_MAX_MUSIC_PROMPT_CHARS, parseElevenLabsMusicError } from "./prompt.ts";
import type { MusicRecording } from "./types.ts";

export const MUSIC_MODEL = ELEVENLABS_MUSIC_MODEL;
const OUTPUT_FORMAT = "mp3_44100_128";
const BITS_PER_SECOND = 128_000;
const TIMEOUT_MS = 300_000;
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

interface MusicRequestOptions {
  prompt: string;
  instrumental?: boolean;
  durationSeconds?: number;
  key?: string;
  signal?: AbortSignal;
}

async function sendMusicRequest(opts: MusicRequestOptions): Promise<Response> {
  const payload: Record<string, unknown> = {
    prompt: opts.prompt,
    model_id: MUSIC_MODEL,
  };
  if (opts.instrumental) payload.force_instrumental = true;
  if (opts.durationSeconds !== undefined) payload.music_length_ms = opts.durationSeconds * 1000;

  try {
    return await fetchElevenLabs(
      `/music?output_format=${OUTPUT_FORMAT}`,
      opts.key,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "audio/mpeg" },
        body: JSON.stringify(payload),
      },
      opts.signal,
      TIMEOUT_MS,
    );
  } catch (err) {
    if (opts.signal?.aborted) throw new Error("Music generation was stopped.");
    throw new Error("ElevenLabs could not be reached. Check your internet connection and try again.", { cause: err });
  }
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return (await boundedBody(response, MAX_ERROR_BYTES)).toString("utf8");
  } catch {
    return "";
  }
}

async function readAudioBody(response: Response): Promise<Buffer> {
  try {
    return await boundedBody(response, MAX_AUDIO_BYTES);
  } catch {
    throw new Error("ElevenLabs returned an unexpectedly large music file.");
  }
}

function formatMusicFailure(status: number, rawBody: string): Error {
  const parsed = parseElevenLabsMusicError(rawBody);
  if (status === 400 && parsed?.isBadPrompt) {
    return new Error(
      "ElevenLabs rejected the music prompt under its content and copyright rules (avoid artist, band, album, or song references and copyrighted lyrics). Rewrite the style using generic musical descriptors and try again.",
    );
  }
  const msg = explainElevenLabsError(
    status,
    { code: parsed?.code ?? parsed?.status, message: parsed?.message },
    "music",
  );
  return new Error(msg);
}

export async function generateMusicWithElevenLabs(
  id: string,
  options: MusicRequestOptions,
): Promise<MusicRecording> {
  if (options.signal?.aborted) throw new Error("Music generation was stopped.");

  let response = await sendMusicRequest(options);
  let promptUsed = options.prompt;
  let retriedWithSuggestion = false;

  if (!response.ok) {
    const rawError = await readErrorBody(response);
    const parsed = parseElevenLabsMusicError(rawError);
    const suggestion = parsed?.promptSuggestion?.trim();

    // Retry ONCE only when ElevenLabs returns HTTP 400 `bad_prompt` with a non-empty safe `prompt_suggestion`.
    if (
      response.status === 400 &&
      parsed?.isBadPrompt &&
      suggestion &&
      suggestion.length <= ELEVENLABS_MAX_MUSIC_PROMPT_CHARS
    ) {
      if (options.signal?.aborted) throw new Error("Music generation was stopped.");
      promptUsed = suggestion;
      retriedWithSuggestion = true;
      response = await sendMusicRequest({ ...options, prompt: suggestion });
      if (!response.ok) {
        const retryError = await readErrorBody(response);
        throw formatMusicFailure(response.status, retryError);
      }
    } else {
      throw formatMusicFailure(response.status, rawError);
    }
  }

  const audio = await readAudioBody(response);
  if (!audio.length) {
    throw new Error("ElevenLabs returned no music audio. Try again.");
  }

  const file = writeAudioFile(id, "mp3", audio);
  const payloadBytes = stripId3Tags(audio).length || audio.length;
  return {
    file,
    seconds: Math.max(1, (payloadBytes * 8) / BITS_PER_SECOND),
    bytes: audio.length,
    format: "mp3",
    promptUsed,
    retriedWithSuggestion,
  };
}
