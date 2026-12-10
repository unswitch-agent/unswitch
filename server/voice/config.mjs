// Shared voice model configuration used by both the runtime voice engine and the installer pre-fetch script.
// Plain ESM JavaScript so packaging scripts can import it directly under Node without a TypeScript transpiler.

// Local Kokoro-82M synthesis runs directly on @huggingface/transformers (Apache-2.0) with
// CMUdict English G2P (ISC / Public Domain) and TugaPhone pt-BR G2P (Apache-2.0) — zero GPL deps.
export const LOCAL_SYNTHESIS = true;
export const WHISPER_MODEL = "onnx-community/whisper-base";
export const WHISPER_DTYPE = { encoder_model: "fp32", decoder_model_merged: "q8" };
export const KOKORO_MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const KOKORO_DTYPE = "q8";
export const VOICE_DOWNLOAD_MB = 238;
export const VOICE_MARKER_FILE = "voice-ready.json";
export function voiceConfigKey(synthesis) {
  const whisper = `${WHISPER_MODEL}|${JSON.stringify(WHISPER_DTYPE)}`;
  return synthesis ? `${whisper}|${KOKORO_MODEL}|${KOKORO_DTYPE}` : whisper;
}
export const VOICE_CONFIG_KEY = voiceConfigKey(LOCAL_SYNTHESIS);
export const VOICE_MODEL_IDS = [WHISPER_MODEL, KOKORO_MODEL];
