import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { calculateCost } from "@earendil-works/pi-ai";
import { Hono } from "hono";
import { withChatDispatch, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { knownModel, modelSupportsVision } from "../server/core/providers.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { buildTrustedRouterProvider } from "../server/models/trustedrouter-models.ts";
import { explainVerifyFailure } from "../server/engine/errors.ts";
import { providerRoutes } from "../server/routes/providers.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { PORT, sameOriginOnly, sessionOnly, commitSignedBrokerAction } from "../server/security/gate.ts";
import { LOCAL_USER, user, resetUser, _reloadFromDiskForTest } from "../server/store/db.ts";
import { modelTransferDecision } from "../server/disclosure/model-transfer.ts";
import { MODEL_DISCLOSURE_CATEGORIES, type ModelInfo, type ProviderInfo } from "../shared/types.ts";
import { OCR_PROMPT, OCR_SYSTEM } from "../shared/online-ocr.ts";
import type { DispatchPermission } from "../shared/dispatch-permissions.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const destination = { provider: "openrouter", id: "google/gemini-4-neon" };
const text = "Summarize the fixture";
const settings = "/api/connections/model-context?provider=" + destination.provider;
const message = { role: "user", content: text, timestamp: 1 };
const tool = { role: "toolResult", content: [{ type: "text", text: "fixture@example.test" }] };
const fields = [...MODEL_DISCLOSURE_CATEGORIES, "sensitive"] as const;

async function start(t: TestContext, realCompletion = false, review: "deny" | "once" = "deny") {
  const prompts: DispatchPermission[] = [];
  const broker = startTestBroker({
    confirmHostPermission: async () => assert.fail("Unexpected native permission"),
    reviewPermissionForTest: async card => { prompts.push(card); return review; },
  });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", providerRoutes);
  app.route("/api", connectionRoutes);
  for (const path of ["/api/chats/:id/messages", "/api/chats/:id/decisions"]) {
    app.post(path, async c => { await commitSignedBrokerAction(c, true); return c.json({ ok: true }); });
  }
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const sign = async (path: string, body?: object, method = "POST") => {
    const response = await browser.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const pi = broker.broker["piModels"];
  const deliveries: unknown[] = [];
  const reply = { role: "assistant", content: [{ type: "text", text: "ready" }], stopReason: "stop" };
  if (!realCompletion) t.mock.method(pi, "completeSimple", async (_model: unknown, context: unknown) => { deliveries.push(context); return reply; });
  if (!realCompletion) t.mock.method(pi, "streamSimple", (_model: unknown, context: unknown) => {
    deliveries.push(context);
    return { async *[Symbol.asyncIterator]() { yield { type: "text_delta", delta: "ready" }; }, async result() { return reply; } };
  });
  const edit = (category: typeof fields[number] | "images", allow = true) =>
    sign(settings, { category, policy: allow ? category === "sensitive" ? "trust" : "allow" : "ask" }, "PUT");
  const send = (chat: string) => sign("/api/chats/" + chat + "/messages", { destination, text });
  const stream = (chat: string, messages: object[] = [message, tool], modelId = destination.id) =>
    withChatDispatch(chat, () => broker.client.call("llm.streamSimple", {
      providerId: destination.provider, modelId, context: { messages, tools: [{ name: "fixture" }] },
    }));
  return { broker, prompts, deliveries, edit, send, stream, sign };
}

it("signed provider verification sends exactly one fixed probe without asking for general completion access", async t => {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const { broker, prompts, deliveries, sign } = await start(t);
  t.after(broker.close);
  await broker.vault.writeSecret(destination.provider, "synthetic-probe-key");
  const { result } = await sign("/api/providers/openrouter/verify", { modelId: destination.id });
  assert.deepEqual(prompts, []);
  assert.equal(result.ok, true, result.problem);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(deliveries[0]), (k, v) => k === "timestamp" ? undefined : v),
    { messages: [{ role: "user", content: "Reply with the single word: ready" }] });
  await assert.rejects(broker.client.call("llm.completeSimple", { providerId: destination.provider, modelId: destination.id,
    verifyOnly: true, context: { messages: [message] } }), /declined|expired/);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(await broker.client.call("permissions.list"), { pending: null, saved: [] });
});

