// Hybrid lexical + local semantic search over saved artifacts and chat files.
// Extracted binary text and embeddings persist encrypted in `memory-index/` when sealed.
// Untrusted PDF and Office binaries are always parsed inside the offline OS-confined document worker.

import { existsSync } from "node:fs";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { foldSearchText } from "../../shared/skill-categories.ts";
import type { Artifact, ArtifactSearchResponse } from "../../shared/types.ts";
import { attachmentFormat, isPdfFile } from "../documents/attachment.ts";
import { runDocumentWorker } from "../documents/client.ts";
import { extractPdfText, MAX_PDF_EXTRACT_BYTES } from "../documents/pdf.ts";
import {
  catalogOf,
  chunkText,
  MAX_TEXT_CHARS,
  normalizeWhitespace,
  rankHybrid,
  rememberText,
  type SearchableText,
  searchQuery,
  SEMANTIC_THRESHOLD,
} from "../memory/hybrid-text.ts";
import {
  clearVectorCacheScope,
  isEmbeddingModelOnDisk,
  registerArtifactIndexHooks,
  semanticCatalogSearch,
  syncCatalogEmbeddings,
} from "../memory/search.ts";
import {
  artifactStructuredText,
  chatFilePath,
  readChatFile,
  registerArtifactMutationHook,
} from "../store/chat-files.ts";
import { DATA_DIR, generation, isResetting, LOCAL_USER, user } from "../store/db.ts";
import {
  deleteExtractedTextCache,
  loadExtractedTextCache,
  saveExtractedTextCache,
} from "../store/sealed-vector-cache.ts";

const MAX_CACHE_ENTRIES = 256;
const MAX_PLAIN_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_EXTRACTIONS_PER_REQUEST = 20;
const EXTRACTION_BUDGET_MS = 10_000;

const SNIPPET_MAX_CHARS = 160;

const TEXT_MIME_RE = /^(?:text\/|application\/(?:json|xml|csv|x-yaml|yaml|x-ndjson))/i;
const TEXT_EXT_RE = /\.(?:txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|ts|tsx|jsx|py|rb|go|rs|java|sql|log|ini|toml)$/i;
const SKIP_VISUAL_KEYS = new Set([
  "hue",
  "tone",
  "direction",
  "type",
  "layout",
  "icon",
  "id",
  "color",
  "format",
  "variant",
  "align",
  "size",
  "width",
  "height",
]);

interface CachedText {
  fingerprint: string;
  text: string;
}

const textCache = new Map<string, CachedText>();
const syncTimers = new Map<string, NodeJS.Timeout>();
const loadedCacheUsers = new Set<string>();
let textCacheDirty = false;
let cachedGeneration = -1;

function ensureCacheGeneration(userId: string): void {
  const current = generation(userId);
  if (current !== cachedGeneration) {
    textCache.clear();
    loadedCacheUsers.clear();
    textCacheDirty = false;
    cachedGeneration = current;
  }
  if (!loadedCacheUsers.has(userId)) {
    loadedCacheUsers.add(userId);
    const liveIds = new Set(user(userId).artifacts.map((a) => a.id));
    let pruned = false;
    for (const [id, entry] of loadExtractedTextCache(DATA_DIR, userId)) {
      if (liveIds.has(id)) textCache.set(id, entry);
      else pruned = true;
    }
    if (pruned) saveExtractedTextCache(DATA_DIR, userId, textCache);
  }
}

function flushTextCache(userId: string): void {
  if (!textCacheDirty) return;
  textCacheDirty = false;
  saveExtractedTextCache(DATA_DIR, userId, textCache);
}

/** Evict a single artifact's cached extracted text and schedule vector shard pruning. */
export function evictArtifactSearchText(id: string, userId = LOCAL_USER): void {
  const removed = textCache.delete(id);
  if (removed || textCacheDirty) {
    textCacheDirty = false;
    saveExtractedTextCache(DATA_DIR, userId, textCache);
  }
  scheduleArtifactIndexSync(userId);
}

/** Clear cached extracted artifact text and vector scope (called on app reset / drop). */
export function clearArtifactSearchCache(userId?: string): void {
  textCache.clear();
  loadedCacheUsers.clear();
  textCacheDirty = false;
  for (const timer of syncTimers.values()) clearTimeout(timer);
  syncTimers.clear();
  const targetUser = userId ?? LOCAL_USER;
  deleteExtractedTextCache(DATA_DIR, targetUser);
  clearVectorCacheScope(`catalog:files:${targetUser}`);
  cachedGeneration = -1;
}

