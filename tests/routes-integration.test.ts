import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Hono } from "hono";
import { PLUGIN_IDS } from "../shared/capabilities.ts";
import { pairTestBrowser, type PairedTestBrowser } from "./helpers/signed-request.ts";
import type { TestBrokerHarness } from "./helpers/broker-harness.ts";

const tempDir = mkdtempSync(join(tmpdir(), "unswitch-routes-test-"));
process.env.UNSWITCH_DATA_DIR = tempDir;
process.env.NODE_ENV = "test";

let app: Hono;
let host: string;
let origin: string;
let browser: PairedTestBrowser;
let harness: TestBrokerHarness;

before(async () => {
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  harness = startTestBroker({ dataDir: tempDir });
  const { registerBuiltInPlugins } = await import("../plugins/index.ts");
  registerBuiltInPlugins();

  const gate = await import("../server/security/gate.ts");
  const { mountPluginRoutes } = await import("../server/core/plugins.ts");
  const { sessionRoutes } = await import("../server/routes/session.ts");
  const { settingsRoutes } = await import("../server/routes/settings.ts");
  const { skillRoutes } = await import("../server/routes/skills.ts");
  const { mcpRoutes } = await import("../server/routes/mcp.ts");

  host = `127.0.0.1:${gate.PORT}`;
  origin = `http://${host}`;

  app = new Hono();
  app.use("/api/*", gate.sameOriginOnly);
  app.use("/api/*", gate.sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", settingsRoutes);
  app.route("/api", skillRoutes);
  app.route("/api", mcpRoutes);
  mountPluginRoutes(app);

  // Exchange the generated launch key for an authenticated session cookie.
  const launchKey = harness.broker.mintPairingToken();
  browser = await pairTestBrowser(app, origin, launchKey);
  assert.ok(browser.cookie.length > 10);
});

after(() => {
  harness?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const req = (path: string, init: RequestInit = {}) => browser.request(path, init);
const reqJson = (method: string, path: string, body?: unknown) =>
  browser.request(path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe("end-to-end API routes integration", () => {
  it("returns clean bootstrap state with 65 built-in skills, every registered plugin and no prototype prepare step", async () => {
    const unauth = await app.request(`${origin}/api/bootstrap`, { headers: { host } });
    assert.equal(unauth.status, 401);

    const res = await req("/api/bootstrap");
    assert.equal(res.status, 200);
    const boot = (await res.json()) as {
      setup: Record<string, unknown>;
      settings: { locale: string };
      plugins: { id: string; kind: string; source: string; name: string; description: string; state: string; hasSettings?: boolean }[];
      mcpServers: unknown[];
    };

    assert.equal(boot.settings.locale, "en");
    assert.equal("prepared" in boot.setup, false);
    const skills = boot.plugins.filter((p) => p.kind === "skill");
    const plugins = boot.plugins.filter((p) => p.kind === "plugin");
    assert.equal(skills.length, 65);
    assert.ok(skills.every((s) => s.source === "built-in"));
    const { SERVER_PLUGINS } = await import("../plugins/index.ts");
    assert.deepEqual(plugins.map(p => p.id).sort(), PLUGIN_IDS.filter(id => !("experimental" in SERVER_PLUGINS[id].manifest)).sort(), "experiments are left out while they are off");
    const bank = plugins.find(p => p.id === "openbudget")!;
    assert.equal(bank.source, "built-in");
    assert.equal(bank.hasSettings, true);
    assert.equal(bank.state, "available");
    const podcast = plugins.find((p) => p.id === "podcast")!;
    const standup = plugins.find((p) => p.id === "standup")!;
    const music = plugins.find((p) => p.id === "music")!;
    const visuals = plugins.find((p) => p.id === "visuals")!;
    const fastforward = plugins.find((p) => p.id === "fastforward")!;
    const garmin = plugins.find((p) => p.id === "garmin")!;
    const oura = plugins.find((p) => p.id === "oura")!;
    const browser = plugins.find((p) => p.id === "browser")!;
    assert.ok(podcast);
    assert.equal(podcast.hasSettings, true);
    assert.equal(podcast.state, "ready");
    assert.ok(standup);
    assert.equal(standup.hasSettings, true);
    assert.equal(standup.state, "available");
    assert.ok(music);
    assert.equal(music.hasSettings, true);
    assert.equal(music.state, "available");
    assert.ok(visuals);
    assert.equal(visuals.hasSettings, true);
    assert.equal(visuals.state, "ready");
    assert.ok(fastforward);
    assert.equal(fastforward.hasSettings, true);
    assert.equal(fastforward.state, "available");
    assert.ok(garmin);
    assert.equal(garmin.hasSettings, true);
    assert.equal(garmin.state, "available");
    assert.ok(oura);
    assert.equal(oura.hasSettings, true);
    assert.equal(oura.state, "available");
    assert.ok(browser);
    assert.equal(browser.hasSettings, true);
    assert.equal(browser.state, "available");
    assert.deepEqual(boot.mcpServers, []);
  });

  it("localizes skills and plugins immediately when switching locale to pt-BR", async () => {
    const enBoot = (await (await req("/api/bootstrap")).json()) as { plugins: { id: string; name: string; description: string }[] };
    const enList = enBoot.plugins;

    const patch = await reqJson("PATCH", "/api/settings", { locale: "pt-BR" });
    assert.equal(patch.status, 200);

    const ptRes = await req("/api/bootstrap");
    assert.equal(ptRes.status, 200);
    const ptList = ((await ptRes.json()) as { plugins: { id: string; name: string; description: string }[] }).plugins;

    const enInbox = enList.find((p) => p.id === "inbox-triage")!;
    const ptInbox = ptList.find((p) => p.id === "inbox-triage")!;
    assert.notEqual(ptInbox.name, enInbox.name);

    const enPod = enList.find((p) => p.id === "podcast")!;
    const ptPod = ptList.find((p) => p.id === "podcast")!;
    assert.notEqual(ptPod.description, enPod.description);

    const enVis = enList.find((p) => p.id === "visuals")!;
    const ptVis = ptList.find((p) => p.id === "visuals")!;
    assert.notEqual(ptVis.name, enVis.name);
    assert.notEqual(ptVis.description, enVis.description);
  });

  it("mounts plugin-specific routes at /api/plugins/<id>/*", async () => {
    const res = await req("/api/plugins/podcast/voice");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { quality: string; elevenLabs: { connected: boolean } };
    assert.equal(body.quality, "standard");
    assert.equal(body.elevenLabs.connected, false);

    const visGet = await req("/api/plugins/visuals/settings");
    assert.equal(visGet.status, 200);
    assert.deepEqual(await visGet.json(), { mode: "smart" });

    const visSet = await reqJson("POST", "/api/plugins/visuals/settings", { mode: "on-demand" });
    assert.equal(visSet.status, 200);
    assert.deepEqual(await visSet.json(), { mode: "on-demand" });

    // Restore default smart mode for subsequent checks.
    const visReset = await reqJson("POST", "/api/plugins/visuals/settings", { mode: "smart" });
    assert.equal(visReset.status, 200);
    assert.deepEqual(await visReset.json(), { mode: "smart" });
  });

  it("supports Custom MCP HTTP and stdio CRUD while keeping secrets private", async () => {
    const bad = await reqJson("POST", "/api/mcp/servers", { name: "Bad", transport: "http", url: "http://remote.example/mcp" });
    assert.equal(bad.status, 400);

    const addHttp = await reqJson("POST", "/api/mcp/servers", {
      name: "Docs HTTP",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      authToken: "secret-tok-123",
      access: "read",
    });
    assert.equal(addHttp.status, 201);
    const httpSrv = (await addHttp.json()) as Record<string, unknown>;
    assert.equal(httpSrv.hasAuth, true);
    assert.equal("authToken" in httpSrv, false);

    const offline = { name: "Local Memory", transport: "stdio", command: "local-mcp-server", args: ["--stdio"], access: "ask" };
    const credentialed = await reqJson("POST", "/api/mcp/servers", { ...offline, env: { DEMO_KEY: "fixture-secret" } });
    assert.equal(credentialed.status, 400);
    assert.doesNotMatch(await credentialed.text(), /fixture-secret/);
    const addStdio = await reqJson("POST", "/api/mcp/servers", offline);
    assert.equal(addStdio.status, 201);
    const stdioSrv = (await addStdio.json()) as Record<string, unknown>;
    assert.equal("envKeys" in stdioSrv, false);
    assert.equal("env" in stdioSrv, false);

    const bootAfter = (await (await req("/api/bootstrap")).json()) as { mcpServers: unknown[] };
    assert.equal(bootAfter.mcpServers.length, 2);
    // Removed unused GET /api/mcp/servers route (`F232`).
    assert.equal((await req("/api/mcp/servers")).status, 404);

    const del1 = await reqJson("DELETE", `/api/mcp/servers/${httpSrv.id}`);
    const del2 = await reqJson("DELETE", `/api/mcp/servers/${stdioSrv.id}`);
    assert.equal(del1.status, 200);
    assert.equal(del2.status, 200);
  });

  it("discovers user-local zero-code skills from <DATA_DIR>/skills/ automatically", async () => {
    const customDir = join(tempDir, "skills", "custom-hello");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(
      join(customDir, "SKILL.md"),
      `---
name: Hello Helper
description: Greets the user warmly.
category: General
---
Always open with a friendly greeting.
`,
    );

    const res = await req("/api/bootstrap");
    assert.equal(res.status, 200);
    const list = ((await res.json()) as { plugins: { id: string; kind: string; source: string; name: string }[] }).plugins;
    const custom = list.find((p) => p.id === "custom-hello");
    assert.ok(custom);
    assert.equal(custom.kind, "skill");
    assert.equal(custom.source, "user");
    assert.equal(custom.name, "Hello Helper");
  });

  it("does not report Claude Code as connected on fresh start or after reset", async () => {
    const { registerClaudeCodeProvider } = await import("../server/engine/claude-code/index.ts");
    const { isClaudeCodeLinked } = await import("../server/engine/claude-code/auth.ts");
    const { setClaudeCodeLinked } = await import("../server/engine/claude-code/auth.ts");
    registerClaudeCodeProvider();

    // Fresh install must start unlinked even if the host CLI is signed in.
    assert.equal(isClaudeCodeLinked(), false);
    const bootRes = await req("/api/bootstrap");
    const boot = (await bootRes.json()) as { providers: { id: string; status: string }[] };
    const claudeBefore = boot.providers.find((p) => p.id === "claude-code");
    assert.ok(claudeBefore);
    assert.equal(claudeBefore.status, "needs-setup");

    // Linking then resetting data must unlink Claude Code again.
    setClaudeCodeLinked(true);
    assert.equal(isClaudeCodeLinked(), true);

    const resetRes = await reqJson("POST", "/api/reset", { forgetKeys: false });
    assert.equal(resetRes.status, 200);
    const afterReset = (await resetRes.json()) as { providers: { id: string; status: string }[] };
    assert.equal(isClaudeCodeLinked(), false);
    assert.equal(afterReset.providers.find((p) => p.id === "claude-code")?.status, "needs-setup");
  });

  it("retains a reset cleanup warning through bootstrap until a successful retry", async t => {
    // Isolate this HTTP/cleanup test from Claude's separately tested OS-confined eraser.
    const { BrokerSpawner } = await import("../server/broker/spawner.ts");
    t.mock.method(BrokerSpawner.prototype, "eraseClaudeData", async () => undefined);
    const { allPlugins } = await import("../server/core/plugins.ts");
    const plugin = allPlugins().find(p => p.manifest.id === "podcast");
    assert.ok(plugin);
    const original = plugin.onReset;
    const reset = () => reqJson("POST", "/api/reset", { forgetKeys: false });
    try {
      plugin.onReset = () => { throw new Error("Synthetic cleanup failure"); };
      const response = await reset();
      assert.equal(response.status, 200);
      const result = await response.json() as { resetWarnings?: string[] };
      assert.ok(result.resetWarnings?.includes("plugins"));
      const reload = await (await req("/api/bootstrap")).json() as { resetWarnings?: string[] };
      assert.deepEqual(reload.resetWarnings, result.resetWarnings);
    } finally {
      plugin.onReset = original;
    }
    const retry = await reset();
    assert.equal(retry.status, 200);
    assert.ok(!((await retry.json()) as { resetWarnings?: string[] }).resetWarnings?.includes("plugins"));
  });

  it("reset signs out every other browser and keeps the one that asked", async () => {
    const pairRes = await reqJson("POST", "/api/session/pair", { target: "local" });
    assert.equal(pairRes.status, 200);
    const { url } = (await pairRes.json()) as { url: string };
    const other = await pairTestBrowser(app, origin, new URL(url).hash.replace(/^#k=/, ""));
    assert.equal((await other.request("/api/bootstrap")).status, 200);

    const resetRes = await reqJson("POST", "/api/reset", { forgetKeys: false });
    assert.equal(resetRes.status, 200);
    // Revoked browser fails at /api/session/prove (401)
    const otherProve = await app.request(`${origin}/api/session/prove`, {
      method: "POST",
      headers: { host, origin, cookie: other.cookie, "content-type": "application/json" },
      body: JSON.stringify({ nonce: "a".repeat(64), version: 2 }),
    });
    assert.equal(otherProve.status, 401, "every other browser session is revoked by a reset");
    assert.equal((await req("/api/bootstrap")).status, 200, "the browser that asked for the reset stays signed in");
  });

  it("defers the SSE reset broadcast until after POST /api/reset completes and clears isResetting", async () => {
    const { isResetting, LOCAL_USER, subscribe } = await import("../server/store/db.ts");
    const observed: Array<{ installId?: string; resettingDuringEvent: boolean }> = [];
    const unsubscribe = subscribe(LOCAL_USER, (event) => {
      if (event.type === "reset") {
        observed.push({ installId: event.installId, resettingDuringEvent: isResetting() });
      }
    });
    try {
      const resetRes = await reqJson("POST", "/api/reset", { forgetKeys: false });
      assert.equal(resetRes.status, 200);
      assert.equal(observed.length, 0, "SSE reset must not fire before the HTTP response returns");
      const data = (await resetRes.json()) as { installId: string };
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(observed.length, 1, "deferred SSE reset broadcast must fire for other tabs");
      assert.equal(observed[0].installId, data.installId);
      assert.equal(observed[0].resettingDuringEvent, false, "isResetting() must already be false when tabs reload");
    } finally {
      unsubscribe();
    }
  });

  it("reports on the runtime status whether the vault is locked", async () => {
    const { setBrokerVaultStatus } = await import("../server/store/credentials.ts");
    const vaultLocked = async () => {
      const res = await req("/api/bootstrap");
      assert.equal(res.status, 200);
      return ((await res.json()) as { runtime: { vaultLocked?: boolean } }).runtime.vaultLocked;
    };
    const status = await harness.client.call<NonNullable<Parameters<typeof setBrokerVaultStatus>[0]>>("vault.status");
    try {
      setBrokerVaultStatus(null);
      assert.equal(await vaultLocked(), true);
      setBrokerVaultStatus(status);
      assert.equal(await vaultLocked(), false);
      setBrokerVaultStatus({ ...status, locked: true });
      assert.equal(await vaultLocked(), true);
    } finally {
      setBrokerVaultStatus(null);
    }
  });

  it("an upload that stops arriving ends with 408 and gives its room back", async (t) => {
    const { readUpload } = await import("../server/routes/uploads.ts");
    const { MAX_CONNECTOR_FILE_BYTES } = await import("../shared/connector-files.ts");
    const uploads = new Hono();
    // Each asks for all the room there is, so a second one only fits when the first is over.
    uploads.post("/", async (c) => {
      const upload = await readUpload(c, 2 * MAX_CONNECTOR_FILE_BYTES);
      return "refused" in upload ? upload.refused : c.json({ size: upload.data.length });
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let source!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => { source = controller; }, cancel: () => { cancelled = true; } });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const stalled = uploads.request("/", { method: "POST", body, duplex: "half" } as RequestInit);
    source.enqueue(new Uint8Array(10));
    await settle();
    t.mock.timers.tick(29_000);
    source.enqueue(new Uint8Array(10));
    await settle();
    t.mock.timers.tick(29_000);
    await settle();
    assert.equal((await uploads.request("/", { method: "POST", body: "x" })).status, 429, "a slow upload keeps its place");
    t.mock.timers.tick(1_000);
    const answer = await stalled;
    assert.equal(answer.status, 408);
    assert.match(((await answer.json()) as { error: string }).error, /stopped arriving/);
    assert.equal(cancelled, true);
    assert.notEqual((await uploads.request("/", { method: "POST", body: "x" })).status, 429);
  });
});
