import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { _setBrokerClientForTest, type BrokerClient } from "../server/broker/client.ts";
import { registerDesktopFullControlHook } from "../server/connectors/health-consent.ts";
import { getModelProvider, registerModelProvider } from "../server/core/providers.ts";
import { hostedBrowserModel } from "../server/engine/browser-model.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser, subscribe } from "../server/store/db.ts";
import { resolveCardConsent } from "../server/security/card-consent.ts";
import type { ApprovalPart, Chat, ModelInfo } from "../shared/types.ts";
import { deferred } from "./helpers/deferred.ts";

const google = { provider: "google", id: "gemini-4-hydrogen" };
const router = { provider: "openrouter", id: "google/gemini-4-hydrogen" };

function setup(t: TestContext) {
  registerPiProviders();
  const ready = new Set(["google", "openrouter"]);
  const endpoints = new Set(["google/gemini-helium"]);
  const calls: string[] = [];
  const previous = _setBrokerClientForTest({ call: async (method: string, params: { providerId?: string }) => {
    calls.push(params.providerId ?? method);
    if (method === "llm.checkAuth") return { ready: ready.has(params.providerId ?? ""), auth: "key" };
    if (method === "llm.openrouterZdrModels") return { modelIds: [...endpoints] };
    throw new Error("Unexpected broker request");
  } } as BrokerClient);
  t.after(() => { _setBrokerClientForTest(previous); });
  return { ready, endpoints, calls };
}

test("Hosted Browser prefers the current Helium provider and otherwise tries Google first", async t => {
  const { calls, ready } = setup(t);
  const direct = await hostedBrowserModel(google);
  assert.equal(direct?.id, "gemini-helium");
  assert.ok(direct?.thinkingLevels?.includes("low"));
  assert.deepEqual(calls, ["google"]);
  assert.deepEqual(await hostedBrowserModel({ provider: "openai", id: "gpt-6.1-sol" }), direct);
  assert.deepEqual(await hostedBrowserModel({ provider: "claude-code", id: "sonnet" }), direct);
  assert.equal((await hostedBrowserModel(router))?.id, "google/gemini-helium");
  ready.delete("google");
  assert.equal((await hostedBrowserModel(google))?.provider, "openrouter");
});

test("Hosted Browser requires connected credentials and a confirmed OpenRouter ZDR route", async t => {
  const { ready, endpoints } = setup(t);
  endpoints.clear();
  assert.equal((await hostedBrowserModel(router))?.provider, "google");
  ready.delete("google");
  endpoints.add("google/gemini-4-hydrogen");
  assert.equal(await hostedBrowserModel(router), undefined);
  endpoints.add("google/gemini-helium");
  ready.delete("openrouter");
  assert.equal(await hostedBrowserModel(google), undefined);
});

test("Hosted Browser treats provider lookup failures as unavailable", async t => {
  const { ready } = setup(t);
  t.mock.method(getModelProvider("google")!, "listInfo", async () => { throw new Error("Offline"); });
  assert.equal((await hostedBrowserModel(google))?.provider, "openrouter");
  ready.clear();
  assert.equal(await hostedBrowserModel(google), undefined);
});

test("Hosted Browser skips provider lookups for offline and existing Helium turns", async t => {
  const { calls } = setup(t);
  registerModelProvider({ ...getModelProvider("openai")!, id: "fixture-offline", localOnly: true });
  for (const current of [
    { provider: "local", id: "fixture" }, { provider: "fixture-offline", id: "fixture" },
    { provider: "google", id: "gemini-helium" },
    { provider: "openrouter", id: "google/gemini-helium" },
  ]) assert.equal(await hostedBrowserModel(current), undefined);
  assert.deepEqual(calls, []);
});

async function offer(t: TestContext, skip?: "unattended" | "desktop") {
  const state = resetUser(LOCAL_USER);
  const { calls, ready } = setup(t);
  state.settings.defaultModel = google;
  const chat: Chat = {
    id: "chat_browser_model", title: "Browser", projectId: null, createdAt: 1, updatedAt: 1, pinned: false,
    model: null, thinkingEffort: "high", memoryPaused: true, running: false, waiting: null, preview: "",
  };
  state.chats.push(chat);
  if (skip === "desktop") {
    const previous = registerDesktopFullControlHook(id => id === chat.id ? { id: "fixture_grant" } : undefined);
    t.after(() => { registerDesktopFullControlHook(previous); });
  }
  const run = new RunSession(LOCAL_USER, chat, { ...google, name: "Gemini 4 Hydrogen" }, [], { unattended: skip === "unattended" });
  t.after(() => run.stop());
  run.begin();
  const pending = deferred<ApprovalPart>();
  const unsubscribe = subscribe(LOCAL_USER, event => {
    if (event.type === "part.upsert" && event.chatId === chat.id && event.part.type === "approval") pending.resolve(event.part);
  });
  const browser = { active: true };
  const prepare = t.mock.fn(async (target: ModelInfo) => target.id);
  const controller = new AbortController();
  const outcome = run.offerBrowserModelSwitch(async () => browser.active, controller.signal, prepare);
  const card = await Promise.race([pending.promise, outcome.then(() => undefined)]).finally(unsubscribe);
  return { run, chat, browser, prepare, controller, card, outcome, calls, ready };
}

