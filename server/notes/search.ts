// RAM-only hybrid lexical + local semantic search over the user's Markdown Notes workspace.
// All filesystem listing and reading goes exclusively through `resolveNotesWorker` so built-in Notes,
// Obsidian folder grants, iCloud policy, scheduledPolicy, and OS confinement are strictly enforced.

import { createHash } from "node:crypto";
import { foldSearchText } from "../../shared/skill-categories.ts";
import type { NoteTreeNode } from "../../shared/types.ts";
import {
  clearCatalogNamespace,
  isEmbeddingModelOnDisk,
  registerNotesIndexHooks,
  semanticCatalogSearch,
  syncCatalogEmbeddings,
  type CatalogItem,
} from "../memory/search.ts";
import { generation, isResetting, user } from "../store/db.ts";
import { currentNotesConfig, listTreeSandboxed, MAX_NOTE_BYTES, resolveLexicalNotePath, resolveNotesWorker } from "./store.ts";

const MAX_CACHE_ENTRIES = 512;
const MAX_NOTES_SCANNED = 250;
const MAX_TEXT_CHARS = 24_000;
const CHUNK_TARGET_CHARS = 900;
const CHUNK_OVERLAP_CHARS = 120;
const MAX_CHUNKS_PER_NOTE = 8;
const MAX_TOTAL_CHUNKS = 512;
const SNIPPET_MAX_CHARS = 200;
const SEMANTIC_THRESHOLD = 0.15;
const RRF_K = 15;

export type NoteSearchMatchType = "both" | "semantic" | "keyword";

export interface NoteSearchHit {
  path: string;
  matchType: NoteSearchMatchType;
  score: number;
  snippet?: string;
}

export interface NotesSearchResponse {
  mode: "semantic" | "lexical";
  hits: NoteSearchHit[];
  totalSearched: number;
}

interface CachedNote {
  fingerprint: string;
  text: string;
}

interface NoteChunk {
  index: number;
  id: string;
  body: string;
  text: string;
}

interface IndexedNote {
  path: string;
  pathFold: string;
  body: string;
  bodyFold: string;
  updatedAt: number;
  chunks: NoteChunk[];
}

interface LexicalHit {
  score: number;
  bestChunkBody?: string;
}

const textCache = new Map<string, CachedNote>();
const trackedNamespaces = new Map<string, Set<string>>();
const syncTimers = new Map<string, NodeJS.Timeout>();
const lastTreeSignatures = new Map<string, string>();
const lastPollAt = new Map<string, number>();
const inFlightSync = new Map<string, Promise<number | null>>();
let cachedGeneration = -1;

function ensureCacheGeneration(userId: string): void {
  const current = generation(userId);
  if (current !== cachedGeneration) {
    textCache.clear();
    trackedNamespaces.clear();
    lastTreeSignatures.clear();
    lastPollAt.clear();
    inFlightSync.clear();
    cachedGeneration = current;
  }
}

function treeSignatureKey(userId: string, provider: string, root: string): string {
  return `${userId}\0${provider}\0${root}`;
}

function computeTreeSignature(provider: string, root: string, nodes: readonly NoteTreeNode[]): string {
  const sorted = [...nodes]
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.path.localeCompare(b.path))
    .slice(0, MAX_NOTES_SCANNED)
    .sort((a, b) => a.path.localeCompare(b.path));
  const hash = createHash("sha256").update(`${provider}\0${root}\n`);
  for (const node of sorted) {
    hash.update(`${node.path}\0${node.updatedAt ?? 0}\0${node.size ?? -1}\n`);
  }
  return hash.digest("hex");
}

function canAutoIndexNotes(userId: string): boolean {
  if (isResetting()) return false;
  if (currentNotesConfig(userId).provider === "notion" || !isEmbeddingModelOnDisk()) return false;
  const state = user(userId);
  return Boolean(
    state.settings.memorySearch ||
      (state.today?.settings.enabled && !state.today?.settings.paused && state.today?.settings.notes),
  );
}

function cacheKey(userId: string, root: string, relPath: string): string {
  return `${userId}\0${root}\0${relPath}`;
}

function setCachedNote(key: string, fingerprint: string, text: string): void {
  textCache.delete(key);
  while (textCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = textCache.keys().next().value;
    if (oldest === undefined) break;
    textCache.delete(oldest);
  }
  textCache.set(key, { fingerprint, text });
}

