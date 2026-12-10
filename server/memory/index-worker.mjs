// Vector search worker. Holds local SQLite Float32 cosine vector indexes over notes and
// skill/plugin catalogs in its own process — direct better-sqlite3 + local ONNX embeddings.
// Uses the shared network fence and IPC runtime from server/workers/runtime.mjs.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureModel } from "../models/pinned.mjs";
import { installOfflineFence, lockTransformersEnv, sendToHost, serveWorker } from "../workers/runtime.mjs";
import { calibrateEmbeddingScore, formatEmbeddingPassage, formatEmbeddingQuery } from "./config.mjs";

const config = JSON.parse(process.argv[2]);

installOfflineFence("memory index");

const { env, pipeline } = await import("@huggingface/transformers");
lockTransformersEnv(env, config.cacheDir);

let extractor = null;
let db = null;
let dims = 0;

const dbPath = () => join(config.indexDir, "notes.db");

function packVector(vec) {
  const f32 = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) f32[i] = vec[i];
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function dotScore(queryVec, blob) {
  if (!ArrayBuffer.isView(blob) || blob.byteLength !== queryVec.length * 4) return -1;
  let f32;
  if (blob.byteOffset % 4 === 0) {
    f32 = new Float32Array(blob.buffer, blob.byteOffset, queryVec.length);
  } else {
    const aligned = new Uint8Array(blob.byteLength);
    aligned.set(new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength));
    f32 = new Float32Array(aligned.buffer);
  }
  let sum = 0;
  for (let i = 0; i < queryVec.length; i++) sum += queryVec[i] * f32[i];
  return Number.isFinite(sum) ? sum : -1;
}

async function embed(texts) {
  const vectors = [];
  for (let i = 0; i < texts.length; i += 16) {
    const out = await extractor(texts.slice(i, i + 16), { pooling: config.pooling, normalize: true });
    vectors.push(...out.tolist());
  }
  return vectors;
}

function lockFiles() {
  for (const name of ["notes.db", "notes.db-wal", "notes.db-shm"]) {
    const file = join(config.indexDir, name);
    if (existsSync(file)) chmodSync(file, 0o600);
  }
}

