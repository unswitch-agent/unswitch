// Hybrid lexical + local semantic search over saved artifacts and chat files.
// Extracted binary text and embeddings persist encrypted in `memory-index/` when sealed.
// Untrusted PDF and Office binaries are always parsed inside the offline OS-confined document worker.

import { existsSync } from "node:fs";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { foldSearchText } from "../../shared/skill-categories.ts";
import type {
  Artifact,
  ArtifactSearchMatch,
  ArtifactSearchMatchType,
  ArtifactSearchResponse,
} from "../../shared/types.ts";
import { attachmentFormat } from "../documents/attachment.ts";
import { runDocumentWorker } from "../documents/client.ts";
import { extractPdfText, hasPdfMagic, MAX_PDF_EXTRACT_BYTES } from "../documents/pdf.ts";
import {
  clearVectorCacheScope,
  isEmbeddingModelOnDisk,
  registerArtifactIndexHooks,
  semanticCatalogSearch,
  syncCatalogEmbeddings,
  type CatalogItem,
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
const MAX_TEXT_CHARS = 24_000;
const MAX_PLAIN_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_EXTRACTIONS_PER_REQUEST = 20;
const EXTRACTION_BUDGET_MS = 10_000;

const CHUNK_TARGET_CHARS = 900;
const CHUNK_OVERLAP_CHARS = 120;
const MAX_CHUNKS_PER_ARTIFACT = 8;
const MAX_TOTAL_CHUNKS = 512;
const SNIPPET_MAX_CHARS = 160;
const SEMANTIC_THRESHOLD = 0.15;
const RRF_K = 15;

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
  textCache.delete(id);
  while (textCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = textCache.keys().next().value;
    if (oldest === undefined) break;
    textCache.delete(oldest);
  }
  textCache.set(id, { fingerprint, text });
  textCacheDirty = true;
}

