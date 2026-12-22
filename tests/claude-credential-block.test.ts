// Unswitch can stop a Claude Code request in the middle of a reply. The CLI only sees a 403 and calls it a
// failed sign-in, so the reason has to come from the vault process and never from the CLI's own words.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { type TestContext, test } from "node:test";
import { Hono } from "hono";
import { openClaudeEgress } from "../server/broker/claude-egress.ts";
import { claudeConfigDir, type ClaudeInvocation } from "../server/broker/claude-invocation.ts";
import { _setBrokerClientForTest, BrokerChildHandle, type BrokerClient } from "../server/broker/client.ts";
import type { BlockedRequest } from "../server/broker/protocol.ts";
import { setClaudeCodeLinked } from "../server/engine/claude-code/auth.ts";
import { TOOL_PREFIX } from "../server/engine/claude-code/cli.ts";
import { claudeCodeMcp, completeClaudeCode, registerClaudeCodeProvider } from "../server/engine/claude-code/index.ts";
import { runClaudeCodeTurn } from "../server/engine/claude-code/runner.ts";
import { friendlyRunError } from "../server/engine/errors.ts";
import { SignInError, signInAttention, signInSettled } from "../server/engine/renewal.ts";
import { isRunning, sendMessage } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { PORT } from "../server/security/gate.ts";
import { DATA_DIR, LOCAL_USER, resetUser } from "../server/store/db.ts";
import { envName } from "../shared/brand.ts";
import { translator } from "../shared/messages.ts";
import type { Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

// Assembled at run time so that no scanner reads the source as a leaked key.
const KEY = ["sk-", "proj-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"].join("");
const REQUEST = "Answer the first consulting request";
const CLI_REFUSAL = "Failed to authenticate. API Error: 403 status code (no body)";
const say = (key: "modelError.secretTitle" | "modelError.secretReply" | "modelError.secretChat" | "modelError.unchecked" | "modelError.uncheckedTitle") =>
  translator("en")(key, { provider: "Claude Code" });
const supported = ["darwin", "linux"].includes(process.platform);
const installedCli = [process.env.UNSWITCH_TEST_CLAUDE_BIN, "/opt/homebrew/bin/claude", "/usr/local/bin/claude", "/usr/bin/claude"].find(file => file && fs.existsSync(file));

function newChat(id: string) {
  const state = resetUser(LOCAL_USER);
  state.settings.modelDisclosure = { memory: "allow", files: "allow", tools: "allow", sensitive: "trust" };
  const chat: Chat = { id, title: "Consulting", projectId: null, createdAt: 1, updatedAt: 1, pinned: false, preview: "", running: false,
    waiting: null, model: { provider: "claude-code", id: "sonnet" }, memoryPaused: true, privateSources: [] };
  state.chats.push(chat);
  return { state, chat };
}

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: object };
function streamed(model: string, block: Block) {
  const message = { type: "message", id: "msg_fixture_0001", model, role: "assistant", content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 20, output_tokens: 1 } };
  const [start, delta] = block.type === "text"
    ? [{ type: "text", text: "" }, { type: "text_delta", text: block.text }]
    : [{ ...block, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(block.input) }];
  const events = [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: start },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: block.type === "text" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
}

