import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Chat } from "../shared/types.ts";
import { buildTurnContext } from "../server/engine/prompt.ts";
import { RunSession } from "../server/engine/session.ts";
import { addMemory, forgetMemory, updateMemory } from "../server/memory/store.ts";
import { memoryRoutes } from "../server/routes/memory.ts";
import { removeArtifact } from "../server/store/artifacts.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { exportMessagesMap, exportTranscriptsMap, sanitizeTranscript } from "../server/store/data-transfer-sanitize.ts";
import { _reloadFromDiskForTest, DATA_DIR, flush, flushIfDirty, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { attachmentIntro, retainedTranscript } from "../server/store/transcript-privacy.ts";

const uid = LOCAL_USER;
const stateFile = join(DATA_DIR, "state.json");
const model = { provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet" };

function fixture() {
  const state = resetUser(uid);
  state.settings.memoryEnabled = true;
  const chat: Chat = {
    id: "chat_fixture", title: "Travel", projectId: null, model, privateSources: ["memory"],
    createdAt: 1, updatedAt: 1, preview: "", running: false, pinned: false, waiting: null, memoryPaused: false,
  };
  state.chats.push(chat);
  const request = "Suggest a weekend trip";
  state.messages[chat.id] = [{ id: "msg_fixture_0001", chatId: chat.id, role: "user", createdAt: 1, text: request }];
  return { state, chat, request };
}

test("forget removes generated context from replay, checkpoints, memory cards, exports and durable state", async () => {
  const { state, chat, request } = fixture();
  const note = addMemory(uid, { author: { by: "person" }, text: "Prefers the quiet garden railway", scope: "personal", sourceLabel: "Fixture" });
  const turn = buildTurnContext(state, uid, chat, { relevantMemories: [note] });
  assert.ok(turn.text.includes(note.text));
  const legacy = { role: "user", content: turn.text + "\n\n" + request, timestamp: 1 };
  const summary = { role: "user", content: "<conversation-summary>\n" + note.text + "\n</conversation-summary>", timestamp: 0 };
  state.transcripts[chat.id] = [summary, legacy];
  const messages = state.messages[chat.id];
  messages.push({ id: "msg_fixture_0002", chatId: chat.id, role: "assistant", createdAt: 2,
    parts: [{ type: "memory", id: "part_fixture", memoryId: note.id, text: note.text, scope: "personal", status: "saved" }] });
  const session = new RunSession(uid, chat, model, []);
  session.recordPromptMemories([note]);
  const allowed = session.modelDestinationCheck();
  allowed();
  const res = await memoryRoutes.request("/memories/" + note.id, { method: "DELETE" });
  assert.equal(res.status, 200);
  assert.throws(allowed, /changed/);
  assert.deepEqual(state.transcripts[chat.id], [{ ...legacy, content: request }]);
  assert.deepEqual(messages[1].parts?.[0], { type: "memory", id: "part_fixture", memoryId: note.id, text: "", scope: "personal", status: "removed" });
  assert.equal(JSON.stringify(exportMessagesMap(state.messages)).includes(note.text), false);
  assert.equal(JSON.stringify(exportTranscriptsMap(state.chats, state.transcripts, state.messages)).includes(note.text), false);
  assert.equal(readFileSync(stateFile, "utf8").includes(note.text), false);
  session.stop();
  _reloadFromDiskForTest();
  assert.equal(JSON.stringify(user(uid).transcripts).includes(note.text), false);
});

test("legacy history migration removes only generated prefixes and hidden card bodies", () => {
  const { state, chat, request } = fixture();
  const quoted = "<turn-context>\nLocal time is 12:45.\n</turn-context>\n\nThis is literal user text";
  state.messages[chat.id].push({ id: "msg_fixture_0002", chatId: chat.id, role: "user", createdAt: 2, text: quoted });
  const legacy = { role: "user", content: "<turn-context>\nLocal time is 10:00.\n\nObsolete garden detail\n</turn-context>\n\n" + request };
  const authored = { role: "user", content: quoted };
  const assistant = { role: "assistant", content: quoted };
  const withAttachment = { role: "user", content: quoted + attachmentIntro(1) +
    '<attached-file-a1b2c3d4e5f6 name="fixture.txt" file_id="art_0000000000000000" note="Unavailable" />' };
  const expected = [{ role: "user", content: request }, authored, assistant, authored];
  const history = [legacy, authored, assistant, withAttachment];
  assert.deepEqual(sanitizeTranscript(history, state.messages[chat.id]), expected);
  flush();
  const onDisk = JSON.parse(readFileSync(stateFile, "utf8"));
  const prior = onDisk.users[uid];
  prior.transcripts[chat.id] = history;
  prior.messages[chat.id].push({ id: "msg_fixture_0003", chatId: chat.id, role: "assistant", createdAt: 3,
    parts: ["removed", "saved"].map(status => ({ type: "memory", id: "part_" + status,
      memoryId: "mem_fixture", scope: "personal", status, text: "Obsolete garden detail" })) });
  writeFileSync(stateFile, JSON.stringify(onDisk));
  _reloadFromDiskForTest();
  assert.deepEqual(user(uid).transcripts[chat.id], expected);
  flushIfDirty();
  assert.equal(readFileSync(stateFile, "utf8").includes("Obsolete garden detail"), false);
});

test("note approvals keep the full note for the live review only", () => {
  const { state, chat } = fixture();
  const text = "Private note to remove";
  const messages = state.messages[chat.id];
  messages.push({ id: "msg_fixture_0002", chatId: chat.id, role: "assistant", createdAt: 2,
    parts: [{ type: "approval", id: "part_delete", app: "memory", kind: "delete", title: "Forget this note?",
      fields: [{ label: "Note", value: text }], body: text, details: text, status: "pending" }] });
  flush();
  assert.equal(readFileSync(stateFile, "utf8").includes(text), false);
  assert.equal(JSON.stringify(exportMessagesMap(state.messages)).includes(text), false);
  assert.ok(JSON.stringify(messages).includes(text));
  _reloadFromDiskForTest();
  const receipt = user(uid).messages[chat.id][1].parts?.[0];
  assert.ok(receipt?.type === "approval");
  assert.equal(receipt.status, "expired");
  assert.deepEqual(receipt.fields, []);
});

test("editing and forgetting a retrieved memory invalidate pending model dispatch", () => {
  const { chat } = fixture();
  const note = addMemory(uid, { author: { by: "person" }, text: "Prefers quiet trains", scope: "personal", sourceLabel: "Fixture" });
  const session = new RunSession(uid, chat, model, []);
  session.recordPromptMemories([note]);
  const verify = session.modelDestinationCheck();
  verify();
  updateMemory(uid, note.id, { author: { by: "person" }, text: "Prefers quiet boats" });
  assert.throws(verify, /changed/);
  session.recordPromptMemories([note]);
  const revised = session.modelDestinationCheck();
  revised();
  assert.equal(forgetMemory(uid, note.id), true);
  assert.throws(revised, /changed/);
  session.stop();
});

test("deleting one attached file removes its generated excerpt without affecting the rest of the batch", () => {
  const { state, chat, request } = fixture();
  const originals = ["Old excerpt from first file", "Keep this second excerpt"];
  const files = originals.map((value, i) => storeChatFile(state, chat.id, "readme-" + i + ".txt", "text/plain", Buffer.from(value), "upload"));
  const messages = state.messages[chat.id];
  messages[0].attachments = files.map(file => ({ id: file.id, name: file.title, size: file.file?.bytes ?? 0, mime: "text/plain" }));
  const blocks = files.map((file, i) => `<attached-file-a1b2c3d4e5f6 name="${file.title}" file_id="${file.id}">\n${originals[i]}\n</attached-file-a1b2c3d4e5f6>`);
  const full = { role: "user", content: request + attachmentIntro(2) + blocks.join("\n\n") };
  state.transcripts[chat.id] = [full];
  assert.deepEqual(retainedTranscript([full], messages), [full]);
  const session = new RunSession(uid, chat, model, []);
  const allowed = session.modelDestinationCheck();
  allowed();
  removeArtifact(uid, files[0]);
  assert.throws(allowed, /changed/);
  assert.deepEqual(state.transcripts[chat.id], [{ role: "user", content: request + attachmentIntro(1) + blocks[1] }]);
  assert.equal(JSON.stringify(exportTranscriptsMap(state.chats, state.transcripts, state.messages)).includes(originals[0]), false);
  removeArtifact(uid, files[1]);
  assert.deepEqual(state.transcripts[chat.id], [{ role: "user", content: request }]);
  flush();
  session.stop();
  _reloadFromDiskForTest();
  assert.deepEqual(user(uid).transcripts[chat.id], [{ role: "user", content: request }]);
});