it("a cancelled verification does not blame the provider", () => {
  assert.match(explainVerifyFailure("OpenRouter", "Fixture", "Request was cancelled.").problem ?? "", /cancelled/i);
});

it("connects Mistral directly, preserves the saved key after a failed replacement and streams a signed chat", async t => {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const { broker, sign, prompts } = await start(t, true, "once");
  t.after(broker.close);
  const provider = "mistral";
  const modelId = "mistral-large-latest";
  const target = { provider, id: modelId };
  const key = "test-key-00001234";
  const sent: Request[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push(request);
    if (request.headers.get("authorization") !== "Bearer " + key) {
      return Response.json({ detail: "Invalid API Key" }, { status: 401 });
    }
    const chunk = { id: "fixture_reply", object: "chat.completion.chunk", model: modelId,
      choices: [{ index: 0, delta: { role: "assistant", content: "ready" }, finish_reason: "stop" }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });

  const catalog: ModelInfo[] = await sign("/api/providers/mistral/models", undefined, "GET");
  assert.deepEqual(catalog.filter(m => m.recommended).map(m => m.id), [modelId]);
  assert.ok(catalog.some(m => m.id === "ministral-8b-latest"));
  assert.deepEqual(knownModel(target), target);
  assert.equal(modelSupportsVision(target), true);
  assert.equal(modelSupportsVision({ provider, id: "codestral-latest" }), false);
  await assert.rejects(broker.client.call("llm.login", { providerId: provider }), /Unsupported LLM provider/);
  const verify = (key?: string) => sign("/api/providers/mistral/verify", { modelId, key });
  const saved = await verify(key);
  assert.equal(saved.result.ok, true, JSON.stringify(saved.result));
  const info = saved.providers.find((p: ProviderInfo) => p.id === provider);
  assert.equal(info.auth, "key");
  assert.ok(info.keyHint.endsWith("1234"));
  assert.equal(JSON.stringify(saved).includes(key), false);
  assert.deepEqual(user(LOCAL_USER).settings.defaultModel, target);
  assert.equal((await verify("fixture-invalid-key")).result.ok, false);
  assert.equal((await verify()).result.ok, true);
  assert.equal((await sign("/api/providers/mistral/verify", { key, modelId: "unknown-fixture" })).result.ok, false);
  assert.equal(sent.length, 3);
  for (const request of sent) {
    assert.equal(request.url, "https://api.mistral.ai/v1/chat/completions");
    const body = await request.json();
    assert.equal(body.model, modelId);
    assert.equal(body.stream, true);
    assert.deepEqual(body.messages, [{ role: "user", content: "Reply with the single word: ready" }]);
  }
  assert.equal(prompts.length, 0);
  await sign("/api/chats/mistral-fixture/messages", { destination: target, text });
  const tools = [{ name: "find_note", description: "Find a note", parameters: { type: "object", properties: {} } }];
  const reply = await withChatDispatch("mistral-fixture", () => broker.client.call<{ stopReason: string }>("llm.streamSimple",
    { providerId: provider, modelId, context: { messages: [message], tools }, options: { reasoning: "low" } }));
  assert.equal(reply.stopReason, "stop");
  assert.equal(sent.length, 4);
  const chat = await sent[3]!.json();
  assert.equal(chat.reasoning_effort, "low");
  assert.equal(chat.messages[0].content, text);
  assert.equal(chat.tools[0].function.name, "find_note");
  assert.deepEqual(prompts.map(p => [p.provider, p.model, p.category]), [[provider, modelId, "conversation text, tools and results"]]);
  const removed = await sign("/api/providers/mistral/key", undefined, "DELETE");
  assert.equal(removed.providers.find((p: ProviderInfo) => p.id === provider).status, "needs-setup");
  assert.equal(await broker.vault.read(provider), undefined);
});

it("connects TrustedRouter with a key and requires Zero Data Retention on every request", async t => {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const { broker, sign, prompts } = await start(t, true, "once");
  t.after(broker.close);
  const provider = "trustedrouter";
  const modelId = "anthropic/claude-sonnet-5.5";
  const target = { provider, id: modelId };
  const key = "test-key-00005678";
  const sent: Request[] = [];
  let refuse = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Request(input, init));
    if (refuse) {
      return Response.json({ error: { message: "No route candidates match the requested provider filters" } }, { status: 400 });
    }
    const chunk = { id: "fixture_reply", object: "chat.completion.chunk", model: modelId,
      choices: [{ index: 0, delta: { role: "assistant", content: "ready" }, finish_reason: "stop" }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });

  const catalog: ModelInfo[] = await sign("/api/providers/trustedrouter/models", undefined, "GET");
  assert.deepEqual(catalog.filter(m => m.recommended).map(m => m.id), [modelId]);
  assert.equal(catalog.slice(0, 7).at(-1)?.id, "trustedrouter/zdr", "every suggested model is in the catalog");
  assert.ok(catalog.length > 50);
  assert.deepEqual(knownModel(target), target);
  assert.equal(modelSupportsVision(target), true);
  await assert.rejects(broker.client.call("llm.login", { providerId: provider }), /Unsupported LLM provider/);

  const verify = (apiKey?: string) => sign("/api/providers/trustedrouter/verify", { modelId, key: apiKey });
  const saved = await verify(key);
  assert.equal(saved.result.ok, true, JSON.stringify(saved.result));
  assert.equal(JSON.stringify(saved).includes(key), false);
  refuse = true;
  const refused = await verify();
  assert.match(refused.result.problem, /Zero Data Retention/);
  assert.match(refused.result.hint, /TrustedRouter ZDR/);
  refuse = false;
  await sign("/api/chats/trustedrouter-fixture/messages", { destination: target, text });
  const tools = [{ name: "find_note", description: "Find a note", parameters: { type: "object", properties: {} } }];
  const reply = await withChatDispatch("trustedrouter-fixture", () => broker.client.call<{ stopReason: string }>("llm.streamSimple",
    { providerId: provider, modelId, context: { messages: [message], tools }, options: { reasoning: "low", cacheRetention: "long" } }));
  assert.equal(reply.stopReason, "stop");
  assert.equal(sent.length, 3);
  const bodies = await Promise.all(sent.map(request => request.json()));
  for (const [i, body] of bodies.entries()) {
    assert.equal(sent[i]!.url, "https://api.trustedrouter.com/v1/chat/completions");
    assert.equal(sent[i]!.headers.get("authorization"), "Bearer " + key);
    assert.equal(sent[i]!.headers.get("x-title"), "Unswitch");
    assert.equal(body.model, modelId);
    assert.deepEqual(body.provider, { zdr: true, data_collection: "deny" });
    assert.equal(body.store, false);
  }
  assert.deepEqual(bodies[2].reasoning, { effort: "low" });
  assert.equal(bodies[2].tools[0].function.name, "find_note");
  // TrustedRouter answers 501 to prompt_cache_retention, and its Claude routes refuse a cache that lasts an hour.
  assert.equal("prompt_cache_retention" in bodies[2], false);
  assert.deepEqual(bodies[2].messages[0].content[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(prompts.map(p => [p.provider, p.model]), [[provider, modelId]]);
});

it("lists TrustedRouter models by what their Zero Data Retention routes offer", () => {
  const models = new Map(buildTrustedRouterProvider().getModels().map(m => [m.id, m]));
  const cost = (id: string, tokens: { input: number; output?: number; cacheRead?: number; cacheWrite?: number }) => {
    const usage = { output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, ...tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    return Number(calculateCost(models.get(id)!, usage).total.toFixed(6));
  };
  for (const model of models.values()) {
    assert.equal(model.compat?.supportsLongCacheRetention, false, model.id);
    assert.ok(model.contextWindow >= 128_000 && model.maxTokens <= model.contextWindow * 0.9, model.id);
  }
  // Only a route that keeps data takes tools for the first two. The last two have no allowed route that fits 128K tokens.
  for (const id of ["anthropic/claude-opus-4.8", "anthropic/claude-sonnet-5", "qwen/qwen3.5-27b", "mistralai/mistral-small-2603"]) {
    assert.equal(models.has(id), false, id);
  }
  // OpenAI refuses tools with thinking on Chat Completions for GPT-5.4 Mini, but not for GPT-5.2.
  assert.deepEqual(["openai/gpt-5.4-mini", "openai/gpt-5.2"].map(id => models.get(id)!.reasoning), [false, true]);
  assert.equal(models.get("deepseek/deepseek-v3.2")!.contextWindow, 131_072, "another route that keeps data fits 163,840");
  // One of the routes for GLM 5.4 takes no images, and TrustedRouter may pick it.
  assert.deepEqual(["anthropic/claude-sonnet-5.5", "moonshotai/kimi-k3.1-pro", "z-ai/glm-5.4", "openai/gpt-4o"]
    .map(id => models.get(id)!.input.includes("image")), [true, true, false, false]);

  assert.equal(cost("moonshotai/kimi-k3.1-pro", { input: 1_000_000, output: 1_000_000 }), 11.394);
  assert.equal(cost("anthropic/claude-opus-5.5", { input: 0, cacheWrite: 100_000 }), 0.58025, "a cache write costs 1.25 times the input price");
  assert.equal(cost("anthropic/claude-haiku-5.5", { input: 100_000 }), 0.011605);
  assert.equal(cost("anthropic/claude-haiku-5.5", { input: 80_000, cacheRead: 80_000, cacheWrite: 80_000 }), 0.109087, "cached tokens count toward a long prompt");
  assert.equal(cost("x-ai/grok-4.7", { input: 200_000, output: 1_000 }), 0.85666);
});

it("verifies GPT-6.1 Sol with a saved ChatGPT sign-in, including a slow first response, abort and retry", async t => {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const { broker, prompts, sign } = await start(t, true);
  t.after(broker.close);
  const access = "fixture-chatgpt-access";
  await broker.vault.withEnrollment("openai", () => broker.vault.modify("openai", async () => ({
    type: "oauth", access, refresh: "fixture-refresh", expires: Date.now() + 3_600_000,
  })));
  const modelId = "gpt-6.1-sol";
  const verify = () => sign("/api/providers/openai/verify", { modelId });
  const timeout = AbortSignal.timeout;
  let elapsed = 31_000;
  const deadlines = new Map<AbortController, number>();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 30_000 && ms !== 90_000) return timeout(ms);
    const controller = new AbortController();
    deadlines.set(controller, ms);
    return controller.signal;
  });
  const sent: Request[] = [];
  let outcome = "completed";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Request(input, init));
    // Advance the setup deadline with the request in flight, without sleeping or retrying.
    for (const [controller, ms] of deadlines) {
      if (elapsed >= ms) controller.abort(new DOMException("Timeout", "TimeoutError"));
    }
    deadlines.clear();
    const item = { id: "msg_fixture_0001", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "ready", annotations: [] }] };
    const response = { id: "resp_fixture", object: "response", model: modelId, output: [item] };
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response." + outcome, response: { ...response, status: outcome,
        ...(outcome === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}) } },
    ];
    return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  const first = await verify();
  assert.equal(first.result.ok, true, JSON.stringify(first.result));
  assert.equal(first.result.model.id, modelId);
  assert.equal(first.providers.find((p: { id: string }) => p.id === "openai").auth, "sign-in");
  assert.equal(sent.length, 1);
  const request = sent[0]!;
  assert.equal(request.url, "https://api.openai.com/v1/responses");
  assert.equal(request.headers.get("authorization"), "Bearer " + access);
  const body = await request.json();
  assert.equal(body.model, modelId);
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.equal(body.reasoning.effort, "low");
  assert.equal(body.max_output_tokens, undefined);
  assert.equal(body.input.length, 1);
  assert.match(JSON.stringify(body.input), /Reply with the single word: ready/);
  assert.equal(body.tools, undefined);
  elapsed = 90_000;
  const interrupted = await verify();
  assert.equal(interrupted.result.ok, false);
  assert.match(interrupted.result.problem, /timed out/);
  assert.doesNotMatch(JSON.stringify(interrupted), /reason=aborted|OpenAI returned an error|fixture-chatgpt-access/);
  assert.equal(sent.length, 2);
  elapsed = 0;
  const aborted = t.mock.method(broker.broker["piModels"], "completeSimple", async () =>
    ({ stopReason: "aborted", content: [], errorMessage: "AbortError" }));
  const cancelled = await verify();
  aborted.mock.restore();
  assert.equal(cancelled.result.ok, false);
  assert.match(cancelled.result.problem, /cancelled/i);
  assert.equal(cancelled.result.detail, undefined);
  assert.equal(cancelled.providers.find((p: { id: string }) => p.id === "openai").auth, "sign-in");
  outcome = "incomplete";
  assert.equal((await verify()).result.ok, false);
  outcome = "completed";
  assert.equal((await verify()).result.ok, true);
  assert.equal((await sign("/api/providers/openai/verify", { modelId: "unknown-fixture" })).result.ok, false);
  assert.equal(sent.length, 4);
  assert.deepEqual(prompts, []);
  assert.deepEqual(await broker.client.call("permissions.list"), { pending: null, saved: [] });
});