function normalizeWhitespace(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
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

  const format = attachmentFormat({ name: artifact.title, mime: file.mime });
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
    if (plainText && !hasPdfMagic(bytes)) {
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

    if (isPdf || hasPdfMagic(bytes)) {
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

interface ArtifactChunk {
  index: number;
  id: string;
  body: string;
  text: string;
}

function splitBodyIntoChunks(body: string): string[] {
  if (!body) return [];
  if (body.length <= CHUNK_TARGET_CHARS) return [body];
  const chunks: string[] = [];
  let start = 0;
  while (start < body.length && chunks.length < MAX_CHUNKS_PER_ARTIFACT) {
    let end = Math.min(body.length, start + CHUNK_TARGET_CHARS);
    if (end < body.length) {
      const window = body.slice(start, end);
      const minCut = Math.floor(CHUNK_TARGET_CHARS * 0.55);
      const paraCut = window.lastIndexOf("\n\n");
      const lineCut = window.lastIndexOf("\n");
      const sentCut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "));
      const spaceCut = window.lastIndexOf(" ");
      const chosen =
        paraCut >= minCut
          ? paraCut + 2
          : sentCut >= minCut
            ? sentCut + 2
            : lineCut >= minCut
              ? lineCut + 1
              : spaceCut >= minCut
                ? spaceCut + 1
                : CHUNK_TARGET_CHARS;
      end = start + chosen;
    }
    const piece = body.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= body.length) break;
    const nextStart = Math.max(start + 1, end - CHUNK_OVERLAP_CHARS);
    start = nextStart;
  }
  return chunks;
}

function buildArtifactChunks(artifact: Artifact, metaHeader: string, body: string): ArtifactChunk[] {
  const bodyChunks = splitBodyIntoChunks(body);
  if (bodyChunks.length === 0) {
    return [{ index: 0, id: `${artifact.id}#0`, body: "", text: metaHeader }];
  }
  return bodyChunks.map((piece, index) => ({
    index,
    id: `${artifact.id}#${index}`,
    body: piece,
    text: index === 0 ? `${metaHeader}\n${piece}` : `${artifact.title}\n${piece}`,
  }));
}

function sourceLabelOf(artifact: Artifact): string {
  if (artifact.file?.source === "upload") return "uploaded file";
  if (artifact.file?.source === "connector") return "connected app file";
  return "created in chat";
}

function allocateRoundRobin(perArtifact: readonly ArtifactChunk[][]): CatalogItem[] {
  const items: CatalogItem[] = [];
  let maxDepth = 0;
  for (const list of perArtifact) {
    if (list.length > maxDepth) maxDepth = list.length;
  }
  for (let depth = 0; depth < maxDepth; depth++) {
    for (const list of perArtifact) {
      const chunk = list[depth];
      if (!chunk) continue;
      if (items.length >= MAX_TOTAL_CHUNKS) return items;
      items.push({ id: chunk.id, text: chunk.text });
    }
  }
  return items;
}

interface IndexedEntry {
  artifact: Artifact;
  titleFold: string;
  metaFold: string;
  body: string;
  bodyFold: string;
  chunks: ArtifactChunk[];
}

interface LexicalHit {
  score: number;
  bestChunkBody?: string;
}

function scoreLexical(entry: IndexedEntry, queryFold: string, tokens: readonly string[]): LexicalHit | null {
  let score = 0;
  if (entry.titleFold.includes(queryFold)) score += 120;
  if (tokens.length > 0 && tokens.every((tok) => entry.titleFold.includes(tok))) score += 60;
  for (const tok of tokens) {
    if (entry.titleFold.includes(tok)) score += 18;
    if (entry.metaFold.includes(tok)) score += 8;
  }

  let bestChunkBody: string | undefined;
  let bestChunkScore = 0;
  if (entry.bodyFold) {
    if (entry.bodyFold.includes(queryFold)) score += 45;
    if (tokens.length > 0 && tokens.every((tok) => entry.bodyFold.includes(tok))) score += 25;
    for (const tok of tokens) {
      if (entry.bodyFold.includes(tok)) score += 10;
    }
    for (const chunk of entry.chunks) {
      if (!chunk.body) continue;
      const cf = foldSearchText(chunk.body);
      let cScore = cf.includes(queryFold) ? 50 : 0;
      for (const tok of tokens) {
        if (cf.includes(tok)) cScore += 10;
      }
      if (cScore > bestChunkScore) {
        bestChunkScore = cScore;
        bestChunkBody = chunk.body;
      }
    }
  }

  if (score <= 0) return null;
  return { score, bestChunkBody };
}

function cleanExcerpt(text: string): string {
  const flat = text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "";
  if (flat.length <= SNIPPET_MAX_CHARS) return flat;
  const sliced = flat.slice(0, SNIPPET_MAX_CHARS - 1);
  const boundary = sliced.lastIndexOf(" ");
  const cut = boundary > SNIPPET_MAX_CHARS * 0.6 ? sliced.slice(0, boundary) : sliced;
  return `${cut.trimEnd()}…`;
}

function buildSnippet(entry: IndexedEntry, tokens: readonly string[], lexHit?: LexicalHit, semBody?: string): string | undefined {
  if (!entry.body) return undefined;
  if (lexHit && tokens.length > 0) {
    const lowerBody = entry.body.toLowerCase();
    let bestIdx = -1;
    for (const tok of tokens) {
      const idx = lowerBody.indexOf(tok);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
    }
    if (bestIdx === -1) {
      const folded = foldSearchText(entry.body);
      for (const tok of tokens) {
        const idx = folded.indexOf(tok);
        if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
      }
    }
    if (bestIdx !== -1) {
      const start = Math.max(0, bestIdx - 48);
      const end = Math.min(entry.body.length, start + SNIPPET_MAX_CHARS + 20);
      let slice = entry.body.slice(start, end);
      if (start > 0) {
        const firstSpace = slice.indexOf(" ");
        if (firstSpace !== -1 && firstSpace < 20) slice = slice.slice(firstSpace + 1);
        slice = `…${slice}`;
      }
      const excerpt = cleanExcerpt(slice);
      if (excerpt) return excerpt;
    }
    if (lexHit.bestChunkBody) {
      const excerpt = cleanExcerpt(lexHit.bestChunkBody);
      if (excerpt) return excerpt;
    }
  }
  if (semBody) {
    const excerpt = cleanExcerpt(semBody);
    if (excerpt) return excerpt;
  }
  const fallback = cleanExcerpt(entry.body);
  return fallback || undefined;
}

function matchesScope(artifact: Artifact, scope: string | null): boolean {
  if (!scope) return true;
  if (scope === "general") return !artifact.projectId;
  return artifact.projectId === scope;
}

function parseChunkId(chunkId: string): { artifactId: string; index: number } | null {
  const hashIdx = chunkId.lastIndexOf("#");
  if (hashIdx <= 0) return null;
  const artifactId = chunkId.slice(0, hashIdx);
  const index = Number(chunkId.slice(hashIdx + 1));
  if (!Number.isInteger(index) || index < 0) return null;
  return { artifactId, index };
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
  const rawQuery = options.query.replace(/\s+/g, " ").trim().slice(0, 500);
  const scope = options.scope?.trim() || null;
  const limit = Math.max(1, Math.min(200, Math.round(options.limit ?? 50)));

  const state = user(userId);
  const allowed = options.allowedArtifactIds;
  const scoped = state.artifacts.filter((a) => matchesScope(a, scope) && (!allowed || allowed.has(a.id)));
  if (!rawQuery || scoped.length === 0) {
    return { query: rawQuery, mode: "lexical", matches: [], totalSearched: scoped.length };
  }

  const projectNames = new Map(state.projects.map((p) => [p.id, p.name]));
  const queryFold = foldSearchText(rawQuery);
  const tokens = queryFold.split(/\s+/).filter(Boolean);
  if (!queryFold) {
    return { query: rawQuery, mode: "lexical", matches: [], totalSearched: scoped.length };
  }

  const budget: ExtractionBudget = { startedAt: Date.now(), binaryCount: 0 };
  const entries: IndexedEntry[] = [];
  for (const artifact of scoped) {
    options.signal?.throwIfAborted();
    const projectName = artifact.projectId ? (projectNames.get(artifact.projectId) ?? "") : "General";
    const metaHeader = [artifact.title, projectName, artifact.kind, sourceLabelOf(artifact)].filter(Boolean).join(" — ");
    const body = await extractArtifactBodyText(artifact, budget, options.signal);
    const chunks = buildArtifactChunks(artifact, metaHeader, body);
    entries.push({
      artifact,
      titleFold: foldSearchText(artifact.title),
      metaFold: foldSearchText(metaHeader),
      body,
      bodyFold: foldSearchText(body),
      chunks,
    });
  }
  flushTextCache(userId);

  const lexicalMap = new Map<string, LexicalHit>();
  for (const entry of entries) {
    const hit = scoreLexical(entry, queryFold, tokens);
    if (hit) lexicalMap.set(entry.artifact.id, hit);
  }

  const catalogItems = allocateRoundRobin(entries.map((e) => e.chunks));
  const suffix = options.namespaceSuffix ? `:${options.namespaceSuffix}` : "";
  const namespace = `${scope ? `files:${userId}:${scope}` : `files:${userId}`}${suffix}`;
  const semRaw = await semanticCatalogSearch({
    namespace,
    items: catalogItems,
    query: rawQuery,
    limit: Math.min(200, Math.max(limit * 6, 80)),
    threshold: SEMANTIC_THRESHOLD,
    vectorCacheKey: `catalog:files:${userId}`,
    pruneCache: !scope && !allowed,
  });

  // Revalidate against live state in case artifacts were deleted or moved mid-flight.
  if (generation(userId) !== beganGen) {
    return { query: rawQuery, mode: semRaw !== null ? "semantic" : "lexical", matches: [], totalSearched: 0 };
  }
  const liveState = user(userId);
  const liveScopedIds = new Set(
    liveState.artifacts.filter((a) => matchesScope(a, scope) && (!allowed || allowed.has(a.id))).map((a) => a.id),
  );
  const entryById = new Map(entries.filter((e) => liveScopedIds.has(e.artifact.id)).map((e) => [e.artifact.id, e]));

  const semByArtifact = new Map<string, { score: number; body: string }>();
  if (semRaw) {
    for (const [chunkId, score] of semRaw) {
      if (!Number.isFinite(score) || score < SEMANTIC_THRESHOLD) continue;
      const parsed = parseChunkId(chunkId);
      if (!parsed) continue;
      const entry = entryById.get(parsed.artifactId);
      if (!entry) continue;
      const chunk = entry.chunks.find((c) => c.index === parsed.index);
      const prev = semByArtifact.get(parsed.artifactId);
      if (!prev || score > prev.score) {
        semByArtifact.set(parsed.artifactId, { score, body: chunk?.body ?? "" });
      }
    }
  }

  const lexRanked = [...lexicalMap.entries()]
    .filter(([id]) => entryById.has(id))
    .sort((a, b) => {
      if (b[1].score !== a[1].score) return b[1].score - a[1].score;
      const ea = entryById.get(a[0]);
      const eb = entryById.get(b[0]);
      return (eb?.artifact.createdAt ?? 0) - (ea?.artifact.createdAt ?? 0) || a[0].localeCompare(b[0]);
    });
  const lexRank = new Map<string, { rank: number; score: number }>();
  lexRanked.forEach(([id, hit], idx) => {
    lexRank.set(id, { rank: idx + 1, score: hit.score });
  });

  const semRanked = [...semByArtifact.entries()].sort((a, b) => {
    if (b[1].score !== a[1].score) return b[1].score - a[1].score;
    const ea = entryById.get(a[0]);
    const eb = entryById.get(b[0]);
    return (eb?.artifact.createdAt ?? 0) - (ea?.artifact.createdAt ?? 0) || a[0].localeCompare(b[0]);
  });
  const semRank = new Map<string, { rank: number; score: number }>();
  semRanked.forEach(([id, hit], idx) => {
    semRank.set(id, { rank: idx + 1, score: hit.score });
  });

  const fused: Array<{
    entry: IndexedEntry;
    rrf: number;
    semScore: number;
    lexScore: number;
    matchType: ArtifactSearchMatchType;
    lexHit?: LexicalHit;
    semBody?: string;
  }> = [];

  for (const [id, entry] of entryById) {
    const l = lexRank.get(id);
    const s = semRank.get(id);
    if (!l && !s) continue;
    const lexWeight = !l ? 0 : l.score >= 100 ? 1.5 : l.score >= 25 ? 1.0 : 0.7;
    const lexPart = l ? lexWeight / (RRF_K + l.rank) : 0;
    const semPart = s ? (1.15 + 0.5 * s.score) / (RRF_K + s.rank) : 0;
    const matchType: ArtifactSearchMatchType = l && s ? "both" : s ? "semantic" : "keyword";
    fused.push({
      entry,
      rrf: lexPart + semPart,
      semScore: s?.score ?? 0,
      lexScore: l?.score ?? 0,
      matchType,
      lexHit: lexicalMap.get(id),
      semBody: semByArtifact.get(id)?.body,
    });
  }

  fused.sort(
    (a, b) =>
      b.rrf - a.rrf ||
      b.semScore - a.semScore ||
      b.lexScore - a.lexScore ||
      b.entry.artifact.createdAt - a.entry.artifact.createdAt ||
      a.entry.artifact.id.localeCompare(b.entry.artifact.id),
  );

  const maxRrf = fused[0]?.rrf ?? 1;
  const matches: ArtifactSearchMatch[] = fused.slice(0, limit).map((item) => {
    const snippet = buildSnippet(item.entry, tokens, item.lexHit, item.semBody);
    const normalizedScore = Math.max(0.01, Math.min(1, Number((item.rrf / maxRrf).toFixed(4))));
    return {
      id: item.entry.artifact.id,
      score: normalizedScore,
      matchType: item.matchType,
      ...(snippet ? { snippet } : {}),
    };
  });

  return {
    query: rawQuery,
    mode: semRaw !== null ? "semantic" : "lexical",
    matches,
    totalSearched: entryById.size,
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
  const projectNames = new Map(state.projects.map((p) => [p.id, p.name]));
  const budget: ExtractionBudget = { startedAt: Date.now(), binaryCount: 0 };
  const perArtifact: ArtifactChunk[][] = [];
  for (const artifact of state.artifacts) {
    const projectName = artifact.projectId ? (projectNames.get(artifact.projectId) ?? "") : "General";
    const metaHeader = [artifact.title, projectName, artifact.kind, sourceLabelOf(artifact)].filter(Boolean).join(" — ");
    const body = await extractArtifactBodyText(artifact, budget);
    perArtifact.push(buildArtifactChunks(artifact, metaHeader, body));
  }
  flushTextCache(userId);
  const items = allocateRoundRobin(perArtifact);
  const synced = await syncCatalogEmbeddings({
    namespace: `files:${userId}`,
    items,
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
