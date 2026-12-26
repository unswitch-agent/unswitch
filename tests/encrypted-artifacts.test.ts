import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { archiveToolOutput, clearContextArchive, deleteArchivedChat, listArchivedEntries, searchArchivedOutputs } from "../server/engine/context-archive.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { openAudioFile, writeAudioFile } from "../server/store/audio.ts";
import { chatFilePath, readChatFile, resolveEmailAttachments, storeChatFile } from "../server/store/chat-files.ts";
import { DATA_DIR, LOCAL_USER, user } from "../server/store/db.ts";
import { exportUserDataZip } from "../server/store/data-transfer.ts";
import { decryptRecord, seal, setSealingKey, SEAL_OVERHEAD, subkey } from "../server/store/sealed.ts";
import { migrateRuntimeLogs } from "../server/store/profile-logs.ts";
import { PROFILE } from "../server/store/profile-files.ts";
import { migrateArchive, verifyArchive } from "../server/store/sealed-archive.ts";
import { readBlob, writeBlob } from "../server/store/sealed-blobs.ts";
import { readZipArchive } from "../server/store/zip-archive.ts";

const marker = "SYNTHETIC-CONTENT-91674";
const chunk = 256 * 1024;
const key = randomBytes(32);
setSealingKey(key);
writeFileSync(join(DATA_DIR, "state.enc"), seal("state", "main", Buffer.from('{"version":2,"users":{}}')));

test("encrypted blobs preserve connector bytes, downloads, export, and cross-chunk range playback", async () => {
  const state = user(LOCAL_USER);
  const chatId = "fixture";
  state.chats.push({ id: chatId, title: "Fixture", projectId: null, createdAt: 1, updatedAt: 1, model: null,
    pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" });
  state.settings.notes = { provider: "obsidian" };
  const payload = Buffer.from(marker.repeat(24000));
  const artifact = storeChatFile(state, chatId, "fixture.txt", "text/plain", payload, "upload");
  const id = "art_abcdef1234567890";
  const file = writeAudioFile(id, "mp3", payload);
  state.artifacts.push({ id, chatId, kind: "audio", title: "Fixture", createdAt: 1,
    audio: { seconds: 30, bytes: payload.length, format: "mp3", transcript: [] } });

  for (const path of [file, chatFilePath(artifact.id)]) assert.equal(readFileSync(path).includes(marker), false);
  assert.deepEqual(readChatFile(artifact.id), payload);
  for (const item of resolveEmailAttachments(LOCAL_USER, chatId, [artifact.id, id])) {
    assert.deepEqual(item.readBytes(), payload);
    assert.equal(item.bytes, payload.length);
  }

  const download = await artifactRoutes.request(`/artifacts/${artifact.id}/download`, { method: "POST" });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("Content-Length"), String(payload.length));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), payload);

  const range = (range: string) => artifactRoutes.request(`/artifacts/${id}/audio`, { headers: { Range: range } });
  const start = chunk - 5;
  const end = chunk + 12;
  const partial = await range(`bytes=${start}-${end}`);
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("Content-Range"), `bytes ${start}-${end}/${payload.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), payload.subarray(start, end + 1));
  const suffix = await range("bytes=-18");
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), payload.subarray(-18));
  assert.equal((await range(`bytes=${payload.length}-`)).status, 416);

  const { zip } = await exportUserDataZip(LOCAL_USER);
  const entries = readZipArchive(zip, { maxEntries: 100, maxEntryBytes: 2 ** 22, maxZipBytes: 2 ** 23, maxTotalUncompressedBytes: 2 ** 23 });
  assert.deepEqual(entries.find(e => e.path === "files/" + artifact.id)?.data, payload);
  assert.deepEqual(entries.find(e => e.path === `audio/${id}.mp3`)?.data, payload);

  const old = readFileSync(file);
  writeAudioFile(id, "mp3", payload);
  const mixed = readFileSync(file);
  const chunkStart = 24 + SEAL_OVERHEAD;
  old.copy(mixed, chunkStart, chunkStart, chunkStart + chunk + SEAL_OVERHEAD);
  writeFileSync(file, mixed);
  await assert.rejects((await range("bytes=0-4")).arrayBuffer());
  assert.deepEqual(Buffer.from(await (await range("bytes=-1")).arrayBuffer()), payload.subarray(-1));
  writeFileSync(file, old.subarray(0, -1));
  assert.throws(() => openAudioFile(id, "mp3"));
  writeFileSync(file, old);
});

test("blob creation cannot replace another file, swap identities, or accept an unsealed payload", () => {
  const file = join(DATA_DIR, "sample");
  writeBlob(file, "a", Buffer.alloc(0), { exclusive: true });
  assert.equal(readBlob(file, "a").length, 0);
  assert.throws(() => writeBlob(file, "a", Buffer.from(marker), { exclusive: true }));
  assert.equal(readBlob(file, "a").length, 0);
  assert.throws(() => readBlob(file, "b"));
  writeFileSync(file, marker.repeat(12));
  assert.throws(() => readBlob(file, "a"));
});

test("legacy archive conversion preserves committed WAL-only rows and FTS order, with encrypted writes and search after restart", t => {
  const source = mkdtempSync(join(DATA_DIR, "legacy-"));
  const scratch = mkdtempSync(join(DATA_DIR, "fixture-"));
  const dir = join(source, "context-archive");
  mkdirSync(dir);
  const path = join(scratch, "archive.sqlite");
  const db = new DatabaseSync(path);
  t.after(clearContextArchive);
  try {
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE entries(id TEXT PRIMARY KEY, chat_id TEXT, tool_name TEXT, source TEXT, char_count INTEGER, chunk_count INTEGER, created_at INTEGER);
      CREATE VIRTUAL TABLE chunks_fts USING fts5(entry_id UNINDEXED, chat_id UNINDEXED, chunk_index UNINDEXED, content);
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO entries VALUES ('ctx_fixture','chat','fixture','fixture',128,2,1);
      INSERT INTO chunks_fts VALUES ('ctx_fixture','chat',1,'second');
    `);
    db.prepare("INSERT INTO chunks_fts VALUES ('ctx_fixture','chat',0,?)").run(marker);
    for (const file of readdirSync(scratch)) copyFileSync(join(scratch,file),join(dir,file));
  } finally { db.close(); }
  const legacy = join(dir, "archive.sqlite");
  assert.equal(readFileSync(legacy).includes(marker), false);
  const wal = readFileSync(legacy + "-wal");
  assert.ok(wal.includes(marker));
  migrateArchive(source, DATA_DIR);
  verifyArchive(DATA_DIR);
  assert.deepEqual(readFileSync(legacy + "-wal"), wal);
  assert.deepEqual(searchArchivedOutputs({ chatId: "chat", id: "ctx_fixture" }).matches.map(m => m.text), [marker, "second"]);
  assert.equal(searchArchivedOutputs({ chatId: "other", query: marker }).matches.length, 0);

  const next = archiveToolOutput({ chatId: "chat", toolName: "fixture", text: marker.repeat(500) });
  setSealingKey(randomBytes(32));
  assert.throws(() => listArchivedEntries("chat"));
  setSealingKey(key);
  assert.equal(listArchivedEntries("chat")[0]?.id, next.id);
  assert.ok(searchArchivedOutputs({ chatId: "chat", query: marker }).matches.length);
  const encrypted = join(DATA_DIR, "context-archive");
  for (const name of readdirSync(encrypted)) {
    assert.match(name, /\.enc$/);
    assert.equal(readFileSync(join(encrypted, name)).includes(marker), false);
  }
  deleteArchivedChat("chat");
  assert.equal(listArchivedEntries("chat").length, 0);
  assert.deepEqual(readdirSync(encrypted), []);
});

