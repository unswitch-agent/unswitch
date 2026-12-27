import "./setup-env.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { registerModelProvider } from "../server/core/providers.ts";
import { onRunCompleted, retry, sendMessage } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import {
  activateProcedure,
  proposeManualProcedure,
  recordAutoObservation,
  setLearningSettings,
  updateProcedureLifecycle,
} from "../server/learning/store.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { LOCAL_USER as uid, newId, user } from "../server/store/db.ts";
import { WEB_TOOLS } from "../server/tools/web.ts";
import type { Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const state = user(uid);
const ref = { provider: "fixture", id: "model" };
const model = { ...ref, name: "Fixture" };
let drafts = 0;
let review = "{}";
const draft = () => `## Open decisions\nChoose date ${++drafts}\n## Highlights\nWork complete\n## Next steps\nPlan meeting`;
const writeDraft = async (session: RunSession) => session.textDelta(draft());
let turn = writeDraft;

registerModelProvider({
  id: ref.provider, displayName: "Fixture", localOnly: true, order: 1,
  allModels: () => [model], modelInfo: () => model,
  listInfo: async () => ({ id: ref.provider, name: "Fixture", product: "Fixture", tagline: "", routes: [], models: [model], status: "ready" }),
  verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => review,
  runTurn: async ({ session }) => {
    assert.ok(session instanceof RunSession);
    await turn(session);
    return { failure: null };
  },
});

beforeEach(() => {
  state.settings.memoryEnabled = true;
  state.settings.defaultModel = ref;
  state.learning = { procedures: [], candidates: [], dismissals: [], observations: [] };
  setLearningSettings(uid, { autoSuggestEnabled: true });
  review = "{}";
  turn = writeDraft;
});

function newChat(projectId: string | null = null): string {
  const chat: Chat = { id: newId("chat"), title: "Weekly update", projectId, createdAt: 1, updatedAt: 1, model: null,
    pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" };
  state.chats.push(chat);
  state.messages[chat.id] = [];
  state.transcripts[chat.id] = [];
  return chat.id;
}

function run(chatId: string, start = () => sendMessage(uid, chatId, { text: "Draft my weekly project update" })): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = onRunCompleted((info) => {
      if (info.chatId !== chatId) return;
      done();
      resolve();
    });
    if (!start().ok) {
      done();
      reject(new Error("Turn failed to start"));
    }
  });
}

const suggestions = () => state.learning!.candidates;

function activateSuggestion(title?: string) {
  const [candidate] = suggestions();
  assert.ok(candidate, "a suggestion is waiting");
  const saved = activateProcedure(uid, { candidateId: candidate.id, expectedRevision: candidate.revision, scope: "personal",
    projectId: null, via: "click", ...(title ? { patch: { title } } : {}) });
  assert.ok(saved.ok, saved.ok ? "" : saved.error);
  return saved.procedure;
}

