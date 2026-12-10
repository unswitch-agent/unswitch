import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { _setBrokerClientForTest, type BrokerClient } from "../server/broker/client.ts";
import type { ClaudeInvocation } from "../server/broker/claude-invocation.ts";
import { setClaudeCodeLinked } from "../server/engine/claude-code/auth.ts";
import { runClaudeCode } from "../server/engine/claude-code/runner.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import type { ApprovalPart } from "../shared/types.ts";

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
  const { Hono } = await import("hono");
  const { registerActiveRun, unregisterActiveRun, claudeCodeMcp } = await import("../server/engine/claude-code/mcp-server.ts");
  const { PORT } = await import("../server/security/gate.ts");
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
  const { Hono } = await import("hono");
  const { registerActiveRun, unregisterActiveRun, claudeCodeMcp } = await import("../server/engine/claude-code/mcp-server.ts");
  const { PORT } = await import("../server/security/gate.ts");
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
  // When sensitive is "trust", all sensitivity checks are skipped for the chosen model.
  text = "Example header: -----BEGIN PRIVATE KEY-----";
  assert.match((await call("web_fetch")).result.content[0].text, /BEGIN PRIVATE KEY/);
  assert.equal(session.current.parts?.some(p => p.type === "approval"), false);
  // Revoking sensitive back to "ask" immediately restores structural secret review with on-card trust opt-in.
  state.settings.modelDisclosure = { memory: "allow", files: "allow", tools: "allow", sensitive: "ask" };
  const held = call("web_fetch");
  await delay(10);
  const card = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(card);
  assert.equal(card.canAlways, true);
  assert.equal(card.modelDisclosureSensitive, true);
  assert.equal(session.decide({ partId: card.id, via: "voice", decision: "approve", always: true }), false);
  assert.ok(session.decide({ partId: card.id, via: "click", decision: "deny" }));
  assert.match((await held).result.content[0].text, /withheld/);
  // Clicking Don't ask again persists sensitive: "trust" and skips subsequent prompts.
  const trustHeld = call("web_fetch");
  await delay(10);
  const card2 = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(card2?.canAlways);
  assert.ok(session.decide({ partId: card2.id, via: "click", decision: "approve", always: true }));
  assert.match((await trustHeld).result.content[0].text, /BEGIN PRIVATE KEY/);
  assert.equal(user(LOCAL_USER).settings.modelDisclosure?.sensitive, "trust");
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
