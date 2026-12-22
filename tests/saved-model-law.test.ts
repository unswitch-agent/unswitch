// One rule for every saved model choice: once the person said always, nothing it covers opens another card.
// Checked for both ways to save it, every kind of request, every place a request starts, and every event that
// is not a revocation. Revoking, another provider or a new sign-in must ask again.
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { connectionRoutes } from "../server/routes/connections.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { ProviderCheckChannel } from "../server/broker/provider-authority.ts";
import { AUXILIARY_PURPOSES, TASK_PERMISSION_REQUIRED } from "../server/broker/protocol.ts";
import { MODEL_DISCLOSURE_CATEGORIES } from "../shared/types.ts";
import type { DispatchPermission } from "../shared/dispatch-permissions.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { recommendedFasterModel, resolveBackgroundModel } from "../server/engine/background-model.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { confirmOpenRouterHelium } from "../server/models/openrouter-models.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker, type TestBrokerHarness } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const text = { role: "user", content: "Summarize the fixture", timestamp: 1 };
const tool = { role: "toolResult", content: [{ type: "text", text: "fixture" }] };
const contents = [[text], [text, tool], [text, { type: "image", data: "fixture" }], [text, tool, { type: "image", data: "fixture" }]];
const task = "job." + "3".repeat(64);
const places = [
  { chatId: "law" }, {}, { chatId: "law", task }, { chatId: "law", task, unattended: true },
  { chatId: "law", task: "today." + "4".repeat(64), unattended: true },
];
const requests = [{ method: "llm.streamSimple", operation: "chat" as const, purpose: undefined },
  ...[undefined, ...AUXILIARY_PURPOSES].map(purpose => ({ method: "llm.completeSimple", operation: "completion" as const, purpose }))];
const oauth = (access: string) => ({ type: "oauth" as const, access, refresh: "fixture-refresh", expires: 1 });
const signal = AbortSignal.timeout(60_000);

const send = (broker: TestBrokerHarness, provider: string, model: string, request: typeof requests[number], place: object, messages: object[]) => {
  const tx = broker.broker["transactions"];
  const channel = new ProviderCheckChannel(() => assert.fail("Unexpected provider challenge"));
  return tx.grants.run({ type: "req", id: 1, method: request.method, purpose: request.purpose, ...place }, channel, signal,
    () => tx.model(provider, model, { messages }, signal, request.operation));
};

/** Every request a saved choice should cover. Returns how many were sent. */
async function sendEverything(broker: TestBrokerHarness, provider: string, models: string[], prompts: unknown[], images: boolean, trace: string) {
  let sent = 0;
  for (const model of models) for (const request of requests) for (const place of places) for (const messages of contents) {
    // Reading text from images has its own choice in Settings. A card for one model still covers it.
    if (request.purpose === "online-ocr" && !images) continue;
    await assert.doesNotReject(send(broker, provider, model, request, place, messages), JSON.stringify({ trace, model, request, place }));
    sent++;
  }
  // Automatic work that names no task has nobody to answer for it.
  for (const request of requests) {
    await assert.rejects(send(broker, provider, models[0]!, request, { unattended: true }, [text]), /requires a person/, trace);
  }
  assert.deepEqual(prompts, [], trace);
  return sent;
}

async function paired(t: TestContext) {
  resetUser(LOCAL_USER);
  const prompts: DispatchPermission[] = [];
  let answer: "always" | "deny" = "deny";
  const open = () => startTestBroker({ reviewPermissionForTest: async card => { prompts.push(card); return answer; } });
  let broker = open();
  t.after(() => broker.close());
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", connectionRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  return {
    prompts,
    get broker() { return broker; },
    answer: (value: typeof answer) => { answer = value; },
    restart: () => { broker.close(); broker = open(); },
    choose: async (provider: string, category: string, allow: boolean) => {
      const policy = allow ? category === "sensitive" ? "trust" : "allow" : "ask";
      const response = await browser.request("/api/connections/model-context?provider=" + provider, { method: "PUT",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ category, policy }) });
      assert.equal(response.status, 200, await response.text());
    },
  };
}

const providers = { key: "openrouter", oauth: "anthropic", external: "claude-code" } as const;
const signIn = async (broker: TestBrokerHarness) => {
  await broker.vault.writeSecret(providers.key, "synthetic-model-key");
  await broker.vault.withEnrollment(providers.oauth, () => broker.vault.modify(providers.oauth, async () => oauth("fixture-one")));
};
const refresh = (broker: TestBrokerHarness) => broker.vault.modify(providers.oauth, async () => oauth("fixture-two"));
const fields = [...MODEL_DISCLOSURE_CATEGORIES, "sensitive"];