it("complete signed chat trust covers tool turns across chats and vault restart", async t => {
  resetUser(LOCAL_USER);
  let f = await start(t);
  t.after(() => f.broker.close());
  await f.broker.vault.writeSecret(destination.provider, "synthetic-chat-key");
  for (const key of fields) await f.edit(key);
  for (const chat of ["first", "next", "restarted"]) {
    if (chat === "restarted") {
      f.broker.close();
      _reloadFromDiskForTest();
      f = await start(t);
    }
    await f.send(chat);
    const before = f.deliveries.length;
    for (const messages of [[message], [message, tool], [message, tool, tool]]) {
      const transfer = await modelTransferDecision(user(LOCAL_USER), "chat", { operation: "model_input",
        destination: destination.provider, outgoing: { messages }, intent: text, sources: ["memory", "notes", "imap-mail"] }, { provider: destination.provider });
      assert.equal(transfer.needsReview, false, JSON.stringify(transfer));
      const result = await Promise.allSettled([f.stream(chat, messages)]);
      assert.deepEqual(f.prompts, [], chat + " must have zero broker prompts");
      assert.equal(result[0]?.status, "fulfilled");
    }
    assert.equal(f.deliveries.length, before + 3);
  }
  const { attachmentIntro } = await import("../server/store/transcript-privacy.ts");
  await f.sign("/api/chats/files/messages", { destination, text, attachments: [{ name: "example.txt" }] });
  const attached = { ...message, content: text + attachmentIntro(1) + '<attached-file-111111111111 name="example.txt">fixture</attached-file-111111111111>' };
  await f.stream("files", [attached]);
  await f.stream("files", [attached, tool]);
  assert.deepEqual(f.prompts, []);
  // The four choices are for the provider, so they do not depend on who started the request or which of its models runs.
  await assert.doesNotReject(f.stream("unsigned"));
  await assert.doesNotReject(f.stream("restarted", [message, tool], "google/gemini-4-carbon"));
  await assert.doesNotReject(withScheduledDispatch("other." + "a".repeat(64), true, () => f.stream("restarted")));
  assert.deepEqual(f.prompts, []);
  const count = f.deliveries.length;
  for (const field of fields) {
    await f.edit(field, false);
    await f.send("next");
    await assert.rejects(f.stream("next"), /declined/);
    await f.edit(field);
  }
  await f.broker.vault.writeSecret(destination.provider, "synthetic-replacement");
  await f.send("replacement");
  await assert.rejects(f.stream("replacement"), /declined/);
  assert.equal(f.deliveries.length, count);
});

