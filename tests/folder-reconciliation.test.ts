import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { addVerifiedFolder, reconcileFoldersWithBroker, restrictHostFolders } from "../server/files/grants.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { commitWithHostApproval } from "../server/store/permission-commit.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

it("reports both failures when the runtime save and host rollback or revocation fail", async () => {
  const runtime = new Error("save");
  const host = new Error("host");
  for (const isIncrease of [true, false]) {
    const calls: string[] = [];
    await assert.rejects(commitWithHostApproval({
      isIncrease,
      applyBroker: async () => {
        calls.push("apply");
        if (!isIncrease) throw host;
      },
      rollbackBroker: async () => { calls.push("rollback"); throw host; },
      commitRuntime: () => { calls.push("save"); throw runtime; },
    }), (err: unknown) => {
      assert.ok(err instanceof Error && err.cause instanceof AggregateError);
      assert.deepEqual(err.cause.errors, [runtime, host]);
      return true;
    });
    assert.deepEqual(calls, isIncrease ? ["apply", "save", "rollback"] : ["save", "apply"]);
  }
});

it("startup narrows excess grants without adding access or clearing a previous reauthorization", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-reconcile-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const broker = startTestBroker();
  t.after(() => broker.close());
  const writable = join(root, "Shared");
  const fence = join(writable, "ReadOnly");
  const stale = join(root, "Stale");
  const narrowed = join(root, "Narrowed");
  const missing = join(root, "Missing");
  const pending = join(root, "Pending");
  for (const path of [writable, fence, stale, narrowed, missing, pending]) {
    mkdirSync(path);
    if (path !== missing) await broker.client.call("permissions.folder", { path, mode: path === fence ? "read" : "write" });
    if (path !== stale && path !== fence) addVerifiedFolder(LOCAL_USER, path, path === narrowed ? "read" : "write");
  }
  const grant = (path: string) => user(LOCAL_USER).folders.find(g => g.path === path);
  const pendingGrant = grant(pending);
  assert.ok(pendingGrant);
  pendingGrant.requiresReauthorization = true;
  const approved = await restrictHostFolders(LOCAL_USER);
  assert.deepEqual(approved, [
    { path: writable, mode: "write" }, { path: narrowed, mode: "read" }, { path: fence, mode: "read" },
  ]);
  assert.deepEqual(await broker.client.call("permissions.folders"), approved);
  reconcileFoldersWithBroker(LOCAL_USER, approved);
  assert.equal(grant(missing)?.requiresReauthorization, true);
  assert.ok(!grant(narrowed)?.requiresReauthorization);
  reconcileFoldersWithBroker(LOCAL_USER, [...approved, { path: pending, mode: "write" }]);
  assert.equal(grant(pending)?.requiresReauthorization, true);
});
