import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RunSession } from "../server/engine/session.ts";
import { readChatFile, type ChatFiles } from "../server/store/chat-logs.ts";
import { DATA_DIR, flushIfDirty, LOCAL_USER, save, subscribe, user, type UserState } from "../server/store/db.ts";
import { commitPermission } from "../server/store/permission-commit.ts";
import { setSealingKey, unseal } from "../server/store/sealed.ts";
import type { Chat, ChatMessage } from "../shared/types.ts";

const file = join(DATA_DIR, "state.enc");
const bytes = () => existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
const saved = () => (JSON.parse(unseal("state", "main", bytes()).toString()) as { users: Record<string, UserState & { chatFiles: ChatFiles }> }).users[LOCAL_USER]!;

/** Encrypted storage is what people use: there, every other save reaches the disk before it returns. */
function setup(t: TestContext, id: string) {
  const state = user(LOCAL_USER);
  setSealingKey(randomBytes(32));
  t.after(() => setSealingKey(null));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const now = Date.now();
  const chat: Chat = { id, title: "Fixture", projectId: null, createdAt: now, updatedAt: now, model: null, pinned: false,
    memoryPaused: false, running: false, waiting: null, preview: "" };
  state.chats.push(chat);
  state.messages[id] = [];
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "fixture", name: "Fixture" }, []);
  session.begin();
  const textOnDisk = () => (readChatFile(DATA_DIR, id, saved().chatFiles[id]!).parts.messages as ChatMessage[]).flatMap(message => message.parts ?? []).map(part => "text" in part ? part.text : "").join("|");
  return { state, session, textOnDisk };
}

test("streamed text is saved once a second instead of once for each piece", t => {
  const { session, textOnDisk } = setup(t, "chat_stream_pieces");
  session.textDelta("0 ");
  const before = bytes();
  for (let i = 1; i < 200; i++) session.textDelta(`${i} `);
  assert.deepEqual(bytes(), before, "no piece rewrites the profile by itself");

  t.mock.timers.tick(999);
  assert.deepEqual(bytes(), before);
  t.mock.timers.tick(1);
  assert.match(textOnDisk(), /^0 1 .* 199 $/);

  session.textDelta("next");
  t.mock.timers.tick(1_000);
  assert.match(textOnDisk(), / 199 next$/, "the second after that is saved too");
});

test("the end of a block, of the turn and of the runtime save what is there", t => {
  const { session, textOnDisk } = setup(t, "chat_stream_ends");
  session.thinkingDelta("Check the dates.");
  session.textDelta("First block.");
  assert.match(textOnDisk(), /Check the dates\./, "thinking ends where the answer starts");
  session.endText();
  assert.match(textOnDisk(), /First block\./);

  session.textDelta("Second block.");
  flushIfDirty();
  assert.match(textOnDisk(), /Second block\./, "a stop of the runtime flushes text that was still waiting");

  session.textDelta(" Done.");
  session.finish("done");
  assert.match(textOnDisk(), /Second block\. Done\./);
});

test("permissions and other changes never wait for the streaming timer", t => {
  const { state, session, textOnDisk } = setup(t, "chat_stream_permissions");
  session.textDelta("Still writing");
  commitPermission(state.settings, { memoryEnabled: !state.settings.memoryEnabled });
  assert.equal(saved().settings.memoryEnabled, state.settings.memoryEnabled);
  assert.match(textOnDisk(), /Still writing/, "and they take the text along");

  session.textDelta(" more");
  state.settings.locale = "bg";
  save();
  assert.equal(saved().settings.locale, "bg");
  const settled = bytes();
  t.mock.timers.tick(5_000);
  assert.deepEqual(bytes(), settled, "the timer has nothing left to save");
});

test("every streamed piece says where it belongs in its block", t => {
  const { session } = setup(t, "chat_stream_places");
  const pieces: [number, string][] = [];
  t.after(subscribe(LOCAL_USER, event => { if (event.type === "part.delta") pieces.push([event.at, event.delta]); }));
  session.thinkingDelta("Check ");
  session.thinkingDelta("dates.");
  session.textDelta("Olá ");
  session.textDelta("🙂 ");
  session.textDelta("done");
  session.endText();
  session.textDelta("Next");
  assert.deepEqual(pieces, [[0, "Check "], [6, "dates."], [0, "Olá "], [4, "🙂 "], [7, "done"], [0, "Next"]]);
});
