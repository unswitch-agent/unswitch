// Encrypted profiles keep each chat in a file of its own. These tests cover what a save writes, a stop between
// two writes, a profile from an earlier release, and files that are missing or belong to another chat.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chatRoutes } from "../server/routes/chats.ts";
import { readChatFile, type ChatFiles, saveChats } from "../server/store/chat-logs.ts";
import {
  _reloadFromDiskForTest, DATA_DIR, flush, flushBeforeExit, freshUserState, LOCAL_USER, resetUser, savePermissions,
  stagePermissionRecovery, user, type UserState,
} from "../server/store/db.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import { BLOB_DIRS, CHATS, DATA_TREES } from "../server/store/profile-files.ts";
import { seal, setSealingKey, unseal } from "../server/store/sealed.ts";
import { TOOLS } from "../server/tools/index.ts";
import type { Chat, ChatMessage } from "../shared/types.ts";

const file = join(DATA_DIR, "state.enc");
const folder = join(DATA_DIR, CHATS);
const names = () => existsSync(folder) ? readdirSync(folder).sort() : [];
type Saved = UserState & { chatFiles: ChatFiles };
const onDisk = () => JSON.parse(unseal("state", "main", readFileSync(file)).toString()) as { version: number; users: Record<string, Saved> };
const listed = () => onDisk().users[LOCAL_USER]!.chatFiles;
const chat = (id: string): Chat => ({ id, title: "Fixture", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
  memoryPaused: false, running: false, waiting: null, preview: "" });
const says = (id: string, text: string): ChatMessage => ({ id, chatId: id.slice(0, 6), role: "user", createdAt: 1, status: "done", parts: [{ type: "text", id: `${id}_text`, text }] });
const textOf = (id: string) => user().messages[id]!.flatMap(m => m.parts ?? []).map(part => "text" in part ? part.text : "").join("|");

user(); // Loaded before a key is set, because an encrypted profile without state.enc is refused.

function setup(t: TestContext, ids: string[]) {
  setSealingKey(randomBytes(32));
  rmSync(folder, { recursive: true, force: true });
  t.after(() => { _setWritePrivateHooksForTest(null); rmSync(file, { force: true }); setSealingKey(null); });
  const state = resetUser(LOCAL_USER);
  for (const id of ids) {
    state.chats.push(chat(id));
    state.messages[id] = [says(`${id}_1`, `hello from ${id}`)];
    state.transcripts[id] = [{ role: "user", content: `hello from ${id}` }];
  }
  (state.disclosureEvidence ??= {})[ids[0]!] = { tokens: [["fixture-token", null]], results: [], overflow: false };
  flush();
  return state;
}

test("a save writes the chats that changed and leaves the others alone", t => {
  const state = setup(t, ["chat_a", "chat_b", "chat_c"]);
  const before = listed();
  assert.deepEqual(names(), Object.values(before).sort());
  assert.equal(onDisk().version, 3, "an earlier release stops instead of reading a profile without messages");
  assert.doesNotMatch(unseal("state", "main", readFileSync(file)).toString(), /hello from|fixture-token/);

  state.messages.chat_b!.push(says("chat_b_2", "one more"));
  flush();
  const after = listed();
  assert.deepEqual([after.chat_a, after.chat_c], [before.chat_a, before.chat_c]);
  assert.notEqual(after.chat_b, before.chat_b);
  assert.deepEqual(names(), Object.values(after).sort(), "the replaced file is gone");

  assert.ok(state.messages.chat_a && state.transcripts.chat_c);
  flush();
  assert.deepEqual(listed(), after, "looking at a chat doesn't rewrite it");

  _reloadFromDiskForTest();
  assert.deepEqual(user().chats.map(item => textOf(item.id)), ["hello from chat_a", "hello from chat_b|one more", "hello from chat_c"]);
  assert.deepEqual(user().transcripts.chat_a, [{ role: "user", content: "hello from chat_a" }]);
  assert.deepEqual(user().disclosureEvidence?.chat_a?.tokens, [["fixture-token", null]]);
  assert.deepEqual(Object.keys(user().transcripts), ["chat_a", "chat_b", "chat_c"]);
});

test("changes made through a message that was kept at hand are saved", t => {
  const state = setup(t, ["chat_a", "chat_b"]);
  const answer = state.messages.chat_a![0]!, other = state.messages.chat_b![0]!;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  flush();
  // From here on neither chat is looked up again.
  state.chats[0]!.running = true;
  answer.parts = [{ type: "text", id: "t", text: "streamed" }];
  flush();
  assert.match(readChatFile(DATA_DIR, "chat_a", listed().chat_a!).bytes.toString(), /streamed/, "a chat with a turn in progress is always compared");
  other.parts = [{ type: "text", id: "t", text: "late" }];
  flushBeforeExit();
  assert.match(readChatFile(DATA_DIR, "chat_b", listed().chat_b!).bytes.toString(), /late/, "and the last save compares every chat");
});

