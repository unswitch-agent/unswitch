// Deleting a project changes its chats, files, notes and tasks together. A save that fails on the way must leave a
// project that is still whole, and a profile that an earlier release left in between is put right when it is opened.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createDock } from "../server/docks/store.ts";
import { projectRoutes } from "../server/routes/projects.ts";
import { createSchedule } from "../server/schedules/store.ts";
import { chatFilePath, storeChatFile } from "../server/store/chat-files.ts";
import { _reloadFromDiskForTest, DATA_DIR, flush, LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import { CHATS } from "../server/store/profile-files.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import type { Chat, ChatMessage } from "../shared/types.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

const PROJECT = "prj_fixture", state = join(DATA_DIR, "state.enc");
const chat = (id: string, over: Partial<Chat> = {}): Chat => ({ id, title: id, projectId: PROJECT, createdAt: 1, updatedAt: 1, model: null, pinned: true,
  memoryPaused: false, running: false, waiting: null, preview: "", ...over });
const says = (id: string): ChatMessage => ({ id: id + "_1", chatId: id, role: "user", createdAt: 1, status: "done", parts: [{ type: "text", id: id + "_text", text: "hello from " + id }] });

user(); // Loaded before a key is set, because an encrypted profile without state.enc is refused.

/** An encrypted profile with a project of `count` chats, a file, a note and a task, and one chat outside of it. */
function setup(t: TestContext, count: number) {
  setSealingKey(randomBytes(32));
  rmSync(join(DATA_DIR, CHATS), { recursive: true, force: true });
  t.after(() => { _setWritePrivateHooksForTest(null); resetUser(LOCAL_USER); rmSync(state, { force: true }); setSealingKey(null); });
  const profile = resetUser(LOCAL_USER);
  profile.projects.push({ id: PROJECT, name: "Garden", description: "", instructions: "", tint: "sage", createdAt: 1, updatedAt: 1, personality: null });
  const ids = Array.from({ length: count }, (_, index) => "chat_" + index);
  for (const id of [...ids, "chat_other"]) {
    profile.chats.push(chat(id, id === "chat_other" ? { projectId: null } : {}));
    profile.messages[id] = [says(id)];
  }
  const file = storeChatFile(profile, ids[0]!, "plan.txt", "text/plain", Buffer.from("Plant in March"), "upload");
  profile.memories.push({ id: "mem_fixture", text: "Water twice", scope: "project", projectId: PROJECT, kind: "fact", origin: "stated", sourceLabel: "Fixture", createdAt: 1, updatedAt: 1 });
  createSchedule(LOCAL_USER, { projectId: PROJECT, name: "Water", prompt: "Water plants", schedule: { kind: "daily", time: "10:00" } });
  flush();
  return { ids, file: chatFilePath(file.id) };
}
const remove = async () => (await projectRoutes.request("/projects/" + PROJECT, { method: "DELETE" })).status;
/** What the profile holds of the project, and whether anything points to a project that isn't there. */
function seen() {
  const { projects, chats, messages, artifacts, memories, schedules: [task] } = user();
  const there = new Set(projects.map(project => project.id));
  return {
    projects: projects.length, inProject: chats.filter(item => item.projectId === PROJECT).length, files: artifacts.length, notes: memories.length, task: task!.enabled,
    lost: [...chats, ...artifacts, ...memories, task!].filter(item => item.projectId && !there.has(item.projectId)).length,
    words: chats.filter(item => messages[item.id]?.[0]?.parts?.[0]).length,
  };
}
const whole = (count: number) => ({ projects: 1, inProject: count, files: 1, notes: 1, task: true, lost: 0, words: count + 1 });
const gone = (count: number) => ({ projects: 0, inProject: 0, files: 0, notes: 0, task: false, lost: 0, words: count + 1 });
/** Counts the saves of the profile, and makes the one with this number fail. */
function watchSaves(failing = 0) {
  const saves = { count: 0 };
  _setWritePrivateHooksForTest({ onFileFsync: path => { if (path === state && ++saves.count === failing) throw new Error("Disk full"); } });
  return saves;
}

test("a project goes in one save, however many chats it has", async t => {
  for (const count of [1, 40]) await t.test(`${count} chats`, async t => {
    const { file } = setup(t, count), saves = watchSaves();
    assert.equal(await remove(), 200);
    assert.equal(saves.count, 1);
    assert.equal(existsSync(file), false);
    _reloadFromDiskForTest();
    assert.deepEqual(seen(), gone(count));
    assert.deepEqual(user().chats.map(item => item.pinned), [...Array.from({ length: count }, () => false), true]);
    assert.equal(user().schedules[0]!.needsProjectSelection, true);
  });
});

test("whichever save fails, the whole project is still there after a restart", async t => {
  for (let failing = 1; ; failing++) {
    const { file } = setup(t, 5);
    // These save by themselves when a project goes.
    user().learning = { procedures: [], candidates: [], dismissals: [], observations: [] };
    createDock(LOCAL_USER, { name: "Plans", projectId: PROJECT });
    flush();
    const saves = watchSaves(failing);
    const status = await remove();
    _setWritePrivateHooksForTest(null);
    _reloadFromDiskForTest();
    assert.deepEqual(seen(), status === 200 ? gone(5) : whole(5), `save ${failing}`);
    assert.equal(existsSync(file), status !== 200);
    if (status !== 200) continue;
    assert.deepEqual([saves.count, failing], [3, 4], "the dock, what was learned, and everything else at once");
    return;
  }
});

test("a deletion that failed can be tried again", async t => {
  const { file } = setup(t, 5), before = readFileSync(state);
  const told: string[] = [];
  t.after(subscribe(LOCAL_USER, event => { if (event.type === "projects") told.push(event.type); }));
  watchSaves(1);
  assert.equal(await remove(), 500);
  assert.deepEqual([readFileSync(state), existsSync(file), told], [before, true, []], "the window still shows the project");
  _setWritePrivateHooksForTest(null);
  assert.equal(await remove(), 200);
  assert.deepEqual([existsSync(file), told], [false, ["projects"]]);
  _reloadFromDiskForTest();
  assert.deepEqual(seen(), gone(5));
});

test("a file that can't be deleted yet is deleted when the project is deleted again", async t => {
  const { file } = setup(t, 2), told: string[] = [];
  t.after(subscribe(LOCAL_USER, event => { if (event.type === "projects") told.push(event.type); }));
  const free = rejectReplacement(file);
  assert.equal(await remove(), 500);
  assert.deepEqual([seen(), told], [gone(2), []], "nothing points to it any more, and the window still shows the project");
  free();
  assert.equal(await remove(), 200);
  assert.deepEqual([existsSync(file), told], [false, ["projects"]]);
});

test("chats and tasks that point to a project that is gone are found again at the next start", t => {
  setup(t, 3);
  // As a failed deletion left them before: the project is gone, and only some of its chats know.
  user().projects = [];
  user().chats[0]!.projectId = null;
  flush();
  _reloadFromDiskForTest();
  const { chats, schedules: [task] } = user();
  assert.deepEqual(chats.map(item => [item.projectId, item.pinned]), [[null, true], [null, false], [null, false], [null, true]]);
  assert.deepEqual([task!.projectId, task!.enabled, task!.nextRunAt, task!.needsProjectSelection], [null, false, null, true], "a task waits until someone chooses where it runs");
  assert.deepEqual(user().memories.map(note => note.id), ["mem_fixture"], "nothing is deleted that nobody asked for");
  assert.equal(seen().words, 4);
});