// Finite state machine. Each bit represents one independent, affirmative Settings
// choice. Exercise every outgoing edge, including writes which leave a bit unchanged.
// The oracle has no dependency on the production permission or category resolvers.
it("all 128 signed permission transitions agree with runtime disclosure and actual broker delivery", { timeout: 60000 }, async t => {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const f = await start(t);
  t.after(f.broker.close);
  await f.broker.vault.writeSecret(destination.provider, "synthetic-permission-key");
  const bits = ["memory", "tools", "files", "sensitive"] as const;
  assert.deepEqual(fields, bits, "classify new model settings in the state machine");
  const sources = ["project", "imap-mail", "local-files"];
  const token = "fixture-sample";
  const covered = new Set<string>();
  const chat = "transitions";
  for (let state = 0; state < 16; state++) {
    const bit = (index: number) => !!(state & (1 << index));
    for (const [index, field] of bits.entries()) await f.edit(field, bit(index));
    for (let subset = 0; subset < 8; subset++) {
      const active = (index: number) => !!(subset & (1 << index));
      const transfer = await modelTransferDecision(user(LOCAL_USER), "tool-result", {
        operation: "model_input", destination: destination.provider, outgoing: { text: token }, intent: text,
        sources: sources.filter((_, i) => active(i)),
      }, { provider: destination.provider, privateTokens: [token] });
      const missing = bits.slice(0, 3).filter((_, i) => active(i) && !bit(i));
      assert.deepEqual(transfer.missing, missing, JSON.stringify({ state, subset }));
      assert.equal(transfer.needsReview, !bit(3) || missing.length > 0, JSON.stringify({ state, subset }));
    }
    for (const [index, field] of bits.entries()) {
      for (const value of [true, false]) {
        const next = value ? state | (1 << index) : state & ~(1 << index);
        const trace = JSON.stringify({ state, field, value, next });
        const settings = await f.edit(field, value);
        assert.deepEqual(settings, { images: "ask", ...Object.fromEntries(bits.map((key, i) => [key,
          next & (1 << i) ? i === 3 ? "trust" : "allow" : "ask"])) }, trace);
        await f.send(chat);
        const deliveries = f.deliveries.length;
        const prompts = f.prompts.length;
        const results = await Promise.allSettled([f.stream(chat), f.stream(chat)]);
        const allowed = next === 15;
        assert.equal(f.prompts.length - prompts, allowed ? 0 : 2, trace);
        assert.equal(f.deliveries.length - deliveries, allowed ? 2 : 0, trace);
        assert.ok(results.every(r => allowed ? r.status === "fulfilled" : r.status === "rejected" && /declined/.test(r.reason.message)), trace);
        covered.add(trace);
        if (value !== bit(index)) await f.edit(field, bit(index));
      }
    }
  }
  assert.equal(covered.size, 128);
  t.diagnostic("16 states, 128 signed edits, 128 source subsets, 256 broker requests");
});

