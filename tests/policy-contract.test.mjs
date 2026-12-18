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
