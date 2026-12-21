import { rejectReplacement } from "./helpers/storage-failure.ts";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { Hono } from "hono";
import test from "node:test";
import { _setProviderPolicyForTest, isolatedFetch } from "../server/egress/dispatch.ts";
import { DATA_DIR, LOCAL_USER } from "../server/store/db.ts";
import { RunSession } from "../server/engine/session.ts";
import { WEB_TOOLS } from "../server/tools/web.ts";
import { setTimeout as wait } from "node:timers/promises";
import { commitSignedBrokerAction, PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { exactWebPermission } from "../server/security/web-policy-ops.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

process.env.NODE_ENV = "test";

test("a provider TCP deadline is distinct from caller cancellation", async t => {
  const previous = _setProviderPolicyForTest(() => undefined);
  t.after(() => _setProviderPolicyForTest(previous));
  const send = isolatedFetch(DATA_DIR, { loopback: true, authorize: () => undefined });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const trigger of ["connect", "total", "cancel"]) {
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const socket = new net.Socket();
    const started = once(socket, "starting");
    const connect = t.mock.method(net, "createConnection", () => {
      socket.emit("starting");
      return socket;
    });
    const controller = new AbortController();
    const pending = send("http://127.0.0.1", { signal: controller.signal });
    await Promise.race([started, pending]);
    if (trigger === "cancel") controller.abort();
    else if (trigger === "total") deadline.abort();
    else t.mock.timers.tick(30_000);
    await assert.rejects(pending, trigger === "cancel" ? { name: "AbortError" } : { message: "The HTTP connection timed out." });
    assert.equal(socket.destroyed, true);
    connect.mock.restore();
    timeout.mock.restore();
  }
});

