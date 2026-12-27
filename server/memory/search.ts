// Finding notes and skill/plugin catalogs by meaning using a local SQLite Float32 vector index + multilingual E5 embeddings.

import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { envName } from "../../shared/brand.ts";
import type { MemorySearchStage, MemorySearchStatus } from "../../shared/types.ts";
import { DATA_DIR, emit, isResetting, save, user } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { clearAllVectorCaches, deleteVectorCacheScope, loadVectorCache, saveVectorCache } from "../store/sealed-vector-cache.ts";
import { plainWorkerError, WorkerHost } from "../workers/host.ts";
import {
  EMBEDDING_DOWNLOAD_MB,
  EMBEDDING_DTYPE,
  EMBEDDING_ENGINE,
  EMBEDDING_MARKER_FILE,
  EMBEDDING_MODEL,
} from "./config.mjs";

const WORKER = fileURLToPath(new URL("./index-worker.mjs", import.meta.url));
const MODELS_DIR = join(DATA_DIR, "models");
const MARKER = join(MODELS_DIR, EMBEDDING_MARKER_FILE);
const BUNDLED_MODELS_DIR =
  process.env[envName("BUNDLED_MODELS_DIR")]?.trim() || resolve(dirname(WORKER), "../../..", "models");

const MODEL = EMBEDDING_MODEL;
const POOLING = process.env[envName("MEMORY_POOLING")] === "cls" ? "cls" : "mean";
const DTYPE = EMBEDDING_DTYPE;
const DOWNLOAD_MB = EMBEDDING_DOWNLOAD_MB;
const CONFIG_KEY = `${MODEL}|${DTYPE}|${POOLING}`;
const THRESHOLD = 0.1;
const IDLE_MS = Number(process.env[envName("MEMORY_IDLE_MS")]) || 15 * 60_000;

const ENGINE = EMBEDDING_ENGINE;

type Stage = "stopped" | "downloading" | "starting" | "ready" | "error";
let stage: Stage = "stopped";
let progress = 0;
let failure: string | undefined;
let failedAt = 0;
let preparing: Promise<void> | null = null;
const watching = new Set<string>();
const indexed = new Map<string, number>();
const notesIndexed = new Map<string, number>();
const filesIndexed = new Map<string, number>();

interface CachedVectorShard {
  dims: number;
  vectors: Map<string, Buffer>;
}

const vectorCache = new Map<string, CachedVectorShard>();

const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

function getVectorShard(scopeKey: string): CachedVectorShard {
  let shard = vectorCache.get(scopeKey);
  if (!shard) {
    const loaded = loadVectorCache(DATA_DIR, scopeKey, CONFIG_KEY);
    const first = loaded.values().next().value;
    const dims = first && first.byteLength % 4 === 0 ? first.byteLength / 4 : 0;
    shard = { dims, vectors: loaded };
    vectorCache.set(scopeKey, shard);
  }
  return shard;
}

interface WorkerSyncPayloadItem {
  id: string;
  hash: string;
  text?: string;
  vec?: string;
}

interface WorkerSyncResult {
  total: number;
  dims?: number;
  computed?: Array<{ hash: string; vec: string }>;
}

function buildSyncPayload(scopeKey: string, items: readonly { id: string; text: string }[]): {
  payload: WorkerSyncPayloadItem[];
  activeHashes: Set<string>;
} {
  const shard = getVectorShard(scopeKey);
  const activeHashes = new Set<string>();
  const payload: WorkerSyncPayloadItem[] = items.map((item) => {
    const hash = textHash(item.text);
    activeHashes.add(hash);
    const cached = shard.vectors.get(hash);
    if (cached && shard.dims > 0 && cached.byteLength === shard.dims * 4) {
      return { id: item.id, hash, vec: cached.toString("base64") };
    }
    return { id: item.id, hash, text: item.text };
  });
  return { payload, activeHashes };
}

