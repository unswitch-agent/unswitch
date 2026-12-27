import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { TOOLS } from "../server/tools/index.ts";
import { archiveToolOutput, clearContextArchive, deleteArchivedChat, listArchivedEntries, searchArchivedOutputs } from "../server/engine/context-archive.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { openAudioFile, writeAudioFile } from "../server/store/audio.ts";
import { chatFilePath, readChatFile, resolveEmailAttachments, storeChatFile } from "../server/store/chat-files.ts";
import { DATA_DIR, LOCAL_USER, user } from "../server/store/db.ts";
import { exportUserDataZip } from "../server/store/data-transfer.ts";
import { seal, setSealingKey, SEAL_OVERHEAD } from "../server/store/sealed.ts";
import { verifyArchive } from "../server/store/sealed-archive.ts";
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

test("reading one saved output opens only that output, and naming its source opens none", t => {
  t.after(clearContextArchive);
  const ctx = (chatId: string) => ({ userId: LOCAL_USER, chatId, chatTitle: "Test", projectId: null, memoryAllowed: false });
  const tool = TOOLS.find(spec => spec.name === "search_tool_output")!;
  const save = (chatId: string, source: string, word: string) =>
    archiveToolOutput({ chatId, toolName: "fixture", source, text: `${word} start\n` + "x ".repeat(5000) + `\n${word} end` }).id;
  const mail = save("mixed", "gmail", "orchard");
  save("mixed", "calendar", "lantern");
  save("mixed", "attachment", "harbor");
  save("plain", "notes", "orchard");
  save("plain", "notes", "lantern");

  const open = fs.openSync;
  let opened = 0;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (/-[0-9a-f]{64}\.enc$/.test(String(args[0]))) opened++;
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const count = <T>(work: () => T) => { opened = 0; const result = work(); return { result, opened }; };

  const page = count(() => searchArchivedOutputs({ chatId: "mixed", id: mail }));
  assert.match(page.result.matches[0]!.text, /^orchard start/);
  assert.equal(page.result.totalEntries, 3);
  assert.equal(page.opened, 1);
  const last = page.result.matches[0]!.chunkCount - 1;
  assert.match(searchArchivedOutputs({ chatId: "mixed", id: mail, offset: last }).matches[0]!.text, /orchard end$/);
  assert.deepEqual(searchArchivedOutputs({ chatId: "plain", id: mail }), { matches: [], totalEntries: 2 });

  const labels = (chatId: string, args: object) => count(() => tool.sources!(args, ctx(chatId)));
  assert.deepEqual(labels("mixed", { id: mail, offset: 2 }), { result: ["gmail"], opened: 0 });
  assert.deepEqual(labels("plain", { query: "lantern" }), { result: ["notes"], opened: 0 });
  assert.deepEqual(labels("plain", { id: mail }), { result: ["search_tool_output"], opened: 0 });
  // Only a search can say which of several sources matched. The same call asks again and does not repeat it.
  assert.deepEqual(labels("mixed", { query: "harbor" }), { result: ["attachment"], opened: 3 });
  assert.deepEqual(labels("mixed", { query: "harbor" }), { result: ["attachment"], opened: 0 });
  save("mixed", "notes", "harbor");
  assert.deepEqual(new Set(labels("mixed", { query: "harbor" }).result), new Set(["attachment", "notes"]), "a newer output is included");
});
