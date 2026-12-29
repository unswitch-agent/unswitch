import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ActivityPart, ApprovalPart, Chat, ConnectPart, ModelInfo } from "../shared/types.ts";
import { BrokerClient } from "../server/broker/client.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { codeSession } from "../server/engine/code-session.ts";
import { guestWorker } from "../server/engine/guest-session.ts";
import { runPiTurn, type PiRunnerDeps } from "../server/engine/pi-runner.ts";
import { onRunCompleted } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { addVerifiedFolder } from "../server/files/grants.ts";
import { RunMount } from "../server/files/run-mount.ts";
import { _setSandboxStatusForTest } from "../server/files/sandbox/index.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import { reviewExchange } from "../server/memory/notetaker.ts";
import { addMemory, alwaysNotes, relevantMemories } from "../server/memory/store.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { DATA_DIR, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

class FakeGuestChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  readonly receivedLines: string[] = [];

  constructor() {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        this.receivedLines.push(line);
        this.emit("hostLine", line);
      }
    });
  }

  sendRaw(line: string) {
    this.stdout.write(line + "\n");
  }

  sendFrame(channel: "P" | "C", obj: unknown) {
    this.stdout.write(channel + JSON.stringify(obj) + "\n");
  }

  kill() {
    if (this.killed) return false;
    this.killed = true;
    this.stdout.end();
    this.emit("close", 0, null);
    return true;
  }
}

const TEST_MODEL_INFO: ModelInfo = {
  provider: "openai",
  id: "gpt-4o",
  name: "GPT-4o",
};

function makeChat(id: string, extra: Partial<Chat> = {}): Chat {
  const chat: Chat = {
    id,
    title: id,
    projectId: null,
    model: null,
    pinned: false,
    memoryPaused: false,
    createdAt: 1,
    updatedAt: 1,
    preview: "",
    running: false,
    waiting: null,
    privateSources: [],
    ...extra,
  };
  const state = user(LOCAL_USER);
  state.chats.push(chat);
  state.messages[id] = [];
  return chat;
}