function commitSyncResult(scopeKey: string, result: WorkerSyncResult, activeHashes: ReadonlySet<string>, prune: boolean): void {
  const shard = getVectorShard(scopeKey);
  let dirty = false;
  if (typeof result.dims === "number" && Number.isInteger(result.dims) && result.dims > 0) {
    if (shard.dims !== 0 && shard.dims !== result.dims) {
      shard.vectors.clear();
      dirty = true;
    }
    shard.dims = result.dims;
  }
  const expectedBytes = shard.dims > 0 ? shard.dims * 4 : 0;
  for (const row of result.computed ?? []) {
    if (!row || typeof row.hash !== "string" || typeof row.vec !== "string") continue;
    const buf = Buffer.from(row.vec, "base64");
    if (expectedBytes > 0 && buf.byteLength !== expectedBytes) continue;
    shard.vectors.set(row.hash, buf);
    dirty = true;
  }
  if (prune) {
    for (const hash of shard.vectors.keys()) {
      if (!activeHashes.has(hash)) {
        shard.vectors.delete(hash);
        dirty = true;
      }
    }
  }
  if (dirty && shard.dims > 0) {
    saveVectorCache(DATA_DIR, scopeKey, CONFIG_KEY, shard.dims, shard.vectors);
  } else if (dirty && shard.vectors.size === 0) {
    deleteVectorCacheScope(DATA_DIR, scopeKey);
  }
}

const clears = new Map<string, number>();

/** Tells whether any of these caches was cleared after this call. What a sync began with before that must not be kept. */
function watchClears(...scopeKeys: string[]): () => boolean {
  const count = () => scopeKeys.map((key) => clears.get(key) ?? 0).join();
  const before = count();
  return () => count() !== before;
}

/** Clears both the in-memory vector shard cache and its encrypted disk file for a shared cache key. */
export function clearVectorCacheScope(scopeKey: string): void {
  const key = scopeKey.trim();
  if (!key) return;
  clears.set(key, (clears.get(key) ?? 0) + 1);
  vectorCache.delete(key);
  deleteVectorCacheScope(DATA_DIR, key);
}

type PostReconcileSyncer = (userId: string) => Promise<number | null | void>;
type ClearSyncer = (userId: string) => void;
let notesIndexHooks: { sync: PostReconcileSyncer; clear: ClearSyncer } | null = null;
let artifactIndexHooks: { sync: PostReconcileSyncer; clear: ClearSyncer } | null = null;

/** Registers optional Markdown Notes workspace embedding sync hooks without creating a circular import. */
export function registerNotesIndexHooks(hooks: { sync: PostReconcileSyncer; clear: ClearSyncer }): void {
  notesIndexHooks = hooks;
}

/** Registers optional saved-files/artifacts embedding sync hooks without creating a circular import. */
export function registerArtifactIndexHooks(hooks: { sync: PostReconcileSyncer; clear: ClearSyncer }): void {
  artifactIndexHooks = hooks;
}

/** True when the offline embedding model weights are already present on disk. */
export function isEmbeddingModelOnDisk(): boolean {
  return host.onDisk();
}

const host = new WorkerHost({
  tag: "memory",
  label: "memory index",
  scriptPath: WORKER,
  modelsDir: MODELS_DIR,
  modelIds: [MODEL],
  bundledModelsDir: BUNDLED_MODELS_DIR,
  markerFile: MARKER,
  configKey: CONFIG_KEY,
  downloadMb: DOWNLOAD_MB,
  idleMs: IDLE_MS,
  onStopped: () => {
    indexed.clear();
    notesIndexed.clear();
    filesIndexed.clear();
    syncedCatalogDigests.clear();
    if (stage === "ready") stage = "stopped";
  },
});

export function memorySearchStatus(userId: string): MemorySearchStatus {
  const enabled = Boolean(user(userId).settings.memorySearch);
  const downloaded = host.onDisk();
  let shown: MemorySearchStage = "off";
  if (enabled) {
    if (stage === "stopped") shown = downloaded ? "ready" : "off";
    else shown = stage;
  } else if (stage === "downloading" || stage === "starting" || stage === "error") {
    shown = stage;
  }
  return {
    enabled,
    stage: shown,
    progress: shown === "downloading" ? progress : shown === "ready" ? 1 : 0,
    downloadMb: DOWNLOAD_MB,
    downloaded,
    indexed: enabled ? (indexed.get(userId) ?? null) : null,
    notesIndexed: enabled ? (notesIndexed.get(userId) ?? null) : null,
    filesIndexed: enabled ? (filesIndexed.get(userId) ?? null) : null,
    error: shown === "error" ? failure : undefined,
  };
}

function announce(userId: string): void {
  emit(userId, { type: "memorySearch", status: memorySearchStatus(userId) });
}

