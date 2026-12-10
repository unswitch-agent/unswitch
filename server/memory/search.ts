// Finding notes and skill/plugin catalogs by meaning using a local SQLite Float32 vector index + multilingual E5 embeddings.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { envName } from "../../shared/brand.ts";
import type { MemorySearchStage, MemorySearchStatus } from "../../shared/types.ts";
import { DATA_DIR, emit, isResetting, save, user } from "../store/db.ts";
import { privateDir, scrubLogMessage } from "../store/private.ts";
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
const INDEX_DIR = join(DATA_DIR, "memory-index");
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

const host = new WorkerHost({
  tag: "memory",
  label: "memory index",
  scriptPath: WORKER,
  modelsDir: MODELS_DIR,
  modelIds: [MODEL],
  bundledModelsDir: BUNDLED_MODELS_DIR,
  extraWriteDirs: [INDEX_DIR],
  markerFile: MARKER,
  configKey: CONFIG_KEY,
  downloadMb: DOWNLOAD_MB,
  idleMs: IDLE_MS,
  onStopped: () => {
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

  privateDir(INDEX_DIR);
  let lastTold = 0;
  preparing = host
    .prepare(
      { indexDir: INDEX_DIR, model: MODEL, dtype: DTYPE, pooling: POOLING, threshold: THRESHOLD, engine: ENGINE },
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
    const result = await host.call<{ total: number }>("sync", { userId, notes }, 120_000);
    host.touch();
    if (user(userId).settings.memorySearch) {
      indexed.set(userId, result.total);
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

function clearIndexFiles(): void {
  syncedCatalogDigests.clear();
  if (!existsSync(INDEX_DIR)) return;
  for (const name of readdirSync(INDEX_DIR)) rmSync(join(INDEX_DIR, name), { recursive: true, force: true });
}

function drop(userId: string): Promise<void> {
  const pending = timers.get(userId);
  if (pending) {
    clearTimeout(pending);
    timers.delete(userId);
  }
  indexed.delete(userId);
  return enqueueUserIndexOp(userId, async () => {
    indexed.delete(userId);
    const hasNotesDb = existsSync(join(INDEX_DIR, "notes.db")) || existsSync(join(INDEX_DIR, "index.json"));
    if (!hasNotesDb) return;
    try {
      await prepare(false);
      await host.call("clear", { userId }, 60_000);
    } catch (err) {
      // Never wipe INDEX_DIR here: it also holds shared `catalog_vectors` used by skill/plugin search.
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
  // Stop any running SQLite worker directly without spawning a fresh ML worker just to clear files we are deleting.
  const inflight = preparing;
  host.stop();
  await inflight?.catch(() => undefined);
  stage = "stopped";
  failure = undefined;
  failedAt = 0;
  clearIndexFiles();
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
      prepare(false).then(() => host.call<{ noteId: string; score: number }[]>("search", { userId, query, limit }, 5_000)),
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

/** Test hook to supply a deterministic catalog similarity provider without downloading ONNX weights. */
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
}): Promise<Map<string, number> | null> {
  const namespace = options.namespace.trim();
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
  const needsSync = syncedCatalogDigests.get(namespace) !== digest || !existsSync(join(INDEX_DIR, "index.json"));
  const warm = stage === "ready" && host.running;
  const budgetMs = needsSync ? 20_000 : warm ? 1_500 : 4_000;

  try {
    const hits = await within(
      prepare(false).then(async () => {
        if (needsSync) {
          await host.call(
            "syncCatalog",
            {
              namespace,
              items: options.items.map((item) => ({ id: item.id, text: item.text })),
            },
            18_000,
          );
          syncedCatalogDigests.set(namespace, digest);
        }
        return host.call<CatalogHit[]>("searchCatalog", { namespace, query, limit, threshold }, 5_000);
      }),
      budgetMs,
    );
    host.touch();
    return new Map(hits.map((hit) => [hit.id, hit.score]));
  } catch {
    return null;
  }
}
