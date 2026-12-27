// RAM-only hybrid lexical + local semantic search over the user's Markdown Notes workspace.
// All filesystem listing and reading goes exclusively through `resolveNotesWorker` so built-in Notes,
// Obsidian folder grants, iCloud policy, scheduledPolicy, and OS confinement are strictly enforced.

import { createHash } from "node:crypto";
import { foldSearchText } from "../../shared/skill-categories.ts";
import type { ArtifactSearchMatchType, NoteTreeNode } from "../../shared/types.ts";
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
  clearCatalogNamespace,
  isEmbeddingModelOnDisk,
  registerNotesIndexHooks,
  semanticCatalogSearch,
  syncCatalogEmbeddings,
} from "../memory/search.ts";
import { generation, isResetting, user } from "../store/db.ts";
import { listTreeSandboxed, MAX_NOTE_BYTES, resolveLexicalNotePath, resolveNotesWorker } from "./store.ts";

const MAX_CACHE_ENTRIES = 512;
const MAX_NOTES_SCANNED = 250;
const SNIPPET_MAX_CHARS = 200;

export interface NoteSearchHit {
  path: string;
  matchType: ArtifactSearchMatchType;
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
  if (!isEmbeddingModelOnDisk()) return false;
  const state = user(userId);
  return Boolean(
    state.settings.memorySearch ||
      (state.today?.settings.enabled && !state.today?.settings.paused && state.today?.settings.notes),
  );
}

function cacheKey(userId: string, root: string, relPath: string): string {
  return `${userId}\0${root}\0${relPath}`;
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

function flattenNoteNodes(nodes: readonly NoteTreeNode[], out: NoteTreeNode[] = []): NoteTreeNode[] {
  for (const node of nodes) {
    if (node.kind === "note") out.push(node);
    else if (node.children?.length) flattenNoteNodes(node.children, out);
  }
  return out;
}

async function loadWorkspaceNotes(userId: string, opts?: { scheduled?: boolean }): Promise<{
  provider: string;
  root: string;
  signature: string;
  entries: SearchableText[];
}> {
  ensureCacheGeneration(userId);
  const ctx = resolveNotesWorker(userId, "read", opts);
  const tree = await listTreeSandboxed(ctx.request, ctx.root);
  const flat = flattenNoteNodes(tree);
  const signature = computeTreeSignature(ctx.cfg.provider, ctx.root, flat);
  const nodes = flat
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.path.localeCompare(b.path))
    .slice(0, MAX_NOTES_SCANNED);

  const entries: SearchableText[] = [];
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
        rememberText(textCache, key, { fingerprint, text: body }, MAX_CACHE_ENTRIES);
      } catch {
        continue;
      }
    }
    entries.push({
      id: node.path,
      nameFold: foldSearchText(node.path),
      body,
      bodyFold: foldSearchText(body),
      date: updatedAt,
      chunks: chunkText(node.path, body, () => node.path, { markdown: true }),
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
  const asked = searchQuery(query);
  const limit = Math.max(1, Math.min(50, Math.round(opts?.limit ?? 15)));
  const scheduled = opts?.scheduled === true;
  if (!asked.fold) return { mode: "lexical", hits: [], totalSearched: 0 };

  const { provider, root, entries } = await loadWorkspaceNotes(userId, { scheduled });
  if (entries.length === 0) return { mode: "lexical", hits: [], totalSearched: 0 };

  const namespace = noteNamespace(userId, provider, root, scheduled);
  const semRaw = await semanticCatalogSearch({
    namespace,
    items: catalogOf(entries),
    query: asked.raw,
    limit: Math.min(200, Math.max(limit * 6, 60)),
    threshold: SEMANTIC_THRESHOLD,
  });

  return {
    mode: semRaw !== null ? "semantic" : "lexical",
    hits: rankHybrid(entries, asked, semRaw, { limit, snippetChars: SNIPPET_MAX_CHARS }).map(({ id, ...hit }) => ({ path: id, ...hit })),
    totalSearched: entries.length,
  };
}

/** Pre-syncs accessible Markdown workspace notes into the local embedding worker (no downloads). */
export async function syncNotesEmbeddings(userId: string): Promise<number | null> {
  if (!isEmbeddingModelOnDisk()) return null;
  const active = inFlightSync.get(userId);
  if (active) return active;
  const task = (async () => {
    try {
      const { provider, root, signature, entries } = await loadWorkspaceNotes(userId, { scheduled: false });
      const items = catalogOf(entries);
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

/**
 * Forgets the text of a note that was saved, or of every note after a rename or deletion, and debounces a local embedding refresh.
 * The next search reads only what was forgotten or changed.
 */
export function scheduleNotesIndexSync(userId: string, saved?: string): void {
  const prefix = `${userId}\0`;
  for (const key of textCache.keys()) {
    if (key.startsWith(prefix) && (saved === undefined || key.endsWith(`\0${saved}`))) textCache.delete(key);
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
