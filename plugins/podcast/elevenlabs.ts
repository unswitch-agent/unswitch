// Optional hyper-realistic podcast recording via ElevenLabs v4 Turbo (`eleven_v4_turbo`).

import { boundedBody } from "../../server/connectors/bounded-http.ts";
import { writeAudioFile } from "../../server/store/audio.ts";
import {
  DEFAULT_ELEVENLABS_VOICE,
  ELEVENLABS_VOICE_MODEL,
  ELEVENLABS_VOICES,
  explainElevenLabsError,
  fetchElevenLabs,
  getAvailableElevenLabsVoices,
  readElevenLabsError,
} from "../../server/voice/elevenlabs.ts";
import type { Recording, Turn } from "./types.ts";

export const ELEVEN_MODEL = ELEVENLABS_VOICE_MODEL;
const OUTPUT_FORMAT = "mp3_44100_128";
const BITS_PER_SECOND = 128_000;
const PIECE_CHARS = 3000;
const AT_ONCE = 2;
const TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 4;
const MAX_PIECE_BYTES = 16 * 1024 * 1024;
const MAX_PODCAST_BYTES = 64 * 1024 * 1024;

const DEFAULT_SAM_VOICE = ELEVENLABS_VOICES.find((v) => v.id === DEFAULT_ELEVENLABS_VOICE) ?? ELEVENLABS_VOICES[0];
const DEFAULT_ALEX_VOICE = ELEVENLABS_VOICES.find((v) => v.id === "6WwXjDDEMyNmFG95zycZ") ?? ELEVENLABS_VOICES[1] ?? DEFAULT_SAM_VOICE;

export const ELEVEN_VOICES: Record<string, { id: string; name: string }> = {
  Alex: { id: DEFAULT_ALEX_VOICE.id, name: DEFAULT_ALEX_VOICE.name.split(" ")[0] },
  Sam: { id: DEFAULT_SAM_VOICE.id, name: DEFAULT_SAM_VOICE.name.split(" ")[0] },
};

async function request(path: string, key: string | undefined, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetchElevenLabs(path, key, init, signal, TIMEOUT_MS);
  } catch (err) {
    if (signal?.aborted) throw new Error("The recording was stopped.");
    throw new Error("ElevenLabs could not be reached. Check your internet connection and try again.", { cause: err });
  }
}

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

export function withoutId3(data: Buffer): Buffer {
  let start = 0;
  if (data.length > 10 && data.subarray(0, 3).toString("latin1") === "ID3") {
    // Reject invalid synchsafe bytes (MSB must be 0 in ID3v2 size header).
    if (((data[6] | data[7] | data[8] | data[9]) & 0x80) === 0) {
      const size = ((data[6] & 0x7f) << 21) | ((data[7] & 0x7f) << 14) | ((data[8] & 0x7f) << 7) | (data[9] & 0x7f);
      const footer = (data[5] & 0x10) !== 0 ? 10 : 0;
      const offset = 10 + size + footer;
      if (offset <= data.length) start = offset;
    }
  }
  let end = data.length;
  // Also strip a trailing 128-byte ID3v1 tag ("TAG") so concatenated MP3 segments stay clean.
  if (end - start >= 128 && data[end - 128] === 0x54 && data[end - 127] === 0x41 && data[end - 126] === 0x47) {
    end -= 128;
  }
  return start === 0 && end === data.length ? data : data.subarray(start, end);
}

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  try {
    return await boundedBody(response, maxBytes);
  } catch {
    throw new Error("ElevenLabs returned an unexpectedly large audio segment.");
  }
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

async function speakPiece(piece: Turn, voiceId: string, key: string | undefined, signal?: AbortSignal): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw new Error("The recording was stopped.");
    const response = await request(
      `/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${OUTPUT_FORMAT}`,
      key,
      { method: "POST", headers: { "Content-Type": "application/json", Accept: "audio/mpeg" }, body: JSON.stringify({ text: piece.text, model_id: ELEVEN_MODEL }) },
      signal,
    );
    if (response.ok) {
      const data = withoutId3(await readBoundedBytes(response, MAX_PIECE_BYTES));
      if (!data.length) throw new Error("ElevenLabs returned no audio. Try again.");
      return data;
    }
    const err = await readElevenLabsError(response);
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) throw new Error(explainElevenLabsError(response.status, err, "podcast"));
    const wait = Number(response.headers.get("retry-after"));
    if (Number.isFinite(wait) && wait > 30) throw new Error(explainElevenLabsError(429, err, "podcast"));
    await pause((Number.isFinite(wait) && wait > 0 ? wait : 2 ** attempt) * 1000, signal);
  }
}

export async function recordWithElevenLabs(id: string, script: Turn[], key?: string, signal?: AbortSignal, progress?: (done: number) => void): Promise<Recording> {
  const voiceMap = await resolvePodcastVoices(key, signal);
  const list = pieces(script);
  const parts: Buffer[] = Array.from({ length: list.length });
  const stop = new AbortController();
  const both = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let next = 0;
  let done = 0;
  let totalBytes = 0;
  const worker = async () => {
    while (next < list.length) {
      const index = next++;
      const piece = list[index];
      const voiceId = voiceMap[piece.speaker] ?? voiceMap.Alex;
      const audio = await speakPiece(piece, voiceId, key, both);
      totalBytes += audio.length;
      if (totalBytes > MAX_PODCAST_BYTES) throw new Error("The recorded podcast exceeded the maximum allowed audio size.");
      parts[index] = audio;
      progress?.(++done / list.length);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.length) }, worker));
  } catch (err) {
    stop.abort();
    throw signal?.aborted ? new Error("The recording was stopped.") : err;
  }
  const audio = Buffer.concat(parts, totalBytes);
  const file = writeAudioFile(id, "mp3", audio);
  return { file, seconds: (audio.length * 8) / BITS_PER_SECOND, bytes: audio.length, format: "mp3" };
}
