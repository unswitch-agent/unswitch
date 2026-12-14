import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import type { ApprovalPart } from "../shared/types.ts";
import { findLocalLlmSpec } from "../shared/local-llm.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { RunSession } from "../server/engine/session.ts";
import { onRunCompleted, sendMessage, stopRun } from "../server/engine/run.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { providerRoutes } from "../server/routes/providers.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { DATA_DIR, LOCAL_USER, subscribe, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

async function paired(t: TestContext) {
  const harness = startTestBroker();
  t.after(() => harness.close());
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", chatRoutes);
  app.route("/api", settingsRoutes);
  app.route("/api", connectionRoutes);
  app.route("/api", providerRoutes);
  const pair = () => pairTestBrowser(app, `http://127.0.0.1:${PORT}`, harness.broker.mintPairingToken());
  return { harness, pair, browser: await pair() };
}

test("withdrawn and expired signed decisions release the live chat reservation without dispatch", { timeout: 30000 }, async t => {
  const { harness, browser, pair } = await paired(t);
  const id = "pending-ordinary";
  const model = { provider: "decision-fixture", id: "recorder", name: "Decision fixture" };
  let deliveries = 0;
  registerModelProvider({
    id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
    runTurn: async ({ session }) => {
      const result = await (session as RunSession).callAdapter({
        name: "record_choice", label: "Record choice", description: "Record choice", parameters: {},
        running: () => "Recording", review: () => ({ outcome: "ask", request: { kind: "write", title: "Record choice?", fields: [], noAlways: true, oneTimeReason: "ungrantable-action" } }),
        run: () => { deliveries++; return { text: "Recorded", summary: "Recorded" }; },
      }, {}, t.signal);
      assert.equal(result.isError, false, result.text ?? "Expected the tool to run");
      return { failure: null };
    },
  });
  user(LOCAL_USER).chats.push({ id, title: "Consent", model, createdAt: 1, updatedAt: 1, pinned: false, preview: "", memoryPaused: true, running: false, waiting: null, projectId: null });
  t.after(() => { stopRun(id); });
  const cardReady = new Promise<ApprovalPart>(resolve => {
    const off = subscribe(LOCAL_USER, ev => {
      if (ev.type === "part.upsert" && ev.chatId === id && ev.part.type === "approval" && ev.part.status === "pending") { off(); resolve(ev.part); }
    });
  });
  const complete = new Promise<void>(resolve => { const off = onRunCompleted(info => { if (info.chatId === id) { off(); resolve(); } }); });
  assert.deepEqual(sendMessage(LOCAL_USER, id, { text: "Record my choice." }), { ok: true });
  const card = await cardReady;
  const action = { method: "POST", body: JSON.stringify({ partId: card.id, decision: "approve", via: "click" }) };
  const route = "/api/chats/" + id + "/decisions";
  for (const mode of ["withdraw", "expire"]) {
    const signer = await pair();
    const call = harness.client.call.bind(harness.client);
    let commits = 0;
    const hook = t.mock.method(harness.client, "call", async (...args: Parameters<typeof harness.client.call>) => {
      if (args[0] !== "sessions.commitSignedAction") return call(...args);
      commits++;
      if (mode === "withdraw") {
        await call("sessions.revokeCurrent", { cookieToken: signer.cookie.split("=")[1] });
        return call(...args);
      }
      const clock = t.mock.method(Date, "now", () => now + 31_000);
      try { return await call(...args); } finally { clock.mock.restore(); }
    });
    const now = Date.now();
    try { assert.equal((await signer.request(route, action)).status, 409); } finally { hook.mock.restore(); }
    assert.equal(commits, 1);
    assert.equal(deliveries, 0);
  }
  assert.equal((await browser.request(route, action)).status, 200);
  await complete;
  assert.equal(deliveries, 1);
});

test("slow paired resets keep web denies through credential failure, expiry and session withdrawal", { timeout: 45000 }, async t => {
  const { browser, harness, pair } = await paired(t);
  await harness.client.call("web.initialize", { apps: [] });
  const url = "https://blocked.example/fixture";
  assert.equal((await browser.request("/api/connections/built-in/web_fetch/policies", { method: "PATCH",
    body: JSON.stringify({ scope: "url", access: "read", decision: "deny", target: url, remove: false }) })).status, 200);
  const stage = () => harness.client.call("web.stage", { operation: "web_fetch", request: { url }, chat: "reset", apps: [] });
  const reset = { method: "POST", body: JSON.stringify({ forgetKeys: true }) };
  const initialId = user(LOCAL_USER).installId;
  const now = Date.now.bind(Date);
  let elapsed = 0;
  t.mock.method(Date, "now", () => now() + elapsed);
  const forget = harness.vault.forgetCredentials.bind(harness.vault);
  for (const mode of ["failure", "expire", "withdraw", "success"]) {
    elapsed = 0;
    const signer = await pair();
    const teardown = t.mock.method(harness.vault, "forgetCredentials", async () => {
      if (mode === "failure") throw new Error("Recording credential store could not commit");
      if (mode === "withdraw") await harness.client.call("sessions.revokeCurrent", { cookieToken: signer.cookie.split("=")[1] });
      elapsed = mode === "expire" ? 301_000 : 45_000;
      return forget();
    });
    let response: Response;
    try { response = await signer.request("/api/reset", reset); } finally { teardown.mock.restore(); }
    const reopened = new EncryptedVaultStore(DATA_DIR).markBrokerOwned();
    const rules = reopened.readBlob<{ decision: string; target: string }[]>("policy:web-rules:v1") ?? [];
    assert.equal(rules.some(rule => rule.target === url && rule.decision === "deny"), mode !== "success");
    if (mode === "success") {
      assert.equal(response.status, 200, await response.text());
      assert.notEqual(user(LOCAL_USER).installId, initialId);
      assert.ok(await stage());
    } else {
      assert.equal(response.status, mode === "failure" ? 500 : 409);
      assert.equal(user(LOCAL_USER).installId, initialId);
      await assert.rejects(stage, /blocks/i);
    }
  }
});

test("removing the last local model through its paired Settings route retains the offline default", async t => {
  const { browser, harness } = await paired(t);
  const spec = findLocalLlmSpec("qwen3.5-4b")!;
  const state = user(LOCAL_USER);
  state.settings.defaultModel = { provider: "local", id: spec.id };
  await harness.client.call("localLlm.status");
  const file = path.join(DATA_DIR, "broker-private", "local-models", spec.repo, spec.filename);
  fs.writeFileSync(file, "disposable local model");
  const res = await browser.request("/api/providers/local/models/" + spec.id, { method: "DELETE" });
  assert.equal(res.status, 200);
  const body = await res.json() as { settings: { defaultModel: unknown } };
  assert.deepEqual(body.settings.defaultModel, { provider: "local", id: spec.id });
  assert.equal(fs.existsSync(file), false);
});
