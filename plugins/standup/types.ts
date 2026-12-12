// Shared types for the Standup Comedy plugin (used by both plugins/standup/server.ts and client.tsx).

import type { DisclosurePolicy } from "../../shared/types.ts";
import type { VoiceInfo } from "../../shared/voice.ts";

export interface StandupStatus {
  disclosurePolicy: DisclosurePolicy;
  voiceId: string;
  voices: VoiceInfo[];
  elevenLabs: { connected: boolean; keyHint?: string };
}

export interface StandupDialogueInput {
  text: string;
  voice_id: string;
}

export interface StandupRecording {
  file: string;
  seconds: number;
  bytes: number;
  format: "mp3";
}
