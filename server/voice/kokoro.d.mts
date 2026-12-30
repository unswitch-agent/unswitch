export const BORROWED_VOICES: Readonly<Record<string, string>>;
export const MAX_PHONEME_CHARS: number;
export function splitSentences(text: string): string[];
export function splitPhonemeChunks(phonemes: string, maxChars?: number): string[];

export class LocalKokoroTTS {
  static load(opts: {
    modelId: string;
    cacheDir: string;
    dtype?: string;
    session_options?: Record<string, unknown>;
  }): Promise<LocalKokoroTTS>;
  phonemize(text: string, voiceId: string): Promise<string>;
  synthesizePhonemes(phonemes: string, voiceId: string, speed?: number): Promise<Float32Array>;
  generate(text: string, opts?: { voice?: string; speed?: number; signal?: AbortSignal }): Promise<{ samples: Float32Array; sampleRate: number }>;
}
