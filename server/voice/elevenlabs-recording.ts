// Asks ElevenLabs for audio and puts the finished recording in the chat, for the podcast, music and standup plugins.

import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { formatBytes, formatDuration } from "../../shared/format.ts";
import type { Artifact } from "../../shared/types.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { abortableDelay } from "../core/delay.ts";
import { saveArtifact, type ToolContext, type ToolOutcome } from "../core/tools.ts";
import { removeAudio } from "../store/audio.ts";
import { explainElevenLabsError, fetchElevenLabs, readElevenLabsError } from "./elevenlabs.ts";
import { stripId3Tags } from "./mp3.ts";

type Audio = NonNullable<Artifact["audio"]>;

const OUTPUT_FORMAT = "mp3_44100_128";
const MAX_ATTEMPTS = 4;
const MAX_PART_BYTES = 16 * 1024 * 1024;
const MAX_RECORDING_BYTES = 64 * 1024 * 1024;

export interface AudioRequest {
  key?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  /** What the person reads when they stopped it. */
  stopped: string;
}

/** Plays for this long at the bit rate of OUTPUT_FORMAT. */
export const mp3Seconds = (bytes: number) => (bytes * 8) / 128_000;

export async function postForAudio(path: string, payload: Record<string, unknown>, { key, signal, timeoutMs, stopped }: AudioRequest): Promise<Response> {
  if (signal?.aborted) throw new Error(stopped);
  try {
    return await fetchElevenLabs(`${path}?output_format=${OUTPUT_FORMAT}`, key, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify(payload),
    }, signal, timeoutMs);
  } catch (err) {
    if (signal?.aborted) throw new Error(stopped);
    throw new Error("ElevenLabs could not be reached. Check your internet connection and try again.", { cause: err });
  }
}

export async function readAudio(response: Response, what: string): Promise<Buffer> {
  try {
    return await boundedBody(response, MAX_PART_BYTES);
  } catch {
    throw new Error(`ElevenLabs returned an unexpectedly large ${what}.`);
  }
}

/** One part of a spoken recording, without its tags so that parts can be joined. Waits when asked to slow down. */
export async function speak(path: string, payload: Record<string, unknown>, request: AudioRequest & { context: "podcast" | "standup" }): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    const response = await postForAudio(path, payload, request);
    if (response.ok) {
      const audio = stripId3Tags(await readAudio(response, "audio segment"));
      if (!audio.length) throw new Error("ElevenLabs returned no audio. Try again.");
      return audio;
    }
    const err = await readElevenLabsError(response);
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS) throw new Error(explainElevenLabsError(response.status, err, request.context));
    const wait = Number(response.headers.get("retry-after"));
    if (Number.isFinite(wait) && wait > 30) throw new Error(explainElevenLabsError(429, err, request.context));
    await abortableDelay((Number.isFinite(wait) && wait > 0 ? wait : 2 ** attempt) * 1000, request.signal, () => new Error(request.stopped));
  }
}

/** Stops a long script before it fills the memory or the disk. */
export function recordingBudget(what: string) {
  let total = 0;
  return (part: Buffer) => {
    total += part.length;
    if (total > MAX_RECORDING_BYTES) throw new Error(`The recorded ${what} exceeded the maximum allowed audio size.`);
    return part;
  };
}

/** Shows a recording in the chat and tells the model what it may do with it. */
export function finishRecording(
  ctx: ToolContext,
  signal: AbortSignal | undefined,
  recording: Pick<Audio, "seconds" | "bytes" | "format"> & { id: string; title: string; transcript: Audio["transcript"]; voice?: Audio["voice"] },
  say: { done: string; count?: string; note?: string; tooLarge?: string; reply: string; ready: string },
): ToolOutcome {
  const { id, title, seconds, bytes, format = "mp3", transcript, voice = "elevenlabs" } = recording;
  if (signal?.aborted) {
    removeAudio(id);
    signal.throwIfAborted();
  }
  saveArtifact(ctx, { kind: "audio", title, audio: { seconds, bytes, transcript, format, voice } }, id);
  const size = `${formatBytes(bytes)} ${format.toUpperCase()}`;
  const facts = [formatDuration(seconds), say.count, size].filter(Boolean).join(", ");
  const sizeNote = bytes > MAX_EMAIL_ATTACHMENT_BYTES
    ? ` Its file size (${size}) exceeds the 20 MiB email attachment limit${say.tooLarge ?? ""}.`
    : ` To attach it to an email or upload it, pass file_id "${id}" to gmail_send_chat_attachment, direct mail *_send, google_drive_upload_chat_file, onedrive_upload_chat_file or dropbox_save_file.`;
  return {
    text: `${say.done}: ${facts} (file_id: ${id}). It is shown to the user as an audio file they can play and save.${say.note ?? ""}${sizeNote} Continue with any remaining steps the user requested; in your reply, ${say.reply}`,
    summary: `${say.ready}, ${formatDuration(seconds)}`,
    artifactId: id,
  };
}