it("one saved choice per model covers every purpose and kind of content, and no other model", async t => {
  const { AUXILIARY_PURPOSES } = await import("../server/broker/protocol.ts");
  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  const prompts: DispatchPermission[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async card => { prompts.push(card); return "always"; } });
  t.after(broker.close);
  const transactions = broker.broker["transactions"];
  const channel = new ProviderCheckChannel(() => assert.fail("Unexpected provider challenge"));
  const signal = AbortSignal.timeout(10000);
  await broker.vault.writeSecret(destination.provider, "synthetic-model-key");
  const image = { type: "image", data: "fixture" };
  // The narrowest request comes first, which is how a chat normally grows.
  for (const [index, model] of [destination.id, "google/other-model"].entries()) {
    for (const purpose of [undefined, ...AUXILIARY_PURPOSES]) {
      for (const messages of [[message], [message, image], [message, tool], [message, tool, image]]) {
        await transactions.grants.run({ type: "req", id: 1, method: "llm.completeSimple", purpose }, channel, signal,
          () => transactions.model(destination.provider, model, { messages }, signal, "completion"));
        assert.equal(prompts.length, index + 1, purpose ?? "general");
      }
    }
  }
  assert.deepEqual(transactions.grants.snapshot().saved.map(row => [row.model, row.purpose, row.reach]),
    [[destination.id, "Model", "everywhere"], ["google/other-model", "Model", "everywhere"]]);
});

