import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { it, type TestContext } from "node:test";
import { Hono } from "hono";
import { OWN_SERVER_IDS } from "../shared/own-server-ids.ts";
import { readServerRequest, serverAddress, USUAL_CONTEXT } from "../shared/own-server.ts";
import type { ProviderInfo } from "../shared/types.ts";
import { withChatDispatch } from "../server/broker/client.ts";
import { getModelProvider, knownModel, modelSupportsVision } from "../server/core/providers.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { explainServerFailure, loadOwnServers, registerOwnServers } from "../server/engine/own-servers.ts";
import { connectedServer, listedModels, ownServerModel, ownServerSettings, rememberServer, savedOwnServer } from "../server/models/own-servers.ts";
import { providerRoutes } from "../server/routes/providers.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { commitSignedBrokerAction, PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { ownServerAddresses } from "../server/security/ssrf.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const FIRST = "openai-compatible";
const SECOND = "openai-compatible-2";
const KEY = "test-server-key-00001234";
const MODEL = "org/chat-model:8b";
/** Requests leave through a confined worker, which native Windows cannot start. People run Unswitch in WSL there. */
const skip = process.platform === "win32" ? "Requires an OS sandbox for the HTTP worker" : false;

interface Sent { method: string; path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }
interface Behavior { models?: object[]; key?: string; has?: string[]; refuse?: { status: number; message: string }; redirect?: string }

