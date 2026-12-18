import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { commitPermissionChange } from "../server/security/permission-change.ts";
import { stagePermissionFile, writePrivate } from "../server/store/private.ts";

// This test file has its own process so the kernel is still cold on the first call.
it("keeps the restrictive checkpoint when WASM cannot load and never publishes a grant", t => {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "policy.json");
  const owner = { access: "read", enabled: true };
  writePrivate(file, JSON.stringify(owner));
  const unavailable = new Error("Policy engine unavailable");
  t.mock.method(WebAssembly, "Module", function () { throw unavailable; });
  let writes = 0;
  assert.throws(() => commitPermissionChange(owner, { access: "write" }, { enabled: false }, () => {
    writes++;
    writePrivate(file, JSON.stringify(owner));
  }, () => stagePermissionFile(file, JSON.stringify(owner))), error => error === unavailable);
  assert.equal(writes, 0);
  assert.deepEqual(owner, { access: "read", enabled: false });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), owner);
  assert.equal(existsSync(file + ".rollback"), false);

  // HostPermissions uses the same helper without a disk checkpoint.
  const host = { desktop: false, observer: true };
  assert.throws(() => commitPermissionChange(host, { desktop: true }, { observer: false },
    () => assert.fail("must not persist")), error => error === unavailable);
  assert.deepEqual(host, { desktop: false, observer: false });
});

it("rejects incomplete or inconsistent commit plans before persistence", t => {
  const owner = { access: "read", enabled: true };
  for (const plan of [
    { committed: false, dispositions: ["apply-next", "keep-initial"] },
    { committed: true, dispositions: ["apply-next"] },
    { committed: true, dispositions: ["keep-initial", "apply-next"] },
  ]) {
    const decode = t.mock.method(TextDecoder.prototype, "decode", () => JSON.stringify(plan));
    try {
      assert.throws(() => commitPermissionChange(owner, { access: "write" }, { enabled: false },
        () => assert.fail("must not persist")), /Invalid permission commit plan/);
    } finally {
      decode.mock.restore();
    }
    assert.deepEqual(owner, { access: "read", enabled: false });
  }
});

it("rolls back new keys and applies revocations without consulting WASM after a failed save", t => {
  const owner: { access: string; enabled: boolean; added?: boolean } = { access: "read", enabled: true };
  const error = new Error("Save failed");
  const outcomes: boolean[] = [];
  assert.throws(() => commitPermissionChange(owner, { access: "write", added: true }, { enabled: false }, () => {
    assert.deepEqual(owner, { access: "write", enabled: true, added: true });
    t.mock.method(TextDecoder.prototype, "decode", () => { throw new Error("Kernel unavailable after save"); });
    throw error;
  }, () => commit => { outcomes.push(commit); }), caught => caught === error);
  assert.deepEqual(owner, { access: "read", enabled: false });
  assert.deepEqual(outcomes, [false]);
});

it("preserves the save and recovery errors if the checkpoint cannot be restored", () => {
  const owner = { access: "read" };
  const save = new Error("Save failed");
  const rollback = new Error("Recovery failed");
  assert.throws(() => commitPermissionChange(owner, { access: "write" }, {}, () => { throw save; },
    () => () => { throw rollback; }), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [save, rollback]);
    return true;
  });
  assert.equal(owner.access, "read");
});
