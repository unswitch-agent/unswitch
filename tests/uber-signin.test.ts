import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Hono } from "hono";
import { uberPlugin } from "../plugins/uber/server.ts";
import { restoreConnection } from "../plugins/uber/settings.ts";
import type { UberStatus } from "../plugins/uber/types.ts";
import type { EnrollUberSession } from "../server/broker/uber-login.ts";
import { UberCliError } from "../server/connectors/uber-operations.ts";
import { mountPluginRoutes, registerPlugin, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER as uid, resetUser, user } from "../server/store/db.ts";
import { UBER_VAULT_KEY } from "../server/store/vault-paths.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { deferred } from "./helpers/deferred.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";
import { uberHostFixture } from "./helpers/uber.ts";

test("Add prepares Uber automatically, only signed settings may open a login, and removing it cancels late connections",
  { timeout: 15_000 }, async t => {
    resetUser(uid);
    registerPlugin(uberPlugin);
    const fixture = uberHostFixture();
    const harness = startTestBroker();
    t.after(() => harness.close());
    let installs = 0;
    let windows = 0;
    const installing = deferred();
    let opened = deferred();
    let finish = deferred();
    let active: AbortSignal | undefined;
    const runtime = {
      async prepare(_dir: string, _signal: AbortSignal, progress: (percent: number) => void) {
        if (++installs === 1) {
          progress(37);
          await installing.promise;
          throw new Error("private_download_detail");
        }
        return "fixture-browser";
      },
      async login(path: string, signal: AbortSignal, enroll: EnrollUberSession) {
        assert.equal(path, "fixture-browser");
        active = signal;
        windows++;
        opened.resolve();
        await finish.promise;
        if (windows === 2) throw new UberCliError("auth");
        return fixture.runtime.login(path, signal, enroll);
      },
    };
    const host = {
      frozen: () => false,
      session: () => assert.fail("No external rider profile is needed."),
      credentials: () => assert.fail("No keychain or file key is needed."),
    };
    Object.assign(harness.broker["uber"], { host, runtime, invoke: fixture.invoke });
    const app = new Hono();
    app.use("/api/*", sameOriginOnly);
    app.use("/api/*", sessionOnly);
    app.route("/api", sessionRoutes);
    mountPluginRoutes(app);
    const browser = await pairTestBrowser(app, `http://127.0.0.1:${PORT}`, harness.broker.mintPairingToken());
    const toggle = (enabled: boolean) => setExtensionEnabledAsync(uid, "uber", enabled);
    const request = (path: string, method = "GET", body?: object) => browser.request("/api/plugins/uber/" + path, {
      method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
    });
    const poll = async (match: (s: UberStatus) => boolean) => {
      for (;;) {
        await setImmediate(undefined, { signal: t.signal });
        const response = await request("status");
        assert.equal(response.status, 200);
        const status = await response.json() as UberStatus;
        assert.doesNotMatch(JSON.stringify(status), /private_|session|enrollment|token|fingerprint|fixture-browser/i);
        if (match(status)) return status;
      }
    };
    const ready = () => poll(s => s.setup?.phase === "ready");
    const login = async () => {
      opened = deferred();
      finish = deferred();
      const result = await request("connection", "POST", { mode: "signin" });
      assert.equal(result.status, 200, await result.clone().text());
      assert.deepEqual((await result.json() as UberStatus).setup, { phase: "waiting" });
      await opened.promise;
      assert.equal((await request("connection", "POST", { mode: "signin" })).status, 409);
    };

    await toggle(true);
    await poll(s => s.setup?.phase === "installing" && s.setup.percent === 37);
    assert.equal((await request("setup", "POST", {})).status, 409);
    assert.equal((await request("connection", "POST", { mode: "signin" })).status, 409);
    assert.equal(installs, 1);
    installing.resolve();
    await poll(s => s.setup?.phase === "error" && s.setup.code === "failed");
    assert.equal((await request("setup", "POST", { url: "https://example.test" })).status, 400);
    assert.equal((await request("setup", "POST", {})).status, 200);
    await ready();
    assert.equal(installs, 2);
    assert.equal(windows, 0);
    assert.equal((await request("connection", "POST", { mode: "signin", url: "https://example.test" })).status, 400);
    await assert.rejects(harness.client.call("uber.signIn", { token: "fixture_forgery" }), /blocked/);
    assert.deepEqual(fixture.calls, []);

    await login();
    assert.equal((await request("connection", "DELETE")).status, 200);
    assert.ok(active?.aborted);
    finish.resolve();
    await ready();
    assert.equal(harness.vault.readBlob(UBER_VAULT_KEY), undefined);
    await login();
    finish.resolve();
    await poll(s => s.setup?.phase === "error" && s.setup.code === "auth");
    assert.deepEqual(fixture.calls, []);

    await login();
    finish.resolve();
    const linked = await poll(s => s.connected);
    assert.equal(linked.external, false);
    assert.equal(linked.label, fixture.wire.me.name);
    assert.equal(linked.readPolicy, "each");
    assert.deepEqual(fixture.calls, ["me"]);
    assert.doesNotMatch(JSON.stringify(user(uid).pluginSettings.uber), /fixture_private_login|fixture_refreshed|bbbbbbbb/);
    await restoreConnection();
    assert.equal((await poll(s => s.connected)).label, linked.label);
    await request("connection", "DELETE");
    assert.equal(harness.vault.readBlob(UBER_VAULT_KEY), undefined);
    await ready();
    await login();
    await toggle(false);
    assert.ok(active?.aborted);
    finish.resolve();
    await setImmediate();
    assert.equal(harness.vault.readBlob(UBER_VAULT_KEY), undefined);
    assert.deepEqual(fixture.calls, ["me"]);
  });