test("a memory note under a weekly draft does not stop it from being saved as a workflow", async () => {
  const chatId = newChat();
  await run(chatId);
  review = JSON.stringify({ notes: [{ text: "Prefers decisions first in the weekly project update", kind: "preference", scope: "personal", origin: "stated" }] });
  await run(chatId, () => sendMessage(uid, chatId, { text: "Draft my weekly project update. I prefer decisions first in the weekly project update." }));
  const reply = state.messages[chatId]!.at(-1)!;
  for (let i = 0; i < 200 && !reply.parts?.some((p) => p.type === "memory"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(reply.parts?.some((p) => p.type === "memory"), "the note arrives after the suggestion");

  activateSuggestion();
  assert.equal(proposeManualProcedure(uid, chatId, reply.id, { title: "Weekly project update" }).ok, true);
});

test("a saved workflow is not suggested again, even renamed or turned off", async () => {
  const chatId = newChat();
  await run(chatId);
  await run(chatId);
  const saved = activateSuggestion("Friday report");
  await run(chatId);
  assert.equal(suggestions().length, 0);
  assert.equal(updateProcedureLifecycle(uid, saved.id, "disable").ok, true);
  await run(chatId);
  assert.equal(suggestions().length, 0);
});

test("a deleted workflow needs two new runs before it is suggested again", async () => {
  const chatId = newChat();
  await run(chatId);
  await run(chatId);
  assert.equal(updateProcedureLifecycle(uid, activateSuggestion().id, "delete").ok, true);
  await run(chatId);
  assert.equal(suggestions().length, 0);
  await run(chatId);
  assert.equal(suggestions().length, 1);
});

test("a workflow saved for one project leaves other projects free to get a suggestion", () => {
  const observe = (chatId: string, digest: string) =>
    recordAutoObservation(uid, chatId, digest, { title: "Weekly project update", verifiedOutputDigest: digest });
  const [atlas, borealis] = ["Atlas", "Borealis"].map((name) => {
    const project = { id: newId("proj"), name, description: "", instructions: "", tint: "sage" as const, createdAt: 1, updatedAt: 1, personality: {} };
    state.projects.push(project);
    return project.id;
  });
  const chatId = newChat(atlas);
  state.messages[chatId] = [{ id: "msg_atlas", chatId, role: "assistant", createdAt: 1, status: "done", text: draft() }];
  const proposed = proposeManualProcedure(uid, chatId, "msg_atlas", { title: "Weekly project update" });
  assert.ok(proposed.ok);
  assert.equal(activateProcedure(uid, { candidateId: proposed.candidate.id, scope: "project", projectId: atlas!, via: "click" }).ok, true);

  observe(chatId, "a1");
  assert.equal(observe(chatId, "a2"), null);
  const other = newChat(borealis);
  observe(other, "b1");
  assert.ok(observe(other, "b2"));
});

test("trying one request again counts as one run", async () => {
  const chatId = newChat();
  await run(chatId);
  await run(chatId, () => retry(uid, chatId));
  assert.equal(suggestions().length, 0);
  assert.equal(state.learning!.observations.length, 1);
  assert.equal(state.learning!.observations[0]!.sourceMessageId, state.messages[chatId]!.at(-1)!.id, "the latest reply is the one kept");
  await run(chatId);
  assert.equal(suggestions().length, 1);
});

test("a workflow that reads something first counts as used, and a failed step counts neither way", async () => {
  const chatId = newChat();
  await run(chatId);
  await run(chatId);
  const { id } = activateSuggestion();
  const follow = (tool: string, args: object, write = writeDraft) => async (session: RunSession) => {
    for (const [callId, name, input] of [["load", "load_skill", { id: `learned:${id}` }], ["read", tool, args]] as const) {
      session.toolFinished(callId, name, await session.callTool(callId, name, input));
    }
    await write(session);
  };
  const counts = () => {
    const { successCount, consecutiveFailures, recentReasonCodes } = state.learning!.procedures.find((p) => p.id === id)!;
    return [successCount, consecutiveFailures, recentReasonCodes];
  };

  turn = follow("recall", { query: "weekly project" });
  await run(chatId);
  assert.deepEqual(state.messages[chatId]!.at(-1)!.parts?.flatMap((p) => p.type === "activity" ? [`${p.tool}:${p.status}`] : []),
    ["load_skill:done", "recall:done"]);
  assert.deepEqual(counts(), [1, 0, []]);

  turn = follow("no_such_tool", {});
  await run(chatId);
  assert.deepEqual(counts(), [1, 0, []]);

  turn = follow("recall", { query: "weekly project" }, async (session) => session.textDelta("## Highlights\nWork complete"));
  await run(chatId);
  assert.deepEqual(counts(), [1, 1, ["missing-section"]]);
});

test("runs from a deleted chat no longer count, one at a time or in bulk", async () => {
  const remove = {
    single: (id: string) => chatRoutes.request(`/chats/${id}`, { method: "DELETE" }),
    bulk: (id: string) => chatRoutes.request("/chats/batch-delete",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [id] }) }),
  };
  for (const [how, request] of Object.entries(remove)) {
    const old = newChat();
    await run(old);
    assert.equal((await request(old)).status, 200);
    assert.equal(state.learning!.observations.length, 0, how);
  }
  await run(newChat());
  assert.equal(suggestions().length, 0);

  // Deleting in bulk also turns off a workflow whose source is gone, as deleting one chat does.
  const source = newChat();
  await run(source);
  const { id } = activateSuggestion();
  assert.equal((await remove.bulk(source)).status, 200);
  assert.equal(state.learning!.procedures.find((p) => p.id === id)?.status, "disabled");
});

test("a web request approved after its workflow was turned off is not sent and leaves no permission behind", async t => {
  const harness = startTestBroker();
  t.after(harness.close);
  await harness.client.call("web.initialize", { apps: [] });
  for (let i = 0; i < 2; i++) await run(newChat());
  const workflow = activateSuggestion();
  const id = newChat();
  const chat = state.chats.find(c => c.id === id)!;
  const session = new RunSession(uid, chat, model, WEB_TOOLS);
  t.after(() => session.stop());
  session.current.learnedProceduresUsed = [{ id: workflow.id, version: workflow.version, revision: workflow.revision, title: workflow.title, why: "" }];
  const calls = t.mock.method(harness.client, "call");
  const answer = session.callTool("page", "web_fetch", { url: "https://fixture.invalid/notes" }, AbortSignal.timeout(5_000));
  const pending = () => session.current.parts?.find(part => part.type === "approval" && part.status === "pending");
  while (!pending() && !session.stopped) await wait(5);
  const card = pending();
  assert.ok(card?.type === "approval" && card.details);
  assert.ok(updateProcedureLifecycle(uid, workflow.id, "disable").ok);
  assert.ok(session.decide({ partId: card.id, decision: "approve", displayedHash: createHash("sha256").update(card.details).digest("hex") }));
  assert.match((await answer).text, /Workflow changed or was disabled/);
  const sent = calls.mock.calls.map(call => call.arguments);
  assert.ok(sent.some(([method, params]) => method === "web.discard" && params?.id === card.id));
  assert.equal(sent.some(([method]) => method === "web.send"), false);
});
