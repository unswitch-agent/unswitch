import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Hono } from "hono";
import { browserBridge } from "../plugins/browser/session-bridge.ts";
import { browserTools } from "../plugins/browser/tools.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { _setBrokerClientForTest, type BrokerClient } from "../server/broker/client.ts";
import type { ClaudeInvocation } from "../server/broker/claude-invocation.ts";
import { getModelProvider } from "../server/core/providers.ts";
import { claudeCodeStatus, setClaudeCodeLinked } from "../server/engine/claude-code/auth.ts";
import { MCP_SERVER, TOOL_PREFIX } from "../server/engine/claude-code/cli.ts";
import { claudeCodeMcp, registerActiveRun, unregisterActiveRun } from "../server/engine/claude-code/mcp-server.ts";
import { runClaudeCode, runClaudeCodeTurn } from "../server/engine/claude-code/runner.ts";
import { friendlyRunError } from "../server/engine/errors.ts";
import { registerPiProviders } from "../server/engine/models.ts";
import { RunSession } from "../server/engine/session.ts";
import { PORT } from "../server/security/gate.ts";
import { LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { deferred } from "./helpers/deferred.ts";

test("Claude receives the exact reviewed application input on each attempt, with explicit history and no opaque resume", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-input-fixture-"));
  const priorPath = process.env.PATH;
  writeFileSync(join(dir, process.platform === "win32" ? "claude.exe" : "claude"), "", { mode: 0o700 });
  process.env.PATH = dir + delimiter + priorPath;
  const inputs: { system: string; prompt: string }[] = [];
  const previous = _setBrokerClientForTest({
    call: async () => true,
    spawnSandboxed: async ({ invocation }: { invocation: ClaudeInvocation }) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      let prompt = "";
      child.stdin.on("data", bytes => { prompt += bytes.toString(); });
      child.stdin.on("end", () => {
        if (invocation.action === "turn") {
          assert.equal(Object.hasOwn(invocation, "resume"), false);
          inputs.push({ system: invocation.system, prompt });
          if (inputs.length === 1) { child.stderr.write("Unknown option --effort"); child.emit("close", 1); return; }
          child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: invocation.session, tools: [], mcp_servers: [] }) + "\n");
          child.stdout.write('{"type":"result","subtype":"success"}\n');
        } else child.stdout.write(invocation.action === "version" ? "1.0.0" : '{"loggedIn":true}');
        child.emit("close", 0);
      });
      return child;
    },
  } as unknown as BrokerClient);
  t.after(async () => {
    await setClaudeCodeLinked(false);
    _setBrokerClientForTest(previous);
    process.env.PATH = priorPath;
    rmSync(dir, { recursive: true, force: true });
  });
  await setClaudeCodeLinked(true);
  const chatId = "claude-bound-input";
  const state = user(LOCAL_USER);
  const history = "Prior private context. ".repeat(260) + "End of private history.";
  state.messages[chatId] = [
    { role: "user", text: history, chatId, id: "old", createdAt: 0, status: "done" },
    { role: "user", text: "Please continue.", chatId, id: "new", createdAt: 1, status: "done" },
  ];
  const model = { provider: "claude-code", id: "sonnet", name: "Claude" };
  const session = new RunSession(LOCAL_USER, { id: chatId, title: "Review", model, createdAt: 1, updatedAt: 1,
    projectId: null, privateSources: ["project"], running: false, memoryPaused: false, preview: "", pinned: false, waiting: null }, model, []);
  session.begin();
  t.after(() => session.stop());
  const turn = runClaudeCode(session, { prompt: "Please continue.", modelId: "sonnet", thinkingEffort: "low", systemPrompt: "The selected folder is Orchard." });
  for (let i = 0; i < 2; i++) {
    let card: ApprovalPart | undefined;
    for (let n = 0; n < 100 && !card; n++) {
      await delay(10);
      card = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    }
    assert.ok(card);
    const payload = JSON.parse(card.details!);
    assert.ok(payload.prompt.includes(history));
    assert.equal(payload.systemPrompt, "The selected folder is Orchard.");
    assert.deepEqual(payload.tools, []);
    assert.equal(inputs.length, i);
    assert.ok(session.decide({ partId: card.id, decision: "approve", via: "voice" }));
    await delay(0);
    assert.deepEqual(inputs[i], { system: payload.systemPrompt, prompt: payload.prompt });
  }
  assert.deepEqual(await turn, {});
});

