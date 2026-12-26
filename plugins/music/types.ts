// Shared types for the Music Generator plugin (used by both plugins/music/server.ts and client.tsx).

export interface MusicRecording {
  file: string;
  seconds: number;
  bytes: number;
  format: "mp3";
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