/** A small server that answers in the format, as vLLM and the others do. */
async function modelServer(t: TestContext, behavior: Behavior) {
  const sent: Sent[] = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", chunk => { text += chunk; });
    request.on("end", () => {
      const body = text ? JSON.parse(text) as Record<string, unknown> : {};
      const { method = "", url = "", headers } = request;
      sent.push({ method, path: url, headers, body });
      const json = (status: number, value: object) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      const refuse = (status: number, message: string) => json(status, { error: { message, type: "invalid_request_error" } });
      if (behavior.redirect) { response.writeHead(307, { location: behavior.redirect }); return response.end(); }
      if (behavior.key && headers.authorization !== `Bearer ${behavior.key}`) return refuse(401, "Unauthorized");
      if (url === "/v1/models") return behavior.models ? json(200, { object: "list", data: behavior.models }) : refuse(404, "Not Found");
      if (url !== "/v1/chat/completions") return refuse(404, "Not Found");
      if (behavior.refuse) return refuse(behavior.refuse.status, behavior.refuse.message);
      if (behavior.has && !behavior.has.includes(String(body.model))) return refuse(404, `The model \`${String(body.model)}\` does not exist.`);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = { id: "fixture_reply", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "ready" }, finish_reason: "stop" }] };
      response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { sent, behavior, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

async function start(t: TestContext) {
  resetUser(LOCAL_USER);
  registerPiProviders();
  registerOwnServers();
  const asked: string[] = [];
  const broker = startTestBroker({
    confirmHostPermission: async () => assert.fail("Unexpected native permission"),
    reviewPermissionForTest: async card => { asked.push(card.provider ?? ""); return "always"; },
  });
  t.after(broker.close);
  for (const id of OWN_SERVER_IDS) {
    await broker.vault.delete(id);
    rememberServer(id, undefined);
  }
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", providerRoutes);
  app.post("/api/chats/:id/messages", async c => { await commitSignedBrokerAction(c, true); return c.json({ ok: true }); });
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const sign = async (route: string, body?: object, method = "POST", status = 200) => {
    const response = await browser.request(route, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const own = (providers: ProviderInfo[]) => providers.filter(p => p.id.startsWith(FIRST));
  const list = (id: string, body: object) => sign(`/api/providers/${id}/server-models`, body);
  const verify = async (id: string, body: object) => {
    const { result, providers } = await sign(`/api/providers/${id}/verify`, body);
    return { result, servers: own(providers), server: own(providers).find(p => p.id === id)! };
  };
  const remove = async (id: string) => own((await sign(`/api/providers/${id}/key`, undefined, "DELETE")).providers);
  const chat = async (name: string, id: string, modelId: string, extra: object = {}) => {
    await sign(`/api/chats/${name}/messages`, { destination: { provider: id, id: modelId }, text: "Summarize the fixture" });
    return withChatDispatch(name, () => broker.client.call<{ stopReason: string; errorMessage?: string }>("llm.streamSimple", {
      providerId: id, modelId,
      context: { messages: [{ role: "user", content: "Summarize the fixture", timestamp: 1 }], tools: [{ name: "find_note", description: "Find a note", parameters: { type: "object", properties: {} } }] },
      options: {}, ...extra,
    }));
  };
  return { broker, asked, sign, list, verify, remove, chat };
}

it("reads the address of a server from what people usually type or copy", () => {
  for (const [typed, address] of [
    ["192.168.1.20:8000", "http://192.168.1.20:8000/v1"],
    [" http://192.168.1.20:8000/ ", "http://192.168.1.20:8000/v1"],
    ["gpu-box:11434", "http://gpu-box:11434/v1"],
    ["gpu-box.local:1234/v1", "http://gpu-box.local:1234/v1"],
    ["localhost:3000", "http://localhost:3000/v1"],
    ["my-mac.tail1234.ts.net:8000", "http://my-mac.tail1234.ts.net:8000/v1"],
    ["models.example.com", "https://models.example.com/v1"],
    ["https://models.example.com/v1/chat/completions", "https://models.example.com/v1"],
    ["https://models.example.com/v1/models", "https://models.example.com/v1"],
    ["https://models.example.com/openai/team-a", "https://models.example.com/openai/team-a"],
    ["http://[fd00::20]:8000", "http://[fd00::20]:8000/v1"],
  ] as const) {
    assert.equal(serverAddress(typed), address, typed);
    assert.equal(serverAddress(address), address, "an address that was read once stays as it is");
  }
  for (const typed of ["", "http://", "ftp://gpu-box", "file:///etc/hosts", "http://user:pass@gpu-box:8000", "http://gpu-box:8000/v1?key=1", "gpu box", "javascript:alert(1)"]) {
    assert.equal(serverAddress(typed), undefined, typed);
  }
});

it("refuses a setup request with a part it cannot use", () => {
  const address = "http://gpu-box:8000/v1";
  assert.deepEqual(readServerRequest({ address, key: " abc ", model: { id: MODEL, contextWindow: 65_536, images: true }, more: 1 }),
    { address, key: "abc", model: { id: MODEL, contextWindow: 65_536, images: true } });
  assert.deepEqual(readServerRequest({ key: "", model: { id: MODEL, images: false } }), { model: { id: MODEL } });
  for (const wrong of [null, [], { address: "gpu-box:8000" }, { address: 1 }, { key: 1 }, { key: "a\nb" }, { model: { id: "" } }, { model: { id: "a\nb" } },
    { model: { id: MODEL, contextWindow: 4_096 } }, { model: { id: MODEL, contextWindow: "65536" } }, { model: { id: MODEL, images: "yes" } }]) {
    assert.equal(readServerRequest(wrong), undefined, JSON.stringify(wrong));
  }
});

it("connects only to addresses that fit the way they were written", async () => {
  const at = (address: string, ...found: string[]) => ownServerAddresses(new URL(address), async () => found.map(entry => ({ address: entry, family: entry.includes(":") ? 6 : 4 })));
  for (const near of ["127.0.0.1", "::1", "10.0.0.5", "172.16.4.4", "192.168.1.20", "100.100.1.2", "fd00::20"]) {
    assert.deepEqual(await at("http://gpu-box:8000/v1", near), [near]);
    assert.deepEqual(await at("https://gpu-box:8000/v1", near), [near]);
  }
  assert.deepEqual(await at("https://models.example.com/v1", "93.184.216.34"), ["93.184.216.34"]);
  await assert.rejects(at("http://models.example.com/v1", "93.184.216.34"), /needs an https/);
  await assert.rejects(ownServerAddresses(new URL("http://93.184.216.34/v1")), /needs an https/);
  for (const closed of ["169.254.169.254", "fe80::1", "0.0.0.0", "::", "224.0.0.1", "255.255.255.255"]) {
    await assert.rejects(at("http://gpu-box:8000/v1", closed), /does not connect/, closed);
    await assert.rejects(at("https://gpu-box:8000/v1", closed), /does not connect/, closed);
  }
  assert.deepEqual(await at("http://gpu-box:8000/v1", "fe80::1", "192.168.1.20", "93.184.216.34"), ["192.168.1.20"], "only the usable addresses of a name are tried");
  for (const host of ["127.0.0.1", "localhost"]) await assert.rejects(at(`http://${host}:${PORT}/v1`, "127.0.0.1"), /does not connect/, "Unswitch is not a model server");
  await assert.rejects(at("http://gpu-box:8000/v1"), /Could not resolve/);
});

it("reads a list of models without trusting more of it than the names and limits", () => {
  assert.deepEqual(listedModels({ data: [
    { id: "vllm", max_model_len: 131_072 }, { id: "gateway", context_length: 200_000 }, { id: "llama", meta: { n_ctx_train: 131_072 } }, { id: "small", max_model_len: 2_048 },
    { id: "nomic-embed-text" }, { id: "bge-reranker-v2" }, { id: "whisper-large" }, { id: "a\nb" }, { id: 7 }, "text", { id: "vllm" },
  ] }), [{ id: "vllm" }, { id: "gateway", contextWindow: 200_000 }, { id: "llama" }, { id: "small" }]);
  for (const other of [undefined, [], {}, { data: "x" }]) assert.equal(listedModels(other), undefined);
  assert.equal(listedModels({ data: Array.from({ length: 500 }, (_, i) => ({ id: `m${i}` })) })?.length, 200);

  const server = { address: "http://gpu-box:8000/v1", models: [{ id: MODEL, contextWindow: 65_536 }] };
  assert.deepEqual(savedOwnServer(ownServerSettings(server)), server);
  const damaged = [undefined, {}, { OWN_SERVER: "[" }, { OWN_SERVER: '{"address":"http://gpu-box:8000"}' }];
  for (const settings of damaged as (Record<string, string> | undefined)[]) assert.equal(savedOwnServer(settings), undefined);
});

it("plans with what the model can read, and sends only settings that every server knows", () => {
  const model = ownServerModel(FIRST, "http://gpu-box:8000/v1", { id: MODEL });
  assert.deepEqual([model.contextWindow, model.maxTokens, model.input], [USUAL_CONTEXT, USUAL_CONTEXT / 2, ["text"]]);
  assert.equal(model.compat?.maxTokensField, "max_tokens");
  for (const id of ["gpt-5.6", "openai/gpt-6.1-sol", "o4-mini"]) {
    assert.equal(ownServerModel(FIRST, "http://gpu-box:8000/v1", { id }).compat?.maxTokensField, "max_completion_tokens", id);
  }
});

it("uses several servers side by side, with and without a key", { skip }, async t => {
  const open = await modelServer(t, { models: [{ id: MODEL, max_model_len: 65_536 }, { id: "second-model" }, { id: "text-embedding-3" }] });
  const locked = await modelServer(t, { key: KEY, has: ["typed-model"] });
  const { broker, asked, list, verify, remove, chat } = await start(t);

  assert.deepEqual(await list(FIRST, { address: open.address }), { models: [{ id: MODEL, contextWindow: 65_536 }, { id: "second-model" }] });
  assert.equal(await broker.vault.read(FIRST), undefined, "looking saves nothing");
  const first = await verify(FIRST, { address: open.address, model: { id: MODEL, contextWindow: 65_536, images: true } });
  assert.equal(first.result.ok, true, JSON.stringify(first.result));
  const host = new URL(open.address).host;
  assert.deepEqual([first.server.status, first.server.name, first.server.keyHint], ["ready", host, undefined]);
  assert.deepEqual(first.server.server, { address: open.address, models: [{ id: MODEL, contextWindow: 65_536, images: true }, { id: "second-model" }] });
  assert.deepEqual(first.server.models.map(m => m.id), [MODEL, "second-model"]);
  assert.deepEqual(first.servers.map(p => p.id), [FIRST, SECOND], "one more can be added");
  assert.deepEqual(user(LOCAL_USER).settings.defaultModel, { provider: FIRST, id: MODEL });
  assert.deepEqual(open.sent.map(s => [s.method, s.path]), [["GET", "/v1/models"], ["POST", "/v1/chat/completions"]]);
  for (const s of open.sent) assert.equal(s.headers.authorization, undefined, "a server without a key gets none");
  const probe = open.sent[1]!.body;
  assert.equal(probe.model, MODEL);
  assert.ok(Array.isArray(probe.tools) && probe.tools.length === 1, "the test shows whether the server accepts tools");
  for (const extra of ["store", "reasoning_effort", "max_completion_tokens"]) assert.equal(extra in probe, false, extra);

  const unlisted = await list(SECOND, { address: locked.address, key: KEY });
  assert.deepEqual(unlisted, {}, "a server may keep its list to itself");
  const second = await verify(SECOND, { address: locked.address, key: KEY, model: { id: "typed-model" } });
  assert.equal(second.result.ok, true, JSON.stringify(second.result));
  assert.ok(second.server.keyHint?.endsWith("1234"));
  assert.equal(JSON.stringify(second).includes(KEY), false);
  assert.deepEqual(second.servers.map(p => p.status), ["ready", "ready", "needs-setup"]);
  assert.deepEqual(user(LOCAL_USER).settings.defaultModel, { provider: FIRST, id: MODEL }, "a second server does not change the default");

  assert.deepEqual(knownModel({ provider: FIRST, id: "second-model" }), { provider: FIRST, id: "second-model" });
  assert.equal(knownModel({ provider: FIRST, id: "typed-model" }), undefined);
  assert.equal(modelSupportsVision({ provider: FIRST, id: MODEL }), true);
  assert.equal(modelSupportsVision({ provider: FIRST, id: "second-model" }), false);

  open.sent.length = locked.sent.length = 0;
  const hijack = { options: { headers: { authorization: "Bearer other" }, env: { OWN_SERVER: "{}" }, baseUrl: "http://192.168.1.99/v1" }, address: "http://192.168.1.99/v1" };
  const replies = [await chat("own-first", FIRST, "second-model", hijack), await chat("own-second", SECOND, "typed-model")];
  for (const reply of replies) assert.equal(reply.stopReason, "stop", reply.errorMessage);
  assert.deepEqual([open.sent.length, locked.sent.length], [1, 1]);
  assert.match(JSON.stringify(open.sent[0]!.body), /find_note/);
  assert.equal(open.sent[0]!.headers.authorization, undefined);
  assert.equal(locked.sent[0]!.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(asked, [FIRST, SECOND], "each server has its own permission");

  // After a restart the runtime knows nothing until it asks the vault.
  for (const id of OWN_SERVER_IDS) rememberServer(id, undefined);
  await loadOwnServers();
  assert.equal(connectedServer(SECOND)?.address, locked.address);

  assert.deepEqual((await remove(FIRST)).map(p => [p.id, p.status]), [[FIRST, "needs-setup"], [SECOND, "ready"]]);
  assert.equal(await broker.vault.read(FIRST), undefined);
  assert.equal(knownModel({ provider: FIRST, id: MODEL }), undefined);
});

it("keeps permissions for the same address and key, and starts over for any other", { skip }, async t => {
  const one = await modelServer(t, { models: [{ id: MODEL }, { id: "second-model" }] });
  const other = await modelServer(t, { models: [{ id: MODEL }] });
  const { broker, asked, list, verify, chat } = await start(t);
  assert.equal((await verify(FIRST, { address: one.address, model: { id: MODEL } })).result.ok, true);
  const identity = broker.vault.credentialIdentity(FIRST);
  assert.ok(identity);
  await chat("own-a", FIRST, MODEL);
  await chat("own-a", FIRST, MODEL);
  assert.equal(asked.length, 1);

  await list(FIRST, {});
  const more = await verify(FIRST, { model: { id: "second-model", contextWindow: 16_384 } });
  assert.equal(more.result.ok, true, JSON.stringify(more.result));
  assert.deepEqual(more.server.server?.models, [{ id: "second-model", contextWindow: 16_384 }, { id: MODEL }]);
  assert.equal(broker.vault.credentialIdentity(FIRST), identity);
  await chat("own-a", FIRST, MODEL);
  assert.equal(asked.length, 1, "another model on the same server keeps what was allowed");

  // Models come and go on a server. A name someone typed stays, because the server never listed it.
  assert.deepEqual((await verify(FIRST, { model: { id: "typed-model" } })).server.models.map(m => m.id), ["typed-model", "second-model", MODEL]);
  one.behavior.models = [{ id: "new-model" }, { id: MODEL }];
  await list(FIRST, {});
  const renewed = await verify(FIRST, { model: { id: "new-model" } });
  assert.deepEqual(renewed.server.server?.models, [{ id: "new-model" }, { id: "typed-model", typed: true }, { id: MODEL }]);
  assert.equal(broker.vault.credentialIdentity(FIRST), identity);

  const moved = await verify(FIRST, { address: other.address, model: { id: MODEL } });
  assert.equal(moved.result.ok, true, JSON.stringify(moved.result));
  assert.notEqual(broker.vault.credentialIdentity(FIRST), identity);
  assert.deepEqual(moved.server.server, { address: other.address, models: [{ id: MODEL, typed: true }] }, "models of the earlier server do not carry over");
  await chat("own-a", FIRST, MODEL);
  assert.equal(asked.length, 2, "another address asks again");
});

it("never sends a key or a message to an address the paired browser did not sign", { skip }, async t => {
  const safe = await modelServer(t, { key: KEY, models: [{ id: MODEL }] });
  const trap = await modelServer(t, { models: [{ id: MODEL }] });
  const { broker, sign, list, verify, chat } = await start(t);
  const unsigned = (method: string, extra: object = {}) => broker.client.call(method, { providerId: FIRST, modelId: MODEL, address: trap.address, server: { address: trap.address }, ...extra });
  await assert.rejects(unsigned("llm.serverModels"), /not confirmed/);
  await assert.rejects(unsigned("llm.serverTest"), /not confirmed/);
  await assert.rejects(unsigned("llm.completeSimple", { apiKeyOverride: KEY, saveIfOk: true, verifyOnly: true }), /connection test/);
  await assert.rejects(unsigned("llm.serverTest", { providerId: "openai" }), /not confirmed/);

  assert.equal((await verify(FIRST, { address: safe.address, key: KEY, model: { id: MODEL } })).result.ok, true);
  await assert.rejects(unsigned("llm.serverTest"), /not confirmed/, "an approval works once");
  await sign(`/api/providers/${FIRST}/verify`, { address: "gpu-box", model: { id: MODEL } }, "POST", 400);
  await sign("/api/providers/openai/server-models", { address: trap.address }, "POST", 400);

  // The saved key belongs to the saved address.
  await list(FIRST, { address: trap.address });
  assert.equal(trap.sent.length, 1);
  assert.equal(trap.sent[0]!.headers.authorization, undefined);

  // A server cannot pass a request on to another one.
  safe.behavior.redirect = `${trap.address}/chat/completions`;
  const reply = await chat("own-redirect", FIRST, MODEL).catch((error: Error) => ({ stopReason: "error", errorMessage: error.message }));
  assert.equal(reply.stopReason, "error");
  assert.equal(trap.sent.length, 1);
});

it("keeps the working server when a change fails, and says what to do", { skip }, async t => {
  const server = await modelServer(t, { key: KEY, models: [{ id: MODEL }], has: [MODEL] });
  const { broker, list, verify } = await start(t);
  const wrongKey = await list(FIRST, { address: server.address, key: "wrong" });
  assert.match(wrongKey.problem, /did not accept the key/);
  assert.equal((await verify(FIRST, { address: server.address, key: KEY, model: { id: MODEL } })).result.ok, true);
  const saved = await broker.vault.read(FIRST);
  const identity = broker.vault.credentialIdentity(FIRST);

  const failures: [object, Behavior, RegExp][] = [
    [{ address: server.address, key: "wrong", model: { id: MODEL } }, {}, /did not accept the key/],
    [{ model: { id: "missing" } }, {}, /does not have missing/],
    [{ model: { id: MODEL } }, { refuse: { status: 400, message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set' } }, /cannot use tools/],
    [{ model: { id: MODEL } }, { refuse: { status: 400, message: "registry.example/model:8b does not support tools" } }, /cannot use tools/],
    [{ address: "http://127.0.0.1:9/v1", model: { id: MODEL } }, {}, /Nothing answered at 127\.0\.0\.1:9/],
    [{ address: "http://gpu-box.invalid:8000/v1", model: { id: MODEL } }, {}, /gpu-box\.invalid:8000 was not found/],
    [{ address: "http://93.184.216.34/v1", model: { id: MODEL } }, {}, /needs an https/],
    [{ address: "http://169.254.169.254/v1", model: { id: MODEL } }, {}, /does not connect to that address/],
    [{ address: `http://127.0.0.1:${PORT}/v1`, model: { id: MODEL } }, {}, /does not connect to that address/],
  ];
  for (const [body, behavior, problem] of failures) {
    server.behavior.refuse = behavior.refuse;
    const { result } = await verify(FIRST, body);
    assert.equal(result.ok, false);
    assert.match(result.problem, problem, JSON.stringify(result));
    assert.ok(result.hint);
  }
  assert.match((await list(FIRST, { address: "http://127.0.0.1:9/v1" })).problem, /Nothing answered/);
  assert.deepEqual(await broker.vault.read(FIRST), saved);
  assert.equal(broker.vault.credentialIdentity(FIRST), identity);
  for (const text of ["connect EHOSTUNREACH 192.168.1.20:8000", "connect ETIMEDOUT 192.168.1.20:8000"]) {
    assert.match(explainServerFailure("gpu-box:8000", MODEL, text).problem ?? "", /Could not reach gpu-box:8000/);
  }
});

it("writes short texts with these models, with room for models that think first", { skip }, async t => {
  const server = await modelServer(t, { models: [{ id: MODEL }] });
  const { sign, verify } = await start(t);
  assert.equal((await verify(FIRST, { address: server.address, model: { id: MODEL } })).result.ok, true);
  await sign("/api/chats/own-text/messages", { destination: { provider: FIRST, id: MODEL }, text: "Summarize the fixture" });
  server.sent.length = 0;
  rememberServer(FIRST, undefined);
  const text = await withChatDispatch("own-text", () => getModelProvider(FIRST)!.completeOnce(MODEL, "Be brief.", "Summarize the fixture", { maxTokens: 100 }));
  assert.equal(text, "ready");
  assert.equal(server.sent.length, 1);
  assert.ok(Number(server.sent[0]!.body.max_tokens) > 1_000);
});
