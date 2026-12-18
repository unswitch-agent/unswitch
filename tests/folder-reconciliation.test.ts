import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { addVerifiedFolder, patchFolder, reconcileFoldersWithBroker, removeFolder, restrictHostFolders } from "../server/files/grants.ts";
import { folderRoutes } from "../server/routes/folders.ts";
import { permissionRevision } from "../server/security/permission-revision.ts";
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

it("checks the existing folder in Settings, confirming a changed disk without resetting chat or schedule choices", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-folder-check-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "My Drive");
  mkdirSync(path);
  let current: { dev: string; ino: string; volumeUuid?: string } = { dev: "21", ino: "500" };
  let allow = true;
  const prompts: string[] = [];
  const broker = startTestBroker({
    dataDir: root,
    hostPinFolder: async () => ({ ...current }),
    confirmHostPermission: async message => {
      prompts.push(message);
      if (!allow) throw new Error("Declined");
    },
  });
  t.after(() => broker.close());
  await broker.client.call("permissions.folder", { path, mode: "write" });
  const grant = addVerifiedFolder(LOCAL_USER, path, "write", "never").find(g => g.path === path);
  assert.ok(grant);
  t.after(() => removeFolder(LOCAL_USER, grant.id));
  patchFolder(LOCAL_USER, grant.id, { scheduledPolicy: "off" });
  const previous = { ...grant }, revision = permissionRevision(grant);
  const check = () => folderRoutes.request(`/folders/${grant.id}/reconnect`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: root, mode: "read", scheduledPolicy: "never" }),
  });
  current = { dev: "22", ino: "500", volumeUuid: "00000000-0000-4000-8000-000000000004" };
  allow = false;
  assert.equal((await check()).status, 400);
  allow = true;
  assert.equal((await check()).status, 200);
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2]?.split("\n\n").at(-1), JSON.stringify(path));
  assert.match(prompts[2]!, /read and change/);
  assert.ok(permissionRevision(grant) > revision);
  assert.deepEqual(grant, previous);
  current.dev = "23";
  assert.equal((await check()).status, 200);
  assert.equal(prompts.length, 3);
  await broker.client.call("permissions.folder", { path, mode: null });
  assert.equal((await check()).status, 400);
  assert.equal(prompts.length, 3);
});
