import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Hono } from "hono";
import { signalPlugin } from "../plugins/signal/server.ts";
import { _setBrokerClientForTest, BrokerClient } from "../server/broker/client.ts";
import {
  getExtensionDetail, mountPluginRoutes, notifyPluginsStart, registerPlugin, setExtensionEnabledAsync,
} from "../server/core/plugins.ts";
import { DATA_DIR, LOCAL_USER as uid, resetUser, user } from "../server/store/db.ts";
import { SIGNAL_VAULT_KEY, vaultDir } from "../server/store/vault-paths.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { deferred } from "./helpers/deferred.ts";

registerPlugin(signalPlugin);
const app = new Hono();
mountPluginRoutes(app);
const request = (path: string, method = "GET", body?: object) => app.request("/api/plugins/signal/" + path, {
  method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
});
const start = () => request("setup", "POST", {});
const remove = () => request("connection", "DELETE");
const policy = async (readPolicy: string) => {
  const { readVersion } = await (await request("status")).json();
  return request("permissions", "PATCH", { readPolicy, readVersion });
};
const account = { id: "a".repeat(64), label: "Signal •••• 0101 · aaaaaaaa" };
const enrollment = "signal_fixture_enrollment";
const uri = "sgnl://linkdevice?uuid=fixture&pub_key=ABC%2Bdef%3D";

async function setup(t: TestContext) {
  resetUser(uid);
  const client = new BrokerClient(new PassThrough());
  const previous = _setBrokerClientForTest(client);
  const commands: string[] = [];
  const link = deferred();
  let notify: ((event: unknown) => void) | undefined;
  let abort: AbortSignal | undefined;
  let saved: Record<string, unknown> = {};
  let fail = false;
  t.mock.method(client, "call", async (method: string, params: object, opts?: { onEvent?: (e: unknown) => void; signal?: AbortSignal }) => {
    commands.push(method);
    switch (method) {
      case "signal.status": return { supported: true, ...saved };
      case "signal.link":
        assert.deepEqual(params, {});
        notify = opts?.onEvent;
        abort = opts?.signal;
        notify?.({ phase: "installing", percent: 21 });
        await link.promise;
        if (fail) throw new Error("fixture setup failure");
        saved = { installed: true, enrollment, accountId: account.id };
        return { ...account, enrollment };
      case "signal.resume":
        assert.deepEqual(params, { enrollment, accountId: account.id });
        if (fail) throw new Error("stopped");
        return true;
      case "signal.disconnect":
        saved = {};
        return true;
      default: throw new Error("Unexpected method " + method);
    }
  });
  t.after(async () => {
    await setExtensionEnabledAsync(uid, "signal", false);
    _setBrokerClientForTest(previous);
    client.close();
  });
  await setExtensionEnabledAsync(uid, "signal", true);
  await signalPlugin.onBrokerReady?.();
  return {
    commands,
    aborted: () => abort?.aborted,
    fail: (value: boolean) => { fail = value; },
    saved: (value: object) => { saved = { ...value }; },
    qr: () => { notify?.({ phase: "installing", percent: 100 }); notify?.({ phase: "pairing", uri }); },
    finish: async () => { link.resolve(); await tick(); },
  };
}

test("Signal setup runs only on explicit action, protects pairing data and restores only the matching device", async t => {
  const f = await setup(t);
  assert.equal((await request("setup", "POST", { url: "https://example.test" })).status, 400);
  assert.deepEqual(f.commands, ["signal.status"]);
  const first = await start();
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json()).setup, { phase: "installing", percent: 21 });
  assert.equal((await start()).status, 409);
  assert.equal((await request("discover", "POST", {})).status, 409);
  f.qr();
  assert.equal(getExtensionDetail(uid, "signal")?.needsSetup, true);
  assert.doesNotMatch(await (await request("status")).text(), /sgnl|pub_key/);
  const code = await request("setup");
  assert.equal(code.headers.get("cache-control"), "no-store");
  assert.deepEqual((await code.json()).setup, { phase: "pairing", uri });
  await f.finish();
  const { readVersion } = await (await request("status")).json();
  assert.ok(typeof readVersion === "string" && readVersion.length > 0);
  const linked = { installed: true, managed: true, connected: true, accounts: [account], readPolicy: "each", readVersion };
  assert.deepEqual(await (await request("setup")).json(), linked);
  const stored = user(uid).pluginSettings.signal;
  assert.equal(stored?.enrollment, enrollment);
  assert.equal(stored?.accountId, account.id);
  assert.equal(stored?.label, account.label);
  assert.equal((await start()).status, 409);
  assert.equal(getExtensionDetail(uid, "signal")?.needsSetup, false);
  await signalPlugin.onBrokerReady?.();
  assert.deepEqual(await (await request("status")).json(), linked);
  f.fail(true);
  notifyPluginsStart(uid);
  await tick();
  assert.equal(f.commands.at(-1), "signal.resume");
  assert.equal((await (await request("status")).json()).problem, true);
  f.saved({ enrollment: "other", accountId: account.id });
  await signalPlugin.onBrokerReady?.();
  assert.equal(f.commands.at(-1), "signal.disconnect");
  assert.equal((await (await request("status")).json()).connected, false);
});

