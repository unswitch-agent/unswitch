// Music generation via ElevenLabs Music API (`POST /v1/music`, model `music_v2_5`).
// Includes single-attempt `bad_prompt` recovery when ElevenLabs supplies a `prompt_suggestion`.

import { boundedBody } from "../../server/connectors/bounded-http.ts";
import { writeAudioFile } from "../../server/store/audio.ts";
import { ELEVENLABS_MUSIC_MODEL, explainElevenLabsError } from "../../server/voice/elevenlabs.ts";
import { mp3Seconds, postForAudio, readAudio } from "../../server/voice/elevenlabs-recording.ts";
import { stripId3Tags } from "../../server/voice/mp3.ts";
import { ELEVENLABS_MAX_MUSIC_PROMPT_CHARS, parseElevenLabsMusicError } from "./prompt.ts";
import type { MusicRecording } from "./types.ts";

const MAX_ERROR_BYTES = 64 * 1024;

interface MusicRequestOptions {
  prompt: string;
  instrumental?: boolean;
  durationSeconds?: number;
  signal?: AbortSignal;
}

function sendMusicRequest({ prompt, instrumental, durationSeconds, signal }: MusicRequestOptions): Promise<Response> {
  const payload = {
    prompt,
    model_id: ELEVENLABS_MUSIC_MODEL,
    ...(instrumental && { force_instrumental: true }),
    ...(durationSeconds !== undefined && { music_length_ms: durationSeconds * 1000 }),
  };
  return postForAudio("/music", payload, { signal, timeoutMs: 300_000, stopped: "Music generation was stopped." });
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return (await boundedBody(response, MAX_ERROR_BYTES)).toString("utf8");
  } catch {
    return "";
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
  let response = await sendMusicRequest(options);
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

  const audio = await readAudio(response, "music file");
  if (!audio.length) {
    throw new Error("ElevenLabs returned no music audio. Try again.");
  }

  const file = writeAudioFile(id, "mp3", audio);
  const payloadBytes = stripId3Tags(audio).length || audio.length;
  return {
    file,
    seconds: Math.max(1, mp3Seconds(payloadBytes)),
    bytes: audio.length,
    format: "mp3",
    retriedWithSuggestion,
  };
}
