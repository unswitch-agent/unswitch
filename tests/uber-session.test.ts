import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Hono } from "hono";
import { uberPlugin } from "../plugins/uber/server.ts";
import { UberCliError } from "../server/connectors/uber-operations.ts";
import { mountPluginRoutes, registerPlugin, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { onRunCompleted, stopRun, type RunCompletedInfo } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { unwrapUntrustedForDisplay } from "../server/security/untrusted-text.ts";
import { LOCAL_USER as uid, resetUser, user } from "../server/store/db.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { deferred } from "./helpers/deferred.ts";
import { pairTestBrowser, sha256Hex } from "./helpers/signed-request.ts";
import { uberHostFixture } from "./helpers/uber.ts";

// Use the production signed HTTP routes, RunSession and broker IPC. Substitute
// only the model, disclosure classifier and local CLI host. No network or rides.
test("a signed Uber read can be remembered but only the exact one-time booking or cancellation can dispatch", { timeout: 15_000 }, async t => {
  resetUser(uid);
  registerPlugin(uberPlugin);
  const { host, invoke, runtime, wire, calls, writes, state: provider } = uberHostFixture();
  const harness = startTestBroker({ classifyDisclosureForTest: async () => "low" });
  t.after(() => harness.close());
  Object.assign(harness.broker["uber"], { host, invoke, runtime });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", chatRoutes);
  mountPluginRoutes(app);
  const browser = await pairTestBrowser(app, `http://127.0.0.1:${PORT}`, harness.broker.mintPairingToken());
  const post = (path: string, body: object) => browser.request(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  await setExtensionEnabledAsync(uid, "uber", true);
  const status = async () => (await (await browser.request("/api/plugins/uber/status")).json()) as
    { connected: boolean; setup?: { phase: string } };
  while ((await status()).setup?.phase === "installing") await setImmediate(undefined, { signal: t.signal });
  const connected = await post("/api/plugins/uber/connection", { mode: "signin" });
  assert.equal(connected.status, 200, await connected.text());
  while ((await status()).setup?.phase === "waiting") await setImmediate(undefined, { signal: t.signal });
  assert.equal((await status()).connected, true);
  assert.deepEqual(calls, ["me"]);

  const model = { provider: "fixture", id: "rides", name: "Fixture" };
  const chat: Chat = {
    id: "chat_rides", title: "Rides", model, createdAt: 1, updatedAt: 1, projectId: null,
    pinned: false, memoryPaused: true, privateSources: [], running: false, waiting: null, preview: "",
  };
  const state = user(uid);
  state.chats.push(chat);
  const base = "/api/chats/" + chat.id;
  const decide = (body: object) => post(base + "/decisions", body);
  t.after(() => { stopRun(chat.id); });
  for (const [text, action, outcome, reply] of [
    ["Book an UberX from home to Example Station.", "book", "expired", "The confirmation did not match."],
    ["Please get a new quote and request the UberX.", "book", "approved", "Uber received your request."],
    ["Cancel my Uber.", "cancel", "denied", "I kept your ride."],
    ["I changed my mind. Cancel my Uber.", "cancel", "approved", "The ride was cancelled."],
  ] as const) {
    const active = deferred<RunSession>();
    const finish = deferred();
    const done = deferred<RunCompletedInfo>();
    const unsubscribe = onRunCompleted(info => { if (info.chatId === chat.id) done.resolve(info); });
    t.after(() => { unsubscribe(); finish.resolve(); });
    registerModelProvider({
      id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
      listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
      verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
      runTurn: async ({ session }) => {
        assert.ok(session instanceof RunSession);
        active.resolve(session);
        await finish.promise;
        session.textDelta(reply);
        return { failure: null };
      },
    });
    const book = action === "book";
    const response = await post(base + "/messages", { text, viaVoice: book });
    assert.equal(response.status, 202, await response.text());
    const run = await Promise.race([active.promise, done.promise.then(info => assert.fail(info.error ?? info.status))]);
    async function pending() {
      while (!t.signal.aborted) {
        const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
        if (card) return card;
        await setImmediate();
      }
      throw new Error("Expected an Uber review");
    }

    const initial = run.callTool("preview", book ? "uber_preview" : "uber_cancel_preview", book ? wire.args : {}, t.signal);
    if (calls.length === 1) {
      const read = await pending();
      assert.equal(read.app, "uber");
      assert.equal(read.readDuration, "once");
      assert.equal(read.remember?.kind, "plugin-read-auto");
      assert.deepEqual(calls, ["me"]);
      assert.equal((await decide({ partId: read.id, decision: "approve", via: "click", always: true })).status, 200);
    }
    const preview = await initial;
    assert.equal(preview.isError, false, preview.text);
    assert.equal(state.pluginSettings.uber?.readPolicy, "allow");
    if (outcome === "expired") {
      provider.beforeReply = async op => {
        if (op === "status") throw new UberCliError("ride-access");
      };
      const denied = await run.callTool("unavailable", "uber_status", {}, t.signal);
      assert.equal(denied.isError, true);
      assert.match(denied.text, /didn’t grant ride access/);
      assert.equal((await status()).connected, true);
      assert.equal(state.pluginSettings.uber?.readPolicy, "allow");
      assert.equal(calls.filter(op => op === "me").length, 1);
      assert.equal(writes.length, 0);
    }
    const { previewId } = JSON.parse(unwrapUntrustedForDisplay(preview.text));
    assert.ok(previewId);
    const before = writes.length;
    const request = run.callTool("commit", "uber_" + action, { previewId }, t.signal);
    const card = await pending();
    assert.equal(card.id, previewId);
    assert.equal(card.app, "uber");
    assert.equal(card.kind, book ? "write" : "delete");
    assert.equal(card.canAlways, false);
    assert.equal(card.oneTimeReason, "ungrantable-action");
    assert.equal(card.verifyDisplayedRequest, true);
    assert.ok(card.details);
    assert.match(card.details, book ? /21\.10/ : /fee/i);
    assert.doesNotMatch(card.details, /confirmToken|rq_fixture|rc_fixture|private_/);
    assert.equal(writes.length, before);
    const body = {
      partId: card.id, decision: outcome === "denied" ? "deny" : "approve", via: book ? "voice" : "click",
      displayedHash: outcome === "denied" ? undefined : sha256Hex(outcome === "expired" ? card.details.replace("21.10", "1.00") : card.details),
    };
    assert.equal((await decide(body)).status, 200);
    const result = await request;
    assert.equal(result.isError, outcome !== "approved", result.text);
    assert.equal((await decide(body)).status, 409, "an approval cannot be replayed");
    assert.equal(writes.length, before + (outcome === "approved" ? 1 : 0));
    assert.equal(card.status, outcome);
    if (outcome !== "approved") {
      const retry = await run.callTool("repeat", "uber_" + action, { previewId }, t.signal);
      assert.equal(retry.isError, true);
      assert.equal(run.current.parts?.filter(p => p.id === previewId).length, 1, "a used preview cannot produce another card");
      assert.equal(writes.length, before);
    } else assert.match(result.text, book ? /requested/ : /cancelled/);
    finish.resolve();
    const completed = await done.promise;
    unsubscribe();
    assert.equal(completed.status, "done", completed.error);
    assert.ok(state.messages[chat.id].at(-1)?.parts?.some(p => p.type === "text" && p.text === reply));
  }
  assert.deepEqual(writes.map(w => w.op), ["book", "cancel"]);
});