it("a local verification deadline reports a timeout without a general permission request", async t => {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const f = await start(t);
  t.after(f.broker.close);
  await f.broker.vault.writeSecret(destination.provider, "synthetic-provider-key");
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 30_000 ? AbortSignal.abort(new DOMException("Timeout", "TimeoutError")) : timeout(ms));
  const { result } = await f.sign("/api/providers/openrouter/verify", { modelId: destination.id });
  assert.equal(result.ok, false);
  assert.match(result.problem, /timed out/);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.deliveries, []);
});

it("exhaustive trust graph for Composio metadata, Other apps and MCP", async t => {
  const { DISCLOSURE_TRUST_OWNERS } = await import("../shared/consent-registry.ts");
  const { applyDisclosureTrust } = await import("../server/engine/remember.ts");
  const { setOtherApp } = await import("../server/connectors/access.ts");
  const { applyConnectionStates } = await import("../server/connectors/composio/status.ts");
  const { reviewFor, reviewComposioMetadata } = await import("../server/connectors/composio/index.ts");
  const { setComposioDisclosurePolicies } = await import("../server/connectors/composio/policy.ts");
  const { reviewMcpCall, updateMcpServer } = await import("../server/connectors/mcp.ts");
  const uid = LOCAL_USER;
  resetUser(uid);
  const broker = startTestBroker();
  t.after(broker.close);
  applyConnectionStates(uid, { items: [{ toolkit_slug: "tavily" }] });
  setOtherApp(uid, "tavily", "ask", "ask");
  user(uid).mcpServers.push({ id: "mcp_docs", name: "Docs", transport: "http", url: "https://docs.example.org/mcp",
    access: "ask", enabled: true, createdAt: 1 });
  const targets = [
    { kind: "composio", label: "Composio" },
    { kind: "other-app", id: "tavily", label: "Tavily" },
    { kind: "mcp", serverId: "mcp_docs", label: "Docs" },
  ] as const;
  assert.deepEqual(Object.keys(DISCLOSURE_TRUST_OWNERS).sort(),
    ["connection", "web", "plugin", ...targets.map(d => d.kind)].sort(), "Model every disclosure owner");
  const set = async (i: number, allow: boolean) => {
    const target = targets[i]!;
    if (allow) await applyDisclosureTrust(uid, target, undefined);
    else if (target.kind === "composio") setComposioDisclosurePolicies(uid, { policy: "ask" });
    else if (target.kind === "other-app") setOtherApp(uid, target.id, undefined, "ask");
    else await updateMcpServer(uid, target.serverId, { disclosurePolicy: "ask" });
  };
  let edges = 0;
  for (let mask = 0; mask < 8; mask++) {
    for (const i of targets.keys()) await set(i, !!(mask & (1 << i)));
    for (const i of targets.keys()) {
      for (const value of [true, false]) {
        const next = value ? mask | (1 << i) : mask & ~(1 << i);
        const trace = JSON.stringify({ mask, i, value });
        await set(i, value);
        _reloadFromDiskForTest();
        const meta = reviewComposioMetadata("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: "fixture" }] },
          { userId: uid, privateDataRead: true });
        assert.equal(meta.outcome, (next & 1) ? "allow" : "ask", trace);
        const app = reviewFor(uid, { tools: [{ tool_slug: "TAVILY_SEARCH", arguments: { query: "fixture" } }] },
          { privateSources: ["gmail"] });
        assert.deepEqual(app.transfers?.map(send => send.trusted), [!!(next & 2)], trace);
        // An unverified action still asks. It must never re-offer saved trust.
        assert.equal(app.outcome, "ask", trace);
        for (const credentialEnrollment of ["none", "different"]) {
          const mcp = reviewMcpCall(user(uid).mcpServers[0]!, { name: "search_pages" }, { q: "fixture" },
            { userId: uid, privateSources: ["gmail"], credentialEnrollment });
          assert.equal(mcp.outcome, "ask", trace);
          assert.equal(!!mcp.request.disclosureTrustTarget, !(next & 4) || credentialEnrollment === "different", trace);
        }
        edges++;
        if (next !== mask) await set(i, !value);
      }
    }
  }
  assert.equal(edges, 48);
  t.diagnostic("8 joint states, 48 permission edits with reload and credential checks");
});

