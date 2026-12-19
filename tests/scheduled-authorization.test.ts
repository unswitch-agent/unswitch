import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { loadQuintTraces } from "./helpers/quint-itf.ts";
import { authorizationFixture, replayAuthorization, type AuthorizationStep } from "./helpers/authorization.ts";

for (const [index, trace] of loadQuintTraces<AuthorizationStep>("scheduled_authorization").entries()) {
  for (const mode of ["manual", "unattended"] as const) {
    test(mode + " schedule replay " + index, () => replayAuthorization(trace, false, mode));
  }
}

test("unattended requests that require a card stop without delivery", async () => {
  const { session, tool, deliveries } = authorizationFixture(false, "unattended");
  tool.review = () => ({ outcome: "ask", request: {
    app: "gmail", kind: "write", title: "Update fixture", fields: [{ label: "Item", value: "fixture" }],
    noAlways: true, oneTimeReason: "ungrantable-action",
  } });
  try {
    assert.ok(await session.gate("one", tool.name, {}));
    assert.ok(session.stoppedFor);
    assert.deepEqual(deliveries, []);
  } finally { session.stop(); }
});

test("revocation cancels a pending manual card even when access is restored", async () => {
  const { session, tool, deliveries, change } = authorizationFixture(false, "manual");
  try {
    const gate = session.gate("one", tool.name, {});
    await setImmediate();
    assert.ok(session.current.parts?.some(p => p.type === "approval"));
    change("cycle");
    assert.ok(await gate);
    assert.ok((await session.execute("one", tool.name, {})).isError);
    assert.deepEqual(deliveries, []);
  } finally { session.stop(); }
});

test("queued calls retain the original scheduled access revision", async () => {
  const { session, tool, change, deliveries } = authorizationFixture(false, "manual");
  try {
    const gate = session.gate("one", tool.name, {});
    change("cycle");
    assert.ok(await gate);
    assert.ok((await session.execute("one", tool.name, {})).isError);
    assert.deepEqual(deliveries, []);
  } finally { session.stop(); }
});