for (const [kind, provider] of Object.entries(providers)) {
  it(`choices saved in Settings cover every request to a provider signed in with ${kind}`, { timeout: 60_000 }, async t => {
    const f = await paired(t);
    await signIn(f.broker);
    for (const field of fields) await f.choose(provider, field, true);
    const models = ["fixture/first", "fixture/second"];
    let sent = await sendEverything(f.broker, provider, models, f.prompts, false, "saved");
    await refresh(f.broker);
    sent += await sendEverything(f.broker, provider, models, f.prompts, false, "token renewed");
    // Each choice is needed. Taking one back asks again everywhere.
    for (const field of fields) {
      await f.choose(provider, field, false);
      for (const request of requests) {
        await assert.rejects(send(f.broker, provider, models[0]!, request, places[0]!, [text]), /declined/, field);
        await assert.rejects(send(f.broker, provider, models[0]!, request, places[3]!, [text]), new RegExp(TASK_PERMISSION_REQUIRED), field);
      }
      await f.choose(provider, field, true);
    }
    // Another provider was never chosen.
    for (const other of Object.values(providers)) {
      if (other !== provider) await assert.rejects(send(f.broker, other, models[0]!, requests[0]!, places[0]!, [text]), /declined/, other);
    }
    f.prompts.length = 0;
    f.restart();
    sent += await sendEverything(f.broker, provider, models, f.prompts, false, "restarted");
    // A new sign-in is a new account.
    if (kind === "external") f.broker.broker["transactions"].grants.revoke(provider);
    else await signIn(f.broker);
    await assert.rejects(send(f.broker, provider, models[0]!, requests[0]!, places[0]!, [text]), /declined/);
    t.diagnostic(sent + " requests without a card");
  });

  it(`Always allow on one model card covers every request to that model, signed in with ${kind}`, { timeout: 60_000 }, async t => {
    const f = await paired(t);
    await signIn(f.broker);
    f.answer("always");
    await assert.doesNotReject(send(f.broker, provider, "fixture/first", requests[0]!, places[0]!, [text]));
    assert.equal(f.prompts.length, 1);
    f.prompts.length = 0;
    f.answer("deny");
    await sendEverything(f.broker, provider, ["fixture/first"], f.prompts, true, "saved");
    await refresh(f.broker);
    f.restart();
    await sendEverything(f.broker, provider, ["fixture/first"], f.prompts, true, "renewed and restarted");
    await assert.rejects(send(f.broker, provider, "fixture/second", requests[0]!, places[0]!, [text]), /declined/, "another model");
    const row = f.broker.broker["transactions"].grants.snapshot().saved[0]!;
    f.broker.broker["transactions"].grants.revoke(row.provider);
    await assert.rejects(send(f.broker, provider, "fixture/first", requests[0]!, places[0]!, [text]), /declined/, "revoked");
  });
}

it("background work runs only on the chat's model, the user's pick or the one model Settings recommends", () => {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const state = user(LOCAL_USER);
  state.settings.backgroundModelTier = "fast";
  confirmOpenRouterHelium(["google/gemini-helium"]);
  for (const [provider, id] of [["google", "gemini-4-neon"], ["openrouter", "google/gemini-4-neon"]] as const) {
    assert.match(resolveBackgroundModel(state, { provider, id }).id, /gemini-helium$/, provider);
    assert.equal(resolveBackgroundModel(state, { provider, id }).id, recommendedFasterModel(provider), "Settings names the model that runs");
  }
  // Without a confirmed Zero Data Retention route there is no recommendation, and no substitute either.
  const chat = { provider: "openrouter", id: "~anthropic/claude-sonnet-latest" };
  confirmOpenRouterHelium(null);
  assert.equal(resolveBackgroundModel(state, chat).id, "google/gemini-helium", "a failed lookup keeps the last answer");
  confirmOpenRouterHelium([]);
  assert.deepEqual(resolveBackgroundModel(state, chat), chat);
  // The user's own pick wins on its provider and never moves a chat to another one.
  state.settings.backgroundModel = { provider: "openrouter", id: "google/gemini-4-neon" };
  assert.deepEqual(resolveBackgroundModel(state, chat), state.settings.backgroundModel);
  assert.deepEqual(resolveBackgroundModel(state, { provider: "anthropic", id: "claude-opus-5-5" }), { provider: "anthropic", id: "claude-haiku-5-5" });
  state.settings.backgroundModelTier = "same";
  assert.deepEqual(resolveBackgroundModel(state, chat), chat);
});