test("the end of a reply is saved when every chat was compared while it was written", t => {
  const state = setup(t, ["chat_a"]);
  const [item] = state.chats, [answer] = state.messages.chat_a!;
  const saved = () => readChatFile(DATA_DIR, "chat_a", listed().chat_a!).bytes.toString();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  item!.running = true;
  answer!.parts = [{ type: "text", id: "t", text: "The first half" }];
  flush();
  t.mock.timers.tick(11 * 60_000);
  flush(); // compares every chat
  answer!.parts = [{ type: "text", id: "t", text: "The first half and the end" }];
  item!.running = false;
  flush();
  assert.match(saved(), /and the end/);

  // A turn that waits for an answer may take much longer than that, without any save.
  item!.waiting = "approval";
  flush();
  t.mock.timers.tick(60 * 60_000);
  item!.waiting = null;
  answer!.parts = [{ type: "text", id: "t", text: "Sent after an hour" }];
  flush();
  answer!.parts = [{ type: "text", id: "t", text: "Sent after an hour, and done" }];
  flush();
  assert.match(saved(), /and done/, "and what follows soon after the end is saved as well");
});

test("opening or searching old chats doesn't make later saves compare them", async t => {
  const ids = ["chat_a", "chat_b", "chat_c"];
  const state = setup(t, ids);
  for (const id of ids) state.messages[id]![0]!.text = `hello from ${id}`;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  flush();
  const compared = () => {
    const seen: string[] = [];
    saveChats(LOCAL_USER, state, id => { seen.push(id); return { messages: state.messages[id], transcripts: state.transcripts[id], disclosureEvidence: state.disclosureEvidence?.[id] }; });
    return seen;
  };
  assert.deepEqual(compared(), []);
  for (const id of ids) assert.match(await (await chatRoutes.request(`/chats/${id}`)).text(), new RegExp(`hello from ${id}`));
  const search = TOOLS.find(tool => tool.name === "search_chats")!;
  const ctx = { userId: LOCAL_USER, chatId: "chat_new", projectId: null, memoryAllowed: true } as Parameters<typeof search.run>[1];
  assert.match((await search.run({ query: "hello" }, ctx)).text, /hello from chat_b/);
  assert.match((await search.run({ chat_id: "chat_b" }, ctx)).text, /hello from chat_b/);
  assert.deepEqual(compared(), []);

  assert.ok(state.messages.chat_b);
  assert.deepEqual(compared(), ["chat_b"], "any other use may change a chat");
  state.transcripts.chat_c = [];
  assert.deepEqual(compared(), ["chat_b", "chat_c"]);
  t.mock.timers.tick(9 * 60_000);
  assert.deepEqual(compared(), ["chat_b", "chat_c"]);
});

test("replacing all chats at once and deleting one are saved", t => {
  const state = setup(t, ["chat_a", "chat_b"]);
  state.messages = { ...state.messages, chat_b: [says("chat_b_9", "imported")] };
  flush();
  delete state.messages.chat_a;
  delete state.transcripts.chat_a;
  delete state.disclosureEvidence!.chat_a;
  state.chats = state.chats.filter(item => item.id !== "chat_a");
  flush();
  assert.deepEqual(Object.keys(listed()), ["chat_b"]);
  assert.deepEqual(names(), Object.values(listed()));
  state.messages.chat_b!.push(says("chat_b_10", "after"));
  flush();
  _reloadFromDiskForTest();
  assert.equal(textOf("chat_b"), "imported|after");
  resetUser(LOCAL_USER);
  assert.deepEqual(names(), [], "a reset leaves no chat behind");
});

test("a profile from an earlier release keeps its chats and gives each one a file", t => {
  setup(t, ["chat_x"]);
  const old = { ...freshUserState(), chats: [chat("chat_old"), chat("chat_empty")], messages: { chat_old: [says("m", "from before")], chat_empty: [] },
    transcripts: { chat_old: [{ role: "user", content: "from before" }] } };
  writeFileSync(file, seal("state", "main", Buffer.from(JSON.stringify({ version: 2, users: { [LOCAL_USER]: old } }))));
  _reloadFromDiskForTest();
  assert.equal(textOf("chat_old"), "from before");
  flush();
  assert.deepEqual(Object.keys(listed()), ["chat_old", "chat_empty"]);
  _reloadFromDiskForTest();
  assert.equal(textOf("chat_old"), "from before");
  assert.deepEqual(user().messages.chat_empty, []);
  assert.deepEqual(user().transcripts, { chat_old: [{ role: "user", content: "from before" }] });
  assert.deepEqual(names(), Object.values(listed()).sort(), "files that no chat names are removed at the start");
});