function setCachedText(id: string, fingerprint: string, text: string): void {
  rememberText(textCache, id, { fingerprint, text }, MAX_CACHE_ENTRIES);
  textCacheDirty = true;
}

function extractVisualStrings(value: unknown, out: string[], state: { chars: number; depth: number }): void {
  if (state.chars >= MAX_TEXT_CHARS || state.depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const clean = value.trim();
    if (!clean || clean.length < 2) return;
    const remaining = MAX_TEXT_CHARS - state.chars;
    const slice = clean.slice(0, remaining);
    out.push(slice);
    state.chars += slice.length + 1;
    return;
  }
  if (Array.isArray(value)) {
    state.depth++;
    for (const item of value) {
      if (state.chars >= MAX_TEXT_CHARS) break;
      extractVisualStrings(item, out, state);
    }
    state.depth--;
    return;
  }
  if (typeof value === "object") {
    state.depth++;
    for (const [k, v] of Object.entries(value)) {
      if (state.chars >= MAX_TEXT_CHARS) break;
      if (SKIP_VISUAL_KEYS.has(k)) continue;
      extractVisualStrings(v, out, state);
    }
    state.depth--;
  }
}

export function extractVisualText(artifact: Artifact): string {
  const visual = artifact.visual;
  if (!visual) return "";
  const parts: string[] = [];
  const state = { chars: 0, depth: 0 };
  for (const field of [visual.title, visual.subtitle, visual.spokenSummary]) {
    if (field) extractVisualStrings(field, parts, state);
  }
  for (const element of Object.values(visual.ui.elements)) {
    if (state.chars >= MAX_TEXT_CHARS) break;
    extractVisualStrings(element.props, parts, state);
  }
  return normalizeWhitespace(parts.join("\n")).slice(0, MAX_TEXT_CHARS);
}

function isPlainTextFile(artifact: Artifact): boolean {
  const file = artifact.file;
  if (!file) return false;
  const mime = (file.mime.split(";")[0] ?? "").trim();
  return TEXT_MIME_RE.test(mime) || TEXT_EXT_RE.test(artifact.title);
}

async function extractOfficeText(bytes: Buffer, format: "docx" | "xlsx" | "pptx", signal?: AbortSignal): Promise<string> {
  const failure = "Could not read this Office file for search.";
  return runDocumentWorker<string>({
    payload: { op: "read-file", format, base64: bytes.toString("base64") },
    timeoutMs: 15_000,
    maxOutputBytes: 1024 * 1024,
    signal,
    messages: {
      cancelled: failure,
      timedOut: failure,
      overflow: failure,
      invalidData: failure,
      startFailed: failure,
      stoppedEarly: failure,
    },
    parseResponse: (msg) =>
      msg.ok === true && typeof msg.text === "string"
        ? { ok: true, value: msg.text.slice(0, MAX_TEXT_CHARS) }
        : { ok: false, error: failure },
  });
}

interface ExtractionBudget {
  startedAt: number;
  binaryCount: number;
}