test("a confined provider worker reports a stall before headers separately from a stalled reply",
  { skip: !["darwin", "linux"].includes(process.platform), timeout: 20_000 }, async t => {
    const previous = _setProviderPolicyForTest(() => undefined);
    t.after(() => _setProviderPolicyForTest(previous));
    const server = http.createServer((req, res) => {
      if (req.url === "/body") res.write("partial");
      // Keep both requests open until the broker closes them.
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    const send = isolatedFetch(DATA_DIR, { loopback: true, authorize: () => undefined, idleTimeoutMs: 120_000 });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const arrived = once(server, "request");
    const noHeaders = send(origin);
    await Promise.race([arrived, noHeaders]);
    t.mock.timers.tick(120_000);
    await assert.rejects(noHeaders, { message: "The HTTP transfer timed out." });

    const response = await send(origin + "/body");
    assert.ok(response.body);
    const reader = response.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "partial");
    t.mock.timers.tick(120_000);
    await assert.rejects(reader.read(), { message: "The HTTP response timed out." });
  });

test("a confined HTTP worker streams exact bytes, limits the body, and leaves redirects for separate review",
  { skip: !["darwin", "linux"].includes(process.platform), timeout: 30_000 }, async t => {
    const observed: Buffer[] = [];
    const server = http.createServer(async (req, res) => {
      if (req.url === "/redirect") { res.writeHead(307, { location: "/other" }); res.end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      observed.push(Buffer.concat(chunks));
      res.writeHead(200, { "content-type": "application/octet-stream" });
      for (let i = 0; i < 8; i++) res.write(Buffer.alloc(8192, i));
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const send = (limit: number) => isolatedFetch(DATA_DIR, { loopback: true, authorize: url => { assert.equal(url.origin, origin); }, responseLimit: limit });
    // Fail closed when no provider policy has been installed (`F34`/`F92`).
    const previousPolicy = _setProviderPolicyForTest(undefined);
    t.after(() => _setProviderPolicyForTest(previousPolicy));
    await assert.rejects(() => send(65536)(origin), /Web policy is unavailable/i);
    _setProviderPolicyForTest(() => undefined);
    const data = Buffer.from([0, 255, 8, 7, 0, 212]);
    const expected = Buffer.concat(Array.from({ length: 8 }, (_, i) => Buffer.alloc(8192, i)));
    for (let i = 0; i < 4; i++) {
      const response = await send(65536)(origin, { method: "POST", body: data });
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
    }
    assert.ok(observed.every(body => body.equals(data)));
    await assert.rejects(async () => (await send(16)(origin)).arrayBuffer());
    await assert.rejects(() => send(16)(origin + "/redirect"), /redirect/);
    assert.equal(observed.length, 5);
    for (const revoke of [true, false]) {
      let ready!: () => void, resume!: () => void;
      const arrived = new Promise<void>(resolve => { ready = resolve; });
      const release = new Promise<void>(resolve => { resume = resolve; });
      let allowed = true;
      const before: number = observed.length;
      const sending = withProviderAuthority(async () => {
        ready(); await release;
        if (!allowed) throw new Error("Permission revoked");
      }, () => send(65536)(origin, { method: "POST", body: data }));
      try {
        await arrived;
        allowed = !revoke;
        resume();
        if (revoke) await assert.rejects(sending, /revoked/);
        else assert.deepEqual(Buffer.from(await (await sending).arrayBuffer()), expected);
        assert.equal(observed.length - before, Number(!revoke));
      } finally { resume(); }
    }
  });

test("signed web decisions and revocations reach the gateway before any network connection", async t => {
  const harness = startTestBroker({
    confirmHostPermission: async () => assert.fail("Unexpected host popup"),
    reviewPermissionForTest: async () => assert.fail("Unexpected duplicate card"),
  });
  t.after(harness.close);
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", connectionRoutes);
  app.post("/api/chats/fixture/decisions", async c => { await commitSignedBrokerAction(c, true); return c.json({ ok: true }); });
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, harness.broker.mintPairingToken());
  const call = harness.client;
  const url = "https://fixture.invalid/notes";
  const policyRule = { scope: "url", access: "read", decision: "allow", target: url };
  const initial = await call.call<{ webRules: object[] }>("web.initialize", { apps: [] });
  assert.deepEqual(initial.webRules, []);
  const stage = () => call.call<{ id: string; details: string; risk: string; automatic: boolean }>("web.stage", { operation: "web_fetch", request: { url }, chat: "fixture", apps: [] });
  const permit = await stage();
  assert.equal(permit.risk, "uncertain");
  assert.equal(permit.automatic, false);
  const decision = { partId: permit.id, decision: "approve", via: "voice", displayedHash: createHash("sha256").update(permit.details).digest("hex") };
  // H5: query-string suffix must NOT bypass signed broker decision/policy hooks.
  assert.equal((await browser.request("/api/chats/fixture/decisions?x=1", { method: "POST", body: JSON.stringify(decision) })).status, 200);
  const policy = (remove: boolean) => browser.request("/api/connections/built-in/web_fetch/policies?x=1", { method: "PATCH", body: JSON.stringify({ ...policyRule, decision: "deny", remove }) });
  assert.equal((await policy(false)).status, 200);
  await assert.rejects(() => call.call("web.send", { id: permit.id, chat: "fixture", url }), /authorization changed/);
  await assert.rejects(stage, /blocks/);
  assert.equal((await policy(true)).status, 200);
  assert.ok((await stage()).id);
  await assert.rejects(() => call.call("web.send", { id: permit.id, chat: "fixture", url }), /fresh web consent/);
  const change = async (body: object, connector = "web_search") => {
    const res = await browser.request("/api/connections/built-in/" + connector + "/permissions", { method: "PATCH", body: JSON.stringify(body) });
    assert.equal(res.status, 200);
  };
  await change({ disclosurePolicy: "trust" });
  const search = () => call.call<{ id: string; automatic: boolean; details: string }>("web.stage",
    { operation: "web_search", request: { query: "orchard" }, chat: "fixture" });
  const setSearchGrant = (allow: boolean) => browser.request("/api/connections/built-in/web_search/permissions",
    { method: "PATCH", body: JSON.stringify({ kind: "searches", allow }) });
  const { vaultFile } = await import("../server/store/vault-paths.ts");
  const { DATA_DIR } = await import("../server/store/db.ts");
  for (const allow of [true, false]) {
    const restore = rejectReplacement(vaultFile(DATA_DIR, "vault.enc"));
    try {
      assert.ok((await setSearchGrant(allow)).status >= 400);
      assert.equal((await search()).automatic, false, "a failed grant or withdrawal must leave search requiring review");
    } finally { restore(); }
    assert.equal((await setSearchGrant(allow)).status, 200);
    assert.equal((await search()).automatic, allow);
  }
  await change({ kind: "searches", allow: true });
  const trustedPii = await call.call<{ automatic: boolean; risk: string }>("web.stage",
    { operation: "web_search", request: { query: "fixture 123-45-6789" }, chat: "fixture" });
  assert.deepEqual([trustedPii.risk, trustedPii.automatic], ["low", true]);
  const trustedSecret = await call.call<{ automatic: boolean; risk: string }>("web.stage",
    { operation: "web_search", request: { query: "fixture sk-proj-1234567890abcdefghijklmnop" }, chat: "fixture" });
  assert.deepEqual([trustedSecret.risk, trustedSecret.automatic], ["high", false]);
  await change({ disclosurePolicy: "ask" });
  const hard = await call.call<{ automatic: boolean; risk: string }>("web.stage",
    { operation: "web_search", request: { query: "fixture sk-proj-1234567890abcdefghijklmnop" }, chat: "fixture" });
  assert.deepEqual([hard.risk, hard.automatic], ["high", false]);
  const session = new RunSession(LOCAL_USER, { id: "metadata-overflow", title: "Fixture", projectId: null,
    createdAt: 1, updatedAt: 1, pinned: false, preview: "", memoryPaused: false, waiting: null, running: false, model: null },
    { provider: "test", id: "fixture", name: "Test" }, WEB_TOOLS.map(tool => ({ ...tool,
      run: () => assert.fail("The sensitive search should stop before delivery.") })));
  try {
    for (let i = 0; i < 140; i++) session.recordPromptMetadata("user-" + i + "@example.test");
    const secret = await session.callTool("key", "web_search", { query: "fixture sk-proj-1234567890abcdefghijklmnop" });
    assert.equal(secret.isError, true);
    const attempt = session.callTool("search", "web_search", { query: "fixture user-134@example.test" }, AbortSignal.timeout(2500));
    const pending = () => session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    for (let i = 0; i < 100 && !pending(); i++) await wait(5);
    const card = pending();
    assert.ok(card?.type === "approval" && card.canAlways === true && !card.webPermission);
    assert.equal(card.disclosureTrustTarget?.kind, "web");
    assert.ok(card.fields.some(f => f.value.includes("Sensitive data")));
    assert.ok(session.decide({ partId: card.id, decision: "deny" }));
    assert.ok((await attempt).isError);
  } finally { session.stop(); }
  await change({ disclosurePolicy: "trust" });
  const first = await search(), fallback = await search();
  assert.ok(first.automatic && fallback.automatic);
  const urls = JSON.parse(first.details).requests.map((r: { url: string }) => r.url);
  const send = (id: string, index: number) => call.call("web.send", { id, chat: "fixture", url: urls[index] });
  // Simulate an unavailable first search service locally so no public request leaves the test.
  const dns = (await import("node:dns/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const lookup = t.mock.method(dns, "lookup", async () => { throw new Error("Fixture resolver unavailable"); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => send(fallback.id, 0));
    assert.equal(lookup.mock.callCount(), 1);
    await change({ disclosurePolicy: "ask" });
    await change({ disclosurePolicy: "trust" });
    await assert.rejects(() => send(first.id, 0), /permission changed/);
    await assert.rejects(() => send(fallback.id, 1), /permission changed/);
    assert.equal(lookup.mock.callCount(), 1);
    await change({ kind: "searches", allow: false });
    await change({ disclosurePolicy: "trust" }, "web_fetch");
    // Each original authorization remains valid when another matching grant is added.
    for (const [narrow, value, broad, broadValue, connector] of [
      ["query", "orchard", "searches", undefined, "web_search"], ["page", url, "domain", new URL(url).origin, "web_fetch"],
    ] as const) {
      const prepare = connector === "web_search" ? search : stage;
      const address = connector === "web_search" ? urls[0] : url;
      await change({ kind: narrow, value, allow: true }, connector);
      const old = await prepare();
      assert.ok(old.automatic);
      await change({ kind: broad, value: broadValue, allow: true }, connector);
      const before = lookup.mock.callCount();
      await assert.rejects(() => call.call("web.send", { id: old.id, chat: "fixture", url: address }));
      assert.equal(lookup.mock.callCount(), before + 1);
      if (connector === "web_search") {
        await assert.rejects(() => send(old.id, 1));
        assert.equal(lookup.mock.callCount(), before + 2);
      }
      const both = await prepare();
      await change({ ...exactWebPermission(narrow, value), allow: false }, connector);
      const beforeBroadOnly = lookup.mock.callCount();
      await assert.rejects(() => call.call("web.send", { id: both.id, chat: "fixture", url: address }));
      assert.equal(lookup.mock.callCount(), beforeBroadOnly + 1);
      await change({ kind: broad, value: broadValue, allow: false }, connector);
    }
    // Replacing the fallback destination's sole grant invalidates the entire pending search.
    const site = async (index: number, remove: boolean) => {
      const res = await browser.request("/api/connections/built-in/web_fetch/policies", { method: "PATCH",
        body: JSON.stringify({ scope: "site", access: "read", decision: "allow", target: new URL(urls[index]).origin, remove }) });
      assert.equal(res.status, 200);
    };
    await site(0, false);
    await site(1, false);
    const separate = await search();
    assert.ok(separate.automatic);
    await site(1, true);
    await change({ kind: "query", value: "orchard", allow: true });
    const beforeReplacement = lookup.mock.callCount();
    await assert.rejects(() => send(separate.id, 0), /authorization changed/);
    assert.equal(lookup.mock.callCount(), beforeReplacement);
    await change({ ...exactWebPermission("query", "orchard"), allow: false });
    await site(0, true);
    for (const [kind, value, connector] of [
      ["searches", undefined, "web_search"], ["query", "orchard", "web_search"],
      ["page", url, "web_fetch"], ["domain", new URL(url).origin, "web_fetch"],
    ] as const) {
      const grant = { kind, value, allow: true };
      const revoked = { kind, value: kind === "page" || kind === "query" ? exactWebPermission(kind, value!).value : value, allow: false };
      const prepare = connector === "web_search" ? search : stage;
      const deliver = (id: string) => call.call("web.send", { id, chat: "fixture", url: connector === "web_search" ? urls[0] : url });
      await change(grant, connector);
      const old = await prepare();
      assert.ok(old.automatic);
      await change(revoked, connector);
      await change(grant, connector);
      const before = lookup.mock.callCount();
      await assert.rejects(() => deliver(old.id), /authorization changed/);
      assert.equal(lookup.mock.callCount(), before, kind);
      const fresh = await prepare();
      assert.ok(fresh.automatic);
      await change({ kind: "query", value: "unrelated", allow: true });
      await assert.rejects(() => deliver(fresh.id));
      assert.equal(lookup.mock.callCount(), before + 1, kind);
      await change({ ...exactWebPermission("query", "unrelated"), allow: false });
      await change(revoked, connector);
    }
    // Only the exact signed POST reaches the (stubbed) resolver, once.
    const post = await call.call<{ id: string; details: string; automatic: boolean }>("web.stage", {
      chat: "fixture", operation: "web_request", request: { url, method: "POST", body: "fixture" },
    });
    assert.equal(post.automatic, false);
    const approve = { partId: post.id, via: "click", decision: "approve",
      displayedHash: createHash("sha256").update(post.details).digest("hex") };
    const beforePost = lookup.mock.callCount();
    assert.equal((await browser.request("/api/chats/fixture/decisions", { method: "POST", body: JSON.stringify(approve) })).status, 200);
    const deliverPost = () => call.call("web.send", { id: post.id, chat: "fixture", url });
    await assert.rejects(deliverPost());
    assert.equal(lookup.mock.callCount(), beforePost + 1);
    await assert.rejects(deliverPost(), /fresh web consent/);
    assert.equal(lookup.mock.callCount(), beforePost + 1);
  } finally { lookup.mock.restore(); syncBuiltinESMExports(); }

});

test("H1/H2/H3: vault.clearAll preserves broker web policies, installedApps survives restart, and signed /api/reset clears broker policies", async t => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { BrokerServer } = await import("../server/broker/service.ts");
  const { BrokerClient } = await import("../server/broker/client.ts");
  const { EncryptedVaultStore } = await import("../server/store/credentials.ts");
  const { duplexPair } = await import("node:stream");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-broker-policy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let storedKey: string | null = null;
  const vaultOpts = {
    driver: {
      backend: "macos-keychain" as const,
      label: "test-memory",
      available: () => true,
      loadKey: () => storedKey ? { status: "ok" as const, key: storedKey } : { status: "not-found" as const },
      saveKey: (_s: string, _a: string, keyHex: string) => { storedKey = keyHex; return true; },
      deleteKey: () => { storedKey = null; },
    },
  };
  const harness = startTestBroker({ dataDir: dir, vault: new EncryptedVaultStore(dir, vaultOpts) });
  let closedFirst = false;
  t.after(() => { if (!closedFirst) harness.close(); });

  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", connectionRoutes);
  app.post("/api/reset", async c => { await commitSignedBrokerAction(c, true); return c.json({ ok: true }); });
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, harness.broker.mintPairingToken());

  // Configure a deny rule + register gmail web protection
  assert.equal((await browser.request("/api/connections/built-in/web_fetch/policies", {
    method: "PATCH",
    body: JSON.stringify({ scope: "site", access: "read", decision: "deny", target: "https://blocked.example", remove: false }),
  })).status, 200);
  await harness.client.call("web.initialize", { apps: ["gmail"] });

  // H1: vault.clearAll MUST NOT wipe broker policy:* blobs (rules or installed apps).
  await harness.client.call("vault.clearAll");
  await assert.rejects(
    () => harness.client.call("web.stage", { operation: "web_fetch", request: { url: "https://blocked.example/x" }, chat: "c1", apps: [] }),
    /blocks/,
  );
  await assert.rejects(
    () => harness.client.call("web.stage", { operation: "web_fetch", request: { url: "https://mail.google.com/" }, chat: "c1", apps: [] }),
    /gmail connector/,
  );

  // H3: Restarting BrokerServer preserves installedApps even when runtime calls web.initialize({ apps: [] }).
  harness.close();
  closedFirst = true;
  const secondBroker = new BrokerServer({ dataDir: dir, vault: new EncryptedVaultStore(dir, vaultOpts) });
  const [a, b] = duplexPair();
  secondBroker.attach(a);
  const secondClient = new BrokerClient(b);
  t.after(async () => {
    secondClient.close();
    await secondBroker.stop();
  });
  await secondClient.call("web.initialize", { apps: [] });
  await assert.rejects(
    () => secondClient.call("web.stage", { operation: "web_fetch", request: { url: "https://mail.google.com/" }, chat: "c1", apps: [] }),
    /gmail connector/,
  );

  // H2: Signed POST /api/reset clears broker web rules, installedApps, and pending approvals.
  const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
  const prevClient = _setBrokerClientForTest(secondClient);
  t.after(() => _setBrokerClientForTest(prevClient));
  const browser2 = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, secondBroker.mintPairingToken());
  const resetRes = await browser2.request("/api/reset", { method: "POST", body: JSON.stringify({ keepKeys: false }) });
  assert.equal(resetRes.status, 200);
  const afterReset = await secondClient.call<{ id: string }>("web.stage", {
    operation: "web_fetch",
    request: { url: "https://blocked.example/x" },
    chat: "c1",
    apps: [],
  });
  assert.ok(afterReset.id, "signed /api/reset must clear persisted web rules");
  const gmailAfterReset = await secondClient.call<{ id: string }>("web.stage", {
    operation: "web_fetch",
    request: { url: "https://mail.google.com/" },
    chat: "c1",
    apps: [],
  });
  assert.ok(gmailAfterReset.id, "signed /api/reset must clear persisted installedApps");
});
