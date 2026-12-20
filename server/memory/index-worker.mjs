// Vector search worker. Holds local SQLite Float32 cosine vector indexes over notes and
// skill/plugin catalogs in its own process — direct better-sqlite3 + local ONNX embeddings.
// Uses the shared network fence and IPC runtime from server/workers/runtime.mjs.

import { createHash } from "node:crypto";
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

async function prepare() {
  if (db) return { dims };

  await ensureModel(config.cacheDir, config.model, { allowDownload: false });

  extractor = await pipeline("feature-extraction", config.model, {
    dtype: config.dtype,
    device: "cpu",
    session_options: { enableCpuMemArena: false, enableMemPattern: false },
  });
  sendToHost({ type: "loaded" });

  dims = (await embed([formatEmbeddingPassage("warm up", config.model)]))[0].length;

  // Derived plaintext and embeddings live only as long as this worker.
  try {
    const { default: Database } = await import("better-sqlite3");
    db = new Database(":memory:");
  } catch {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(":memory:");
  }
  db.exec(`
    PRAGMA temp_store = MEMORY;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS notes_vectors (
      user_id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      vec BLOB NOT NULL,
      PRIMARY KEY (user_id, note_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_vectors (
      namespace TEXT NOT NULL,
      item_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      vec BLOB NOT NULL,
      PRIMARY KEY (namespace, item_id)
    );
  `);
  return { dims };
}

const TABLES = {
  notes: { table: "notes_vectors", scopeCol: "user_id", idCol: "note_id" },
  catalog: { table: "catalog_vectors", scopeCol: "namespace", idCol: "item_id" },
};

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function itemHash(item) {
  if (typeof item.hash === "string" && SHA256_HEX_RE.test(item.hash)) return item.hash;
  return createHash("sha256").update(String(item.text ?? "")).digest("hex");
}

function decodeCachedVec(b64, expectedBytes) {
  if (typeof b64 !== "string" || !b64) return null;
  try {
    const buf = Buffer.from(b64, "base64");
    return buf.byteLength === expectedBytes ? buf : null;
  } catch {
    return null;
  }
}

async function syncVectorTable(kind, scopeVal, items) {
  await prepare();
  const { table, scopeCol, idCol } = TABLES[kind];
  const expectedBytes = dims * 4;
  const wanted = new Map();
  for (const item of items) {
    const id = String(item.id);
    wanted.set(id, {
      id,
      hash: itemHash(item),
      text: typeof item.text === "string" ? item.text : undefined,
      vec: decodeCachedVec(item.vec, expectedBytes),
    });
  }
  const existingRows = db.prepare(`SELECT ${idCol} AS id, hash FROM ${table} WHERE ${scopeCol} = ?`).all(scopeVal);
  const existing = new Map(existingRows.map((r) => [r.id, r.hash]));

  const toDelete = [];
  for (const id of existing.keys()) {
    if (!wanted.has(id)) toDelete.push(id);
  }

  const toHydrate = [];
  const toEmbed = [];
  const uniqueEmbedText = new Map();
  let added = 0;
  let updated = 0;
  for (const [id, entry] of wanted) {
    const prev = existing.get(id);
    if (prev === entry.hash) continue;
    if (prev === undefined) added++;
    else updated++;
    if (entry.vec) {
      toHydrate.push({ id, hash: entry.hash, vec: entry.vec });
    } else if (entry.text !== undefined) {
      toEmbed.push({ id, hash: entry.hash });
      if (!uniqueEmbedText.has(entry.hash)) uniqueEmbedText.set(entry.hash, entry.text);
    }
  }

  const uniqueHashes = [...uniqueEmbedText.keys()];
  const uniqueVecs = uniqueHashes.length
    ? await embed(uniqueHashes.map((h) => formatEmbeddingPassage(uniqueEmbedText.get(h), config.model)))
    : [];
  const embeddedByHash = new Map();
  const computed = [];
  for (let i = 0; i < uniqueHashes.length; i++) {
    const packed = packVector(uniqueVecs[i]);
    embeddedByHash.set(uniqueHashes[i], packed);
    computed.push({ hash: uniqueHashes[i], vec: packed.toString("base64") });
  }

  const delStmt = db.prepare(`DELETE FROM ${table} WHERE ${scopeCol} = ? AND ${idCol} = ?`);
  const upsertStmt = db.prepare(
    `INSERT INTO ${table} (${scopeCol}, ${idCol}, hash, vec) VALUES (?, ?, ?, ?) ON CONFLICT(${scopeCol}, ${idCol}) DO UPDATE SET hash = excluded.hash, vec = excluded.vec`,
  );

  db.exec("BEGIN");
  try {
    for (const id of toDelete) delStmt.run(scopeVal, id);
    for (const row of toHydrate) {
      upsertStmt.run(scopeVal, row.id, row.hash, row.vec);
    }
    for (const row of toEmbed) {
      const vec = embeddedByHash.get(row.hash);
      if (vec) upsertStmt.run(scopeVal, row.id, row.hash, vec);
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
  return {
    added,
    updated,
    removed,
    total: wanted.size,
    dims,
    hydrated: toHydrate.length,
    embedded: uniqueHashes.length,
    computed,
  };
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
    return { total: 0 };
  },
});