async function extractArtifactBodyText(
  artifact: Artifact,
  budget: ExtractionBudget,
  signal?: AbortSignal,
): Promise<string> {
  const structured = artifactStructuredText(artifact);
  if (structured) return normalizeWhitespace(structured).slice(0, MAX_TEXT_CHARS);

  if (artifact.kind === "visual" && artifact.visual) {
    return extractVisualText(artifact);
  }

  const file = artifact.file;
  if (!file) return "";

  const fingerprint = file.sha256 || `${file.bytes}:${artifact.createdAt}`;
  const cached = textCache.get(artifact.id);
  if (cached && cached.fingerprint === fingerprint) return cached.text;

  let storedPath: string;
  try {
    storedPath = chatFilePath(artifact.id);
  } catch {
    // Unknown or malformed artifact ID; index metadata only.
    return "";
  }
  if (!existsSync(storedPath)) return "";

  const plainText = isPlainTextFile(artifact);
  if (!plainText) {
    if (budget.binaryCount >= MAX_BINARY_EXTRACTIONS_PER_REQUEST) return "";
    if (Date.now() - budget.startedAt >= EXTRACTION_BUDGET_MS) return "";
  }

  const info = { name: artifact.title, mime: file.mime };
  const format = attachmentFormat(info);
  const isPdf = format === "pdf";
  const isOffice = format === "docx" || format === "xlsx" || format === "pptx";

  if (plainText && file.bytes > MAX_PLAIN_TEXT_BYTES) {
    setCachedText(artifact.id, fingerprint, "");
    return "";
  }
  if (isPdf && file.bytes > MAX_PDF_EXTRACT_BYTES) {
    setCachedText(artifact.id, fingerprint, "");
    return "";
  }
  if (isOffice && file.bytes > MAX_EMAIL_ATTACHMENT_BYTES) {
    setCachedText(artifact.id, fingerprint, "");
    return "";
  }
  if (!plainText && !isPdf && !isOffice) {
    setCachedText(artifact.id, fingerprint, "");
    return "";
  }

  let bytes: Buffer | undefined;
  try {
    bytes = readChatFile(artifact.id);
    if (plainText && !isPdfFile(info, bytes)) {
      if (bytes.length > MAX_PLAIN_TEXT_BYTES) {
        setCachedText(artifact.id, fingerprint, "");
        return "";
      }
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (decoded.includes("\0")) {
        setCachedText(artifact.id, fingerprint, "");
        return "";
      }
      const clean = normalizeWhitespace(decoded).slice(0, MAX_TEXT_CHARS);
      setCachedText(artifact.id, fingerprint, clean);
      return clean;
    }

    if (isPdfFile(info, bytes)) {
      if (budget.binaryCount >= MAX_BINARY_EXTRACTIONS_PER_REQUEST || Date.now() - budget.startedAt >= EXTRACTION_BUDGET_MS) {
        return "";
      }
      budget.binaryCount++;
      const res = await extractPdfText(bytes, { maxChars: MAX_TEXT_CHARS, ocr: false }, signal);
      const clean = res.ok && !res.noText ? normalizeWhitespace(res.text).slice(0, MAX_TEXT_CHARS) : "";
      setCachedText(artifact.id, fingerprint, clean);
      return clean;
    }

    if (isOffice) {
      if (budget.binaryCount >= MAX_BINARY_EXTRACTIONS_PER_REQUEST || Date.now() - budget.startedAt >= EXTRACTION_BUDGET_MS) {
        return "";
      }
      budget.binaryCount++;
      const rawText = await extractOfficeText(bytes, format, signal);
      const clean = normalizeWhitespace(rawText).slice(0, MAX_TEXT_CHARS);
      setCachedText(artifact.id, fingerprint, clean);
      return clean;
    }

    setCachedText(artifact.id, fingerprint, "");
    return "";
  } catch (err) {
    if (signal?.aborted) throw err;
    setCachedText(artifact.id, fingerprint, "");
    return "";
  } finally {
    bytes?.fill(0);
  }
}

function sourceLabelOf(artifact: Artifact): string {
  if (artifact.file?.source === "upload") return "uploaded file";
  if (artifact.file?.source === "connector") return "connected app file";
  return "created in chat";
}

/** Every file as search sees it: its name, project and kind, and the text it holds. */
async function searchableFiles(userId: string, artifacts: readonly Artifact[], signal?: AbortSignal): Promise<SearchableText[]> {
  const projectNames = new Map(user(userId).projects.map((p) => [p.id, p.name]));
  const budget: ExtractionBudget = { startedAt: Date.now(), binaryCount: 0 };
  const files: SearchableText[] = [];
  for (const artifact of artifacts) {
    signal?.throwIfAborted();
    const projectName = artifact.projectId ? (projectNames.get(artifact.projectId) ?? "") : "General";
    const metaHeader = [artifact.title, projectName, artifact.kind, sourceLabelOf(artifact)].filter(Boolean).join(" — ");
    const body = await extractArtifactBodyText(artifact, budget, signal);
    files.push({
      id: artifact.id,
      nameFold: foldSearchText(artifact.title),
      metaFold: foldSearchText(metaHeader),
      body,
      bodyFold: foldSearchText(body),
      date: artifact.createdAt,
      chunks: chunkText(artifact.id, body, (index) => (index === 0 ? metaHeader : artifact.title)),
    });
  }
  flushTextCache(userId);
  return files;
}

function matchesScope(artifact: Artifact, scope: string | null): boolean {
  if (!scope) return true;
  if (scope === "general") return !artifact.projectId;
  return artifact.projectId === scope;
}

