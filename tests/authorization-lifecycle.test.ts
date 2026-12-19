import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { BrokerClient } from "../server/broker/client.ts";
import type { BrokerFrame } from "../server/broker/protocol.ts";
import { authorizationFixture, type AuthorizationStep } from "./helpers/authorization.ts";
import { loadQuintTraces } from "./helpers/quint-itf.ts";

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

interface Lifecycle extends AuthorizationStep {
  phase: string;
  starts: number;
}

// Stop between two actual BrokerClient requests. The synthetic transport
// acknowledges only writes that made it past the session dispatch policy.
for (const [index, trace] of loadQuintTraces<Lifecycle>("authorization_lifecycle").entries()) {
  test("provider lifecycle replay " + index, { timeout: 30000 }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1800000000000 });
    const { session, tool, approve, change } = authorizationFixture(true, "manual");
    const frames: BrokerFrame[] = [];
    const channel = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        const frame: BrokerFrame = JSON.parse(chunk.toString());
        if (frame.type === "req") {
          frames.push(frame);
          this.push(JSON.stringify({ type: "res", id: frame.id, ok: true, result: [] }) + "\n");
        }
        done();
      },
    });
    const client = new BrokerClient(channel);
    const first = barrier(), resume = barrier();
    let starts = 0;
    tool.run = async () => {
      starts++;
      await client.call("composio.listTools", { app: "gmail" });
      first.release();
      await resume.ready;
      await client.call("composio.listTools", { app: "gmail" });
      return { text: "Updated", summary: "Updated" };
    };
    const execute = () => session.execute("one", tool.name, {});
    let active: ReturnType<typeof execute> | undefined;
    try {
      for (const [step, state] of trace.states.entries()) {
        const op = state.lastAction;
        if (op === "review") {
          assert.equal(step, 0);
          await approve();
        } else if (op === "start") {
          const attempt = execute();
          const result = starts ? await attempt : await Promise.race([attempt, first.ready]);
          if (result) assert.equal(result.isError, true, result.text);
          else active = attempt;
          assert.equal(!result, state.accepted);
        } else if (op === "finish") {
          assert.ok(active);
          resume.release();
          const result = await active;
          assert.equal(!result.isError, state.accepted, result.text);
          active = undefined;
        } else if (op === "expire") t.mock.timers.tick(300000);
        else change(op);
        assert.equal(Boolean(active), state.phase === "active");
        assert.equal(starts, state.starts, op);
        assert.equal(frames.length, state.deliveries, op);
        for (const frame of frames) {
          assert.ok(frame.type === "req" && frame.authority);
          assert.equal(frame.method, "composio.listTools");
          assert.deepEqual(frame.params, { app: "gmail" });
        }
      }
    } finally {
      session.stop();
      resume.release();
      await active;
      client.close();
    }
  });
}

test("revalidation after asynchronous target resolution observes a concurrent permission change", async () => {
  const { session, tool, approve, change, deliveries } = authorizationFixture(true);
  try {
    await approve();
    const lookup = barrier(), resume = barrier();
    tool.targetIdentity = async () => {
      lookup.release();
      await resume.ready;
      return "fixture@example.test";
    };
    const pending = session.execute("one", tool.name, {});
    await Promise.race([lookup.ready, pending.then(() => assert.fail("target resolution skipped"))]);
    change("revokeRestore");
    resume.release();
    assert.ok((await pending).isError);
    assert.deepEqual(deliveries, []);
  } finally { session.stop(); }
});

test("a mismatched payload spends the call and cannot authorize a later retry", async () => {
  const { session, tool, approve, deliveries } = authorizationFixture(true);
  try {
    await approve();
    assert.ok((await session.execute("one", tool.name, { changed: true })).isError);
    assert.ok((await session.execute("one", tool.name, {})).isError);
    assert.deepEqual(deliveries, []);
  } finally { session.stop(); }
});

test("concurrent consumers cannot both deliver the reviewed action", async () => {
  // Isolate one-shot consumption from the private-read revision guard.
  const { session, tool, approve, deliveries } = authorizationFixture();
  tool.readsPrivateData = false;
  try {
    await approve();
    const results = await Promise.all([session.execute("one", tool.name, {}), session.execute("one", tool.name, {})]);
    assert.equal(results.filter(r => !r.isError).length, 1);
    assert.equal(deliveries.length, 1);
  } finally { session.stop(); }
});

test("a parallel private read invalidates an outgoing review before the read resolves", async () => {
  const { session, tool, approve, deliveries } = authorizationFixture(true);
  const started = barrier(), resume = barrier();
  session.specs.set("pending_read", {
    app: "gmail", name: "pending_read", label: "Read", running: () => "Reading",
    description: "Read fixture", parameters: {}, readsPrivateData: true, accountReads: tool.accountReads,
    review: () => ({ outcome: "allow", readOnly: true }),
    run: async () => {
      started.release();
      await resume.ready;
      return { text: "Private fixture", summary: "Read" };
    },
  });
  try {
    await approve();
    const read = session.callTool("read", "pending_read", {});
    await Promise.race([started.ready, read.then(() => assert.fail("read skipped"))]);
    const result = await session.execute("one", tool.name, {});
    assert.equal(result.isError, true);
    assert.match(result.text, /chat context changed/);
    assert.deepEqual(deliveries, []);
    resume.release();
    assert.equal((await read).isError, false);
  } finally {
    resume.release();
    session.stop();
  }
});