function prepare(mayDownload: boolean): Promise<void> {
  if (stage === "ready" && host.running) {
    host.touch();
    return Promise.resolve();
  }
  if (preparing) return preparing;
  const downloaded = host.onDisk();
  if (!downloaded && !mayDownload) return Promise.reject(new Error("The search model has not been downloaded."));

  stage = downloaded ? "starting" : "downloading";
  progress = 0;
  failure = undefined;
  for (const id of watching) announce(id);

  indexed.clear();
  notesIndexed.clear();
  filesIndexed.clear();
  syncedCatalogDigests.clear();
  let lastTold = 0;
  preparing = host
    .prepare(
      { model: MODEL, dtype: DTYPE, pooling: POOLING, threshold: THRESHOLD, engine: ENGINE },
      {
        offline: downloaded,
        timeoutMs: downloaded ? 60_000 : 10 * 60_000,
        onProgress: (p) => {
          progress = p;
          if (Date.now() - lastTold > 250) {
            lastTold = Date.now();
            for (const id of watching) announce(id);
          }
        },
        onLoaded: () => {
          stage = "starting";
          for (const id of watching) announce(id);
        },
      },
    )
    .then(() => {
      stage = "ready";
      progress = 1;
    })
    .catch((err) => {
      stage = "error";
      failure = plainWorkerError("Search by meaning", "search model", err);
      failedAt = Date.now();
      console.warn("[memory] search by meaning:", scrubLogMessage(err));
      throw err;
    })
    .finally(() => {
      preparing = null;
    });
  return preparing;
}

const userQueues = new Map<string, Promise<void>>();