export interface SearchArtifactsOptions {
  query: string;
  scope?: string | null;
  limit?: number;
  signal?: AbortSignal;
  allowedArtifactIds?: ReadonlySet<string>;
  namespaceSuffix?: string;
}

/**
 * Searches saved artifacts using hybrid lexical + offline multilingual semantic matching.
 * Falls back transparently to lexical search when the local embedding model is absent or busy.
 */
export async function searchArtifacts(userId: string, options: SearchArtifactsOptions): Promise<ArtifactSearchResponse> {
  ensureCacheGeneration(userId);
  const beganGen = generation(userId);
  const asked = searchQuery(options.query);
  const scope = options.scope?.trim() || null;
  const limit = Math.max(1, Math.min(200, Math.round(options.limit ?? 50)));

  const state = user(userId);
  const allowed = options.allowedArtifactIds;
  const scoped = state.artifacts.filter((a) => matchesScope(a, scope) && (!allowed || allowed.has(a.id)));
  if (!asked.fold || scoped.length === 0) {
    return { query: asked.raw, mode: "lexical", matches: [], totalSearched: scoped.length };
  }

  const files = await searchableFiles(userId, scoped, options.signal);
  const suffix = options.namespaceSuffix ? `:${options.namespaceSuffix}` : "";
  const namespace = `${scope ? `files:${userId}:${scope}` : `files:${userId}`}${suffix}`;
  const semRaw = await semanticCatalogSearch({
    namespace,
    items: catalogOf(files),
    query: asked.raw,
    limit: Math.min(200, Math.max(limit * 6, 80)),
    threshold: SEMANTIC_THRESHOLD,
    vectorCacheKey: `catalog:files:${userId}`,
    pruneCache: !scope && !allowed,
  });

  // Revalidate against live state in case artifacts were deleted or moved mid-flight.
  if (generation(userId) !== beganGen) {
    return { query: asked.raw, mode: semRaw !== null ? "semantic" : "lexical", matches: [], totalSearched: 0 };
  }
  const liveState = user(userId);
  const liveScopedIds = new Set(
    liveState.artifacts.filter((a) => matchesScope(a, scope) && (!allowed || allowed.has(a.id))).map((a) => a.id),
  );
  const live = files.filter((file) => liveScopedIds.has(file.id));
  return {
    query: asked.raw,
    mode: semRaw !== null ? "semantic" : "lexical",
    matches: rankHybrid(live, asked, semRaw, { limit, snippetChars: SNIPPET_MAX_CHARS }),
    totalSearched: live.length,
  };
}

/** Pre-syncs saved artifacts into the encrypted shared vector shard (no model downloads). */
export async function syncArtifactEmbeddings(userId: string): Promise<number | null> {
  if (isResetting() || !isEmbeddingModelOnDisk()) return null;
  ensureCacheGeneration(userId);
  const state = user(userId);
  const liveIds = new Set(state.artifacts.map((a) => a.id));
  for (const id of textCache.keys()) {
    if (!liveIds.has(id)) {
      textCache.delete(id);
      textCacheDirty = true;
    }
  }
  const synced = await syncCatalogEmbeddings({
    namespace: `files:${userId}`,
    items: catalogOf(await searchableFiles(userId, state.artifacts)),
    vectorCacheKey: `catalog:files:${userId}`,
    pruneCache: true,
  });
  return synced === null ? null : state.artifacts.length;
}

/** Debounces an incremental encrypted re-index of saved files after uploads or deletions. */
export function scheduleArtifactIndexSync(userId = LOCAL_USER): void {
  if (isResetting() || !isEmbeddingModelOnDisk()) return;
  const existing = syncTimers.get(userId);
  if (existing) clearTimeout(existing);
  syncTimers.set(
    userId,
    setTimeout(() => {
      syncTimers.delete(userId);
      if (isResetting()) return;
      void syncArtifactEmbeddings(userId);
    }, 500),
  );
}

registerArtifactIndexHooks({
  sync: syncArtifactEmbeddings,
  clear: (uid) => clearArtifactSearchCache(uid),
});

registerArtifactMutationHook((id) => {
  if (textCache.delete(id)) {
    textCacheDirty = false;
    saveExtractedTextCache(DATA_DIR, LOCAL_USER, textCache);
  }
  scheduleArtifactIndexSync(LOCAL_USER);
});
