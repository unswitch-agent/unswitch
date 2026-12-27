import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { launchGuest } from "../server/guest/launch.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";
import { isMacCiWithoutHvf } from "./helpers/mac-hvf.ts";

const allowSkipNoHvf = process.platform === "darwin" && process.env.UNSWITCH_CI_ALLOW_NO_HVF === "1";
let macHvfUnsupported = isMacCiWithoutHvf();

test("Pi requests a provider turn through its inherited run channel", { skip: process.platform === "win32", timeout: 240_000 }, async (t) => {
  if (macHvfUnsupported) {
    t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HVF)");
    return;
  }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-turn-")));
  const child = launchGuest(dir);
  const closed = once(child, "close");
  let stderr = "";
  child.stderr!.on("data", chunk => stderr += chunk);
  const operations: string[] = [];
  const deadline = setTimeout(() => child.stdin.end(), 210_000);
  try {
    child.stdin.on("error", () => {});
    attachJsonLineReader(child.stdout, line => {
      if (line === "UNSWITCH-GUEST/1") {
        child.stdin.write("P+\n");
        child.stdin.write("P" + encodeJsonLine({ op: "start", model: { id: "fixture", provider: "fixture", api: "fixture" }, tools: [], messages: [], systemPrompt: "fixture", mode: { type: "prompt", content: "hello" } }));
        return;
      }
      const { op } = JSON.parse(line.slice(1));
      operations.push(op);
      if (op === "generate") {
        child.stdin.write("P" + encodeJsonLine({ op: "reply", value: { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop", timestamp: 1 } }));
      }
      if (op === "done") child.stdin.end();
    });
    const status = await closed;
    if (allowSkipNoHvf && stderr.includes("HV_UNSUPPORTED")) {
      macHvfUnsupported = true;
      t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HV_UNSUPPORTED)");
      return;
    }
    assert.deepEqual(operations, ["user", "generate", "done"], JSON.stringify({ status, stderr }));
  } finally {
    clearTimeout(deadline);
    child.stdin.end();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import { duplexPair } from "node:stream";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { BrokerServer } from "../server/broker/service.ts";
import { runPiTurn } from "../server/engine/pi-runner.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { connectionRoutes } from "../server/routes/connections.ts";

process.env.NODE_ENV = "test";

for (const scenario of ["tool result", "tool error", "trusted repeated reads"]) test(`Pi honors model permissions for ${scenario}`, { skip: process.platform === "win32", timeout: 240_000 }, async (t) => {
  if (macHvfUnsupported) {
    t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HVF)");
    return;
  }
  const diagnostic = scenario === "tool error";
  const trusted = scenario === "trusted repeated reads";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-broker-"));
  const broker = new BrokerServer({ dataDir: dir });
  const [left, right] = duplexPair();
  broker.attach(left);
  const client = new BrokerClient(right);
  _setBrokerClientForTest(client);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  if (trusted) user(LOCAL_USER).settings.defaultModel = { provider: model.provider, id: model.id };
  let executions = 0;
  let reviewedContext: unknown;
  const session = new RunSession(LOCAL_USER, {
    id: "pi-fixture-" + scenario, privateSources: trusted ? ["older-chat", "memory", "gmail:work"] : ["gmail"], title: "Fixture", projectId: null, pinned: false, createdAt: 1, updatedAt: 1,
    preview: "", model: null, memoryPaused: true, waiting: null, running: false,
  }, { provider: model.provider, id: model.id, name: model.name }, [{
    name: "lookup", label: "Look up", description: "Return a fixture.", parameters: { type: "object", properties: {} },
    sources: () => ["gmail"], live: true, running: () => "Looking up", run: () => {
      executions++;
      if (diagnostic) throw new Error("Disposable private diagnostic");
      return { text: "fixture result", summary: "Done" };
    },
  }]);
  const history = "Private prior chat. ".repeat(300);
  session.state.chats.push(session.chat);
  session.state.transcripts[session.chatId] = [{ role: "user", content: history, timestamp: 1 }];
  faux.setResponses([
    context => {
      if (!trusted) assert.deepEqual(JSON.parse(JSON.stringify(context)), reviewedContext);
      assert.ok(JSON.stringify(context).includes(history));
      return fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" });
    },
    context => {
      if (!trusted) assert.deepEqual(JSON.parse(JSON.stringify(context)), reviewedContext);
      const last = context.messages.at(-1);
      assert.equal(last?.role, "toolResult");
      if (diagnostic) {
        assert.ok(!JSON.stringify(context).includes("Disposable private diagnostic"));
        assert.match(JSON.stringify(last.content), /withheld/);
      } else assert.deepEqual(last?.content, [{ type: "text", text: "fixture result" }]);
      return trusted ? fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" }) : fauxAssistantMessage("finished");
    },
    ...(trusted ? [fauxAssistantMessage("finished")] : []),
  ]);
  try {
    if (trusted) {
      for (const category of ["memory", "files", "tools", "sensitive"]) {
        const response = await connectionRoutes.request("/connections/model-context", { method: "PUT",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ category, policy: category === "sensitive" ? "trust" : "allow" }) });
        assert.equal(response.status, 200);
      }
    }
    const turn = runPiTurn({
      identity: {}, resolveModel: () => model, streamFn: models.streamSimple.bind(models), checkAuth: async () => true, isOAuth: async () => false,
    }, model.provider, model.id, { session, setSteer: () => {}, refreshTools: async () => {} }, { type: "prompt", request: "lookup", content: "lookup" });
    let reviewedResult = false;
    const deadline = Date.now() + 100_000;
    while (!reviewedResult) {
      const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
      if (card?.type === "approval") {
        assert.equal(trusted, false, "A saved grant must carry ordinary private context through all model calls.");
        assert.equal(card.app, "model-provider");
        assert.equal(card.canAlways, true);
        assert.deepEqual(card.modelDisclosureCategories, ["tools"]);
        const payload = JSON.parse(card.details!);
        const denied = diagnostic && card.details!.includes("Disposable private diagnostic");
        if (!denied) {
          reviewedContext = payload;
          reviewedResult = executions === 1;
        }
        assert.equal(session.decide({ partId: card.id, decision: denied ? "deny" : "approve", via: "voice" }), true);
        await delay(0);
      } else {
        assert.ok(Date.now() < deadline, "Timed out waiting for the private result review");
        if (await Promise.race([turn.then(() => true), delay(50, false)])) {
          if (trusted) break;
          const early = await turn;
          if (allowSkipNoHvf && String(early.failure ?? "").includes("HV_UNSUPPORTED")) {
            macHvfUnsupported = true;
            t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HV_UNSUPPORTED)");
            return;
          }
          assert.fail("The provider finished before consent");
        }
      }
    }
    const result = await turn;
    if (allowSkipNoHvf && String(result.failure ?? "").includes("HV_UNSUPPORTED")) {
      macHvfUnsupported = true;
      t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HV_UNSUPPORTED)");
      return;
    }
    assert.equal(result.failure, null);
    assert.equal(executions, trusted ? 2 : 1);
    assert.deepEqual(session.state.transcripts[session.chatId].map(m => (m as { role: string }).role),
      ["user", "user", "assistant", "toolResult", ...(trusted ? ["assistant", "toolResult"] : []), "assistant"]);
  } finally {
    session.stop();
    session.state.chats = session.state.chats.filter(c => c !== session.chat);
    delete session.state.transcripts[session.chatId];
    _setBrokerClientForTest(null);
    await broker.stop();
    client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Pi reports whether a message added to a running answer was read", { skip: process.platform === "win32", timeout: 240_000 }, async (t) => {
  if (macHvfUnsupported) {
    t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HVF)");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-broker-"));
  const broker = new BrokerServer({ dataDir: dir });
  const [left, right] = duplexPair();
  broker.attach(left);
  const client = new BrokerClient(right);
  _setBrokerClientForTest(client);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const session = new RunSession(LOCAL_USER, {
    id: "pi-steer-fixture", privateSources: [], title: "Fixture", projectId: null, pinned: false, createdAt: 1, updatedAt: 1,
    preview: "", model: { provider: model.provider, id: model.id }, memoryPaused: true, waiting: null, running: false,
  }, { provider: model.provider, id: model.id, name: model.name }, []);
  session.state.chats.push(session.chat);
  let steer: (content: string) => Promise<boolean> = async () => assert.fail("Steering was not offered");
  let read: Promise<boolean> | undefined;
  let unread: Promise<boolean> | undefined;
  faux.setResponses([
    () => {
      read = steer("One more thing");
      return fauxAssistantMessage("first");
    },
    () => {
      unread = steer("And another");
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "The request failed." });
    },
  ]);
  try {
    const result = await runPiTurn({
      identity: {}, resolveModel: () => model, streamFn: models.streamSimple.bind(models), checkAuth: async () => true, isOAuth: async () => false,
    }, model.provider, model.id, { session, setSteer: fn => { steer = fn; }, refreshTools: async () => {} }, { type: "prompt", request: "hello", content: "hello" });
    if (allowSkipNoHvf && String(result.failure ?? "").includes("HV_UNSUPPORTED")) {
      t.skip("Virtualized macOS CI runner does not expose nested Hypervisor.framework (HV_UNSUPPORTED)");
      return;
    }
    assert.ok(result.failure);
    assert.deepEqual([await read, await unread, await steer("Too late")], [true, false, false]);
    const said = JSON.stringify(session.state.transcripts[session.chatId]);
    assert.match(said, /One more thing/);
    assert.doesNotMatch(said, /And another|Too late/);
  } finally {
    session.stop();
    session.state.chats = session.state.chats.filter(c => c !== session.chat);
    delete session.state.transcripts[session.chatId];
    _setBrokerClientForTest(null);
    await broker.stop();
    client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