function enqueueUserIndexOp(userId: string, fn: () => Promise<void>): Promise<void> {
  const prev = userQueues.get(userId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  userQueues.set(userId, next);
  return next.finally(() => {
    if (userQueues.get(userId) === next) userQueues.delete(userId);
  });
}

function reconcile(userId: string, mayDownload = false): Promise<void> {
  return enqueueUserIndexOp(userId, async () => {
    const state = user(userId);
    if (!state.settings.memorySearch) return;
    await prepare(mayDownload);
    // Re-check after async worker startup in case the user disabled memory search while preparing.
    if (!user(userId).settings.memorySearch) return;
    const now = Date.now();
    const notes = user(userId).memories
      .filter((m) => !m.outdated && !(typeof m.expiresAt === "number" && !m.pinned && m.expiresAt <= now) && m.text.trim())
      .map((m) => ({ id: m.id, text: m.text }));
    const cacheKey = `notes:${userId}`;
    const cleared = watchClears(cacheKey);
    const { payload, activeHashes } = buildSyncPayload(cacheKey, notes);
    const result = await host.call<WorkerSyncResult>("sync", { userId, notes: payload }, 120_000);
    // Turned off during the sync. `drop` waits its turn after this and empties the worker.
    if (cleared() || !user(userId).settings.memorySearch) return;
    commitSyncResult(cacheKey, result, activeHashes, true);
    host.touch();
    if (user(userId).settings.memorySearch) {
      indexed.set(userId, result.total);
      if (notesIndexHooks) {
        try {
          const count = await notesIndexHooks.sync(userId);
          if (typeof count === "number") notesIndexed.set(userId, count);
          else notesIndexed.delete(userId);
        } catch {
          notesIndexed.delete(userId);
        }
      }
      if (artifactIndexHooks) {
        try {
          const count = await artifactIndexHooks.sync(userId);
          if (typeof count === "number") filesIndexed.set(userId, count);
          else filesIndexed.delete(userId);
        } catch {
          filesIndexed.delete(userId);
        }
      }
    }
  });
}

const timers = new Map<string, NodeJS.Timeout>();

export function notesChanged(userId: string): void {
  if (!user(userId).settings.memorySearch || !host.onDisk()) return;
  const waiting = timers.get(userId);
  if (waiting) clearTimeout(waiting);
  timers.set(
    userId,
    setTimeout(() => {
      timers.delete(userId);
      if (isResetting()) return;
      reconcile(userId)
        .then(() => announce(userId))
        .catch((err) => console.warn("[memory] the search index could not be updated:", scrubLogMessage(err)));
    }, 250),
  );
}

function drop(userId: string): Promise<void> {
  const pending = timers.get(userId);
  if (pending) {
    clearTimeout(pending);
    timers.delete(userId);
  }
  const clear = () => {
    indexed.delete(userId);
    notesIndexed.delete(userId);
    clearVectorCacheScope(`notes:${userId}`);
    notesIndexHooks?.clear(userId);
  };
  clear();
  return enqueueUserIndexOp(userId, async () => {
    // Again, for what a sync that was still running saved in between.
    clear();
    if (!host.running) return;
    try {
      await prepare(false);
      await host.call("clear", { userId }, 60_000);
    } catch (err) {
      host.stop();
      if (stage === "ready") stage = "stopped";
      console.warn("[memory] could not clear per-user search index:", scrubLogMessage(err));
    }
  });
}

export async function dropMemoryIndex(userId: string): Promise<void> {
  const pending = timers.get(userId);
  if (pending) {
    clearTimeout(pending);
    timers.delete(userId);
  }
  indexed.delete(userId);
  notesIndexed.delete(userId);
  filesIndexed.delete(userId);
  notesIndexHooks?.clear(userId);
  artifactIndexHooks?.clear(userId);
  vectorCache.clear();
  clearAllVectorCaches(DATA_DIR);
  // Worker termination discards the entire in-memory database. The broker
  // alone verifies and retires any pre-migration index still on disk.
  const inflight = preparing;
  host.stop();
  await inflight?.catch(() => undefined);
  stage = "stopped";
  failure = undefined;
  failedAt = 0;
  syncedCatalogDigests.clear();
  announce(userId);
}

export function setMemorySearch(userId: string, on: boolean): MemorySearchStatus {
  const state = user(userId);
  state.settings.memorySearch = on;
  save();
  watching.add(userId);
  const done = () => {
    watching.delete(userId);
    announce(userId);
  };
  if (on) {
    if (stage === "error") stage = "stopped";
    void reconcile(userId, true).then(done, done);
  } else {
    void drop(userId).then(done, done);
  }
  return memorySearchStatus(userId);
}

export function settleMemorySearch(userId: string): void {
  const state = user(userId);
  const work = state.settings.memorySearch ? (host.onDisk() ? reconcile(userId) : Promise.resolve()) : drop(userId);
  work.then(
    () => announce(userId),
    (err) => console.warn("[memory] search by meaning:", scrubLogMessage(err)),
  );
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function meaningHits(userId: string, text: string, limit = 24): Promise<Map<string, number> | null> {
  if (!user(userId).settings.memorySearch || !host.onDisk()) return null;
  if (stage === "error" && Date.now() - failedAt < 60_000) return null;
  const query = text.replace(/\s+/g, " ").trim().slice(0, 2000);
  if (query.length < 3) return null;
  const warm = stage === "ready" && host.running;
  try {
    const hits = await within(
      prepare(false).then(async () => {
        if (!indexed.has(userId)) await reconcile(userId);
        return host.call<{ noteId: string; score: number }[]>("search", { userId, query, limit }, 5_000);
      }),
      warm ? 1_500 : 4_000,
    );
    host.touch();
    return new Map(hits.map((hit) => [hit.noteId, hit.score]));
  } catch {
    return null;
  }
}

export interface CatalogItem {
  id: string;
  text: string;
}

export interface CatalogHit {
  id: string;
  score: number;
}

export type CatalogSemanticProvider = (params: {
  namespace: string;
  items: readonly CatalogItem[];
  query: string;
  limit: number;
  threshold: number;
}) => Promise<readonly CatalogHit[]> | readonly CatalogHit[];

let testCatalogProvider: CatalogSemanticProvider | null = null;
const syncedCatalogDigests = new Map<string, string>();

/** Test hook to supply a deterministic catalog similarity provider without downloading ONNX weights. @internal */
export function _setCatalogSemanticProviderForTest(provider: CatalogSemanticProvider | null): void {
  testCatalogProvider = provider;
}

/**
 * Download (if missing) and warm the shared offline embedding model for Skills/Tools and Memory search.
 * Does not toggle Memory search on when disabled; broadcasts progress via memorySearch events.
 */
export function downloadEmbeddingModel(userId: string): MemorySearchStatus {
  watching.add(userId);
  const done = () => {
    watching.delete(userId);
    announce(userId);
  };
  if (stage === "error") stage = "stopped";
  const work = user(userId).settings.memorySearch ? reconcile(userId, !host.onDisk()) : prepare(!host.onDisk());
  void work.then(done, done);
  return memorySearchStatus(userId);
}

function catalogDigest(items: readonly CatalogItem[]): string {
  const hash = createHash("sha256");
  for (const item of items) {
    hash.update(item.id);
    hash.update("\0");
    hash.update(item.text);
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Semantic nearest-neighbor search over a caller-provided catalog namespace using the offline worker.
 * Never initiates a model download; returns null when the model is absent, busy, or timed out so callers
 * can fall back to lexical search immediately.
 */
export async function semanticCatalogSearch(options: {
  namespace: string;
  items: readonly CatalogItem[];
  query: string;
  limit?: number;
  threshold?: number;
  vectorCacheKey?: string;
  pruneCache?: boolean;
}): Promise<Map<string, number> | null> {
  const namespace = options.namespace.trim();
  const cacheKey = options.vectorCacheKey?.trim() || `catalog:${namespace}`;
  const pruneCache = options.pruneCache ?? !options.vectorCacheKey;
  const limit = Math.max(1, Math.min(200, Math.round(options.limit ?? 16)));
  const threshold =
    typeof options.threshold === "number" && Number.isFinite(options.threshold)
      ? Math.max(0, Math.min(1, options.threshold))
      : 0.15;
  const query = options.query.replace(/\s+/g, " ").trim().slice(0, 2000);
  if (!namespace || query.length < 2 || options.items.length === 0) return null;

  if (testCatalogProvider) {
    try {
      const raw = await testCatalogProvider({
        namespace,
        items: options.items,
        query,
        limit,
        threshold,
      });
      const filtered = [...raw]
        .filter((h) => Number.isFinite(h.score) && h.score >= threshold)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
      return new Map(filtered.map((h) => [h.id, h.score]));
    } catch {
      return null;
    }
  }

  if (!host.onDisk()) return null;
  if (stage === "error" && Date.now() - failedAt < 60_000) return null;

  const digest = catalogDigest(options.items);
  const cleared = watchClears(cacheKey, `catalog:${namespace}`);
  const warm = stage === "ready" && host.running;
  const needsSync = !warm || syncedCatalogDigests.get(namespace) !== digest;
  const budgetMs = needsSync ? 25_000 : warm ? 1_500 : 4_000;

  try {
    const hits = await within(
      prepare(false).then(async () => {
        if (needsSync) {
          if (cleared()) return null;
          const { payload, activeHashes } = buildSyncPayload(cacheKey, options.items);
          const result = await host.call<WorkerSyncResult>(
            "syncCatalog",
            {
              namespace,
              items: payload,
            },
            22_000,
          );
          if (cleared()) return null;
          commitSyncResult(cacheKey, result, activeHashes, pruneCache);
          syncedCatalogDigests.set(namespace, digest);
        }
        return host.call<CatalogHit[]>("searchCatalog", { namespace, query, limit, threshold }, 5_000);
      }),
      budgetMs,
    );
    if (!hits) return null;
    host.touch();
    return new Map(hits.map((hit) => [hit.id, hit.score]));
  } catch {
    return null;
  }
}

/**
 * Pre-syncs a caller-provided catalog namespace into the local embedding worker without starting a download.
 * Returns the synced item count, or null if the embedding model is absent, busy, or errored.
 */
export async function syncCatalogEmbeddings(options: {
  namespace: string;
  items: readonly CatalogItem[];
  vectorCacheKey?: string;
  pruneCache?: boolean;
}): Promise<number | null> {
  const namespace = options.namespace.trim();
  const cacheKey = options.vectorCacheKey?.trim() || `catalog:${namespace}`;
  const pruneCache = options.pruneCache ?? !options.vectorCacheKey;
  if (!namespace) return null;
  if (!host.onDisk()) return null;
  if (stage === "error" && Date.now() - failedAt < 60_000) return null;

  const digest = catalogDigest(options.items);
  const cleared = watchClears(cacheKey, `catalog:${namespace}`);
  const warm = stage === "ready" && host.running;
  if (warm && syncedCatalogDigests.get(namespace) === digest) return options.items.length;

  try {
    await prepare(false);
    if (cleared()) return null;
    const { payload, activeHashes } = buildSyncPayload(cacheKey, options.items);
    const result = await host.call<WorkerSyncResult>(
      "syncCatalog",
      {
        namespace,
        items: payload,
      },
      90_000,
    );
    if (cleared()) return null;
    commitSyncResult(cacheKey, result, activeHashes, pruneCache);
    syncedCatalogDigests.set(namespace, digest);
    host.touch();
    return options.items.length;
  } catch {
    return null;
  }
}

/** Clears one catalog namespace from the running embedding worker and forgets its synced digest. */
export async function clearCatalogNamespace(namespace: string): Promise<void> {
  const ns = namespace.trim();
  if (!ns) return;
  syncedCatalogDigests.delete(ns);
  clearVectorCacheScope(`catalog:${ns}`);
  if (!host.running) return;
  try {
    await host.call("clearCatalog", { namespace: ns }, 10_000);
  } catch {
    // Ignore transient clear failures; worker stop discards RAM-only vectors anyway.
  }
}