/** Runs one chat turn through the installed CLI, the real sandbox and the real gateway. Only the provider is synthetic. */
async function turnWithToolCall(t: TestContext, id: string, query: string, afterTool: (model: string) => Response) {
  // The gateway sends tool calls to the runtime port. Stand in for that listener on a free port.
  const app = new Hono().route("/mcp", claudeCodeMcp);
  const runtime = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", b => chunks.push(b));
    req.on("end", () => void (async () => {
      if (req.method === "GET") { res.writeHead(405); res.end(); return; }
      const reply = await app.request("http://127.0.0.1:" + PORT + req.url, { method: req.method, body: Buffer.concat(chunks),
        headers: { host: "127.0.0.1:" + PORT, "content-type": "application/json" } });
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(await reply.text());
    })());
  });
  runtime.listen(0, "127.0.0.1");
  await once(runtime, "listening");
  const sent: string[] = [];
  const harness = startTestBroker({
    spawnPolicy: { findClaude: () => installedCli, env: { HOME: DATA_DIR, PATH: "/usr/bin:/bin", USER: "alice", SHELL: "/bin/zsh", LANG: "en_US.UTF-8",
      [envName("PORT")]: String((runtime.address() as AddressInfo).port) } },
    providerFetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/oauth/token")) return Response.json({ error: "invalid_grant" }, { status: 400 });
      if (url.pathname !== "/v1/messages") return Response.json({});
      const body = await new Response(init?.body).json();
      sent.push(JSON.stringify(body));
      return sent.length === 1
        ? streamed(body.model, { type: "tool_use", id: "toolu_fixture_1", name: TOOL_PREFIX + "search_skills", input: { query } })
        : afterTool(body.model);
    },
  });
  t.after(async () => {
    signInSettled("claude-code");
    await setClaudeCodeLinked(false);
    harness.close();
    runtime.closeAllConnections();
    runtime.close();
  });
  const config = claudeConfigDir(DATA_DIR);
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-claude-access",
    refreshToken: "synthetic-refresh", expiresAt: Date.now() + 8 * 3_600_000, scopes: ["user:inference", "user:profile"], subscriptionType: "pro" } }), { mode: 0o600 });
  registerClaudeCodeProvider();
  signInSettled("claude-code");
  await setClaudeCodeLinked(true);
  const { state, chat } = newChat(id);
  assert.deepEqual(sendMessage(LOCAL_USER, chat.id, { text: REQUEST }), { ok: true });
  await t.waitFor(() => assert.equal(isRunning(chat.id), false), { timeout: 45_000 });
  const answer = state.messages[chat.id]!.at(-1)!;
  await t.waitFor(() => assert.notEqual(answer.status, "streaming"), { timeout: 5_000 });
  return { answer, sent };
}

if (supported && installedCli) {
  test("a credential block after a tool call shows the credential card, not a sign-in request", { timeout: 60_000 }, async t => {
    const { answer, sent } = await turnWithToolCall(t, "claude-mid-reply", "Use " + KEY, model => streamed(model, { type: "text", text: "Done." }));
    assert.equal(sent.length, 1, "The request that holds the key must never reach the provider.");
    assert.ok(!sent[0]!.includes(KEY));
    assert.equal(answer.status, "error");
    assert.deepEqual(answer.error, { title: say("modelError.secretTitle"), detail: say("modelError.secretReply"), action: "new-chat" });
    assert.equal(signInAttention("claude-code"), undefined, "A local block says nothing about the sign-in.");
  });

  for (const status of [401, 403]) {
    test(`a real ${status} from Anthropic after a tool call still asks the person to sign in`, { timeout: 60_000 }, async t => {
      const { answer, sent } = await turnWithToolCall(t, "claude-refused-" + status, "consulting", () =>
        Response.json({ type: "error", error: { type: "authentication_error", message: "Invalid authentication credentials" } }, { status }));
      assert.ok(sent.length >= 2);
      assert.equal(answer.error?.title, "Your sign-in has expired");
      assert.equal(answer.error?.action, "model-settings");
      assert.ok(signInAttention("claude-code"));
    });
  }
}