test("Signal only grants reusable reads to the active linked device and forgets them after a mismatch", async t => {
  const f = await setup(t);
  await start();
  assert.equal((await policy("allow")).status, 409);
  await f.finish();
  assert.equal((await (await policy("allow")).json()).readPolicy, "allow");
  await signalPlugin.onBrokerReady?.();
  assert.equal((await (await request("status")).json()).readPolicy, "allow");
  f.saved({ enrollment: "other", accountId: account.id });
  assert.equal((await policy("chat")).status, 409);
  assert.equal((await (await policy("each")).json()).readPolicy, "each");
  assert.equal((await policy("allow")).status, 409);
  f.saved({ enrollment, accountId: account.id });
  assert.equal((await policy("allow")).status, 200);
  f.saved({ enrollment, accountId: "b".repeat(64) });
  await signalPlugin.onBrokerReady?.();
  const status = await (await request("status")).json();
  assert.equal(status.connected, false);
  assert.equal(status.readPolicy, "each");
  assert.notEqual(user(uid).pluginSettings.signal?.readPolicy, "allow");
});

test("Signal setup cancellation and disable revoke late QR codes and account results", async t => {
  const f = await setup(t);
  await start();
  await remove();
  assert.equal(f.aborted(), true);
  assert.equal(f.commands.at(-1), "signal.disconnect");
  await start();
  f.qr();
  await setExtensionEnabledAsync(uid, "signal", false);
  assert.equal(f.aborted(), true);
  f.qr();
  await f.finish();
  assert.equal((await start()).status, 403);
  assert.doesNotMatch(await (await request("setup")).text(), /sgnl|pub_key|pairing/);
  await setExtensionEnabledAsync(uid, "signal", true);
  const status = await (await request("setup")).json();
  assert.equal(status.connected, false);
  assert.equal(status.setup, undefined);
  assert.equal(user(uid).pluginSettings.signal?.enrollment, undefined);
});

test("Signal setup errors clear the code, allow retry, and never return raw broker errors", async t => {
  const f = await setup(t);
  f.fail(true);
  await start();
  f.qr();
  await f.finish();
  const status = await (await request("setup")).json();
  assert.deepEqual(status.setup, { phase: "error" });
  assert.equal(status.connected, false);
  assert.equal(f.commands.at(-1), "signal.disconnect");
  f.fail(false);
  assert.equal((await start()).status, 200);
  await tick();
  assert.equal((await (await request("status")).json()).managed, true);
  assert.equal((await remove()).status, 200);
  assert.equal(f.commands.at(-1), "signal.disconnect");
});

test("Signal broker fails closed on lost runtime state and removes orphan profiles without touching independent clients", async t => {
  resetUser(uid);
  const dataDir = mkdtempSync(join(DATA_DIR, "signal-broker-"));
  const root = vaultDir(dataDir);
  const device = join(root, "signal-mount", "device");
  mkdirSync(device, { recursive: true });
  const unrelated = join(root, "unrelated");
  writeFileSync(unrelated, "fixture");
  const h = startTestBroker({ dataDir });
  t.after(h.close);
  const status = () => h.client.call<{ orphan: boolean; running: boolean }>("signal.status");
  assert.equal((await status()).orphan, true);
  await signalPlugin.onBrokerReady?.();
  assert.equal(existsSync(device), false);
  mkdirSync(device);
  h.vault.writeBlob(SIGNAL_VAULT_KEY, { ...account, enrollment });
  const params = { accountId: account.id, enrollment: "wrong" };
  await assert.rejects(h.client.call("signal.resume", params));
  await assert.rejects(h.client.call("http.signalRead", { ...params, enrollment, name: "read_messages", args: {} }));
  assert.equal((await status()).running, false);
  await signalPlugin.onBrokerReady?.();
  assert.equal(existsSync(device), false);
  assert.equal(!!h.vault.readBlob(SIGNAL_VAULT_KEY), false);
  assert.equal(existsSync(unrelated), true);
});
