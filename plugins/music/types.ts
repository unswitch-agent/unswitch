// Shared types for the Music Generator plugin (used by both plugins/music/server.ts and client.tsx).

import type { DisclosurePolicy } from "../../shared/types.ts";

export interface MusicStatus {
  disclosurePolicy: DisclosurePolicy;
  elevenLabs: { connected: boolean; keyHint?: string };
}

export interface MusicRecording {
  file: string;
  seconds: number;
  bytes: number;
  format: "mp3";
  promptUsed: string;
  retriedWithSuggestion: boolean;
}

export interface ElevenLabsMusicErrorInfo {
  status?: string;
  code?: string;
  message?: string;
  requestId?: string;
  promptSuggestion?: string;
  isBadPrompt: boolean;
}