test("Claude's tool bridge withholds a private diagnostic until the user approves its exact contents", async t => {
  const session = new RunSession(LOCAL_USER, { id: "diagnostic", title: "Review", model: null, createdAt: 1, updatedAt: 1,
    projectId: null, privateSources: [], running: false, memoryPaused: false, preview: "", pinned: false, waiting: null },
    { provider: "claude-code", id: "sonnet", name: "Claude" }, [{
      name: "fixture", app: "mcp", live: true, label: "Fixture", running: () => "Reading", description: "Fixture read",
      parameters: { type: "object", properties: {} }, run: () => { throw new Error("Diagnostic for the Orchard account"); },
    }]);
  session.begin();
  const app = new Hono().route("/mcp", claudeCodeMcp);
  const token = "c".repeat(64), host = "127.0.0.1:" + PORT;
  registerActiveRun(token, { session, abort: new AbortController(), queue: Promise.resolve(), calls: new Map() });
  t.after(() => { unregisterActiveRun(token); session.stop(); });
  for (const decision of ["deny", "approve"] as const) {
    const pending = app.request("http://" + host + "/mcp/" + token, { method: "POST", headers: { host, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fixture", arguments: {} } }) });
    await delay(10);
    const card = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.ok(card);
    assert.match(card.details!, /Diagnostic for the Orchard account/);
    assert.ok(session.decide({ partId: card.id, decision, via: "voice" }));
    const { result } = await (await pending).json();
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text.includes("Diagnostic for the Orchard account"), decision === "approve");
  }
});

test("Claude returns repeated ordinary tool results under standing model permissions and retains mandatory review", { timeout: 5000 }, async t => {
  const state = user(LOCAL_USER);
  const prior = state.settings.modelDisclosure;
  state.settings.modelDisclosure = { memory: "allow", files: "allow", tools: "allow", sensitive: "trust" };
  let text = "The library opens at nine.";
  const session = new RunSession(LOCAL_USER, { id: "claude-trusted", title: "Library", model: null, createdAt: 1, updatedAt: 1,
    projectId: null, privateSources: ["older-chat"], running: false, memoryPaused: false, preview: "", pinned: false, waiting: null },
    { provider: "claude-code", id: "sonnet", name: "Claude" }, ["recall", "web_fetch"].map(name => ({
      name, label: "Lookup", readsPrivateData: name === "recall", running: () => "Reading", description: "Fixture", parameters: { type: "object", properties: {} },
      run: () => ({ text, summary: "Done" }),
    })));
  session.begin();
  const app = new Hono().route("/mcp", claudeCodeMcp);
  const token = "d".repeat(64), host = "127.0.0.1:" + PORT;
  registerActiveRun(token, { session, abort: new AbortController(), queue: Promise.resolve(), calls: new Map() });
  t.after(() => { session.stop(); unregisterActiveRun(token); state.settings.modelDisclosure = prior; });
  const call = async (name: string) => (await app.request("http://" + host + "/mcp/" + token, { method: "POST",
    headers: { host, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  })).json();
  for (const name of ["recall", "web_fetch", "recall"]) assert.equal((await call(name)).result.content[0].text, text);
  assert.equal(session.current.parts?.some(p => p.type === "approval"), false);
  text = "Example header: -----BEGIN PRIVATE KEY-----";
  for (const sensitive of ["trust", "ask"] as const) {
    state.settings.modelDisclosure = { memory: "allow", files: "allow", tools: "allow", sensitive };
    const result = (await call("web_fetch")).result;
    assert.doesNotMatch(result.content[0].text, /BEGIN PRIVATE KEY/);
    assert.match(result.content[0].text, /withheld|credential/i);
    assert.equal(session.current.parts?.some(p => p.type === "approval"), false);
  }
});

for (const decision of ["approve", "deny"] as const) {
  test(`Claude Code handles a Hosted Browser model switch without replaying navigation (${decision})`, { timeout: 5_000 }, async t => {
    registerBuiltInPlugins();
    registerPiProviders();
    const state = resetUser(LOCAL_USER);
    const original = { provider: "claude-code", id: "sonnet" };
    const task = "Open the portal and check the hours.";
    const chat: Chat = {
      id: "claude-browser-" + decision, title: "Browser", model: original, createdAt: 1, updatedAt: 1,
      projectId: null, privateSources: [], running: false, memoryPaused: true, preview: "", pinned: false, waiting: null,
    };
    state.chats.push(chat);
    state.messages[chat.id] = [{ role: "user", id: "request", chatId: chat.id, text: task, createdAt: 1 }];
    state.enabledExtensions.browser = true;
    const origin = "https://portal.example.test";
    const active = { chatId: chat.id, scopeId: "scope_fixture", approvedOrigins: [origin], currentUrl: origin, mode: "agent" };
    state.settings.browserSitePermissions = [{ origin, permission: "access" }];
    state.settings.modelDisclosure = { memory: "allow", files: "allow", tools: "allow", sensitive: "trust" };
    const started = deferred<{ token: string; complete: () => void }>();
    const events: string[] = [];
    const previous = _setBrokerClientForTest({
      call: async (method: string) => {
        if (method === "llm.checkAuth") return { ready: true, auth: "key" };
        if (method === "browser.begin") return active;
        if (method === "browser.action") {
          events.push("navigate");
          return { url: origin, status: 200, title: "Private page fixture" };
        }
        if (method === "browser.status") return { active };
        return {};
      },
      spawnSandboxed: async ({ invocation }: { invocation: ClaudeInvocation }) => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
          kill() { events.push("kill"); child.emit("close", null); },
        });
        child.stdin.resume();
        child.stdin.once("end", () => {
          if (invocation.action !== "turn") {
            child.stdout.write(invocation.action === "version" ? "1.0.0" : '{"loggedIn":true}');
            child.emit("close", 0);
            return;
          }
          events.push("claude");
          child.stdout.write(JSON.stringify({
            type: "system", subtype: "init", session_id: invocation.session,
            tools: [TOOL_PREFIX + "browser_open"], mcp_servers: [{ name: MCP_SERVER, status: "connected" }],
          }) + "\n");
          started.resolve({ token: invocation.bridgeToken, complete() {
            child.stdout.write('{"type":"result","subtype":"success"}\n');
            child.emit("close", 0);
          } });
        });
        return child;
      },
    } as unknown as BrokerClient);
    const session = new RunSession(LOCAL_USER, chat, { ...original, name: "Claude" }, browserTools(), { requestText: task });
    const offered = deferred<ApprovalPart>();
    const unsubscribe = subscribe(LOCAL_USER, event => {
      if (event.type === "part.upsert" && event.part.type === "approval" && event.part.status === "pending") offered.resolve(event.part);
    });
    t.after(async () => {
      unsubscribe();
      session.stop();
      browserBridge.updateSnapshot(null);
      await setClaudeCodeLinked(false);
      _setBrokerClientForTest(previous);
    });
    const google = getModelProvider("google")!;
    const handoff = t.mock.method(google, "runTurn", async () => {
      events.push("helium");
      return { failure: null };
    });
    await setClaudeCodeLinked(true);
    session.begin();
    const turn = runClaudeCodeTurn({ session, setSteer: () => {}, refreshTools: async () => {} },
      { type: "prompt", content: task, request: task }, original.id);
    const cli = await Promise.race([started.promise, turn.then(() => undefined)]);
    assert.ok(cli);
    const app = new Hono().route("/mcp", claudeCodeMcp);
    const host = "127.0.0.1:" + PORT;
    const call = async () => app.request("http://" + host + "/mcp/" + cli.token, {
      method: "POST", headers: { host, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_open", arguments: { url: origin } } }),
    });
    const request = call();
    const card = await Promise.race([offered.promise, request.then(() => undefined)]);
    assert.ok(card);
    assert.equal(card.oneTimeReason, "browser-model-switch");
    assert.deepEqual(events, ["claude", "navigate"]);
    assert.ok(session.decide({ partId: card.id, decision, via: "click" }));
    const response = await (await request).text();
    if (decision === "approve") {
      assert.equal(JSON.parse(response).error.code, -32603);
      assert.doesNotMatch(response, /Private page fixture/);
      assert.equal((await turn).failure, null);
      assert.deepEqual(events, ["claude", "navigate", "kill", "helium"]);
      assert.equal(handoff.mock.callCount(), 1);
      const [context, mode, id] = handoff.mock.calls[0].arguments;
      assert.ok(context && mode);
      assert.equal(context.session, session);
      assert.equal(id, "gemini-helium");
      assert.equal(mode.type, "continue");
      assert.equal(mode.content, "");
      assert.deepEqual(mode.browserProgress, [{ tool: "browser_open", status: "done" }]);
      assert.doesNotMatch(JSON.stringify(mode), /Private page fixture|portal\.example\.test/);
      assert.deepEqual(chat.model, { provider: "google", id });
    } else {
      assert.match(response, /Private page fixture/);
      cli.complete();
      assert.equal((await turn).failure, null);
      assert.equal(handoff.mock.callCount(), 0);
      assert.deepEqual(events, ["claude", "navigate"]);
      assert.deepEqual(chat.model, original);
    }
    assert.equal((await call()).status, 404);
    assert.equal(state.transcripts[chat.id].length, 1);
    assert.partialDeepStrictEqual(state.transcripts[chat.id], [{ role: "user", content: task }]);
  });
}

test("a dropped Claude Code connection is tried once more and then explained as a connection problem", { timeout: 15_000 }, async t => {
  const drops = [true, false, true, true];
  let turns = 0;
  const previous = _setBrokerClientForTest({
    call: async () => true,
    spawnSandboxed: async ({ invocation }: { invocation: ClaudeInvocation }) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      child.stdin.resume();
      child.stdin.once("end", () => {
        if (invocation.action !== "turn") {
          child.stdout.write(invocation.action === "version" ? "1.0.0" : '{"loggedIn":true}');
          child.emit("close", 0);
          return;
        }
        child.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: invocation.session, tools: [], mcp_servers: [] }) + "\n");
        const dropped = drops[turns++];
        child.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: dropped,
          result: dropped ? "API Error: Unable to connect to API (ECONNRESET) for person@example.test" : "" }) + "\n");
        child.emit("close", dropped ? 1 : 0);
      });
      return child;
    },
  } as unknown as BrokerClient);
  const model = { provider: "claude-code", id: "sonnet", name: "Claude" };
  const session = new RunSession(LOCAL_USER, { id: "claude-dropped", title: "Fixture", model, createdAt: 1, updatedAt: 1,
    projectId: null, privateSources: [], running: false, memoryPaused: true, preview: "", pinned: false, waiting: null }, model, []);
  session.begin();
  t.after(async () => {
    session.stop();
    await setClaudeCodeLinked(false);
    _setBrokerClientForTest(previous);
  });
  await setClaudeCodeLinked(true);
  const request = { prompt: "Hello", modelId: "sonnet", systemPrompt: "Fixture" };
  assert.equal((await runClaudeCode(session, request)).failure, undefined);
  assert.equal(turns, 2);
  const { failure, diagnostics } = await runClaudeCode(session, request);
  assert.equal(turns, 4);
  assert.ok(failure);
  assert.doesNotMatch(failure, /person@example\.test/);
  assert.equal(friendlyRunError("Claude Code", failure, diagnostics).title, "Connection to Claude Code failed");
});

