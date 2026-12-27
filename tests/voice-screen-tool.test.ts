// The assistant's `screen` tool: who gets it, and how it hears back from the window. What the window does is in voice-screen-ui.test.mjs.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { Hono } from "hono";
import type { ServerEvent } from "../shared/types.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const broker = startTestBroker();
let db: typeof import("../server/store/db.ts"), tools: typeof import("../server/screen/tools.ts"), routes: Hono;
before(async () => {
  db = await import("../server/store/db.ts");
  tools = await import("../server/screen/tools.ts");
  routes = new Hono().route("/api", (await import("../server/routes/screen.ts")).screenRoutes);
});
after(() => broker.close());

const context = (more: object = {}) => ({ userId: db.LOCAL_USER, chatId: "c1", ...more }) as ToolContext;
const answer = (id: string, body: unknown) => routes.request(`/api/screen/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
/** Runs the tool, with a window that answers `reply`. */
async function run(args: Record<string, unknown>, reply?: unknown, more?: object, signal?: AbortSignal) {
  const seen: Extract<ServerEvent, { type: "screen" }>[] = [];
  const stop = db.subscribe(db.LOCAL_USER, event => { if (event.type === "screen") { seen.push(event); if (reply) void answer(event.id, reply); } });
  try { const [tool] = tools.buildScreenTools(); assert.ok(tool); return { seen, outcome: await tool.run(args, context(more), signal) }; }
  finally { stop(); }
}

it("is there only when the person spoke last", () => {
  const user = db.resetUser(db.LOCAL_USER), message = { id: "m1", chatId: "c1", role: "user" as const, content: "Hello", createdAt: 1, status: "done" as const };
  const names = () => tools.withScreen(db.LOCAL_USER, "c1", []).map(tool => tool.name);
  user.messages["c1"] = [message];
  assert.deepEqual(names(), []);
  user.messages["c1"] = [{ ...message, viaVoice: true }];
  assert.deepEqual(names(), ["screen"]);
  user.messages["c1"] = [{ ...message, viaVoice: true }, { ...message, id: "m2" }];
  assert.deepEqual(names(), []);
  assert.deepEqual(tools.withScreen(db.LOCAL_USER, undefined, []), []);
});

it("sends the steps to the window of this chat, and tells the assistant only a fixed word", async () => {
  const { seen, outcome } = await run({ steps: [{ do: "go", page: "inbox" }, { do: "open", what: "Ana" }] }, { answer: "several", done: 1, page: "inbox", found: "Ana Kaneva, Garden room" });
  assert.deepEqual(seen.map(({ chatId, steps }) => ({ chatId, steps })), [{ chatId: "c1", steps: [{ do: "go", page: "inbox" }, { do: "open", what: "Ana" }] }]);
  assert.ok(outcome.isError);
  assert.match(outcome.text, /^Status: several\..*1 of 2 steps worked before that\.\nThe page that is open: inbox\.$/);
  assert.ok(!outcome.text.includes("Garden"));
});

it("says that a change still waits for the person", async () => {
  const { outcome } = await run({ steps: [{ do: "act", act: "send" }] }, { answer: "asked", done: 0, page: "inbox" });
  assert.ok(!outcome.isError);
  assert.match(outcome.text, /^Status: asked\./);
});

it("refuses what isn't on the list before any window hears of it", async () => {
  for (const args of [{}, { steps: [] }, { steps: Array(9).fill({ do: "go", page: "inbox" }) }, { steps: [{ do: "click", what: "Allow" }] }, { steps: [{ do: "act", act: "approve" }] }]) {
    const { seen, outcome } = await run(args);
    assert.match(outcome.text, /^Status: invalid\./, JSON.stringify(args));
    assert.equal(seen.length, 0);
  }
  for (const more of [{ scheduled: true }, { liveDelegation: true }]) assert.match((await run({ steps: [{ do: "go", page: "inbox" }] }, undefined, more)).outcome.text, /^Status: unavailable\./);
});

it("stops waiting with the turn, and takes one answer only", async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  const { seen, outcome } = await run({ steps: [{ do: "go", page: "inbox" }] }, undefined, {}, stop.signal);
  assert.match(outcome.text, /^Status: unavailable\./);
  assert.equal((await answer(seen[0]!.id, { answer: "done", done: 1 })).status, 404);
  assert.equal((await answer("screen_unknown", { answer: "done", done: 1 })).status, 404);
  assert.equal((await answer("screen_unknown", { answer: "Hello" })).status, 400);
});

it("names the app's own controls to the assistant, and leaves out what it didn't expect", async () => {
  const controls = [
    { name: "Unread", kind: "toggle", on: false, group: "Show", text: "Garden room" }, { name: "Choose …", kind: "toggle", many: true }, { name: "Language", kind: "list", options: ["English", 4] },
    { name: "x".repeat(81), kind: "button" }, { name: "Two\nlines", kind: "button" }, { name: "Allow", kind: "approval" }, "Send",
  ];
  const { outcome } = await run({ steps: [{ do: "press", what: "Unread", on: true }] }, { answer: "not_found", done: 0, page: "inbox", controls });
  assert.match(outcome.text, /The page that is open: inbox\. The app's own controls/);
  assert.deepEqual(outcome.text.split("\n").filter(line => line.startsWith("- ")), ["- Unread (toggle; off; in “Show”)", "- Choose … (toggle; one in every row, so say which row with in)", "- Language (list; one of English)"]);
  assert.ok(!outcome.text.includes("Garden"));
});

it("leaves what the page has no control for to the other tools, instead of giving up", async () => {
  const { buildSystemPrompt } = await import("../server/engine/prompt.ts"), { describeSight } = await import("../server/screen/sight.ts");
  const state = db.resetUser(db.LOCAL_USER), chat = { id: "c1", title: "Hello", createdAt: 1, updatedAt: 1, projectId: null } as Parameters<typeof buildSystemPrompt>[2];
  const prompt = (voice: boolean) => buildSystemPrompt(state, db.LOCAL_USER, chat, { always: [], relevant: [] }, { voice });
  assert.match(prompt(true), /none of its controls does what they ask[^\n]*with your other tools/);
  assert.doesNotMatch(prompt(false), /none of its controls/);
  const controls = [{ name: "Archive", kind: "button" as const }];
  assert.match(describeSight({ page: "inbox", controls }) ?? "", /What none of them does, do with your other tools\./);
  const { outcome } = await run({ steps: [{ do: "press", what: "Make a task" }] }, { answer: "not_found", done: 0, page: "inbox", controls });
  assert.match(outcome.text, /^Status: not_found\.[^\n]*When none does, do what they asked with your other tools/);
  const user = db.user(db.LOCAL_USER), other = { name: "notes_write" } as Parameters<typeof tools.withScreen>[2][number];
  user.messages["c1"] = [{ id: "m1", chatId: "c1", role: "user", createdAt: 1, status: "done", viaVoice: true }];
  assert.deepEqual(tools.withScreen(db.LOCAL_USER, "c1", [other]).map(tool => tool.name), ["notes_write", "screen"], "a spoken message has them all");
});

it("tells the assistant about the page only with a spoken message", async () => {
  const { readScreenSight } = await import("../shared/screen.ts"), { describeSight } = await import("../server/screen/sight.ts"), { buildTurnContext } = await import("../server/engine/prompt.ts");
  const state = db.resetUser(db.LOCAL_USER), chat = { id: "c1", title: "Hello", createdAt: 1, updatedAt: 1, projectId: null } as Parameters<typeof buildTurnContext>[2];
  const screen = readScreenSight({ page: "inbox", controls: [{ name: "Unread", kind: "toggle", on: true }] });
  assert.match(buildTurnContext(state, db.LOCAL_USER, chat, { screen }).text, /The page that is open: inbox\.[^]*- Unread \(toggle; on\)/);
  assert.doesNotMatch(buildTurnContext(state, db.LOCAL_USER, chat, {}).text, /The page that is open/);
  assert.equal(readScreenSight({ page: "inbox" }), undefined);
  assert.equal(describeSight({ page: "tasks", controls: [] }), "The page that is open: tasks.");
});
