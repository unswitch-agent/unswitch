import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isPolicyKernelLoaded, wasmClassifyActionName, wasmEvaluateBuiltinConnector,
  wasmEvaluateOtherApp, wasmEvaluateWebRules, wasmDecideHostWrite,
} from "../server/security/policy-kernel.mjs";

test("rejects incompatible WASM before caching the instance", t => {
  const stub = t.mock.method(WebAssembly, "Instance", function () {
    return { exports: { policy_abi_version: () => 99 } };
  });
  assert.throws(isPolicyKernelLoaded, /Incompatible policy kernel ABI/);
  stub.mock.restore();
  assert.equal(isPolicyKernelLoaded(), true);
});

test("rejects unknown and inconsistent verdicts at the bridge", t => {
  for (const [call, result] of [
    [wasmClassifyActionName, "future-action"],
    [wasmEvaluateOtherApp, { "allow-search": { inspect_read: "false" } }],
    [wasmEvaluateBuiltinConnector, { outcome: "sensitive-allow", sensitive_allowed: false, sensitive_missing: [] }],
    [wasmEvaluateWebRules, { decision: "future" }],
    [wasmDecideHostWrite, { outcome: "future" }],
  ]) {
    const stub = t.mock.method(TextDecoder.prototype, "decode", () => JSON.stringify(result));
    try {
      assert.throws(() => call({}), /Invalid policy kernel verdict/);
    } finally {
      stub.mock.restore();
    }
  }
});

test("authorization requires a complete, unexpired snapshot matching every live dimension", async () => {
  const { wasmCurrentAuthorization } = await import("../server/security/policy-kernel.mjs");
  const digest = "1".repeat(64);
  const base = { action: digest, target: digest, accounts: digest, policy: digest, disclosure: digest,
    schedule: digest, mode: "interactive" };
  for (const mode of ["interactive", "scheduled-manual", "unattended"]) {
    const snapshot = { ...base, mode };
    assert.equal(wasmCurrentAuthorization(snapshot, snapshot, 1, 2), true);
    assert.equal(wasmCurrentAuthorization(snapshot, snapshot, 2, 2), false);
    for (const key of Object.keys(snapshot)) {
      const changed = key === "mode" ? mode === "interactive" ? "unattended" : "interactive" : "2".repeat(64);
      assert.equal(wasmCurrentAuthorization(snapshot, { ...snapshot, [key]: changed }, 1, 2), false);
      const missing = { ...snapshot, [key]: undefined };
      assert.equal(wasmCurrentAuthorization(missing, missing, 1, 2), false);
    }
  }
});
