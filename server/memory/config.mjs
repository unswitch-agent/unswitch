/**
 * Shared configuration and score calibration for local offline embeddings.
 * Imported by both the sandboxed ML worker and the main server process.
 */

export const EMBEDDING_MODEL = "Xenova/multilingual-e5-small";
export const EMBEDDING_DTYPE = "q8";
export const EMBEDDING_DOWNLOAD_MB = 129;
export const EMBEDDING_ENGINE = "sqlite-vec-v2";
export const EMBEDDING_MARKER_FILE = "memory-search-ready.json";

const E5_MODEL_RE = /(^|[/-])e5([/-]|$)/i;
const E5_FLOOR = 0.74;
const E5_SPAN = 0.2;

/** Return whether an embedding model ID uses E5 asymmetric prefixes. */
export function isE5Model(model = EMBEDDING_MODEL) {
  return typeof model === "string" && E5_MODEL_RE.test(model);
}

/** Format document or memory text for indexing with the configured model. */
export function formatEmbeddingPassage(text, model = EMBEDDING_MODEL) {
  const clean = String(text ?? "").trim();
  return isE5Model(model) ? `passage: ${clean}` : clean;
}

/** Format a user or model search query for retrieval with the configured model. */
export function formatEmbeddingQuery(text, model = EMBEDDING_MODEL) {
  const clean = String(text ?? "").trim();
  return isE5Model(model) ? `query: ${clean}` : clean;
}

/**
 * Calibrate raw normalized cosine similarity into [0, 1].
 * Multilingual E5 compresses unrelated pairs near ~0.72-0.74, so rescaling
 * avoids treating noise as relevant matches.
 */
export function calibrateEmbeddingScore(raw, model = EMBEDDING_MODEL) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  if (!isE5Model(model)) return Math.max(0, Math.min(1, raw));
  return Math.max(0, Math.min(1, (raw - E5_FLOOR) / E5_SPAN));
}