test("archive migration rejects unsafe sidecars and missing legacy chunks", () => {
  const source = mkdtempSync(join(DATA_DIR, "damaged-"));
  const stage = mkdtempSync(join(DATA_DIR, "stage-"));
  const dir = join(source, "context-archive");
  mkdirSync(dir);
  const file = join(dir, "archive.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE entries(id TEXT PRIMARY KEY, chat_id TEXT, tool_name TEXT, source TEXT, char_count INTEGER, chunk_count INTEGER, created_at INTEGER);
      CREATE VIRTUAL TABLE chunks_fts USING fts5(entry_id UNINDEXED, chat_id UNINDEXED, chunk_index UNINDEXED, content);
      INSERT INTO entries VALUES ('ctx_fixture','chat','fixture','fixture',123,1,1);`);
  } finally { db.close(); }
  assert.throws(() => migrateArchive(source,stage), /Invalid tool archive/);
  if (process.platform !== "win32") {
    symlinkSync(file, file + "-wal");
    assert.throws(() => migrateArchive(source,stage), /Invalid tool archive/);
  }
});

test("retire only verified legacy Unswitch logs, leaving other files and the active launcher intact", () => {
  const dir = realpathSync(mkdtempSync(join(DATA_DIR, "log-fixture-")));
  const logs = join(dir, "logs");
  const target = join(dir, PROFILE, "logs");
  const env = { UNSWITCH_LOG_DIR: logs };
  mkdirSync(logs);
  mkdirSync(join(dir, PROFILE), { recursive: true });
  const file = join(logs, "runtime.log");
  const bytes = Buffer.from("[launcher] starting runtime on port 8888\n" + marker);
  writeFileSync(file, bytes);
  writeFileSync(join(logs, "runtime.log.1"), marker);
  writeFileSync(join(logs, "launcher.log"), "status");
  writeFileSync(join(logs, "other"), bytes);
  linkSync(join(logs, "other"), join(logs, "runtime.log.3"));
  if (process.platform !== "win32") symlinkSync(join(logs, "other"), join(logs, "runtime.log.4"));
  migrateRuntimeLogs(dir, key, env);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(join(logs, "runtime.log.1"), "utf8"), marker);
  assert.equal(readFileSync(join(logs, "launcher.log"), "utf8"), "status");
  assert.deepEqual(readFileSync(join(logs, "other")), bytes);
  const names = readdirSync(target);
  assert.equal(names.length, 1);
  const id = names[0]!;
  const saved = readFileSync(join(target, id));
  assert.equal(saved.includes(marker), false);
  assert.deepEqual(decryptRecord(subkey(key, "legacy-logs"), "log", id, saved), bytes);
  writeFileSync(file, bytes);
  writeFileSync(join(target, id), saved.subarray(0, -1));
  assert.throws(() => migrateRuntimeLogs(dir, key, env));
  assert.deepEqual(readFileSync(file), bytes);
});