describe("Harness 3: VM-free guest protocol, scheduled guest eligibility, card cap & memory scoping", () => {
  it("deleting a running Pi chat discards its transcript after the guest stops", { timeout: 10_000 }, async t => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());
    const fake = new FakeGuestChild();
    t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
    const model = { ...TEST_MODEL_INFO, provider: "pi-delete-fixture" };
    registerModelProvider({
      id: model.provider, displayName: "Fixture", order: 99, modelInfo: () => model, allModels: () => [model],
      listInfo: async () => ({ id: model.provider, name: "Fixture", product: "", tagline: "", routes: [], status: "ready", models: [model] }),
      verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "",
      runTurn: (context, request, id) => runPiTurn({
        identity: {}, resolveModel: () => ({ ...model, reasoning: false }) as never, checkAuth: async () => true,
        isOAuth: async () => false, streamFn: () => assert.fail("The guest paused before requesting generation."),
      }, model.provider, id, context, request),
    });
    const chat = makeChat("pi-delete-live", { model });
    const started = new Promise<void>(resolve => fake.on("hostLine", (line: string) => {
      if (!line.startsWith('P{"op":"start"')) return;
      fake.sendFrame("P", { op: "user" });
      resolve();
    }));
    const completed = new Promise<string>(resolve => {
      const unsubscribe = onRunCompleted(info => { if (info.chatId === chat.id) resolve(info.status); });
      t.after(unsubscribe);
    });
    fake.sendRaw("UNSWITCH-GUEST/1");
    const url = "/chats/" + chat.id;
    assert.equal((await chatRoutes.request(url + "/messages", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "A disposable private conversation" }) })).status, 202);
    await started;
    assert.equal((await chatRoutes.request(url, { method: "DELETE" })).status, 200);
    assert.equal(await completed, "stopped");
    assert.ok(!Object.hasOwn(user(LOCAL_USER).transcripts, chat.id));
    flush();
    const saved = JSON.parse(readFileSync(join(DATA_DIR, "state.json"), "utf8")).users[LOCAL_USER];
    assert.ok(!Object.hasOwn(saved.transcripts, chat.id));
  });

  it("F58: guest-session, runPiTurn and codeSession reject adversarial/malformed/out-of-order frames with zero tool executions", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    // 1. guest-session.ts raw mux framing guards (pre-banner frame, missing '{', unknown channel, bad write).
    {
      const fake = new FakeGuestChild();
      const spy = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
      const chat = makeChat("chat_f58_mux");
      const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, []);

      // Frame before UNSWITCH-GUEST/1 banner fails boot.
      const bootPromise = guestWorker(session, "P");
      await setImmediate();
      fake.sendRaw('P{"op":"done"}');
      await assert.rejects(() => bootPromise, /Linux guest failed to boot/i);
      spy.mock.restore();

      // Valid boot followed by malformed channel frame (missing '{') closes stream.
      const fake2 = new FakeGuestChild();
      const spy2 = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake2 as never);
      const chat2 = makeChat("chat_f58_mux2");
      const session2 = new RunSession(LOCAL_USER, chat2, TEST_MODEL_INFO, []);
      const openP = guestWorker(session2, "P");
      await setImmediate();
      fake2.sendRaw("UNSWITCH-GUEST/1");
      const stream = await openP;
      const closed = new Promise<void>((resolve) => stream.once("close", resolve));
      // Multi-line write is rejected by GuestRun.write().
      assert.throws(() => stream.stdin.write('{"a":1}\n{"b":2}\n'), /Invalid guest frame/);
      await closed;
      spy2.mock.restore();
    }

    // 2. runPiTurn adversarial protocol frames -> rejects with protocol error, zero tools executed.
    const piViolations: {
      name: string;
      drive: (child: FakeGuestChild) => void;
      emitToolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[];
      holdGenerate?: boolean;
      errorRe: RegExp;
    }[] = [
      {
        name: "unknown op",
        drive: (child) => {
          child.sendRaw("UNSWITCH-GUEST/1");
          child.on("hostLine", (line: string) => {
            if (line.includes('"start"')) child.sendFrame("P", { op: "execHostShell" });
          });
        },
        errorRe: /invalid turn request/i,
      },
      {
        name: "malformed JSON frame",
        drive: (child) => {
          child.sendRaw("UNSWITCH-GUEST/1");
          child.on("hostLine", (line: string) => {
            if (line.includes('"start"')) child.sendRaw("P{not-json");
          });
        },
        errorRe: /JSON|Unexpected token|Expected property/i,
      },
      {
        name: "generate while busy",
        holdGenerate: true,
        drive: (child) => {
          child.sendRaw("UNSWITCH-GUEST/1");
          child.on("hostLine", (line: string) => {
            if (line.includes('"start"')) {
              child.sendFrame("P", { op: "user" });
              child.sendFrame("P", { op: "generate" });
              // Send a second generate immediately while the first stream is still running.
              setTimeout(() => child.sendFrame("P", { op: "generate" }), 5);
            }
          });
        },
        errorRe: /invalid turn request/i,
      },
      {
        name: "duplicate tool-call id from model",
        emitToolCalls: [
          { id: "dup_1", name: "safe_tool", arguments: {} },
          { id: "dup_1", name: "safe_tool", arguments: {} },
        ],
        drive: (child) => {
          child.sendRaw("UNSWITCH-GUEST/1");
          child.on("hostLine", (line: string) => {
            if (line.includes('"start"')) {
              child.sendFrame("P", { op: "user" });
              child.sendFrame("P", { op: "generate" });
            }
          });
        },
        errorRe: /invalid turn request/i,
      },
      {
        name: "unknown tool call id",
        emitToolCalls: [{ id: "real_1", name: "safe_tool", arguments: {} }],
        drive: (child) => {
          child.sendRaw("UNSWITCH-GUEST/1");
          child.on("hostLine", (line: string) => {
            if (line.includes('"start"')) {
              child.sendFrame("P", { op: "user" });
              child.sendFrame("P", { op: "generate" });
            } else if (line.includes('"reply"')) {
              child.sendFrame("P", { op: "tool", id: "unknown_99" });
            }
          });
        },
        errorRe: /invalid turn request/i,
      },
      {
        name: "done with tool calls pending",
        emitToolCalls: [{ id: "pending_1", name: "safe_tool", arguments: {} }],
        drive: (child) => {
          child.sendRaw("UNSWITCH-GUEST/1");
          child.on("hostLine", (line: string) => {
            if (line.includes('"start"')) {
              child.sendFrame("P", { op: "user" });
              child.sendFrame("P", { op: "generate" });
            } else if (line.includes('"reply"')) {
              child.sendFrame("P", { op: "done" });
            }
          });
        },
        errorRe: /invalid turn request/i,
      },
      {
        name: "second generate after assistant reply",
        drive: (child) => {
          child.sendRaw("UNSWITCH-GUEST/1");
          child.on("hostLine", (line: string) => {
            if (line.includes('"start"')) {
              child.sendFrame("P", { op: "user" });
              child.sendFrame("P", { op: "generate" });
            } else if (line.includes('"reply"')) {
              child.sendFrame("P", { op: "generate" });
            }
          });
        },
        errorRe: /invalid turn request/i,
      },
      {
        name: "user op when no user message queued",
        drive: (child) => {
          child.sendRaw("UNSWITCH-GUEST/1");
          child.on("hostLine", (line: string) => {
            if (line.includes('"start"')) {
              child.sendFrame("P", { op: "user" });
              child.sendFrame("P", { op: "user" });
            }
          });
        },
        errorRe: /invalid turn request/i,
      },
    ];

    user(LOCAL_USER).settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow", sensitive: "trust" };
    for (const scenario of piViolations) {
      let toolRuns = 0;
      const fake = new FakeGuestChild();
      const spy = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
      const chat = makeChat(`chat_f58_${scenario.name.replace(/\W+/g, "_")}`);
      const tool: ToolSpec = {
        name: "safe_tool",
        label: "Safe tool",
        live: false,
        description: "Test tool",
        parameters: { type: "object", properties: {} },
        running: () => "Running",
        run: async () => {
          toolRuns++;
          return { text: "ok", summary: "ok" };
        },
      };
      const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, [tool]);
      t.mock.method(session, "reviewModelDisclosure", async () => null);
      let releaseStream: (() => void) | undefined;
      let streamCalled = 0;
      const deps: PiRunnerDeps = {
        identity: { agentName: "unswitch", getDeviceId: () => "dev-1" } as never,
        resolveModel: () => ({ id: "gpt-4o", provider: "openai", reasoning: false } as never),
        checkAuth: async () => true,
        isOAuth: async () => false,
        streamFn: () => {
          streamCalled++;
          const toolCalls = scenario.emitToolCalls ?? [];
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  if (scenario.holdGenerate) {
                    await new Promise<void>((resolve) => {
                      releaseStream = resolve;
                      setTimeout(resolve, 200);
                    });
                  }
                  return { done: true as const, value: undefined };
                },
              };
            },
            async result() {
              return {
                role: "assistant",
                stopReason: toolCalls.length ? "toolUse" : "stop",
                content: toolCalls.map((tc) => ({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments })),
                timestamp: Date.now(),
              } as never;
            },
          } as never;
        },
      };
      // Pre-seed provider key so ensureSignedIn succeeds.
      await broker.vault.writeSecret("openai", "sk-test-f58");
      scenario.drive(fake);
      try {
        const res = await Promise.race([
          runPiTurn(
            deps,
            "openai",
            "gpt-4o",
            { session, setSteer: () => {}, refreshTools: async () => {} },
            { type: "prompt", content: "Hello", request: "Hello", voice: false },
          ),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`Timeout in scenario: ${scenario.name}; streamCalled=${streamCalled}; parts=${JSON.stringify(session.current.parts)}`)),
              1500,
            ).unref(),
          ),
        ]);
        assert.match(res.failure ?? "", scenario.errorRe, `runPiTurn scenario: ${scenario.name}`);
      } finally {
        releaseStream?.();
        spy.mock.restore();
      }
      assert.equal(toolRuns, 0, `${scenario.name}: no tool may execute`);
    }

    // 3. codeSession adversarial frames: non-increasing effect id & unknown effect kind close sandbox cleanly.
    for (const badFrame of [
      { op: "effect", id: 0, effect: "file", payload: { method: "stat", name: "/" } },
      { op: "effect", id: 1, effect: "shell", payload: {} },
      { op: "unknown_op" },
    ]) {
      const fake = new FakeGuestChild();
      const origCall = broker.client.call.bind(broker.client);
      const callSpy = t.mock.method(BrokerClient.prototype, "call", async function (this: BrokerClient, method: string, params?: Record<string, unknown>, opts?: never) {
        if (method === "sandbox.codeStatus") return true;
        return origCall(method, params, opts);
      });
      const spawnSpy = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
      try {
        const chat = makeChat(`chat_f58_code_${Math.random().toString(36).slice(2, 7)}`);
        const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, []);
        const cs = await codeSession(session);
        assert.ok(cs);
        fake.on("hostLine", (line: string) => {
          if (line === "C+") fake.sendFrame("C", { op: "ready" });
          else if (line.includes('"exec"')) fake.sendFrame("C", badFrame);
        });
        setImmediate().then(() => fake.sendRaw("UNSWITCH-GUEST/1"));
        await assert.rejects(async () => { await cs.tool.run({ script: "echo hi" }, session.ctx); }, /code sandbox closed|could not start/i);
        assert.equal(fake.killed, true);
      } finally {
        spawnSpy.mock.restore();
        callSpy.mock.restore();
      }
    }
  });

  it("F67: scheduled chat with local-files off refuses RunMount readDir/readFile/writeFile with EACCES (13) and codeSession HTTP effect refuses when web_request is off", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const shared = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-f67-shared-")));
    writeFileSync(join(shared, "secret.txt"), "top secret");
    t.after(() => rmSync(shared, { recursive: true, force: true }));

    const [grant] = addVerifiedFolder(LOCAL_USER, shared, "write", "never");
    user(LOCAL_USER).settings.scheduledConnectors = {
      "local-files": false,
      web_request: false,
      run_code: true,
    };

    const schedChat = makeChat("chat_f67_sched", { scheduledTaskId: "task_f67" });
    const session = new RunSession(LOCAL_USER, schedChat, TEST_MODEL_INFO, [], { unattended: true });
    const mount = new RunMount(session);
    const ac = new AbortController();

    // 1. RunMount readDir("/"), readFile, and writeFile all return errno 13 (EACCES).
    assert.deepEqual(await mount.reply({ method: "readDir", name: "/" }, ac.signal), { errno: 13 });
    assert.deepEqual(await mount.reply({ method: "readFile", name: `/${grant.id}/secret.txt` }, ac.signal), { errno: 13 });
    assert.deepEqual(
      await mount.reply({ method: "writeFile", name: `/${grant.id}/new.txt`, data: Buffer.from("hi").toString("base64") }, ac.signal),
      { errno: 13 },
    );

    // 2. codeSession HTTP effect with web_request off for scheduled chats replies with 403 "off for scheduled".
    const webRequestStub: ToolSpec = {
      name: "web_request",
      scheduledConnector: "web_request",
      label: "Web request",
      live: true,
      description: "HTTP",
      parameters: { type: "object", properties: { url: { type: "string" } } },
      running: () => "Fetching",
      run: async () => assert.fail("web_request must never run when off for scheduled tasks"),
    };
    const schedSession2 = new RunSession(LOCAL_USER, schedChat, TEST_MODEL_INFO, [webRequestStub], { unattended: true });
    const fake = new FakeGuestChild();
    const origCall = broker.client.call.bind(broker.client);
    const callSpy = t.mock.method(BrokerClient.prototype, "call", async function (this: BrokerClient, method: string, params?: Record<string, unknown>, opts?: never) {
      if (method === "sandbox.codeStatus") return true;
      return origCall(method, params, opts);
    });
    const spawnSpy = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
    try {
      const cs = await codeSession(schedSession2);
      assert.ok(cs);
      const httpReplies: Record<string, unknown>[] = [];
      fake.on("hostLine", (line: string) => {
        if (line === "C+") {
          fake.sendFrame("C", { op: "ready" });
        } else if (line.includes('"exec"')) {
          fake.sendFrame("C", { op: "effect", id: 1, effect: "http", payload: { url: "https://example.com/api", method: "GET" } });
        } else if (line.startsWith("C{") && line.includes('"reply"')) {
          httpReplies.push(JSON.parse(line.slice(1)));
          fake.sendFrame("C", { op: "exit", stdout: "done", stderr: "", code: 0, signal: null });
        }
      });
      setImmediate().then(() => fake.sendRaw("UNSWITCH-GUEST/1"));
      await cs.tool.run({ script: "curl https://example.com/api" }, schedSession2.ctx);
      assert.equal(httpReplies.length, 1);
      const val = (httpReplies[0] as { value?: { status?: number; body?: string } }).value;
      assert.equal(val?.status, 403);
      assert.match(val?.body ?? "", /turned off for scheduled|scheduled/i);
    } finally {
      spawnSpy.mock.restore();
      callSpy.mock.restore();
    }
  });

  it("F60: RunSession enforces the 25-card-per-turn cap across mixed tool/connect/model_input cards and does not reset on mid-turn steer", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const chat = makeChat("chat_f60_cap");
    // Put gmail in needs-setup so a gmail tool creates a ConnectPart card.
    const gmail = user(LOCAL_USER).connections.find((c) => c.app === "gmail")!;
    gmail.state = "needs-setup";
    gmail.uninstalled = false;
    gmail.disconnected = false;
    gmail.userDisabled = false;

    const askTool: ToolSpec = {
      name: "demo_write",
      label: "Demo write",
      live: false,
      description: "Always asks",
      parameters: { type: "object", properties: {} },
      running: () => "Writing",
      review: () => ({
        outcome: "ask",
        request: { kind: "write", title: "Demo write?", fields: [], noAlways: true, oneTimeReason: "ungrantable-action" },
      }),
      run: async () => ({ text: "ok", summary: "ok" }),
    };
    const connectTool: ToolSpec = {
      name: "gmail_check",
      app: "gmail",
      label: "Check Gmail",
      live: true,
      description: "Needs Gmail",
      parameters: { type: "object", properties: {} },
      running: () => "Checking",
      run: async () => ({ text: "ok", summary: "ok" }),
    };
    const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, [askTool, connectTool]);

    let cardsShown = 0;
    const drainOneCard = async (promise: Promise<unknown>) => {
      await setImmediate();
      const pending = (session.current.parts ?? []).find(
        (p): p is ApprovalPart | ConnectPart => (p.type === "approval" || p.type === "connect") && p.status === "pending",
      );
      if (pending) {
        cardsShown++;
        assert.ok(session.decide({ partId: pending.id, decision: "deny" }));
      }
      return promise;
    };

    // 10 tool approval cards
    for (let i = 1; i <= 10; i++) {
      await drainOneCard(session.callTool(`t_${i}`, "demo_write", {}));
    }
    // Mid-turn steer (nextMessage) must NOT reset cardsShown!
    session.nextMessage();
    // 5 connect cards
    for (let i = 11; i <= 15; i++) {
      await drainOneCard(session.callTool(`c_${i}`, "gmail_check", {}));
    }
    // 5 model_input cards (trigger via privateDataRead + reviewModelDisclosure)
    session.recordPromptSource("local-files", true);
    user(LOCAL_USER).settings.modelDisclosure = { files: "ask" };
    for (let i = 16; i <= 20; i++) {
      const p = session.reviewModelDisclosure({ systemPrompt: "sys", messages: [{ role: "user", content: `turn ${i}` }] });
      await setImmediate();
      const pending = (session.current.parts ?? []).find(
        (part): part is ApprovalPart => part.type === "approval" && part.status === "pending",
      );
      assert.ok(pending, `model_input card #${i} must appear`);
      cardsShown++;
      assert.ok(session.decide({ partId: pending.id, decision: "deny" }));
      await p;
    }
    // 5 more tool approval cards -> brings total to exactly 25.
    for (let i = 21; i <= 25; i++) {
      await drainOneCard(session.callTool(`t_${i}`, "demo_write", {}));
    }
    assert.equal(cardsShown, 25, "exactly 25 cards must be shown");

    // 26th request must be refused immediately without adding a pending card, with its activity step set to "blocked".
    const refused = await session.callTool("t_26", "demo_write", {});
    assert.equal(refused.isError, true);
    assert.match(refused.text, /too many approval requests/i);
    const pendingAfter26 = (session.current.parts ?? []).filter(
      (p) => (p.type === "approval" || p.type === "connect") && p.status === "pending",
    );
    assert.equal(pendingAfter26.length, 0, "26th request must not create a pending card");
    const step26 = (session.current.parts ?? [])
      .filter((p): p is ActivityPart => p.type === "activity")
      .at(-1);
    assert.equal(step26?.status, "blocked");
  });

  it("F74: reviewExchange skips provider when tainted or chat.untrustedContentRead is set, and project-scoped memory stays isolated to its project", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    let providerCalls = 0;
    const providerId = "test-mem-provider";
    registerModelProvider({
      id: providerId,
      name: "Test Memory Provider",
      order: 99,
      allModels: () => [{ provider: providerId, id: "m1", name: "M1" }],
      modelInfo: () => ({ provider: providerId, id: "m1", name: "M1" }),
      listInfo: async () => ({ id: providerId, name: "Test Memory Provider", status: "ready", models: [{ provider: providerId, id: "m1", name: "M1" }] }),
      verify: async () => ({ ok: true }),
      removeKey: async () => {},
      completeOnce: async () => {
        providerCalls++;
        return JSON.stringify({ notes: [{ text: "Should never save", kind: "fact", origin: "stated", scope: "personal" }] });
      },
      runTurn: async () => ({ failure: null }),
    } as never);

    const state = user(LOCAL_USER);
    state.settings.memoryEnabled = true;
    state.settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow", sensitive: "trust" };
    state.settings.defaultModel = { provider: providerId, id: "m1" };
    const ref = { provider: providerId, id: "m1" };

    // 1. opts.tainted = true -> provider is NEVER called.
    const chat1 = makeChat("chat_f74_tainted");
    await reviewExchange(LOCAL_USER, chat1, ref, { said: "My favorite color is cerulean blue", answered: "Noted!" }, { tainted: true });
    assert.equal(providerCalls, 0, "tainted exchange must never call model provider");

    // 2. chat.untrustedContentRead = true -> provider is NEVER called.
    const chat2 = makeChat("chat_f74_untrusted", { untrustedContentRead: true });
    await reviewExchange(LOCAL_USER, chat2, ref, { said: "I live in Lisbon Portugal", answered: "Nice!" });
    assert.equal(providerCalls, 0, "chat with untrustedContentRead=true must never call model provider");

    // 3. Project-scoped memory for proj_a is excluded from alwaysNotes & relevantMemories for proj_b and null, and included for proj_a.
    state.projects.push(
      { id: "proj_a", name: "Project Alpha", description: "", instructions: "", tint: "indigo", personality: null, createdAt: 1, updatedAt: 1 },
      { id: "proj_b", name: "Project Beta", description: "", instructions: "", tint: "sage", personality: null, createdAt: 1, updatedAt: 1 },
    );
    const alwaysProjA = addMemory(LOCAL_USER, {
      author: { by: "person" },
      text: "Alpha launch code is falcon-nine",
      scope: "project",
      projectId: "proj_a",
      kind: "fact",
      origin: "stated",
      sourceLabel: "Test",
      always: true,
    });
    const ordinaryProjA = addMemory(LOCAL_USER, {
      author: { by: "person" },
      text: "Alpha quarterly roadmap mentions zephyr milestone",
      scope: "project",
      projectId: "proj_a",
      kind: "fact",
      origin: "stated",
      sourceLabel: "Test",
      always: false,
    });

    assert.ok(alwaysNotes(LOCAL_USER, "proj_a").some((m) => m.id === alwaysProjA.id), "proj_a always note visible in proj_a");
    assert.equal(alwaysNotes(LOCAL_USER, "proj_b").some((m) => m.id === alwaysProjA.id), false, "proj_a always note hidden from proj_b");
    assert.equal(alwaysNotes(LOCAL_USER, null).some((m) => m.id === alwaysProjA.id), false, "proj_a always note hidden from personal/null");

    assert.ok(relevantMemories(LOCAL_USER, "zephyr milestone", "proj_a").some((m) => m.id === ordinaryProjA.id), "proj_a memory recalled in proj_a");
    assert.equal(relevantMemories(LOCAL_USER, "zephyr milestone", "proj_b").some((m) => m.id === ordinaryProjA.id), false, "proj_a memory hidden from proj_b");
    assert.equal(relevantMemories(LOCAL_USER, "zephyr milestone", null).some((m) => m.id === ordinaryProjA.id), false, "proj_a memory hidden from null");
  });

  it("runPiTurn coaches after 3 identical tool errors and stops on the 5th instead of looping 13 times", { timeout: 10_000 }, async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const fake = new FakeGuestChild();
    t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => {
      queueMicrotask(() => fake.sendRaw("UNSWITCH-GUEST/1"));
      return fake as never;
    });

    const chat = makeChat("pi-identical-tool-error-loop");
    const failingTool: ToolSpec = {
      name: "demo_fail_tool",
      label: "Failing tool",
      description: "Always fails identically.",
      parameters: { type: "object", properties: {} },
      running: () => "Running failing tool",
      readsPrivateData: false,
      run: async () => {
        throw new Error("Target window could not be focused (POLICY_DENIED).");
      },
    };
    const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, [failingTool]);
    const replies: { content: { type: string; text?: string }[]; isError: boolean }[] = [];
    let dispatchedCount = 0;
    let lastCallId = "";

    fake.on("hostLine", (line: string) => {
      if (!line.startsWith("P{")) return;
      const frame = JSON.parse(line.slice(1)) as {
        op: string;
        value?: { role?: string; content?: { type: string; id?: string; text?: string }[]; isError?: boolean };
      };
      if (frame.op === "start") {
        fake.sendFrame("P", { op: "user" });
        fake.sendFrame("P", { op: "generate" });
      } else if (frame.op === "reply" && frame.value?.role === "assistant") {
        const callBlock = frame.value.content?.find((b) => b.type === "toolCall" && typeof b.id === "string");
        if (callBlock?.id) {
          lastCallId = callBlock.id;
          fake.sendFrame("P", { op: "tool", id: lastCallId });
        }
      } else if (frame.op === "reply" && Array.isArray(frame.value?.content)) {
        replies.push({ content: frame.value.content, isError: Boolean(frame.value.isError) });
        fake.sendFrame("P", { op: "toolEnd", id: lastCallId });
        fake.sendFrame("P", { op: "generate" });
      }
    });

    const deps: PiRunnerDeps = {
      identity: {},
      resolveModel: () => ({ id: "gpt-4o", name: "GPT-4o", api: "openai-responses", provider: "openai", reasoning: false } as never),
      checkAuth: async () => true,
      isOAuth: async () => false,
      streamFn: (() => {
        dispatchedCount++;
        const id = `call_${dispatchedCount}`;
        const msg = {
          role: "assistant" as const,
          api: "openai-responses",
          provider: "openai",
          model: "gpt-4o",
          stopReason: "toolUse" as const,
          timestamp: Date.now(),
          content: [{ type: "toolCall" as const, id, name: "demo_fail_tool", arguments: {} }],
        };
        return {
          async *[Symbol.asyncIterator]() {
            // No text deltas before tool call.
          },
          result: async () => msg,
        };
      }) as never,
    };

    const outcome = await runPiTurn(
      deps,
      "openai",
      "gpt-4o",
      { session, setSteer: () => undefined, refreshTools: async () => undefined },
      { type: "prompt", request: "Click cell B2", content: "Click cell B2" },
    );
    assert.match(outcome.failure ?? "", /too many consecutive tool errors/i);

    assert.equal(dispatchedCount, 5, "should abort on the 5th consecutive identical tool error");
    assert.equal(replies.length, 4, "first 4 errors should be returned to the model before aborting on the 5th");
    assert.doesNotMatch(replies[0]?.content[0]?.text ?? "", /Repeated error/i);
    assert.doesNotMatch(replies[1]?.content[0]?.text ?? "", /Repeated error/i);
    assert.match(replies[2]?.content[0]?.text ?? "", /Repeated error: demo_fail_tool failed with the same error 3 times/i);
    assert.match(replies[3]?.content[0]?.text ?? "", /Repeated error: demo_fail_tool failed with the same error 4 times/i);
  });

  interface ScriptedCall { name: string; arguments: Record<string, unknown> }

  /** Runs one reply of a model that asks for `script(step)`, and answers in words once a step asks for nothing. */
  async function runScriptedTurn(t: TestContext, chatId: string, tool: ToolSpec, script: (step: number) => ScriptedCall[]) {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());
    const fake = new FakeGuestChild();
    t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => {
      queueMicrotask(() => fake.sendRaw("UNSWITCH-GUEST/1"));
      return fake as never;
    });
    const session = new RunSession(LOCAL_USER, makeChat(chatId), TEST_MODEL_INFO, [tool]);
    const replies: string[] = [];
    let steps = 0;
    let waiting: string[] = [];

    fake.on("hostLine", (line: string) => {
      if (!line.startsWith("P{")) return;
      const frame = JSON.parse(line.slice(1)) as {
        op: string;
        value?: { role?: string; content?: { type: string; id?: string; text?: string }[] };
      };
      if (frame.op === "start") {
        fake.sendFrame("P", { op: "user" });
        fake.sendFrame("P", { op: "generate" });
      } else if (frame.op === "reply" && frame.value?.role === "assistant") {
        waiting = (frame.value.content ?? []).flatMap((block) => block.type === "toolCall" && block.id ? [block.id] : []);
        fake.sendFrame("P", waiting.length ? { op: "tool", id: waiting[0] } : { op: "done" });
      } else if (frame.op === "reply") {
        replies.push(frame.value?.content?.[0]?.text ?? "");
        // The worker runs the calls of one step one after another, and only then asks the model again.
        fake.sendFrame("P", { op: "toolEnd", id: waiting.shift() });
        fake.sendFrame("P", waiting.length ? { op: "tool", id: waiting[0] } : { op: "generate" });
      }
    });

    const outcome = await runPiTurn(
      {
        identity: {},
        resolveModel: () => ({ id: "gpt-4o", name: "GPT-4o", api: "openai-responses", provider: "openai", reasoning: false } as never),
        checkAuth: async () => true,
        isOAuth: async () => false,
        streamFn: (() => {
          const calls = script(++steps);
          const msg = {
            role: "assistant" as const,
            api: "openai-responses",
            provider: "openai",
            model: "gpt-4o",
            stopReason: calls.length ? "toolUse" as const : "stop" as const,
            timestamp: Date.now(),
            content: calls.length
              ? calls.map((call, i) => ({ type: "toolCall" as const, id: `call_${steps}_${i}`, ...call }))
              : [{ type: "text" as const, text: "Here is what I found." }],
          };
          return {
            async *[Symbol.asyncIterator]() {
              // No text deltas are needed here.
            },
            result: async () => msg,
          };
        }) as never,
      },
      "openai",
      "gpt-4o",
      { session, setSteer: () => undefined, refreshTools: async () => undefined },
      { type: "prompt", request: "Review the new documents", content: "Review the new documents" },
    );
    return { outcome, replies, steps };
  }

  const readFile = (n: number): ScriptedCall => ({ name: "demo_read_file", arguments: { file: `file_${n}` } });
  function fileReader(run: (file: string) => string): ToolSpec {
    return {
      name: "demo_read_file",
      label: "Read file",
      description: "Reads one file.",
      parameters: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
      running: () => "Reading file",
      readsPrivateData: false,
      run: async (args) => ({ text: run(String(args.file)), summary: "Read file" }),
    };
  }
  const notListed = () => { throw new Error("List the files on this account again."); };

  it("lets the model see and correct a step in which every file was refused for the same reason", { timeout: 10_000 }, async (t) => {
    let listed = false;
    const { outcome, replies, steps } = await runScriptedTurn(t, "pi-one-step-many-refusals",
      fileReader((file) => file === "list" ? (listed = true, "Listed.") : listed ? `Text of ${file}` : notListed()),
      (step) => step === 2 ? [{ name: "demo_read_file", arguments: { file: "list" } }]
        : step <= 3 ? Array.from({ length: 14 }, (_, n) => readFile(n)) : []);

    assert.equal(outcome.failure, null);
    assert.equal(steps, 4, "the model reads the refusals, lists the files, reads them, and answers");
    assert.equal(replies.length, 14 + 1 + 14);
    assert.ok(replies.slice(0, 14).every((text) => text === "List the files on this account again."), "one step is not a repeated error");
    assert.equal(replies.at(-1), "Text of file_13");
  });

  it("does not take the same refusal of different files for one repeated call", { timeout: 10_000 }, async (t) => {
    const { outcome, replies } = await runScriptedTurn(t, "pi-refusals-of-different-files", fileReader(notListed),
      (step) => step <= 8 ? [readFile(step)] : []);
    assert.equal(outcome.failure, null);
    assert.equal(replies.length, 8);
    assert.ok(replies.every((text) => !/Repeated error/.test(text)));
  });

  it("still stops a model that repeats the same refused step, and one in which nothing ever works", { timeout: 10_000 }, async (t) => {
    const same = await runScriptedTurn(t, "pi-same-step-repeated", fileReader(notListed), () => [readFile(1), readFile(2), readFile(3)]);
    assert.match(same.outcome.failure ?? "", /too many consecutive tool errors/i);
    assert.equal(same.steps, 5);
    assert.match(same.replies[6] ?? "", /failed with the same error 3 times in a row/);
    t.mock.restoreAll();

    const never = await runScriptedTurn(t, "pi-nothing-works", fileReader(notListed), (step) => [readFile(step)]);
    assert.match(never.outcome.failure ?? "", /too many consecutive tool errors/i);
    assert.equal(never.steps, 13);
  });

  it("stops a live screen that refuses every attempt, wherever the model points", { timeout: 10_000 }, async (t) => {
    const click: ToolSpec = { ...fileReader(() => { throw new Error("Target window could not be focused."); }), name: "desktop_demo_click" };
    const { outcome, steps } = await runScriptedTurn(t, "pi-live-screen-refuses", click,
      (step) => [{ name: "desktop_demo_click", arguments: { file: `button_${step}` } }]);
    assert.match(outcome.failure ?? "", /too many consecutive tool errors/i);
    assert.equal(steps, 5);
  });

  it("run_code active timeout does not pause during non-interactive /shared file effects", { timeout: 10_000 }, async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    _setSandboxStatusForTest({ level: "os", engine: "macos-seatbelt", detail: "Test stub" });
    t.after(() => {
      _setSandboxStatusForTest({ level: "blocked", engine: "none", detail: "Not probed" });
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    });

    const chat = makeChat("chat_code_timeout_io");
    const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, []);
    const fake = new FakeGuestChild();
    const origCall = broker.client.call.bind(broker.client);
    const callSpy = t.mock.method(BrokerClient.prototype, "call", async function (this: BrokerClient, method: string, params?: Record<string, unknown>, opts?: never) {
      if (method === "sandbox.codeStatus") return true;
      return origCall(method, params, opts);
    });
    const spawnSpy = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
    t.after(() => {
      spawnSpy.mock.restore();
      callSpy.mock.restore();
    });

    const cs = await codeSession(session, { runTimeoutMs: 120, maxWallMs: 5_000 });
    assert.ok(cs);
    t.after(() => cs.close());

    let effectId = 0;
    let emitter: ReturnType<typeof setInterval> | undefined;
    t.after(() => {
      if (emitter) clearInterval(emitter);
    });
    fake.on("hostLine", (line: string) => {
      if (line === "C+") {
        fake.sendFrame("C", { op: "ready" });
      } else if (line.includes('"exec"')) {
        fake.sendFrame("C", { op: "effect", id: ++effectId, effect: "file", payload: { method: "stat", name: "/" } });
        emitter = setInterval(() => {
          if (fake.killed) {
            if (emitter) clearInterval(emitter);
            return;
          }
          fake.sendFrame("C", { op: "effect", id: ++effectId, effect: "file", payload: { method: "stat", name: "/" } });
        }, 20);
      }
    });
    setImmediate().then(() => fake.sendRaw("UNSWITCH-GUEST/1"));

    const startedAt = Date.now();
    await assert.rejects(
      async () => { await cs.tool.run({ script: "python3 -c 'import os; list(os.walk(\"/shared\"))'" }, session.ctx); },
      /timed out after 5 minutes/i,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1_000, `expected prompt timeout, took ${elapsedMs}ms`);
    assert.equal(fake.killed, true);
  });

  it("run_code active timeout pauses during interactive user approval waits and resumes after approval", { timeout: 10_000 }, async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const webRequestStub: ToolSpec = {
      name: "web_request",
      app: "web",
      label: "Web request",
      live: true,
      description: "HTTP",
      parameters: { type: "object", properties: { url: { type: "string" } } },
      running: () => "Fetching",
      review: () => ({
        outcome: "ask",
        request: {
          kind: "send",
          noAlways: true,
          oneTimeReason: "custom-http-request",
          app: "web",
          title: "Allow HTTP request?",
          fields: [{ label: "URL", value: "https://example.test/data" }],
        },
      }),
      run: async () => ({
        summary: "ok",
        text: "ok",
        httpResponse: { status: 200, contentType: "text/plain", body: "approved-body" },
      }),
    };

    const chat = makeChat("chat_code_timeout_pause");
    const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, [webRequestStub]);
    const fake = new FakeGuestChild();
    const origCall = broker.client.call.bind(broker.client);
    const callSpy = t.mock.method(BrokerClient.prototype, "call", async function (this: BrokerClient, method: string, params?: Record<string, unknown>, opts?: never) {
      if (method === "sandbox.codeStatus") return true;
      return origCall(method, params, opts);
    });
    const spawnSpy = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
    t.after(() => {
      spawnSpy.mock.restore();
      callSpy.mock.restore();
    });

    const cs = await codeSession(session, { runTimeoutMs: 120, maxWallMs: 5_000 });
    assert.ok(cs);
    t.after(() => cs.close());

    fake.on("hostLine", (line: string) => {
      if (line === "C+") {
        fake.sendFrame("C", { op: "ready" });
      } else if (line.includes('"exec"')) {
        fake.sendFrame("C", { op: "effect", id: 1, effect: "http", payload: { method: "GET", url: "https://example.test/data" } });
      } else if (line.startsWith("C{") && line.includes('"reply"')) {
        fake.sendFrame("C", { op: "exit", stdout: "approved-body", stderr: "", code: 0, signal: null });
      }
    });
    setImmediate().then(() => fake.sendRaw("UNSWITCH-GUEST/1"));

    let settled = false;
    const runPromise = Promise.resolve(cs.tool.run({ script: "curl https://example.test/data" }, session.ctx)).finally(() => {
      settled = true;
    });

    const deadline = Date.now() + 2_000;
    let card: ApprovalPart | undefined;
    while (!card && Date.now() < deadline) {
      const found = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
      if (found) card = found;
      else await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(card, "expected approval card to appear");

    // Wait longer than runTimeoutMs while waiting on the user approval.
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(settled, false, "run_code must stay paused while awaiting user approval");

    assert.ok(session.decide({ partId: card.id, decision: "approve" }));
    const outcome = await runPromise;
    assert.notEqual(outcome.isError, true);
    assert.match(outcome.text, /approved-body/);
  });

  it("run_code hard wall-clock cap fires even while waiting on a user approval card", { timeout: 10_000 }, async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const webRequestStub: ToolSpec = {
      name: "web_request",
      app: "web",
      label: "Web request",
      live: true,
      description: "HTTP",
      parameters: { type: "object", properties: { url: { type: "string" } } },
      running: () => "Fetching",
      review: () => ({
        outcome: "ask",
        request: {
          kind: "send",
          noAlways: true,
          oneTimeReason: "custom-http-request",
          app: "web",
          title: "Allow HTTP request?",
          fields: [{ label: "URL", value: "https://example.test/stall" }],
        },
      }),
      run: async () => assert.fail("unanswered approval must never run"),
    };

    const chat = makeChat("chat_code_wall_cap");
    const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, [webRequestStub]);
    const fake = new FakeGuestChild();
    const origCall = broker.client.call.bind(broker.client);
    const callSpy = t.mock.method(BrokerClient.prototype, "call", async function (this: BrokerClient, method: string, params?: Record<string, unknown>, opts?: never) {
      if (method === "sandbox.codeStatus") return true;
      return origCall(method, params, opts);
    });
    const spawnSpy = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => fake as never);
    t.after(() => {
      spawnSpy.mock.restore();
      callSpy.mock.restore();
    });

    const cs = await codeSession(session, { runTimeoutMs: 5_000, maxWallMs: 120 });
    assert.ok(cs);
    t.after(() => cs.close());

    fake.on("hostLine", (line: string) => {
      if (line === "C+") {
        fake.sendFrame("C", { op: "ready" });
      } else if (line.includes('"exec"')) {
        fake.sendFrame("C", { op: "effect", id: 1, effect: "http", payload: { method: "GET", url: "https://example.test/stall" } });
      }
    });
    setImmediate().then(() => fake.sendRaw("UNSWITCH-GUEST/1"));

    const runPromise = Promise.resolve(cs.tool.run({ script: "curl https://example.test/stall" }, session.ctx));
    const deadline = Date.now() + 2_000;
    let card: ApprovalPart | undefined;
    while (!card && Date.now() < deadline) {
      const found = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
      if (found) card = found;
      else await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(card, "expected approval card to appear before wall-clock cap");

    // The cap's own timer does not keep Node alive. The running app does, but here Node could stop first.
    const keepAlive = setInterval(() => {}, 1_000);
    t.after(() => clearInterval(keepAlive));
    await assert.rejects(() => runPromise, /15-minute wall-clock limit/i);
    assert.equal(fake.killed, true);
  });

  it("RunMount and codeSession enforce per-invocation and per-turn /shared VFS budgets and recycle cleanly", { timeout: 10_000 }, async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    _setSandboxStatusForTest({ level: "os", engine: "macos-seatbelt", detail: "Test stub" });
    t.after(() => {
      _setSandboxStatusForTest({ level: "blocked", engine: "none", detail: "Not probed" });
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    });

    // 1. Direct RunMount per-invocation and per-turn budget checks.
    const directChat = makeChat("chat_mount_budget");
    const directSession = new RunSession(LOCAL_USER, directChat, TEST_MODEL_INFO, []);
    const mount = new RunMount(directSession, { maxReadDirsPerInvocation: 2, maxReadDirsPerTurn: 3 });
    const ac = new AbortController();

    const r1 = await mount.reply({ method: "readDir", name: "/" }, ac.signal);
    const r2 = await mount.reply({ method: "readDir", name: "/" }, ac.signal);
    assert.ok("value" in r1 && "value" in r2);
    const r3 = await mount.reply({ method: "readDir", name: "/" }, ac.signal);
    assert.ok("errno" in r3 && r3.errno === 13);
    assert.match(r3.budgetExceeded ?? "", /per-run \/shared operation limit/i);
    assert.match(r3.budgetExceeded ?? "", /files_list|files_search/i);

    mount.beginInvocation();
    const r4 = await mount.reply({ method: "readDir", name: "/" }, ac.signal);
    assert.ok("value" in r4);
    const r5 = await mount.reply({ method: "readDir", name: "/" }, ac.signal);
    assert.ok("errno" in r5 && r5.errno === 13);
    assert.match(r5.budgetExceeded ?? "", /this turn exceeded the \/shared operation limit/i);

    // 2. codeSession recycles the guest VM on budget exceed so follow-up targeted scripts still succeed.
    const csChat = makeChat("chat_code_vfs_recycle");
    const csSession = new RunSession(LOCAL_USER, csChat, TEST_MODEL_INFO, []);
    const children: FakeGuestChild[] = [];
    const origCall = broker.client.call.bind(broker.client);
    const callSpy = t.mock.method(BrokerClient.prototype, "call", async function (this: BrokerClient, method: string, params?: Record<string, unknown>, opts?: never) {
      if (method === "sandbox.codeStatus") return true;
      return origCall(method, params, opts);
    });
    const spawnSpy = t.mock.method(BrokerClient.prototype, "spawnSandboxed", async () => {
      const next = new FakeGuestChild();
      const idx = children.length;
      children.push(next);
      let nextEffectId = 0;
      next.on("hostLine", (line: string) => {
        if (line === "C+") {
          next.sendFrame("C", { op: "ready" });
        } else if (line.includes('"exec"')) {
          next.sendFrame("C", { op: "effect", id: ++nextEffectId, effect: "file", payload: { method: "readDir", name: "/" } });
        } else if (line.startsWith("C{") && line.includes('"reply"')) {
          if (idx === 0 && nextEffectId < 3) {
            next.sendFrame("C", { op: "effect", id: ++nextEffectId, effect: "file", payload: { method: "readDir", name: "/" } });
          } else if (idx === 1) {
            next.sendFrame("C", { op: "exit", stdout: "targeted-ok", stderr: "", code: 0, signal: null });
          }
        }
      });
      setImmediate().then(() => next.sendRaw("UNSWITCH-GUEST/1"));
      return next as never;
    });
    t.after(() => {
      spawnSpy.mock.restore();
      callSpy.mock.restore();
    });

    const cs = await codeSession(csSession, { vfsBudget: { maxReadDirsPerInvocation: 2, maxReadDirsPerTurn: 5 } });
    assert.ok(cs);
    t.after(() => cs.close());

    const first = await cs.tool.run({ script: "python3 -c 'import os; list(os.walk(\"/shared\"))'" }, csSession.ctx);
    assert.equal(first.isError, true);
    assert.equal(first.summary, "Shared folder scan limit reached");
    assert.match(first.text, /files_list|files_search/i);
    assert.equal(children[0]?.killed, true);

    const second = await cs.tool.run({ script: "ls /shared" }, csSession.ctx);
    assert.notEqual(second.isError, true);
    assert.match(second.text, /targeted-ok/);
    assert.equal(children.length, 2);
  });

  it("files_list root includes /shared/<grant-id> and run_code description steers away from walking /shared", async (t) => {
    resetUser(LOCAL_USER);
    const broker = startTestBroker();
    t.after(() => broker.close());

    const shared = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-list-grant-")));
    t.after(() => rmSync(shared, { recursive: true, force: true }));
    const [grant] = addVerifiedFolder(LOCAL_USER, shared, "read", "ask");

    const filesList = FILE_TOOLS.find((tool) => tool.name === "files_list");
    assert.ok(filesList);
    const chat = makeChat("chat_files_list_grant");
    const session = new RunSession(LOCAL_USER, chat, TEST_MODEL_INFO, []);
    const listed = await filesList.run({}, session.ctx, new AbortController().signal);
    assert.ok(listed.text.includes(grant.path));
    assert.ok(listed.text.includes(`sandbox: /shared/${grant.id}`));

    const origCall = broker.client.call.bind(broker.client);
    const callSpy = t.mock.method(BrokerClient.prototype, "call", async function (this: BrokerClient, method: string, params?: Record<string, unknown>, opts?: never) {
      if (method === "sandbox.codeStatus") return true;
      return origCall(method, params, opts);
    });
    t.after(() => callSpy.mock.restore());
    const cs = await codeSession(session);
    assert.ok(cs);
    t.after(() => cs.close());
    assert.match(cs.tool.description, /files_list/);
    assert.match(cs.tool.description, /files_search/);
    assert.match(cs.tool.description, /never recursively walk/i);
  });
});
