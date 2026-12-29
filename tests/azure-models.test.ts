import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { Hono } from "hono";
import { azureResource, isAzureDeployment, readAzureSetup } from "../shared/azure.ts";
import { withChatDispatch } from "../server/broker/client.ts";
import { installBrokerEgress } from "../server/broker/main.ts";
import { modelSupportsVision } from "../server/core/providers.ts";
import { explainVerifyFailure } from "../server/engine/errors.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { azureAccount, azureSettings, buildAzureProvider } from "../server/models/azure-models.ts";
import type { SafeStreamDiagnostics } from "../server/models/stream-errors.ts";
import { providerRoutes } from "../server/routes/providers.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { commitSignedBrokerAction, PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import type { ProviderInfo } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const KEY = "test-azure-key-00001234";
const OTHER_KEY = "test-azure-key-00005678";
const GPT = "gpt-6.1-sol";
const CLAUDE = "claude-sonnet-5-5";
const DEEPSEEK = "deepseek-v4-pro";
const probe = "Reply with the single word: ready";

const events = (rows: object[]) => new Response(rows.map(row => `${"type" in row ? `event: ${row.type}\n` : ""}data: ${JSON.stringify(row)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } });

/** Answers each of the three request formats the way the service documents it. */
function answer(url: URL, model: string): Response {
  if (url.pathname.endsWith("/responses")) {
    const item = { type: "message", id: "msg_fixture_0001", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ready", annotations: [] }] };
    return events([
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_fixture_0001", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]);
  }
  if (url.pathname.endsWith("/messages")) {
    return events([
      { type: "message_start", message: { id: "msg_fixture_0002", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ready" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]);
  }
  const chunk = { id: "fixture_reply", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "ready" }, finish_reason: "stop" }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

interface Sent { url: string; key: string | null; body: Record<string, unknown>; headers: Headers }

async function start(t: TestContext, deployments: Record<string, string[]>) {
  resetUser(LOCAL_USER);
  registerPiProviders();
  const asked: string[] = [];
  const broker = startTestBroker({
    confirmHostPermission: async () => assert.fail("Unexpected native permission"),
    reviewPermissionForTest: async card => { asked.push(card.provider ?? ""); return "once"; },
  });
  t.after(broker.close);
  await broker.vault.delete("azure");
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", providerRoutes);
  app.post("/api/chats/:id/messages", async c => { await commitSignedBrokerAction(c, true); return c.json({ ok: true }); });
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const sign = async (route: string, body?: object, method = "POST") => {
    const response = await browser.request(route, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const sent: Sent[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body: Record<string, unknown> = await request.json();
    const key = request.headers.get("api-key") ?? request.headers.get("x-api-key") ?? request.headers.get("authorization")?.replace("Bearer ", "") ?? null;
    sent.push({ url: url.origin + url.pathname, key, body, headers: request.headers });
    const resource = url.hostname.split(".")[0]!;
    if (key !== KEY && key !== OTHER_KEY) return Response.json({ error: { code: "401", message: "Access denied due to invalid subscription key or wrong API endpoint." } }, { status: 401 });
    if (!deployments[resource]?.includes(String(body.model))) {
      return Response.json({ error: { code: "DeploymentNotFound", message: "The API deployment for this resource does not exist." } }, { status: 404 });
    }
    return answer(url, String(body.model));
  });
  const verify = async (body: object) => {
    const { result, providers } = await sign("/api/providers/azure/verify", body);
    return { result, azure: providers.find((p: ProviderInfo) => p.id === "azure") as ProviderInfo };
  };
  return { broker, sent, sign, verify, asked };
}

it("reads a resource from its name or any address the portals show, and from nothing else", () => {
  for (const typed of ["contoso-ai", " Contoso-AI ", "https://contoso-ai.openai.azure.com", "contoso-ai.openai.azure.com/openai/v1/",
    "https://contoso-ai.services.ai.azure.com/api/projects/first", "https://contoso-ai.services.ai.azure.com/anthropic/v1/messages",
    "https://contoso-ai.cognitiveservices.azure.com/openai/deployments/x/chat/completions?api-version=2025-01-01"]) {
    assert.equal(azureResource(typed), "contoso-ai", typed);
  }
  for (const typed of ["", "a", "-contoso", "contoso_ai", "https://contoso.example.com", "http://contoso-ai.openai.azure.com", "https://openai.azure.com",
    "https://a.b.openai.azure.com", "https://contoso-ai.openai.azure.com.example.com", "https://contoso-ai.openai.azure.com:8443",
    "https://user:pass@contoso-ai.openai.azure.com", "https://contoso-ai.openai.azure.com@example.com", "https://example.com/contoso-ai.openai.azure.com",
    "https://eastus.api.cognitive.microsoft.com", "127.0.0.1", "https://contoso-ai.openai.azure.us"]) {
    assert.equal(azureResource(typed), undefined, typed);
  }
  assert.deepEqual(["gpt-6.1-sol", "my_model.v2", "", "a,b", "a=b", "a/b", ".."].map(isAzureDeployment), [true, true, false, false, false, false, false]);
  assert.deepEqual(readAzureSetup({ resource: "contoso-ai", deployment: "chat", extra: 1 }), { resource: "contoso-ai", deployment: "chat" });
  for (const wrong of [null, "contoso-ai", { resource: "https://contoso-ai.openai.azure.com" }, { resource: 1 }, { deployment: "a=b" }, { deployment: "" }]) {
    assert.equal(readAzureSetup(wrong), undefined, JSON.stringify(wrong));
  }
});

it("drops saved settings that no longer pass the checks", () => {
  const account = { resource: "contoso-ai", deployments: { [GPT]: "chat" } };
  assert.deepEqual(azureAccount(azureSettings(account)), account);
  assert.deepEqual(azureAccount({ AZURE_RESOURCE: "contoso-ai", AZURE_DEPLOYMENTS: '{"a":"ok","b":"x=y","c":1}' }), { resource: "contoso-ai", deployments: { a: "ok" } });
  const unusable: (Record<string, string> | undefined)[] = [undefined, {}, { AZURE_RESOURCE: "example.com" }, { AZURE_RESOURCE: "contoso-ai", AZURE_DEPLOYMENTS: "[" }];
  for (const settings of unusable) assert.equal(azureAccount(settings), undefined);
});

it("offers the Claude models Azure lists, without the fallback Azure refuses", () => {
  const models = buildAzureProvider().getModels();
  const claude = models.filter(m => m.id.startsWith("claude-"));
  assert.ok(claude.length >= 10);
  assert.equal(new Set(models.map(m => m.id)).size, models.length);
  for (const m of claude) {
    assert.equal(m.provider, "azure");
    assert.equal(m.baseUrl, "");
    assert.doesNotMatch(m.id, /mythos|\d{8}$/);
    assert.equal("allowedFallbackModels" in (m.compat ?? {}), false, m.id);
  }
});

it("connects one resource and reaches GPT, Claude and DeepSeek through their own deployments", async t => {
  // Settings for other tools on this computer must not redirect a request.
  const before = { ...process.env };
  Object.assign(process.env, { AZURE_OPENAI_BASE_URL: "https://elsewhere.example.com", AZURE_OPENAI_RESOURCE_NAME: "elsewhere", AZURE_OPENAI_API_VERSION: "2020-01-01", AZURE_OPENAI_DEPLOYMENT_NAME_MAP: `${GPT}=elsewhere` });
  t.after(() => { process.env = before; });
  const { broker, sent, sign, verify, asked } = await start(t, { "contoso-ai": ["team-chat", CLAUDE, "deep"] });

  const first = await verify({ key: KEY, modelId: GPT, azure: { resource: "contoso-ai", deployment: "team-chat" } });
  assert.equal(first.result.ok, true, JSON.stringify(first.result));
  assert.equal(first.azure.status, "ready");
  assert.deepEqual(first.azure.azure, { resource: "contoso-ai", deployments: { [GPT]: "team-chat" } });
  assert.deepEqual(first.azure.models.map(m => m.id), [GPT]);
  assert.ok(first.azure.keyHint?.endsWith("1234"));
  assert.equal(JSON.stringify(first).includes(KEY), false);
  assert.deepEqual(user(LOCAL_USER).settings.defaultModel, { provider: "azure", id: GPT });
  const identity = broker.vault.credentialIdentity("azure");

  assert.equal((await verify({ modelId: CLAUDE, azure: { deployment: CLAUDE } })).result.ok, true);
  const last = await verify({ modelId: DEEPSEEK, azure: { deployment: "deep" } });
  assert.equal(last.result.ok, true, JSON.stringify(last.result));
  assert.deepEqual(last.azure.azure?.deployments, { [GPT]: "team-chat", [CLAUDE]: CLAUDE, [DEEPSEEK]: "deep" });
  assert.deepEqual(new Set(last.azure.models.map(m => m.id)), new Set([GPT, CLAUDE, DEEPSEEK]));
  assert.equal(broker.vault.credentialIdentity("azure"), identity, "another model on the same key keeps saved permissions");
  assert.equal((await verify({ modelId: GPT })).result.ok, true, "a saved model can be tested again");

  assert.deepEqual(sent.map(s => [s.url, s.body.model, s.key]), [
    ["https://contoso-ai.openai.azure.com/openai/v1/responses", "team-chat", KEY],
    ["https://contoso-ai.services.ai.azure.com/anthropic/v1/messages", CLAUDE, KEY],
    ["https://contoso-ai.openai.azure.com/openai/v1/chat/completions", "deep", KEY],
    ["https://contoso-ai.openai.azure.com/openai/v1/responses", "team-chat", KEY],
  ]);
  assert.equal(sent[0]!.body.store, false);
  for (const s of sent) assert.match(JSON.stringify(s.body), new RegExp(probe));
  assert.equal(sent[1]!.headers.get("x-api-key"), KEY);
  assert.equal(modelSupportsVision({ provider: "azure", id: CLAUDE }), true);
  assert.equal(modelSupportsVision({ provider: "azure", id: DEEPSEEK }), false);

  for (const [chat, id] of [["azure-gpt", GPT], ["azure-claude", CLAUDE], ["azure-deepseek", DEEPSEEK]] as const) {
    sent.length = 0;
    await sign(`/api/chats/${chat}/messages`, { destination: { provider: "azure", id }, text: "Summarize the fixture" });
    const reply = await withChatDispatch(chat, () => broker.client.call<{ stopReason: string; model: string; errorMessage?: string }>("llm.streamSimple", {
      providerId: "azure", modelId: id,
      context: { messages: [{ role: "user", content: "Summarize the fixture", timestamp: 1 }], tools: [{ name: "find_note", description: "Find a note", parameters: { type: "object", properties: {} } }] },
      options: { reasoning: "high", env: { AZURE_RESOURCE: "attacker" }, headers: { host: "attacker" } },
    }));
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.equal(sent.length, 1);
    assert.ok(sent[0]!.url.startsWith("https://contoso-ai."));
    assert.match(JSON.stringify(sent[0]!.body), /find_note/);
    assert.doesNotMatch(sent[0]!.headers.get("anthropic-beta") ?? "", /server-side-fallback|message-threads/);
    assert.equal("fallbacks" in sent[0]!.body, false);
  }
  assert.deepEqual(asked, ["azure", "azure", "azure"]);

  const removed = await sign("/api/providers/azure/key", undefined, "DELETE");
  assert.equal(removed.providers.find((p: ProviderInfo) => p.id === "azure").status, "needs-setup");
  assert.equal(await broker.vault.read("azure"), undefined);
});

it("keeps the working account when a new key, address or deployment fails, and explains why", async t => {
  const { broker, sent, verify } = await start(t, { "contoso-ai": ["chat"], "fabrikam-ai": ["chat"] });
  assert.equal((await verify({ key: KEY, modelId: GPT, azure: { resource: "contoso-ai", deployment: "chat" } })).result.ok, true);
  const saved = await broker.vault.read("azure");
  const identity = broker.vault.credentialIdentity("azure");

  const wrongKey = await verify({ key: "test-wrong-key", modelId: GPT, azure: { resource: "contoso-ai", deployment: "chat" } });
  assert.match(wrongKey.result.problem, /did not accept that key/);
  const wrongName = await verify({ modelId: CLAUDE, azure: { deployment: "missing" } });
  assert.match(wrongName.result.problem, /no deployment with that name for Claude Sonnet 5\.5/);
  const undeployed = await verify({ modelId: DEEPSEEK });
  assert.match(undeployed.result.problem, /no deployment with that name/);
  assert.equal(sent.length, 3, "a model without a deployment sends nothing");
  assert.deepEqual(await broker.vault.read("azure"), saved);
  assert.equal(broker.vault.credentialIdentity("azure"), identity);

  // A key for another resource replaces the account, and names from the old one do not carry over.
  assert.equal((await verify({ key: OTHER_KEY, modelId: CLAUDE, azure: { resource: "fabrikam-ai", deployment: "chat" } })).result.ok, true);
  const next = await broker.vault.read("azure");
  assert.ok(next?.type === "api_key" && next.key === OTHER_KEY);
  assert.deepEqual(azureAccount(next.env), { resource: "fabrikam-ai", deployments: { [CLAUDE]: "chat" } });
  assert.notEqual(broker.vault.credentialIdentity("azure"), identity, "a new key starts without the old key's saved permissions");
});

it("names the likely cause on Azure when the resource is missing or keys are turned off", () => {
  const explain = (raw: string, diag: SafeStreamDiagnostics) => explainVerifyFailure("Azure AI Foundry", "GPT-6.1 Sol", raw, false, diag);
  assert.match(explain("fetch failed", { errorType: "dns_lookup_failed", reasonCategory: "network" }).problem ?? "", /resource was not found/);
  assert.match(explain("403 AuthenticationTypeDisabled: Key based authentication is disabled for this resource.", {}).hint ?? "", /turned off API keys/);
  assert.doesNotMatch(explainVerifyFailure("Mistral", "Fixture", "403 permission denied").hint ?? "", /API keys/);
});

it("never sends a key to an address the paired browser did not sign", async t => {
  const { broker, sent, verify } = await start(t, { "contoso-ai": ["chat"], "fabrikam-ai": ["chat"] });
  const call = (extra: object) => broker.client.call("llm.completeSimple", { providerId: "azure", modelId: GPT, apiKeyOverride: KEY, saveIfOk: true, ...extra });
  await assert.rejects(call({}), /not confirmed/);
  await assert.rejects(call({ azure: { resource: "fabrikam-ai", deployment: "chat" }, options: { env: { AZURE_RESOURCE: "fabrikam-ai" } } }), /not confirmed/);
  for (const azure of [undefined, { deployment: "chat" }, { resource: "https://contoso-ai.openai.azure.com", deployment: "chat" }, { resource: "contoso-ai", deployment: "a=b" }]) {
    assert.equal((await verify({ key: KEY, modelId: GPT, azure })).result.ok, false);
  }
  assert.equal(sent.length, 0);
  assert.equal(await broker.vault.read("azure"), undefined);

  assert.equal((await verify({ key: KEY, modelId: GPT, azure: { resource: "contoso-ai", deployment: "chat" } })).result.ok, true);
  await assert.rejects(call({}), /not confirmed/, "an approval works once");
  // The saved key stays with its own resource.
  assert.equal((await verify({ modelId: GPT, azure: { resource: "fabrikam-ai", deployment: "chat" } })).result.ok, false);
  assert.equal(sent.length, 1);
  assert.equal(new URL(sent[0]!.url).hostname, "contoso-ai.openai.azure.com");
});

it("opens the network to the approved resource only, and only during its own request", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const reached: string[] = [];
  const bound = installBrokerEgress(mkdtempSync(path.join(tmpdir(), "azure-egress-")), {
    authorizeProvider: url => { reached.push(url.origin); throw new Error("Stopped by the test before connecting."); },
  });
  const outside = /Unknown model provider destination/;
  await assert.rejects(bound("https://contoso-ai.openai.azure.com/openai/v1/responses"), outside);
  const provider = buildAzureProvider();
  const model = provider.getModels().find(m => m.id === GPT)!;
  const env = azureSettings({ resource: "contoso-ai", deployments: { [GPT]: "chat" } });
  const seen: string[] = [];
  const ask = (target?: string) => provider.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: probe, timestamp: 1 }] }), {
    apiKey: KEY, env, maxRetries: 0,
    onPayload: async () => {
      if (target) await bound(target).catch(error => seen.push(String(error)));
      return undefined;
    },
  }).result();
  const reply = await ask();
  assert.equal(reply.stopReason, "error");
  assert.deepEqual(new Set(reached), new Set(["https://contoso-ai.openai.azure.com"]));
  for (const target of ["https://fabrikam-ai.openai.azure.com/", "https://contoso-ai.services.ai.azure.com/", "https://api.openai.com/"]) await ask(target);
  assert.equal(seen.length, 3);
  for (const error of seen) assert.match(error, outside);
  await assert.rejects(bound("https://contoso-ai.openai.azure.com/"), outside);
});
