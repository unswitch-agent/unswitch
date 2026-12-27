// Only synthetic ZIP input and a disposable store. No providers, sockets or live worker required.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { beforeEach, test } from "node:test";
import { alwaysNotes } from "../server/memory/store.ts";
import { runScheduledTaskNow, tickSchedules } from "../server/schedules/runner.ts";
import { updateSchedule } from "../server/schedules/store.ts";
import { chatFilePath } from "../server/store/chat-files.ts";
import { DataTransferError, EXPORT_ARCHIVE_FORMAT, EXPORT_ARCHIVE_VERSION, exportUserDataZip, importUserDataZip } from "../server/store/data-transfer.ts";
import { _reloadFromDiskForTest, flush, LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import { writeZipArchive } from "../server/store/zip-archive.ts";

const uid = LOCAL_USER;
const archive = (documents: Record<string, unknown>, counts?: Record<string, number>) => writeZipArchive([
  { path: "manifest.json", data: JSON.stringify({ format: EXPORT_ARCHIVE_FORMAT, version: EXPORT_ARCHIVE_VERSION, counts }) },
  ...Object.entries(documents).map(([name, value]) => ({ path: "data/" + name + ".json", data: JSON.stringify(value) })),
]);
const projects = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: "prj_fixture_" + i, name: "Project " + i, description: "", instructions: "", tint: "sage" as const,
  createdAt: 100 + i, updatedAt: 100 + i, personality: null,
}));
const history = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: "msg_fixture_" + i, chatId: "chat_fixture", role: "user" as const, text: "Message " + i, createdAt: 100 + i,
}));
const schedule = {
  name: "Morning status", prompt: "Check https://status.example.test/ for updates.",
  model: { provider: "openrouter", id: "fixture-retired-model" }, schedule: { kind: "daily" as const, time: "08:00" },
  enabled: true, projectId: null, createdBy: "user", needsImportReview: false, approvedUrls: ["https://status.example.test/"],
};
beforeEach(() => { resetUser(uid); flush(); });

test("round trips the boundary without trimming newest messages or widening memory scope", async () => {
  for (const n of [499, 500]) {
    resetUser(uid);
    const projectId = "prj_fixture_" + (n - 1);
    const messages = history(n + 4500);
    const input = archive({
      projects: { projects: projects(n) },
      chats: { chats: [{ id: "chat_fixture", title: "Example", projectId }], messages: { chat_fixture: messages } },
      memory: { memories: [{ text: "Office walls are green.", scope: "project", projectId, always: true }] },
    });
    await importUserDataZip(uid, input);
    const { zip } = await exportUserDataZip(uid);
    resetUser(uid);
    const summary = await importUserDataZip(uid, zip);
    _reloadFromDiskForTest();
    const state = user(uid);
    assert.equal(summary.projects, n);
    assert.equal(state.projects.length, n);
    assert.equal(state.messages.chat_fixture?.length, messages.length);
    assert.equal(state.messages.chat_fixture?.at(-1)?.text, messages.at(-1)?.text);
    assert.equal(alwaysNotes(uid, projectId).length, 0);
    assert.equal(state.memories[0]?.projectId, projectId);
    assert.equal(state.memories[0]?.outdated, true);
    assert.deepEqual(alwaysNotes(uid, "prj_fixture_0"), []);
    assert.deepEqual(alwaysNotes(uid), []);
  }
});

test("rejects over-budget archives and exports rather than silently truncating collections", async () => {
  const tooLarge = (e: unknown) => e instanceof DataTransferError && e.status === 413;
  await assert.rejects(importUserDataZip(uid, archive({ projects: { projects: projects(501) } })), tooLarge);
  await assert.rejects(importUserDataZip(uid, archive({
    chats: { chats: [{ id: "chat_fixture" }], messages: { chat_fixture: history(5001) } },
  })), tooLarge);
  await assert.rejects(importUserDataZip(uid, archive({ projects: { projects: projects(1) } }, { projects: 2 })), /manifest/);
  assert.deepEqual(user(uid).projects, []);
  assert.deepEqual(user(uid).chats, []);
  user(uid).projects = projects(501);
  await assert.rejects(exportUserDataZip(uid), tooLarge);
  user(uid).projects = [];
  user(uid).messages.chat_fixture = history(5001);
  await assert.rejects(exportUserDataZip(uid), tooLarge);
});

test("unmapped saved and suggested memories cannot be restored as personal", async () => {
  for (const collection of ["memories", "suggestions"]) {
    for (const projectId of [undefined, "prj_missing"]) {
      await assert.rejects(importUserDataZip(uid, archive({
        projects: { projects: projects(1) },
        memory: { [collection]: [{ text: "Office walls are blue.", scope: "project", projectId, always: true }] },
      })), /matching project/);
      assert.deepEqual(user(uid).projects, []);
      assert.deepEqual(user(uid).memories, []);
      assert.deepEqual(user(uid).memorySuggestions, []);
    }
  }
});