function noteNamespace(userId: string, provider: string, root: string, scheduled: boolean): string {
  const rootHash = createHash("sha256").update(`${provider}\0${root}`).digest("hex").slice(0, 12);
  const ns = `notes:${userId}:${scheduled ? "sched" : "live"}:${rootHash}`;
  let set = trackedNamespaces.get(userId);
  if (!set) {
    set = new Set();
    trackedNamespaces.set(userId, set);
  }
  set.add(ns);
  return ns;
}

function normalizeWhitespace(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function flattenNoteNodes(nodes: readonly NoteTreeNode[], out: NoteTreeNode[] = []): NoteTreeNode[] {
  for (const node of nodes) {
    if (node.kind === "note") out.push(node);
    else if (node.children?.length) flattenNoteNodes(node.children, out);
  }
  return out;
}

function splitMarkdownIntoChunks(body: string): string[] {
  if (!body) return [];
  if (body.length <= CHUNK_TARGET_CHARS) return [body];
  const chunks: string[] = [];
  let start = 0;
  while (start < body.length && chunks.length < MAX_CHUNKS_PER_NOTE) {
    let end = Math.min(body.length, start + CHUNK_TARGET_CHARS);
    if (end < body.length) {
      const window = body.slice(start, end);
      const minCut = Math.floor(CHUNK_TARGET_CHARS * 0.5);
      const headingCut = window.lastIndexOf("\n#");
      const paraCut = window.lastIndexOf("\n\n");
      const lineCut = window.lastIndexOf("\n");
      const sentCut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "));
      const spaceCut = window.lastIndexOf(" ");
      const chosen =
        headingCut >= minCut
          ? headingCut + 1
          : paraCut >= minCut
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
    start = Math.max(start + 1, end - CHUNK_OVERLAP_CHARS);
  }
  return chunks;
}

function buildNoteChunks(relPath: string, body: string): NoteChunk[] {
  const pieces = splitMarkdownIntoChunks(body);
  if (pieces.length === 0) {
    return [{ index: 0, id: `${relPath}#0`, body: "", text: relPath }];
  }
  return pieces.map((piece, index) => ({
    index,
    id: `${relPath}#${index}`,
    body: piece,
    text: `${relPath}\n${piece}`,
  }));
}

function allocateRoundRobin(perNote: readonly NoteChunk[][]): CatalogItem[] {
  const items: CatalogItem[] = [];
  let maxDepth = 0;
  for (const list of perNote) {
    if (list.length > maxDepth) maxDepth = list.length;
  }
  for (let depth = 0; depth < maxDepth; depth++) {
    for (const list of perNote) {
      const chunk = list[depth];
      if (!chunk) continue;
      if (items.length >= MAX_TOTAL_CHUNKS) return items;
      items.push({ id: chunk.id, text: chunk.text });
    }
  }
  return items;
}

function scoreLexical(entry: IndexedNote, queryFold: string, tokens: readonly string[]): LexicalHit | null {
  let score = 0;
  if (entry.pathFold.includes(queryFold)) score += 120;
  if (tokens.length > 0 && tokens.every((tok) => entry.pathFold.includes(tok))) score += 60;
  for (const tok of tokens) {
    if (entry.pathFold.includes(tok)) score += 18;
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

function buildSnippet(entry: IndexedNote, tokens: readonly string[], lexHit?: LexicalHit, semBody?: string): string | undefined {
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
      const end = Math.min(entry.body.length, start + SNIPPET_MAX_CHARS + 24);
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

function parseChunkId(chunkId: string): { path: string; index: number } | null {
  const hashIdx = chunkId.lastIndexOf("#");
  if (hashIdx <= 0) return null;
  const path = chunkId.slice(0, hashIdx);
  const index = Number(chunkId.slice(hashIdx + 1));
  if (!Number.isInteger(index) || index < 0) return null;
  return { path, index };
}

async function loadWorkspaceNotes(userId: string, opts?: { scheduled?: boolean }): Promise<{
  provider: string;
  root: string;
  signature: string;
  entries: IndexedNote[];
}> {
  ensureCacheGeneration(userId);
  const ctx = resolveNotesWorker(userId, "read", opts);
  const tree = await listTreeSandboxed(ctx.request, ctx.root);
  const flat = flattenNoteNodes(tree);
  const signature = computeTreeSignature(ctx.cfg.provider, ctx.root, flat);
  const nodes = flat
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.path.localeCompare(b.path))
    .slice(0, MAX_NOTES_SCANNED);

  const entries: IndexedNote[] = [];
  for (const node of nodes) {
    const updatedAt = node.updatedAt ?? 0;
    const key = cacheKey(userId, ctx.root, node.path);
    const fingerprint = `${updatedAt}:${node.size ?? -1}`;
    let body: string;
    const cached = textCache.get(key);
    if (cached && cached.fingerprint === fingerprint) {
      body = cached.text;
    } else {
      try {
        const { rel, full } = resolveLexicalNotePath(ctx.root, node.path, { requireMarkdown: true });
        if (rel !== node.path) continue;
        const out = await ctx.request<{ path: string; text: string; size: number }>("read", {
          path: full,
          maxBytes: MAX_NOTE_BYTES,
          failIfTooLarge: true,
        });
        body = normalizeWhitespace(out.text).slice(0, MAX_TEXT_CHARS);
        setCachedNote(key, fingerprint, body);
      } catch {
        continue;
      }
    }
    const chunks = buildNoteChunks(node.path, body);
    entries.push({
      path: node.path,
      pathFold: foldSearchText(node.path),
      body,
      bodyFold: foldSearchText(body),
      updatedAt,
      chunks,
    });
  }
  return { provider: ctx.cfg.provider, root: ctx.root, signature, entries };
}

/**
 * Searches accessible Markdown notes using hybrid lexical + local ONNX semantic matching.
 * Falls back cleanly to folded keyword matching with excerpts when the embedding model is absent or busy.
 */
export async function searchNotesSemanticAsync(
  userId: string,
  query: string,
  opts?: { limit?: number; scheduled?: boolean },
): Promise<NotesSearchResponse> {
  const rawQuery = query.replace(/\s+/g, " ").trim().slice(0, 500);
  const limit = Math.max(1, Math.min(50, Math.round(opts?.limit ?? 15)));
  const scheduled = opts?.scheduled === true;
  if (!rawQuery) return { mode: "lexical", hits: [], totalSearched: 0 };

  const queryFold = foldSearchText(rawQuery);
  const tokens = queryFold.split(/\s+/).filter((tok) => tok.length > 0);
  if (!queryFold) return { mode: "lexical", hits: [], totalSearched: 0 };

  const { provider, root, entries } = await loadWorkspaceNotes(userId, { scheduled });
  if (entries.length === 0) return { mode: "lexical", hits: [], totalSearched: 0 };

  const lexicalMap = new Map<string, LexicalHit>();
  for (const entry of entries) {
    const hit = scoreLexical(entry, queryFold, tokens);
    if (hit) lexicalMap.set(entry.path, hit);
  }

  const catalogItems = allocateRoundRobin(entries.map((e) => e.chunks));
  const namespace = noteNamespace(userId, provider, root, scheduled);
  const semRaw = await semanticCatalogSearch({
    namespace,
    items: catalogItems,
    query: rawQuery,
    limit: Math.min(200, Math.max(limit * 6, 60)),
    threshold: SEMANTIC_THRESHOLD,
  });

  const entryByPath = new Map(entries.map((e) => [e.path, e]));
  const semByPath = new Map<string, { score: number; body: string }>();
  if (semRaw) {
    for (const [chunkId, score] of semRaw) {
      if (!Number.isFinite(score) || score < SEMANTIC_THRESHOLD) continue;
      const parsed = parseChunkId(chunkId);
      if (!parsed) continue;
      const entry = entryByPath.get(parsed.path);
      if (!entry) continue;
      const chunk = entry.chunks.find((c) => c.index === parsed.index);
      const prev = semByPath.get(parsed.path);
      if (!prev || score > prev.score) {
        semByPath.set(parsed.path, { score, body: chunk?.body ?? "" });
      }
    }
  }

  const lexRanked = [...lexicalMap.entries()].sort((a, b) => {
    if (b[1].score !== a[1].score) return b[1].score - a[1].score;
    const ea = entryByPath.get(a[0]);
    const eb = entryByPath.get(b[0]);
    return (eb?.updatedAt ?? 0) - (ea?.updatedAt ?? 0) || a[0].localeCompare(b[0]);
  });
  const lexRank = new Map<string, { rank: number; score: number }>();
  lexRanked.forEach(([path, hit], idx) => lexRank.set(path, { rank: idx + 1, score: hit.score }));

  const semRanked = [...semByPath.entries()].sort((a, b) => {
    if (b[1].score !== a[1].score) return b[1].score - a[1].score;
    const ea = entryByPath.get(a[0]);
    const eb = entryByPath.get(b[0]);
    return (eb?.updatedAt ?? 0) - (ea?.updatedAt ?? 0) || a[0].localeCompare(b[0]);
  });
  const semRank = new Map<string, { rank: number; score: number }>();
  semRanked.forEach(([path, hit], idx) => semRank.set(path, { rank: idx + 1, score: hit.score }));

  const fused: Array<{
    entry: IndexedNote;
    rrf: number;
    semScore: number;
    lexScore: number;
    matchType: NoteSearchMatchType;
    lexHit?: LexicalHit;
    semBody?: string;
  }> = [];

  for (const [path, entry] of entryByPath) {
    const l = lexRank.get(path);
    const s = semRank.get(path);
    if (!l && !s) continue;
    const lexWeight = !l ? 0 : l.score >= 100 ? 1.5 : l.score >= 25 ? 1.0 : 0.7;
    const lexPart = l ? lexWeight / (RRF_K + l.rank) : 0;
    const semPart = s ? (1.15 + 0.5 * s.score) / (RRF_K + s.rank) : 0;
    const matchType: NoteSearchMatchType = l && s ? "both" : s ? "semantic" : "keyword";
    fused.push({
      entry,
      rrf: lexPart + semPart,
      semScore: s?.score ?? 0,
      lexScore: l?.score ?? 0,
      matchType,
      lexHit: lexicalMap.get(path),
      semBody: semByPath.get(path)?.body,
    });
  }

  fused.sort(
    (a, b) =>
      b.rrf - a.rrf ||
      b.semScore - a.semScore ||
      b.lexScore - a.lexScore ||
      b.entry.updatedAt - a.entry.updatedAt ||
      a.entry.path.localeCompare(b.entry.path),
  );

  const maxRrf = fused[0]?.rrf ?? 1;
  const hits: NoteSearchHit[] = fused.slice(0, limit).map((item) => {
    const snippet = buildSnippet(item.entry, tokens, item.lexHit, item.semBody);
    const score = Math.max(0.01, Math.min(1, Number((item.rrf / maxRrf).toFixed(4))));
    return {
      path: item.entry.path,
      matchType: item.matchType,
      score,
      ...(snippet ? { snippet } : {}),
    };
  });

  return {
    mode: semRaw !== null ? "semantic" : "lexical",
    hits,
    totalSearched: entryByPath.size,
  };
}

/** Pre-syncs accessible Markdown workspace notes into the local embedding worker (no downloads). */
export async function syncNotesEmbeddings(userId: string): Promise<number | null> {
  if (currentNotesConfig(userId).provider === "notion" || !isEmbeddingModelOnDisk()) return null;
  const active = inFlightSync.get(userId);
  if (active) return active;
  const task = (async () => {
    try {
      const { provider, root, signature, entries } = await loadWorkspaceNotes(userId, { scheduled: false });
      const items = allocateRoundRobin(entries.map((e) => e.chunks));
      const namespace = noteNamespace(userId, provider, root, false);
      const synced = await syncCatalogEmbeddings({ namespace, items });
      if (synced === null) return null;
      lastTreeSignatures.set(treeSignatureKey(userId, provider, root), signature);
      return entries.length;
    } catch {
      return null;
    }
  })();
  inFlightSync.set(userId, task);
  return task.finally(() => {
    if (inFlightSync.get(userId) === task) inFlightSync.delete(userId);
  });
}

/**
 * Checks whether the Notes workspace tree changed (including external edits such as Obsidian)
 * using a lightweight directory listing via `resolveNotesWorker`, and triggers an incremental
 * re-index only when the tree signature differs.
 */
export async function checkNotesChangesAndReindex(
  userId: string,
  opts?: { minIntervalMs?: number; prelistedTree?: { provider: string; root: string; tree: NoteTreeNode[] } },
): Promise<boolean> {
  ensureCacheGeneration(userId);
  if (!canAutoIndexNotes(userId)) return false;
  if (inFlightSync.has(userId)) return false;
  const now = Date.now();
  if (opts?.minIntervalMs && opts.minIntervalMs > 0 && !opts.prelistedTree) {
    const prev = lastPollAt.get(userId) ?? 0;
    if (now - prev < opts.minIntervalMs) return false;
  }
  lastPollAt.set(userId, now);

  let provider: string;
  let root: string;
  let nodes: NoteTreeNode[];
  try {
    if (opts?.prelistedTree) {
      provider = opts.prelistedTree.provider;
      root = opts.prelistedTree.root;
      nodes = flattenNoteNodes(opts.prelistedTree.tree);
    } else {
      const ctx = resolveNotesWorker(userId, "read", { scheduled: false });
      provider = ctx.cfg.provider;
      root = ctx.root;
      nodes = flattenNoteNodes(await listTreeSandboxed(ctx.request, ctx.root));
    }
  } catch {
    return false;
  }

  const sigKey = treeSignatureKey(userId, provider, root);
  const sig = computeTreeSignature(provider, root, nodes);
  if (lastTreeSignatures.get(sigKey) === sig) return false;

  // Prune textCache entries for deleted or modified notes so only changed files are re-read.
  const currentFingerprints = new Map<string, string>();
  for (const node of nodes) {
    currentFingerprints.set(cacheKey(userId, root, node.path), `${node.updatedAt ?? 0}:${node.size ?? -1}`);
  }
  const prefix = `${userId}\0${root}\0`;
  for (const [key, cached] of textCache.entries()) {
    if (!key.startsWith(prefix)) continue;
    const expected = currentFingerprints.get(key);
    if (!expected || expected !== cached.fingerprint) {
      textCache.delete(key);
    }
  }

  const synced = await syncNotesEmbeddings(userId);
  return synced !== null;
}

/** Clears RAM-only extracted note text and drops tracked vector namespaces for one user or all users. */
export function clearNotesSearchCache(userId?: string): void {
  if (userId === undefined) {
    textCache.clear();
    lastTreeSignatures.clear();
    lastPollAt.clear();
    inFlightSync.clear();
    for (const timer of syncTimers.values()) clearTimeout(timer);
    syncTimers.clear();
    for (const set of trackedNamespaces.values()) {
      for (const ns of set) void clearCatalogNamespace(ns);
    }
    trackedNamespaces.clear();
    cachedGeneration = -1;
    return;
  }
  const timer = syncTimers.get(userId);
  if (timer) {
    clearTimeout(timer);
    syncTimers.delete(userId);
  }
  const prefix = `${userId}\0`;
  for (const key of textCache.keys()) {
    if (key.startsWith(prefix)) textCache.delete(key);
  }
  for (const key of lastTreeSignatures.keys()) {
    if (key.startsWith(prefix)) lastTreeSignatures.delete(key);
  }
  lastPollAt.delete(userId);
  const set = trackedNamespaces.get(userId);
  if (set) {
    for (const ns of set) void clearCatalogNamespace(ns);
    trackedNamespaces.delete(userId);
  }
}

/** Invalidates cached note text after a write/rename/delete and debounces a local embedding refresh. */
export function scheduleNotesIndexSync(userId: string): void {
  const prefix = `${userId}\0`;
  for (const key of textCache.keys()) {
    if (key.startsWith(prefix)) textCache.delete(key);
  }
  for (const key of lastTreeSignatures.keys()) {
    if (key.startsWith(prefix)) lastTreeSignatures.delete(key);
  }
  const set = trackedNamespaces.get(userId);
  if (set) {
    for (const ns of set) {
      if (ns.includes(":sched:")) {
        void clearCatalogNamespace(ns);
        set.delete(ns);
      }
    }
  }
  if (!canAutoIndexNotes(userId)) return;
  const existing = syncTimers.get(userId);
  if (existing) clearTimeout(existing);
  syncTimers.set(
    userId,
    setTimeout(() => {
      syncTimers.delete(userId);
      if (isResetting()) return;
      void syncNotesEmbeddings(userId);
    }, 400),
  );
}

registerNotesIndexHooks({
  sync: syncNotesEmbeddings,
  clear: (uid) => clearNotesSearchCache(uid),
});