async function prepare() {
  if (db) return { dims };
  mkdirSync(config.indexDir, { recursive: true, mode: 0o700 });
  chmodSync(config.indexDir, 0o700);

  await ensureModel(config.cacheDir, config.model, { allowDownload: false });

  extractor = await pipeline("feature-extraction", config.model, {
    dtype: config.dtype,
    device: "cpu",
    session_options: { enableCpuMemArena: false, enableMemPattern: false },
  });
  sendToHost({ type: "loaded" });

  dims = (await embed([formatEmbeddingPassage("warm up", config.model)]))[0].length;

  const stampFile = join(config.indexDir, "index.json");
  const stamp = `${config.model}|${config.dtype}|${config.pooling}|${dims}|${config.engine}`;
  let current = null;
  try {
    current = JSON.parse(readFileSync(stampFile, "utf8")).stamp;
  } catch {
    // No index yet.
  }
  if (current !== stamp) {
    for (const file of readdirSync(config.indexDir)) {
      if (file.startsWith("notes")) rmSync(join(config.indexDir, file), { force: true });
    }
    writeFileSync(stampFile, JSON.stringify({ stamp, at: new Date().toISOString() }), { mode: 0o600 });
  }

  try {
    const { default: Database } = await import("better-sqlite3");
    db = new Database(dbPath());
  } catch {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(dbPath());
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes_vectors (
      user_id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      text TEXT NOT NULL,
      vec BLOB NOT NULL,
      PRIMARY KEY (user_id, note_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_vectors (
      namespace TEXT NOT NULL,
      item_id TEXT NOT NULL,
      text TEXT NOT NULL,
      vec BLOB NOT NULL,
      PRIMARY KEY (namespace, item_id)
    );
  `);
  lockFiles();
  return { dims };
}

function scrub() {
  if (!db) return;
  db.exec("VACUUM");
  lockFiles();
}

const TABLES = {
  notes: { table: "notes_vectors", scopeCol: "user_id", idCol: "note_id" },
  catalog: { table: "catalog_vectors", scopeCol: "namespace", idCol: "item_id" },
};

async function syncVectorTable(kind, scopeVal, items) {
  await prepare();
  const { table, scopeCol, idCol } = TABLES[kind];
  const wanted = new Map(items.map((item) => [String(item.id), String(item.text)]));
  const existingRows = db.prepare(`SELECT ${idCol} AS id, text FROM ${table} WHERE ${scopeCol} = ?`).all(scopeVal);
  const existing = new Map(existingRows.map((r) => [r.id, r.text]));

  const toDelete = [];
  for (const id of existing.keys()) {
    if (!wanted.has(id)) toDelete.push(id);
  }

  const toUpsert = [];
  let added = 0;
  let updated = 0;
  for (const [id, text] of wanted) {
    const prev = existing.get(id);
    if (prev === undefined) {
      toUpsert.push({ id, text });
      added++;
    } else if (prev !== text) {
      toUpsert.push({ id, text });
      updated++;
    }
  }

  const vecs = toUpsert.length
    ? await embed(toUpsert.map((item) => formatEmbeddingPassage(item.text, config.model)))
    : [];

  const delStmt = db.prepare(`DELETE FROM ${table} WHERE ${scopeCol} = ? AND ${idCol} = ?`);
  const upsertStmt = db.prepare(
    `INSERT INTO ${table} (${scopeCol}, ${idCol}, text, vec) VALUES (?, ?, ?, ?) ON CONFLICT(${scopeCol}, ${idCol}) DO UPDATE SET text = excluded.text, vec = excluded.vec`,
  );

  db.exec("BEGIN");
  try {
    for (const id of toDelete) delStmt.run(scopeVal, id);
    for (let i = 0; i < toUpsert.length; i++) {
      upsertStmt.run(scopeVal, toUpsert[i].id, toUpsert[i].text, packVector(vecs[i]));
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback error if transaction already closed.
    }
    throw err;
  }

  const removed = toDelete.length;
  if (removed || updated) scrub();
  else lockFiles();
  return { added, updated, removed, total: wanted.size };
}

async function searchVectorTable(kind, scopeVal, query, limit, thresholdOverride) {
  await prepare();
  const { table, scopeCol, idCol } = TABLES[kind];
  const formatted = formatEmbeddingQuery(String(query ?? ""), config.model);
  if (!formatted) return [];
  const qVec = (await embed([formatted]))[0];
  if (!qVec?.length) return [];
  const rows = db.prepare(`SELECT ${idCol} AS id, vec FROM ${table} WHERE ${scopeCol} = ?`).all(scopeVal);
  const threshold =
    typeof thresholdOverride === "number" && Number.isFinite(thresholdOverride)
      ? Math.max(0, Math.min(1, thresholdOverride))
      : typeof config.threshold === "number"
        ? config.threshold
        : 0.1;
  const scored = [];
  for (const row of rows) {
    const score = calibrateEmbeddingScore(dotScore(qVec, row.vec), config.model);
    if (score >= threshold) scored.push({ id: row.id, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, Number(limit) || 10));
}

serveWorker({
  prepare,
  async sync({ userId, notes }) {
    return syncVectorTable("notes", userId, notes);
  },

  async search({ userId, query, limit }) {
    const hits = await searchVectorTable("notes", userId, query, limit);
    return hits.map(({ id, score }) => ({ noteId: id, score }));
  },

  async clear({ userId }) {
    await prepare();
    db.prepare("DELETE FROM notes_vectors WHERE user_id = ?").run(userId);
    scrub();
    return { total: 0 };
  },

  async syncCatalog({ namespace, items }) {
    const ns = String(namespace ?? "").trim();
    if (!ns) throw new Error("Catalog namespace is required");
    return syncVectorTable("catalog", ns, Array.isArray(items) ? items : []);
  },

  async searchCatalog({ namespace, query, limit, threshold }) {
    const ns = String(namespace ?? "").trim();
    if (!ns) return [];
    return searchVectorTable("catalog", ns, query, limit, threshold);
  },

  async clearCatalog({ namespace }) {
    await prepare();
    const ns = String(namespace ?? "").trim();
    if (!ns) return { total: 0 };
    db.prepare("DELETE FROM catalog_vectors WHERE namespace = ?").run(ns);
    scrub();
    return { total: 0 };
  },
});
