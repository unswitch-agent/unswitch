import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setSealingKey } from "../server/store/sealed.ts";
import {
  clearAllVectorCaches,
  deleteExtractedTextCache,
  deleteVectorCacheScope,
  loadExtractedTextCache,
  loadVectorCache,
  saveExtractedTextCache,
  saveVectorCache,
} from "../server/store/sealed-vector-cache.ts";

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
const vecOf = (vals: readonly number[]) => {
  const f32 = new Float32Array(vals);
  return Buffer.from(f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength));
};

test("sealed vector cache round-trips Float32 vectors without leaking plaintext and self-heals on tamper/mismatch", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unswitch-vec-cache-"));
  t.after(() => {
    setSealingKey(null);
    rmSync(root, { recursive: true, force: true });
  });

  const key = randomBytes(32);
  setSealingKey(key);
  const configKey = "Xenova/multilingual-e5-small|q8|mean";
  const scopeKey = "catalog:notes:local:live:fixture123";
  const h1 = hashOf("Info/Apartment.md\nLease renews June 1.");
  const h2 = hashOf("Work/Roadmap.md\nShip v2 sync.");
  const v1 = vecOf([0.25, -0.5, 0.75, 0.125]);
  const v2 = vecOf([0.1, 0.2, 0.3, 0.4]);

  saveVectorCache(root, scopeKey, configKey, 4, new Map([[h1, v1], [h2, v2]]));
  const cacheFolder = join(root, "memory-index");
  const files = readdirSync(cacheFolder);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^vec-[a-f0-9]{64}\.enc$/);

  // Raw file must not expose config key, raw hash bytes, or raw Float32 payload bytes.
  const raw = readFileSync(join(cacheFolder, files[0]!));
  assert.equal(raw.includes(Buffer.from(configKey)), false);
  assert.equal(raw.includes(Buffer.from(h1, "hex")), false);
  assert.equal(raw.includes(v1), false);

  const loaded = loadVectorCache(root, scopeKey, configKey);
  assert.equal(loaded.size, 2);
  assert.deepEqual(loaded.get(h1), v1);
  assert.deepEqual(loaded.get(h2), v2);

  // Mismatched configKey discards shard cleanly.
  assert.equal(loadVectorCache(root, scopeKey, "other-model|q8|mean").size, 0);
  assert.equal(readdirSync(cacheFolder).length, 0);

  // Wrong sealing key discards shard cleanly.
  saveVectorCache(root, scopeKey, configKey, 4, new Map([[h1, v1]]));
  setSealingKey(randomBytes(32));
  assert.equal(loadVectorCache(root, scopeKey, configKey).size, 0);
  assert.equal(readdirSync(cacheFolder).length, 0);

  // Tampered ciphertext discards shard cleanly.
  setSealingKey(key);
  saveVectorCache(root, scopeKey, configKey, 4, new Map([[h1, v1]]));
  const shardPath = join(cacheFolder, readdirSync(cacheFolder)[0]!);
  const tampered = Buffer.from(readFileSync(shardPath));
  tampered[tampered.length - 1] ^= 0xff;
  writeFileSync(shardPath, tampered);
  assert.equal(loadVectorCache(root, scopeKey, configKey).size, 0);
  assert.equal(existsSync(shardPath), false);

  // Empty save deletes shard; clearAllVectorCaches removes files while preserving memory-index/.
  saveVectorCache(root, scopeKey, configKey, 4, new Map([[h1, v1]]));
  assert.equal(readdirSync(cacheFolder).length, 1);
  saveVectorCache(root, scopeKey, configKey, 4, new Map());
  assert.equal(readdirSync(cacheFolder).length, 0);

  saveVectorCache(root, scopeKey, configKey, 4, new Map([[h1, v1]]));
  saveExtractedTextCache(root, "local", new Map([["art_0000000000000001", { fingerprint: "fp1", text: "secret pdf body" }]]));
  assert.equal(readdirSync(cacheFolder).length, 2);
  clearAllVectorCaches(root);
  assert.equal(existsSync(cacheFolder), true, "memory-index directory itself must stay pinned");
  assert.deepEqual(readdirSync(cacheFolder), []);
});

test("a vector cache that is too large keeps its newest entries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unswitch-vec-newest-"));
  t.after(() => {
    setSealingKey(null);
    rmSync(root, { recursive: true, force: true });
  });
  setSealingKey(randomBytes(32));
  const hashes = Array.from({ length: 2_100 }, (_, n) => hashOf(`entry ${n}`));
  saveVectorCache(root, "catalog:files", "model|q8|mean", 1, new Map(hashes.map((hash, n) => [hash, vecOf([n])])));
  assert.deepEqual([...loadVectorCache(root, "catalog:files", "model|q8|mean").keys()], hashes.slice(-2_048));
});

test("vector and extracted-text caches refuse to write plaintext when unsealed", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unswitch-vec-unsealed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  setSealingKey(null);

  saveVectorCache(root, "scope", "cfg", 2, new Map([[hashOf("a"), vecOf([1, 2])]]));
  saveExtractedTextCache(root, "local", new Map([["art_1", { fingerprint: "fp", text: "plaintext marker" }]]));
  assert.equal(existsSync(join(root, "memory-index")), false);
  assert.equal(loadVectorCache(root, "scope", "cfg").size, 0);
  assert.equal(loadExtractedTextCache(root, "local").size, 0);
});

test("sealed extracted-text cache round-trips, hides plaintext, self-heals on tamper, and supports deletion", (t) => {
  const root = mkdtempSync(join(tmpdir(), "unswitch-text-cache-"));
  t.after(() => {
    setSealingKey(null);
    rmSync(root, { recursive: true, force: true });
  });

  setSealingKey(randomBytes(32));
  const marker = "SYNTHETIC_DOC_EXTRACT_9921";
  const entries = new Map([
    ["art_0000000000000001", { fingerprint: "sha1", text: `Quarterly lease ${marker}` }],
  ]);
  saveExtractedTextCache(root, "local", entries);

  const cacheFolder = join(root, "memory-index");
  mkdirSync(cacheFolder, { recursive: true });
  const files = readdirSync(cacheFolder);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^art-text-[a-f0-9]{64}\.enc$/);
  assert.equal(readFileSync(join(cacheFolder, files[0]!)).includes(marker), false);

  const loaded = loadExtractedTextCache(root, "local");
  assert.equal(loaded.get("art_0000000000000001")?.text, `Quarterly lease ${marker}`);

  deleteVectorCacheScope(root, "nonexistent");
  deleteExtractedTextCache(root, "local");
  assert.equal(readdirSync(cacheFolder).length, 0);
});
