// Shared types for the Podcast plugin (used by both plugins/podcast/server.ts and client.tsx).

import type { ElevenLabsPluginStatus } from "../../shared/voice.ts";

export type PodcastQuality = "standard" | "hyper";

export interface PodcastVoiceStatus extends ElevenLabsPluginStatus {
  quality: PodcastQuality;
  localVoiceReady: boolean;
  localVoiceAvailable: boolean;
}

export interface Turn {
  speaker: string;
  text: string;
}

export interface Recording {
  file: string;
  seconds: number;
  bytes: number;
  format: "wav" | "mp3";
}
