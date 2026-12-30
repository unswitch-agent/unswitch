// Shared voice model configuration used by both the runtime voice engine and the installer pre-fetch script.
// Plain ESM JavaScript so packaging scripts can import it directly under Node without a TypeScript transpiler.

// Local Kokoro-82M synthesis runs directly on @huggingface/transformers (Apache-2.0) with
// CMUdict English G2P (ISC / Public Domain), TugaPhone pt-BR G2P (Apache-2.0) and Unswitch's own rules for
// French, Italian and Spanish — zero GPL deps.
export const LOCAL_SYNTHESIS = true;
export const WHISPER_MODEL = "onnx-community/whisper-base";
export const WHISPER_DTYPE = { encoder_model: "fp32", decoder_model_merged: "q8" };
/**
 * tinyasr hears sentences in these languages better than Whisper. Portuguese, Spanish and Italian stay with Whisper,
 * because the tinyasr model for them can lose a zero: "4.000 reais" became "R400 $" and "400 000" became "400".
 */
export const TINYASR_MODEL = "TelegramMessenger/TinyASR";
export const TINYASR_LANGUAGES = { en: "models/en-ru-uk.tzf.gz", bg: "models/bg-sr-hr-bs-sl-mk.tzf.gz", fr: "models/fr-de.tzf.gz", de: "models/fr-de.tzf.gz" };
export const TINYASR_VAD = "models/silero_vad.onnx.gz";
export const KOKORO_MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const KOKORO_DTYPE = "q8";
export const VOICE_DOWNLOAD_MB = 346;
export const VOICE_MARKER_FILE = "voice-ready.json";
export function voiceConfigKey(synthesis) {
  const listening = `${WHISPER_MODEL}|${JSON.stringify(WHISPER_DTYPE)}|${TINYASR_MODEL}|${Object.keys(TINYASR_LANGUAGES)}`;
  return synthesis ? `${listening}|${KOKORO_MODEL}|${KOKORO_DTYPE}` : listening;
}
export const VOICE_CONFIG_KEY = voiceConfigKey(LOCAL_SYNTHESIS);
export const LISTENING_MODEL_IDS = [WHISPER_MODEL, TINYASR_MODEL];
export const VOICE_MODEL_IDS = [...LISTENING_MODEL_IDS, KOKORO_MODEL];