it("one signed image approval sends one image, and Always allow covers only images until it is revoked", async t => {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const f = await start(t);
  t.after(f.broker.close);
  await f.broker.vault.writeSecret(destination.provider, "synthetic-image-key");
  const ocr = { systemPrompt: OCR_SYSTEM, messages: [{ role: "user", timestamp: 1, content: [
    { type: "text", text: OCR_PROMPT }, { type: "image", mimeType: "image/jpeg", data: "/9j/4AAQ" }] }] };
  const read = (chat = "first", context: object = ocr) => withChatDispatch(chat, () => withProviderDispatch(() => {}, undefined, () =>
    f.broker.client.call("llm.completeSimple", { providerId: destination.provider, modelId: destination.id, context }), undefined, false, "online-ocr"));
  const decide = (extra: object, scope: unknown = "images") => f.sign("/api/chats/first/decisions", { decision: "approve", partId: "image",
    modelConsent: { provider: destination.provider, scope }, ...extra });

  await assert.rejects(read(), /declined/);
  await decide({ via: "voice" });
  await read();
  await assert.rejects(read(), /declined/, "one approval sends one image");
  await decide({ via: "click" });
  await assert.rejects(read("second"), /declined/, "an approval belongs to its chat");
  await decide({ via: "voice", always: true });
  await read();
  await assert.rejects(read(), /declined/, "a spoken answer cannot save a choice");
  await decide({ via: "click", always: true }, ["files"]);
  await assert.rejects(read(), /declined/, "another choice does not cover images");

  const asked = f.prompts.length;
  await decide({ via: "click", always: true });
  await read();
  await read("second");
  assert.equal(f.prompts.length, asked);
  // The image choice covers the fixed reading instruction with one image, and nothing else.
  for (const context of [
    { ...ocr, systemPrompt: "Summarize" }, { ...ocr, tools: [] },
    { ...ocr, messages: [...ocr.messages, message] },
    { ...ocr, messages: [{ ...ocr.messages[0], content: [{ type: "text", text: "fixture notes" }, ocr.messages[0]!.content[1]] }] },
  ]) await assert.rejects(read("first", context), /declined/);
  await f.edit("images", false);
  await assert.rejects(read(), /declined/);
});
