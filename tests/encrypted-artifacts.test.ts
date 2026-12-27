import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { archiveToolOutput, clearContextArchive, deleteArchivedChat, listArchivedEntries, searchArchivedOutputs } from "../server/engine/context-archive.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { projectRoutes } from "../server/routes/projects.ts";
import { openAudioFile, writeAudioFile } from "../server/store/audio.ts";
import { chatFilePath, readChatFile, resolveEmailAttachments, storeChatFile } from "../server/store/chat-files.ts";
import { _reloadFromDiskForTest, DATA_DIR, flush, LOCAL_USER, user } from "../server/store/db.ts";
import { exportUserDataZip } from "../server/store/data-transfer.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import { seal, setSealingKey, SEAL_OVERHEAD } from "../server/store/sealed.ts";
import { verifyArchive } from "../server/store/sealed-archive.ts";
import { readBlob, writeBlob } from "../server/store/sealed-blobs.ts";
import { readZipArchive } from "../server/store/zip-archive.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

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

test("a file keeps its bytes until its deletion is saved", async t => {
  t.after(() => _setWritePrivateHooksForTest(null));
  const chatId = "deletions", projectId = "prj_deletions";
  const setup = user(LOCAL_USER);
  setup.settings.notes = { provider: "obsidian" };
  setup.projects.push({ id: projectId, name: "Fixture", description: "", instructions: "", personality: null, tint: "sage", createdAt: 1, updatedAt: 1 });
  setup.chats.push({ id: chatId, title: "Fixture", projectId, createdAt: 1, updatedAt: 1, model: null,
    pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" });
  const payload = Buffer.from(marker);
  const add = () => {
    const state = user(LOCAL_USER);
    const file = storeChatFile(state, chatId, "fixture.txt", "text/plain", payload, "upload");
    const id = "art_" + randomBytes(8).toString("hex");
    const audio = writeAudioFile(id, "mp3", payload);
    state.artifacts.push({ id, chatId, projectId, kind: "audio", title: "Fixture", createdAt: 1,
      audio: { seconds: 1, bytes: payload.length, format: "mp3", transcript: [] } });
    flush();
    return { ids: [file.id, id], paths: [chatFilePath(file.id), audio] };
  };
  const post = (ids: string[]) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) });
  const ways: ((ids: string[]) => Promise<number[]>)[] = [
    ids => Promise.all(ids.map(async id => (await artifactRoutes.request("/artifacts/" + id, { method: "DELETE" })).status)),
    async ids => [(await artifactRoutes.request("/artifacts/batch-delete", post(ids))).status],
    async () => [(await projectRoutes.request("/projects/" + projectId, { method: "DELETE" })).status],
  ];
  const failSaves = () => _setWritePrivateHooksForTest({ onFileFsync: path => {
    if (path === join(DATA_DIR, "state.enc")) throw new Error("Disk full");
  } });

  const stuck = add();
  const restore = rejectReplacement(stuck.paths[0]!);
  const batch = async () => (await artifactRoutes.request("/artifacts/batch-delete", post(stuck.ids))).json();
  assert.deepEqual(await batch(), { ok: false, deletedIds: [stuck.ids[1]], failedIds: [stuck.ids[0]] });
  restore();
  assert.deepEqual(await batch(), { ok: true, deletedIds: stuck.ids, failedIds: [] });
  assert.deepEqual(stuck.paths.map(path => existsSync(path)), [false, false]);

  for (const remove of ways) {
    const { ids, paths } = add();
    failSaves();
    assert.ok((await remove(ids)).every(status => status === 500));
    assert.deepEqual(paths.map(path => existsSync(path)), [true, true]);

    // After a restart the saved profile still names both, and both are there.
    _setWritePrivateHooksForTest(null);
    _reloadFromDiskForTest();
    assert.ok(ids.every(id => user(LOCAL_USER).artifacts.some(artifact => artifact.id === id)));
    const { zip } = await exportUserDataZip(LOCAL_USER);
    const entries = readZipArchive(zip, { maxEntries: 100, maxEntryBytes: 2 ** 22, maxZipBytes: 2 ** 23, maxTotalUncompressedBytes: 2 ** 23 });
    assert.deepEqual(entries.find(e => e.path === "files/" + ids[0])?.data, payload);
    assert.deepEqual(entries.find(e => e.path === `audio/${ids[1]}.mp3`)?.data, payload);

    // Without a restart, trying again finishes the removal.
    failSaves();
    await remove(ids);
    _setWritePrivateHooksForTest(null);
    assert.ok((await remove(ids)).every(status => status === 200));
    assert.deepEqual(paths.map(path => existsSync(path)), [false, false]);
  }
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

test("the tool archive keeps the order of its parts, separates chats and is encrypted after a restart", t => {
  t.after(clearContextArchive);
  const first = archiveToolOutput({ chatId: "chat", toolName: "fixture", text: marker + " first\n" + "x".repeat(9000) + "\nsecond" });
  assert.match(searchArchivedOutputs({ chatId: "chat", id: first.id }).matches[0]!.text, new RegExp(marker + " first"));
  assert.equal(searchArchivedOutputs({ chatId: "other", query: marker }).matches.length, 0);
  verifyArchive(DATA_DIR);

  const next = archiveToolOutput({ chatId: "chat", toolName: "fixture", text: marker.repeat(500) });
  setSealingKey(randomBytes(32));
  assert.throws(() => listArchivedEntries("chat"));
  assert.throws(() => verifyArchive(DATA_DIR));
  setSealingKey(key);
  assert.deepEqual(new Set(listArchivedEntries("chat").map(entry => entry.id)), new Set([first.id, next.id]));
  assert.ok(searchArchivedOutputs({ chatId: "chat", query: marker }).matches.length);
  const encrypted = join(DATA_DIR, "context-archive");
  for (const name of readdirSync(encrypted)) {
    assert.match(name, /\.enc$/);
    assert.equal(readFileSync(join(encrypted, name)).includes(marker), false);
  }
  writeFileSync(join(encrypted, "archive.sqlite"), "not ours");
  assert.throws(() => verifyArchive(DATA_DIR), /Invalid tool archive/);
  rmSync(join(encrypted, "archive.sqlite"));
  deleteArchivedChat("chat");
  assert.equal(listArchivedEntries("chat").length, 0);
  assert.deepEqual(readdirSync(encrypted), []);
});