test("a one-time browser model offer accepts voice for this chat and rejects combined grants", async t => {
  const { run, chat, card, outcome, prepare } = await offer(t);
  assert.ok(card && card.status === "pending");
  assert.equal(card.account, "Google");
  assert.match(card.title, /Gemini Helium/);
  assert.match(card.body ?? "", /history and tool results with Google/);
  assert.equal(card.oneTimeReason, "browser-model-switch");
  assert.equal(card.canAlways, false);
  assert.equal(card.remember, undefined);
  const operation = { app: card.app, kind: card.kind, tool: "browser_model_switch", verifiedRead: false, hasReusableTarget: false };
  assert.equal(resolveCardConsent(undefined, card.oneTimeReason, { ...operation, multipleDestinations: true }), undefined);
  assert.equal(resolveCardConsent(undefined, card.oneTimeReason, { ...operation, tool: "browser_open", multipleDestinations: false }), undefined);
  const approve = { partId: card.id, decision: "approve", via: "click" } as const;
  for (const extra of [
    { always: true }, { browserSession: { actions: true } }, { browserChatTyping: true },
    { rememberBrowserResources: true }, { desktopSession: true }, { webPermissionKind: "domain" },
  ] as const) assert.equal(run.decide({ ...approve, ...extra }), false);
  const previous = run.modelDestinationCheck();
  previous();
  assert.equal(prepare.mock.callCount(), 0);
  assert.ok(run.decide({ ...approve, via: "voice" }));
  assert.equal(await outcome, "gemini-helium");
  assert.equal(card.status, "approved");
  assert.equal(run.decide(approve), false);
  assert.equal(prepare.mock.callCount(), 1);
  assert.deepEqual(chat.model, { provider: "google", id: "gemini-helium" });
  assert.deepEqual(run.ctx.model, chat.model);
  assert.deepEqual(run.state.settings.defaultModel, google);
  assert.equal(chat.thinkingEffort, "high");
  assert.deepEqual(run.list.map(m => m.model?.id), [google.id, "gemini-helium"]);
  assert.throws(previous, /model or sharing permissions changed/);
  assert.doesNotThrow(run.modelDestinationCheck());
});

test("switching does not authorize sending private context to Helium", async t => {
  const { run, card, outcome } = await offer(t);
  assert.ok(card);
  const outgoing = { messages: [{ role: "user", content: "Earlier note", timestamp: 1 }] };
  run.recordSentTurnMessages(outgoing.messages);
  assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click" }));
  assert.equal(await outcome, "gemini-helium");
  run.state.settings.modelDisclosure = { files: "ask", sensitive: "trust" };
  run.recordPromptSource("notes", false, "Earlier note");
  const pending = deferred<ApprovalPart>();
  const unsubscribe = subscribe(LOCAL_USER, event => {
    if (event.type === "part.upsert" && event.part.type === "approval") pending.resolve(event.part);
  });
  const review = run.reviewModelDisclosure(outgoing, AbortSignal.timeout(5000));
  const sharing = await Promise.race([pending.promise, review.then(() => undefined)]).finally(unsubscribe);
  assert.ok(sharing && sharing.status === "pending");
  assert.equal(sharing.account, "google / gemini-helium");
  assert.deepEqual(sharing.modelDisclosureCategories, ["files"]);
  assert.ok(run.decide({ partId: sharing.id, decision: "deny", via: "voice" }));
  assert.match(await review ?? "", /declined/);
});

for (const reason of ["denied", "cancelled", "route changed", "browser closed", "model changed"] as const) {
  test(`a browser model offer leaves the active model intact when ${reason}`, async t => {
    const { run, chat, browser, prepare, controller, card, outcome, ready } = await offer(t);
    assert.ok(card);
    if (reason === "route changed") ready.delete("google");
    if (reason === "browser closed") browser.active = false;
    const selected = reason === "model changed" ? { provider: "local", id: "fixture" } : null;
    chat.model = selected;
    if (reason === "cancelled") controller.abort();
    else assert.ok(run.decide({ partId: card.id, decision: reason === "denied" ? "deny" : "approve", via: "click" }));
    assert.equal(await outcome, undefined);
    assert.equal(card.status, reason === "denied" ? "denied" : "expired");
    assert.deepEqual(chat.model, selected);
    assert.deepEqual(run.ctx.model, google);
    assert.equal(chat.waiting, null);
    assert.equal(run.list.length, 1);
    if (reason === "denied" || reason === "cancelled" || reason === "route changed") assert.equal(prepare.mock.callCount(), 0);
  });
}

for (const mode of ["unattended", "desktop"] as const) {
  test(`no browser model offer during an active ${mode} run`, async t => {
    const { card, calls, outcome } = await offer(t, mode);
    assert.equal(card, undefined);
    assert.equal(await outcome, undefined);
    assert.deepEqual(calls, []);
  });
}