test("unmapped chats and malformed history reject the entire archive", async () => {
  for (const chats of [
    { chats: [{ id: "chat_fixture", projectId: "prj_missing" }] },
    { chats: [{ id: "chat_fixture" }], messages: { chat_fixture: [{ role: "unknown" }] } },
  ]) {
    await assert.rejects(importUserDataZip(uid, archive({ projects: { projects: projects(1) }, chats })), DataTransferError);
    assert.deepEqual(user(uid).projects, []);
    assert.deepEqual(user(uid).chats, []);
  }
});

test("import never grants scheduled URLs or activates tasks, including across reload", async () => {
  await importUserDataZip(uid, archive({ schedules: { schedules: [schedule] } }));
  _reloadFromDiskForTest();
  const task = user(uid).schedules[0]!;
  assert.equal(task.enabled, false);
  assert.equal(task.nextRunAt, null);
  assert.equal(task.needsImportReview, true);
  assert.equal(task.model, null);
  assert.equal(task.createdBy, "assistant");
  assert.deepEqual(task.approvedUrls, []);
  assert.equal(tickSchedules(uid), 0);
  assert.throws(() => runScheduledTaskNow(uid, task.id, { manual: true }), /Review and save/);
  assert.throws(() => updateSchedule(uid, task.id, { enabled: true }, Date.now(), "signed-form"), /Review/);
  const reviewed = { ...schedule, model: null };
  assert.throws(() => updateSchedule(uid, task.id, reviewed), /Review/);
  updateSchedule(uid, task.id, reviewed, Date.now(), "signed-form");
  _reloadFromDiskForTest();
  const saved = user(uid).schedules[0]!;
  assert.equal(saved.needsImportReview, false);
  assert.equal(saved.enabled, true);
  assert.ok(saved.nextRunAt);
  assert.deepEqual(saved.approvedUrls, []);
});

test("a backup with timing that can no longer be entered still restores, and asks for new timing on review", async () => {
  const crons = ["0 8 31 2 *", "/15 * * * *"];
  await importUserDataZip(uid, archive({ schedules: { schedules: crons.map((cron, n) =>
    ({ ...schedule, id: `sch_000000000000000${n}`, name: `Task ${n}`, schedule: { kind: "cron", cron } })) } }));
  const tasks = user(uid).schedules;
  assert.deepEqual(tasks.map(task => task.schedule.cron).sort(), [...crons].sort());
  for (const task of tasks) {
    const reviewed = { ...schedule, model: null, schedule: task.schedule };
    assert.throws(() => updateSchedule(uid, task.id, reviewed, Date.now(), "signed-form"), /never comes|Cron fields/);
    updateSchedule(uid, task.id, { ...reviewed, schedule: { kind: "cron", cron: "0 8 28 2 *" } }, Date.now(), "signed-form");
  }
  assert.ok(user(uid).schedules.every(task => task.enabled && task.nextRunAt));
});

test("failed durable commit publishes no restored state and removes new binaries", async () => {
  const id = "art_abcddcba12344321";
  const zip = writeZipArchive([
    { path: "manifest.json", data: JSON.stringify({ format: EXPORT_ARCHIVE_FORMAT, version: EXPORT_ARCHIVE_VERSION }) },
    { path: "data/projects.json", data: JSON.stringify({ projects: projects(1) }) },
    { path: "data/memory.json", data: JSON.stringify({ memories: [{ text: "Walls are green.", scope: "personal" }] }) },
    { path: "data/schedules.json", data: JSON.stringify({ schedules: [schedule] }) },
    { path: "data/files.json", data: JSON.stringify({ artifacts: [
      { id, kind: "file", title: "Fixture", file: { mime: "text/plain", bytes: 3 } },
    ] }) },
    { path: "files/" + id, data: "abc" },
  ]);
  const events: string[] = [];
  const stop = subscribe(uid, event => events.push(event.type));
  if (process.platform !== "win32") {
    let attemptedSync = false;
    _setWritePrivateHooksForTest({ onDirFsync(dir) {
      if (dir === dirname(chatFilePath(id))) {
        attemptedSync = true;
        throw new Error("Fixture directory sync failed.");
      }
    } });
    try { await assert.rejects(importUserDataZip(uid, zip), DataTransferError); }
    finally { _setWritePrivateHooksForTest(null); }
    assert.ok(attemptedSync);
    assert.equal(existsSync(chatFilePath(id)), false);
  }
  let attemptedCommit = false;
  _setWritePrivateHooksForTest({ onFileFsync(file) {
    if (basename(file) === "state.json") {
      attemptedCommit = true;
      throw new Error("Fixture write failed.");
    }
  } });
  try { await assert.rejects(importUserDataZip(uid, zip), DataTransferError); }
  finally { _setWritePrivateHooksForTest(null); stop(); }
  assert.ok(attemptedCommit);
  assert.deepEqual(events, []);
  assert.equal(existsSync(chatFilePath(id)), false);
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(user(uid).projects, []);
    assert.deepEqual(user(uid).schedules, []);
    assert.deepEqual(user(uid).memories, []);
    assert.deepEqual(user(uid).artifacts, []);
    _reloadFromDiskForTest();
  }
});
