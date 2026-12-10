// Private on-disk storage for audio artifacts created by plugins (e.g. Podcast).

import { rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./db.ts";
import { privateDir, writePrivate } from "./private.ts";

export type AudioFormat = "wav" | "mp3";

export const AUDIO_DIR = join(DATA_DIR, "audio");

/** Safe path for an audio artifact by app-generated id. */
export function audioFile(id: string, format: AudioFormat = "wav"): string {
  if (!/^[a-z0-9_]+$/i.test(id)) throw new Error("Unknown audio.");
  return join(AUDIO_DIR, `${id}.${format === "mp3" ? "mp3" : "wav"}`);
}

/** Saves audio bytes in a 0600 file inside AUDIO_DIR and returns the path. */
export function writeAudioFile(id: string, format: AudioFormat, data: Uint8Array): string {
  privateDir(AUDIO_DIR);
  const file = audioFile(id, format);
  writePrivate(file, data);
  return file;
}

export function removeAudio(id: string): void {
  for (const format of ["wav", "mp3"] as const) {
    rmSync(audioFile(id, format), { force: true });
  }
}

export function removeAllAudio(): void {
  rmSync(AUDIO_DIR, { recursive: true, force: true });
}