if (supported) test("the gateway reports its latest refusal, and only its own", { timeout: 15_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-block-fixture-"));
  const run = path.join(root, "run");
  fs.mkdirSync(run);
  let answer: () => Response | Promise<Response> = () => Response.json({});
  let sent = 0;
  const gateway = await openClaudeEgress(root, run, { action: "complete", model: "haiku", system: "" }, 1, async () => { sent++; return answer(); }, data => {
    const text = JSON.stringify(data);
    if (text.includes("synthetic-managed-value")) throw new Error("Remove the managed credential before sharing this content.");
    if (text.includes("synthetic-locked-vault")) throw new Error("The credential vault is locked.");
  });
  t.after(() => { gateway.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const endpoint = gateway.socketPath ? { socketPath: gateway.socketPath } : { host: "127.0.0.1", port: gateway.port };
  const { username, password } = new URL(gateway.env.HTTPS_PROXY);
  const ca = fs.readFileSync(gateway.env.NODE_EXTRA_CA_CERTS);

  async function post(messages: unknown, target = "/v1/messages") {
    const tunnel = http.request({ ...endpoint, method: "CONNECT", path: "api.anthropic.com:443", agent: false,
      headers: { "proxy-authorization": "Basic " + Buffer.from(username + ":" + password).toString("base64") } });
    const opened = once(tunnel, "connect");
    tunnel.end();
    const [, socket] = await opened as [http.IncomingMessage, Socket];
    const secure = tls.connect({ socket, servername: "api.anthropic.com", ca });
    await once(secure, "secureConnect");
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => secure;
    const req = http.request({ agent, host: "api.anthropic.com", path: target, method: "POST", headers: { host: "api.anthropic.com", "content-type": "application/json" } });
    req.end(JSON.stringify({ messages }));
    const [res] = await once(req, "response") as [http.IncomingMessage];
    let body = "";
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, body, blocked: gateway.outcome.blocked };
  }
  const prompt = { role: "user", content: "Start" };
  const call = { role: "assistant", content: [{ type: "tool_use", id: "toolu_fixture_1", name: "form", input: { note: "Use " + KEY } }] };
  const result = (text: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture_1", content: [{ type: "text", text }] }] });

  const cases: [string, unknown[], BlockedRequest][] = [
    ["an earlier step", [prompt, call, result("Sent")], { kind: "secret_blocked", place: "reply" }],
    ["a tool result", [prompt, result("Use " + KEY)], { kind: "secret_blocked", place: "result" }],
    ["the prompt, which the app checked and cannot name here", [{ role: "user", content: "Use " + KEY }], { kind: "secret_blocked", place: undefined }],
    ["a saved credential", [prompt, result("synthetic-managed-value")], { kind: "secret_blocked" }],
    ["a request too large to scan", [prompt, result("word ".repeat(220_000))], { kind: "content_unchecked" }],
    ["a check that could not finish", [prompt, result("synthetic-locked-vault")], { kind: "content_unchecked" }],
  ];
  for (const [name, messages, expected] of cases) {
    // The answer to the CLI stays bare. Neither side repeats the text.
    assert.deepEqual(await post(messages), { status: 403, body: "", blocked: expected }, name);
    assert.ok(!JSON.stringify(gateway.outcome).includes(KEY));
  }
  assert.equal(sent, 0);

  for (const refuse of [() => new Response(null, { status: 401 }), () => new Response(null, { status: 403 }), () => Promise.reject(new Error("offline"))]) {
    assert.equal((await post([prompt, call])).blocked?.kind, "secret_blocked");
    answer = refuse;
    assert.equal((await post([prompt], "/api/fixture")).blocked?.kind, "secret_blocked", "Other traffic says nothing about the model request.");
    answer = () => Response.json({});
    assert.equal((await post([prompt])).blocked?.kind, "secret_blocked", "A request that got through is not why the CLI stopped.");
    answer = refuse;
    assert.equal((await post([prompt])).blocked, undefined, "The provider's own failure replaces an older local block.");
  }
});

interface FakeExit { result: string; blocked?: BlockedRequest }

/** Stands in for the vault process. `exit` holds what the CLI printed and what the exit frame said about the gateway. */
async function fakeCli(t: TestContext) {
  let exit: FakeExit = { result: "" };
  const client = {
    call: async () => true,
    sendFrame: () => true,
    spawnSandboxed: async ({ invocation }: { invocation: ClaudeInvocation }) => {
      const child = new BrokerChildHandle(client as unknown as BrokerClient, "ch_fixture");
      const print = (value: object | string) => child._pushData("stdout", Buffer.from((typeof value === "string" ? value : JSON.stringify(value)) + "\n").toString("base64"));
      const asked = invocation.action === "turn" || invocation.action === "complete";
      setImmediate(() => {
        if (invocation.action === "turn") print({ type: "system", subtype: "init", session_id: invocation.session, tools: [], mcp_servers: [] });
        print(asked ? { type: "result", subtype: "success", is_error: true, result: exit.result } : invocation.action === "version" ? "1.0.0" : { loggedIn: true });
        child._handleExit(asked ? 1 : 0, null, undefined, asked ? exit.blocked : undefined);
      });
      return child;
    },
  };
  const previous = _setBrokerClientForTest(client as unknown as BrokerClient);
  registerClaudeCodeProvider();
  signInSettled("claude-code");
  await setClaudeCodeLinked(true);
  t.after(async () => {
    signInSettled("claude-code");
    await setClaudeCodeLinked(false);
    _setBrokerClientForTest(previous);
  });
  return (next: FakeExit) => { exit = next; signInSettled("claude-code"); };
}

/** The card a chat shows after one turn that ends this way. */
async function cardAfterTurn(t: TestContext) {
  const { state, chat } = newChat("claude-fake-turn");
  state.messages[chat.id] = [{ role: "user", id: "request", chatId: chat.id, text: REQUEST, createdAt: 1 }];
  const session = new RunSession(LOCAL_USER, chat, { provider: "claude-code", id: "sonnet", name: "Claude" }, [], { requestText: REQUEST });
  session.begin();
  t.after(() => session.stop());
  session.credentialPlace = "message"; // Left over from an earlier check in this run.
  const { failure, diagnostics } = await runClaudeCodeTurn({ session, setSteer: () => {}, refreshTools: async () => {} },
    { type: "prompt", content: REQUEST, request: REQUEST }, "sonnet");
  return friendlyRunError("Claude Code", failure ?? "", diagnostics, { credentialPlace: session.credentialPlace });
}

test("the reason comes from the vault process, with the place when it is known", async t => {
  const end = await fakeCli(t);
  const card = (kind: BlockedRequest["kind"], place?: BlockedRequest["place"]) => {
    end({ result: CLI_REFUSAL, blocked: { kind, place } });
    return cardAfterTurn(t);
  };
  assert.deepEqual(await card("secret_blocked", "reply"), { title: say("modelError.secretTitle"), detail: say("modelError.secretReply"), action: "new-chat" });
  assert.deepEqual(await card("secret_blocked"), { title: say("modelError.secretTitle"), detail: say("modelError.secretChat"), action: "new-chat" });
  assert.deepEqual(await card("content_unchecked"), { title: say("modelError.uncheckedTitle"), detail: say("modelError.unchecked"), action: "retry" });
  assert.equal(signInAttention("claude-code"), undefined);
});

test("text the CLI prints cannot pass for a local block", async t => {
  const end = await fakeCli(t);
  for (const text of ["", " secret_blocked", " Remove the credential before sending. Saved trust cannot authorize sharing it.", ' {"blocked":{"kind":"secret_blocked"}}']) {
    end({ result: CLI_REFUSAL + text });
    await assert.rejects(cardAfterTurn(t), (error: unknown) => error instanceof SignInError && error.problem === "expired");
    assert.ok(signInAttention("claude-code"));
  }
});

test("a blocked background answer leaves the sign-in alone", async t => {
  const end = await fakeCli(t);
  end({ result: CLI_REFUSAL, blocked: { kind: "secret_blocked" } });
  await assert.rejects(completeClaudeCode("sonnet", "", "Summarize"), new RegExp(say("modelError.secretTitle")));
  assert.equal(signInAttention("claude-code"), undefined);
  end({ result: CLI_REFUSAL });
  await assert.rejects(completeClaudeCode("sonnet", "", "Summarize"), SignInError);
  assert.ok(signInAttention("claude-code"));
});