for (const at of ["chat file", "state.enc"]) test(`a save that fails at the ${at} leaves the last complete one`, t => {
  const state = setup(t, ["chat_a", "chat_b"]);
  state.messages.chat_a!.push(says("a2", "lost"));
  delete state.messages.chat_b;
  delete state.transcripts.chat_b;
  state.chats.pop();
  _setWritePrivateHooksForTest({ onFileFsync(path) { if (path.startsWith(at === "state.enc" ? file : folder)) throw new Error("disk full"); } });
  assert.throws(flush, /disk full/);
  _setWritePrivateHooksForTest(null);

  const saved = Object.fromEntries(names().map(name => [name, readFileSync(join(folder, name))]));
  _reloadFromDiskForTest();
  assert.deepEqual(user().chats.map(item => textOf(item.id)), ["hello from chat_a", "hello from chat_b"], "as if stopped at that moment");
  assert.deepEqual(names(), Object.values(listed()).sort());
  for (const name of names()) assert.deepEqual(readFileSync(join(folder, name)), saved[name]);

  user().messages.chat_a!.push(says("a3", "kept"));
  flush();
  _reloadFromDiskForTest();
  assert.equal(textOf("chat_a"), "hello from chat_a|kept");
});

test("a restrictive copy still finds its chats until it is retired", t => {
  const state = setup(t, ["chat_a"]);
  for (const commit of [false, true]) {
    const settle = stagePermissionRecovery();
    state.messages.chat_a!.push(says(`a_${commit}`, `during ${commit}`));
    savePermissions(true);
    // A stop here recovers the copy, so every file it names has to be there.
    const copy = JSON.parse(unseal("state", "main", readFileSync(file + ".rollback")).toString()) as { users: Record<string, Saved> };
    for (const [id, name] of Object.entries(copy.users[LOCAL_USER]!.chatFiles)) readChatFile(DATA_DIR, id, name);
    settle(commit);
    for (const [id, name] of Object.entries(listed())) readChatFile(DATA_DIR, id, name);
  }
  flush();
  assert.deepEqual(names(), Object.values(listed()));
  _reloadFromDiskForTest();
  assert.equal(textOf("chat_a"), "hello from chat_a|during false|during true");
});

test("a start repairs chats without making later saves compare them", t => {
  const ids = ["chat_a", "chat_b", "chat_c"];
  setup(t, ids).messages.chat_b![0]!.status = "streaming";
  flush();
  _reloadFromDiskForTest();
  const state = user();
  const compared = () => {
    const seen: string[] = [];
    saveChats(LOCAL_USER, state, id => { seen.push(id); return { messages: state.messages[id], transcripts: state.transcripts[id], disclosureEvidence: state.disclosureEvidence?.[id] }; });
    return seen;
  };
  flush();
  assert.match(readChatFile(DATA_DIR, "chat_b", listed().chat_b!).bytes.toString(), /"status":"stopped"/, "the first save writes what the start repaired");
  assert.deepEqual(compared(), [], "nobody has used a chat yet");
  state.messages.chat_c!.push(says("chat_c_2", "one more"));
  assert.deepEqual(compared(), ["chat_c"]);
  flush();
  _reloadFromDiskForTest();
  assert.equal(textOf("chat_c"), "hello from chat_c|one more");
});

test("a missing, damaged or swapped file stops the start and removes nothing", t => {
  setup(t, ["chat_a", "chat_b"]);
  const { chat_a, chat_b } = listed() as { chat_a: string; chat_b: string };
  const a = join(folder, chat_a), aside = join(DATA_DIR, "aside");
  const refused = (what: string) => {
    const before = names(), bytes = readFileSync(file);
    assert.throws(_reloadFromDiskForTest, Error, what);
    assert.throws(() => user(), Error, what);
    assert.deepEqual([names(), readFileSync(file)], [before, bytes], `${what}: nothing was changed`);
  };
  renameSync(a, aside);
  refused("missing");
  copyFileSync(join(folder, chat_b), a);
  refused("another chat");
  writeFileSync(a, "damaged");
  refused("damaged");
  rmSync(a);
  mkdirSync(a);
  refused("a folder");
  rmSync(a, { recursive: true });
  renameSync(aside, a);
  const state = onDisk();
  Object.assign(state.users[LOCAL_USER]!.chatFiles, { chat_a: chat_b });
  const good = readFileSync(file);
  writeFileSync(file, seal("state", "main", Buffer.from(JSON.stringify(state))));
  refused("the file of another chat");
  Object.assign(state.users[LOCAL_USER]!.chatFiles, { chat_a: "../state.enc" });
  writeFileSync(file, seal("state", "main", Buffer.from(JSON.stringify(state))));
  refused("a path");
  writeFileSync(file, good);
  _reloadFromDiskForTest();
  assert.equal(textOf("chat_a"), "hello from chat_a");
});

test("chats are part of backups and restore", () => {
  assert.ok(DATA_TREES.includes(CHATS) && !BLOB_DIRS.includes(CHATS));
});
