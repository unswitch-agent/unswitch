import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { customMcpToolSpecs, disconnectAllMcp, testMcpServer } from "../server/connectors/mcp.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";

/** Stands in for the vault process and its guests. Each saved server answers MCP requests after its own start time. */
function guests(t: TestContext, names: string[], startMs: (name: string, start: number) => number | "fails") {
  const [near, far] = duplexPair();
  const running = new Map<string, string>();
  const starts: string[] = [];
  let peak = 0;
  const send = (frame: object) => { if (!far.destroyed) far.write(encodeJsonLine(frame)); };
  const stop = (childId: string) => {
    if (running.delete(childId)) send({ type: "child_exit", childId, code: 0, signal: null });
  };
  attachJsonLineReader(far, async (line: string) => {
    const frame = JSON.parse(line);
    if (frame.type === "child_kill" || frame.eof) return stop(frame.childId);
    if (frame.type === "child_stdin") {
      const request = JSON.parse(Buffer.from(frame.b64, "base64").toString("utf8"));
      const result = request.method === "initialize"
        ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] };
      if (request.id === undefined) return;
      const reply = JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n";
      return send({ type: "child_data", childId: frame.childId, stream: "stdout", b64: Buffer.from(reply).toString("base64") });
    }
    if (frame.type !== "req") return;
    if (frame.method !== "spawn.start") return send({ type: "res", id: frame.id, ok: true, result: {} });
    const name: string = frame.params.profile.serverId;
    const childId = `child_${starts.push(name)}`;
    const delay = startMs(name, starts.filter(started => started === name).length);
    running.set(childId, name);
    peak = Math.max(peak, running.size);
    await wait(delay === "fails" ? 200 : delay);
    if (delay !== "fails") return send({ type: "res", id: frame.id, ok: true, result: { childId } });
    running.delete(childId);
    send({ type: "res", id: frame.id, ok: false, error: "The guest did not start." });
  });
  const previous = _setBrokerClientForTest(new BrokerClient(near));
  const state = user(LOCAL_USER);
  const saved = state.mcpServers;
  state.mcpServers = names.map(name => ({ id: name, name, transport: "stdio", command: "fixture", args: [], guestStdio: true, enabled: true, access: "ask", createdAt: 1 }));
  t.after(async () => {
    await disconnectAllMcp(LOCAL_USER);
    state.mcpServers = saved;
    _setBrokerClientForTest(previous);
    far.destroy();
  });
  return { running, starts, peak: () => peak,
    tools: async (permission?: AbortSignal) => (await customMcpToolSpecs(LOCAL_USER, undefined, permission && (() => permission))).map(spec => spec.label),
    server: () => state.mcpServers[0]! };
}

/**
 * Makes a turn wait 100 ms instead of 5 seconds, for tests whose guest takes longer than the turn.
 * Tests that need every guest to connect must keep the real wait, or they fail on a slow machine.
 * The limits for a connection stay as they are.
 */
function shortenTurn(t: TestContext) {
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => timeout.call(AbortSignal, ms === 5_000 ? 100 : ms));
}

describe("custom MCP servers that run in a guest", { timeout: 20_000 }, () => {
  it("keeps one guest when a test and a chat connect at the same time", async t => {
    for (const [name, testMs, chatMs] of [["test-first", 10, 60], ["chat-first", 60, 10]] as const) {
      await t.test(name, async t => {
        const fixture = guests(t, [name], (_name, start) => start === 1 ? testMs : chatMs);
        const testing = testMcpServer(LOCAL_USER, name);
        while (!fixture.starts.length) await wait(1);
        const [result, tools] = await Promise.all([testing, fixture.tools()]);
        assert.equal(result.ok, true);
        assert.equal(tools.length, 1);
        assert.equal(fixture.starts.length, 2, "both must connect for this to matter");
        await wait(50);
        assert.equal(fixture.running.size, 1);
        assert.equal((await fixture.tools()).length, 1);
        assert.equal(fixture.starts.length, 2, "the guest that is left still works");
      });
    }
  });

  it("starts no more than four guests at a time and still lists every server", async t => {
    const names = ["one", "two", "three", "four", "five", "six"];
    const fixture = guests(t, names, () => 10);
    assert.deepEqual(await fixture.tools(), names.map(name => `${name}: Lookup`));
    assert.deepEqual([...fixture.starts].sort(), [...names].sort());
    assert.equal(fixture.peak(), 4);
    assert.equal((await fixture.tools()).length, 6);
    assert.equal(fixture.starts.length, 6, "a guest that was closed to make room is not started again just to list its tools");
  });

  it("lets a slow guest finish starting, so its tools are there for the next message", async t => {
    shortenTurn(t);
    const fixture = guests(t, ["slow"], () => 300);
    assert.deepEqual(await fixture.tools(), []);
    assert.equal(fixture.server().lastError, undefined);
    await wait(400);
    assert.deepEqual(await fixture.tools(), ["slow: Lookup"]);
    assert.equal(fixture.starts.length, 1);
  });

  it("stops a guest that is still starting when its permission ends", async t => {
    shortenTurn(t);
    const fixture = guests(t, ["slow"], () => 300);
    const permission = new AbortController();
    assert.deepEqual(await fixture.tools(permission.signal), []);
    assert.equal(fixture.running.size, 1);
    permission.abort();
    await wait(400);
    assert.equal(fixture.running.size, 0);
    assert.equal(fixture.server().lastError, undefined);
  });

  it("still reports a slow guest that fails and waits before starting it again", async t => {
    shortenTurn(t);
    const fixture = guests(t, ["broken"], () => "fails");
    assert.deepEqual(await fixture.tools(), []);
    await wait(200);
    assert.match(fixture.server().lastError ?? "", /did not start/);
    assert.deepEqual(await fixture.tools(), []);
    assert.equal(fixture.starts.length, 1);
  });
});
