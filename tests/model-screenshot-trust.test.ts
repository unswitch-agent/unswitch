import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { _setBrokerClientForTest, BrokerClient } from "../server/broker/client.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { RunSession } from "../server/engine/session.ts";
import { modelDisclosureRules } from "../server/store/model-context.ts";
import { LOCAL_USER, resetUser, subscribe } from "../server/store/db.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";

// A page screenshot from a tool is an image the privacy checks cannot read. The card for it
// must offer the provider's saved trust, and that trust must stop the card from coming back.
const model = { provider: "openrouter", id: "google/gemini-helium", name: "Gemini Helium" };
const screenshot = { type: "image", data: "Zml4dHVyZQ==", mimeType: "image/png" };

function start(t: TestContext) {
  registerPiProviders();
  const previous = _setBrokerClientForTest(Object.assign(Object.create(BrokerClient.prototype), { call: async (method: string) => {
    throw new Error("Unexpected broker request " + method);
  } }));
  t.after(() => { _setBrokerClientForTest(previous); });
  const state = resetUser(LOCAL_USER);
  state.settings.modelDisclosure = { tools: "allow" };
  const chat: Chat = {
    id: "chat_screenshot_trust", title: "Browser", projectId: null, createdAt: 1, updatedAt: 1, pinned: false,
    model: null, thinkingEffort: "high", memoryPaused: true, running: false, waiting: null, preview: "",
  };
  state.chats.push(chat);
  const run = new RunSession(LOCAL_USER, chat, model, []);
  t.after(() => run.stop());
  run.begin();
  const cards: ApprovalPart[] = [];
  const answers: { always: boolean; decision: "approve" | "deny" }[] = [];
  t.after(subscribe(LOCAL_USER, event => {
    if (event.type !== "part.upsert" || event.chatId !== chat.id || event.part.type !== "approval" || event.part.status !== "pending") return;
    const card = event.part;
    cards.push(card);
    const answer = answers.shift() ?? { always: false, decision: "deny" as const };
    setImmediate(() => run.decide({ partId: card.id, decision: answer.decision, always: answer.always, via: "click" }));
  }));
  const review = (text: string) => run.reviewModelDisclosure({
    messages: [{ role: "user", content: "Open the page" },
      { role: "toolResult", toolName: "browser_snapshot", toolCallId: "call_1", content: [{ type: "text", text }, screenshot] }],
  }, AbortSignal.timeout(5000), true, ["tools"], undefined, false, "browser_snapshot");
  return { run, cards, answers, review };
}

test("a screenshot card offers the provider's trust and Always allow stops it repeating", async t => {
  const { run, cards, answers, review } = start(t);
  answers.push({ decision: "approve", always: true });
  assert.equal(await review("Product listing form"), null);
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card?.canAlways, true, "The card must offer Always allow");
  assert.deepEqual(card?.remember, { kind: "model-disclosure", scope: "sensitive" });
  assert.equal(modelDisclosureRules(run.state, model.provider).sensitive, "trust");

  for (const text of ["Category dropdown", "Price field"]) assert.equal(await review(text), null);
  assert.equal(cards.length, 1, "Saved trust covers later screenshots without another card");
});

test("a one-time screenshot approval saves nothing and the next screenshot asks again", async t => {
  const { run, cards, answers, review } = start(t);
  answers.push({ decision: "approve", always: false }, { decision: "deny", always: false });
  assert.equal(await review("Product listing form"), null);
  assert.equal(modelDisclosureRules(run.state, model.provider).sensitive, "ask");
  assert.ok(await review("Category dropdown"));
  assert.equal(cards.length, 2);
});

test("trust for screenshots leaves credential checks on the text", async t => {
  const { run, cards, review } = start(t);
  run.state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  assert.equal(await review("Category dropdown"), null);
  assert.ok(await review("-----BEGIN PRIVATE KEY-----"));
  assert.ok(cards.every(card => !card.canAlways), "A detected credential is never saved");
});