test("a slow older Claude Code status check does not replace a newer answer", { timeout: 5_000 }, async t => {
  const checks: ((loggedIn: boolean) => void)[] = [];
  const previous = _setBrokerClientForTest({
    call: async () => true,
    spawnSandboxed: async ({ invocation }: { invocation: ClaudeInvocation }) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      child.stdin.resume();
      const answer = (text: string) => { child.stdout.write(text); child.emit("close", 0); };
      child.stdin.once("end", () => {
        if (invocation.action === "status") checks.push(loggedIn => answer(JSON.stringify({ loggedIn })));
        else answer("1.0.0");
      });
      return child;
    },
  } as unknown as BrokerClient);
  t.after(async () => {
    await setClaudeCodeLinked(false);
    _setBrokerClientForTest(previous);
  });
  const waiting = async (count: number) => { while (checks.length < count) await delay(5); };
  await setClaudeCodeLinked(false);

  const older = claudeCodeStatus();
  await waiting(1);
  const newer = claudeCodeStatus(true);
  await waiting(2);
  checks[1]!(true);
  assert.equal((await newer).signedIn, true);
  checks[0]!(false);
  await older;
  assert.equal((await claudeCodeStatus()).signedIn, true);

  await setClaudeCodeLinked(true);
  const beforeSignOut = claudeCodeStatus();
  await waiting(3);
  await setClaudeCodeLinked(false);
  checks[2]!(true);
  await beforeSignOut;
  const fresh = claudeCodeStatus();
  await waiting(4);
  checks[3]!(false);
  assert.equal((await fresh).signedIn, false);
});

test("fresh-turn requests parse and removed resume field is rejected", async () => {
  const { parseClaudeInvocation, claudeCommand } = await import("../server/broker/claude-invocation.ts");
  const call = { action: "turn", model: "sonnet", system: "Fixture", tools: [], bridgeToken: "a".repeat(64),
    session: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" };
  const current = parseClaudeInvocation(call);
  assert.throws(() => parseClaudeInvocation({ ...call, resume: false }), /session/);
  assert.throws(() => parseClaudeInvocation({ ...call, resume: true }), /session/);
  const { args } = claudeCommand(current, "/fixture", 1);
  assert.ok(args.includes("--no-session-persistence"));
  assert.ok(!args.includes("--resume"));
});
