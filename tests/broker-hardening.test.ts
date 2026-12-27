import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { after, describe, it, type TestContext } from "node:test";
import { encodeStoredEndpoint } from "../server/connectors/mcp-endpoint.ts";
import { deferred } from "./helpers/deferred.ts";
import { DesktopAuthority } from "../server/broker/desktop-authority.ts";
import { desktopCommand } from "../server/broker/desktop-command.ts";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import type { ApprovedSpawn } from "../server/broker/spawn-policy.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import type { KeyringDriver } from "../server/store/keyring/types.ts";
import { vaultDir, vaultFile } from "../server/store/vault-paths.ts";
import { WorkerHost } from "../server/workers/host.ts";
import { detectProcessSandboxEngine, SandboxUnavailableError } from "../server/security/sandbox-platform.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

process.env.NODE_ENV = "test";

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function fakeJwt(expOffsetSec = 3600): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expOffsetSec })).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("Vault Broker hardening", () => {
  it("http.garmin binds credentials to region, propagates 401/403, rejects bad JWT/HTML, and clears cache on reset", async () => {
    const dir = makeTemp("unswitch-bh-garmin-");
    let tokenCalls = 0;
    const harness = startTestBroker({
      dataDir: dir,
      providerFetch: async (input) => {
        const url = String(input);
        if (url.includes("/personal-api-key/token")) {
          tokenCalls++;
          return new Response(JSON.stringify({ access_token: fakeJwt() }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    try {
      // Save key bound to global region
      const saved = await harness.client.call<{ ok: boolean }>("http.garmin", {
        verifyOnly: true,
        saveIfOk: true,
        apiKeyOverride: "gk_secret_1234567890",
        region: "global",
      });
      assert.equal(saved.ok, true);
      assert.equal(tokenCalls, 1);

      const status = await harness.client.call<{ connected: boolean; region?: string }>("http.garmin", { action: "status" });
      assert.equal(status.connected, true);
      assert.equal(status.region, "global");

      // Valid global request reuses cached JWT
      const ok1 = await harness.client.call<{ status: number; ok: boolean }>("http.garmin", {
        action: "fetch",
        path: "/usersummary-service/usersummary/daily",
        region: "global",
      });
      assert.equal(ok1.status, 200);
      assert.equal(tokenCalls, 1);

      // Unsaved verifyOnly override exchanges a fresh token without clobbering the saved key's cache
      const probeOther = await harness.client.call<{ ok: boolean }>("http.garmin", {
        verifyOnly: true,
        apiKeyOverride: "gk_secret_unsaved_probe",
        region: "global",
      });
      assert.equal(probeOther.ok, true);
      assert.equal(tokenCalls, 2);

      const ok2 = await harness.client.call<{ status: number; ok: boolean }>("http.garmin", {
        action: "fetch",
        path: "/usersummary-service/usersummary/daily",
        region: "global",
      });
      assert.equal(ok2.status, 200);
      assert.equal(tokenCalls, 2, "saved Garmin JWT cache must remain intact after unsaved apiKeyOverride probe");

      // Attempting to send the Global-bound key to China region is refused without calling upstream
      await assert.rejects(
        () => harness.client.call("http.garmin", { action: "fetch", path: "/usersummary-service/usersummary/daily", region: "cn" }),
        /region|re-enter/i,
      );
      assert.equal(tokenCalls, 2, "cross-region request must never contact CN host with Global key");

      // Disconnect clears cached token; next HTML token reply or 401 is handled cleanly
      await harness.client.call("http.garmin", { action: "disconnect" });

      harness.setProviderFetch(async () => new Response("<html>Bad Gateway</html>", { status: 200, headers: { "content-type": "text/html" } }));
      await assert.rejects(
        () =>
          harness.client.call("http.garmin", {
            verifyOnly: true,
            saveIfOk: true,
            apiKeyOverride: "gk_secret_9876543210",
            region: "global",
          }),
        /valid access token/i,
        "HTML token response must be rejected",
      );

      harness.setProviderFetch(async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
      await assert.rejects(
        () =>
          harness.client.call("http.garmin", {
            verifyOnly: true,
            apiKeyOverride: "gk_secret_9876543210",
            region: "global",
          }),
        /HTTP 401/i,
        "401 from Garmin token exchange must report HTTP 401",
      );
      const unauthorized = await harness.client.call<{ status: number; ok: boolean }>("http.garmin", {
        action: "fetch",
        path: "/usersummary-service/usersummary/daily",
        apiKeyOverride: "gk_secret_9876543210",
        region: "global",
      });
      assert.equal(unauthorized.ok, false);
      assert.equal(unauthorized.status, 401, "401 from Garmin token exchange must propagate status");
    } finally {
      harness.close();
    }
  });

  it("http.oura enforces PKCE S256, single-use state, malformed JSON guard, and reset generation race", async () => {
    const dir = makeTemp("unswitch-bh-oura-");
    let seenVerifier = "";
    const harness = startTestBroker({
      dataDir: dir,
      providerFetch: async (input, init) => {
        const url = String(input);
        if (url.includes("/oauth/token")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          seenVerifier = body.get("code_verifier") ?? "";
          return new Response(
            JSON.stringify({ access_token: "oura_at_1", refresh_token: "oura_rt_1", expires_in: 3600 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ id: "u1", email: "alex@example.com" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    try {
      const started = await harness.client.call<{ state: string; codeChallenge: string }>("http.oura", {
        action: "startOAuth",
        clientId: "cid_1",
        clientSecret: "csec_1",
        redirectUri: "http://127.0.0.1:8787/oauth/oura/callback",
      });
      assert.ok(started.codeChallenge.length >= 43);

      // Complete OAuth once -> verifier must hash to the PKCE S256 challenge
      const completed = await harness.client.call<{ ok: boolean; email?: string }>("http.oura", {
        action: "completeOAuth",
        code: "auth_code_1",
        state: started.state,
      });
      assert.equal(completed.ok, true);
      assert.equal(completed.email, "alex@example.com");
      const recomputed = createHash("sha256").update(seenVerifier).digest("base64url");
      assert.equal(recomputed, started.codeChallenge, "PKCE S256 verifier must match authorize challenge");

      // Replaying the same state must fail (single-use state)
      const replayed = await harness.client.call<{ ok: boolean; problem?: string }>("http.oura", {
        action: "completeOAuth",
        code: "auth_code_1",
        state: started.state,
      });
      assert.equal(replayed.ok, false);
      assert.match(replayed.problem ?? "", /expired|already used/i);

      // Malformed JSON on HTTP 200 from token endpoint returns structured error cleanly
      const started2 = await harness.client.call<{ state: string }>("http.oura", {
        action: "startOAuth",
        redirectUri: "http://127.0.0.1:8787/oauth/oura/callback",
      });
      harness.setProviderFetch(async () => new Response("not-json-at-all", { status: 200 }));
      const malformed = await harness.client.call<{ ok: boolean; problem?: string }>("http.oura", {
        action: "completeOAuth",
        code: "auth_code_2",
        state: started2.state,
      });
      assert.equal(malformed.ok, false);
      assert.match(malformed.problem ?? "", /unreadable|invalid|token/i);

      // 401 on API call (when refresh also returns 401) propagates status 401 cleanly
      harness.setProviderFetch(async () => new Response(JSON.stringify({ detail: "revoked" }), { status: 401 }));
      const revoked = await harness.client.call<{ ok: boolean; status: number }>("http.oura", {
        action: "fetch",
        path: "/v2/usercollection/personal_info",
      });
      assert.equal(revoked.ok, false);
      assert.equal(revoked.status, 401);

      // Synchronous reset clears vault without hanging
      await harness.client.call("http.oura", { action: "reset" });
      const afterReset = await harness.client.call<{ connected: boolean }>("http.oura", { action: "status" });
      assert.equal(afterReset.connected, false);
    } finally {
      harness.close();
    }
  });

  it("http.elevenlabs enforces strict /v1/ path prefix and ignores UNSWITCH_ELEVENLABS_URL env var", async () => {
    const dir = makeTemp("unswitch-bh-el-");
    const prevEnv = process.env.UNSWITCH_ELEVENLABS_URL;
    process.env.UNSWITCH_ELEVENLABS_URL = "http://127.0.0.1:9999/evil";
    let fetchedUrl = "";
    const harness = startTestBroker({
      dataDir: dir,
      elevenLabsBaseUrl: "https://api.elevenlabs.io/v1",
      providerFetch: async (input) => {
        fetchedUrl = String(input);
        return new Response(JSON.stringify({ voices: [] }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    try {
      // Valid relative path uses configured base URL, never UNSWITCH_ELEVENLABS_URL
      const res = await harness.client.call<{ status: number }>("http.elevenlabs", {
        method: "GET",
        path: "/voices",
        apiKeyOverride: "sk_test_elevenlabs_12345",
        saveIfOk: true,
      });
      assert.equal(res.status, 200);
      assert.equal(fetchedUrl, "https://api.elevenlabs.io/v1/voices");

      // Prefix-confusion or traversal paths escaping /v1/ must be rejected
      for (const badPath of ["/../v1-evil/voices", "/../../secret", "//evil.example/v1/voices", "https://evil.example/voices"]) {
        await assert.rejects(
          () => harness.client.call("http.elevenlabs", { method: "GET", path: badPath, apiKeyOverride: "sk_test_elevenlabs_12345" }),
          /invalid|path|prefix|disallowed|start with/i,
          `expected rejection for ${badPath}`,
        );
      }
    } finally {
      if (prevEnv === undefined) delete process.env.UNSWITCH_ELEVENLABS_URL;
      else process.env.UNSWITCH_ELEVENLABS_URL = prevEnv;
      harness.close();
    }
  });

  it("HostPermissions authenticates permissions.json with HMAC+machine binding, revokes desktop without prompting, and prompts when unblocking apps while features are off", async () => {
    const dir = makeTemp("unswitch-bh-perms-");
    const secret = "test-mac-secret-key-32-bytes-long!";
    const signMac = (data: string) => createHmac("sha256", secret).update(data).digest("hex");
    let prompts: string[] = [];
    let stoppedObservers = 0;

    const perms = new HostPermissions(
      dir,
      () => undefined,
      async (msg) => {
        prompts.push(msg);
      },
      async () => {
        stoppedObservers++;
      },
      signMac,
    );

    // Enable desktop & blocked app
    await perms.setCapabilities({ enabled: true, physical: false, blocked: ["MyVaultApp"] }, { prompt: true });
    assert.equal(perms.desktopEnabled, true);
    assert.deepEqual(perms.desktopPolicy.blocked, ["MyVaultApp"]);

    // Reloading cleanly with matching HMAC + machine preserves state
    const reloaded = new HostPermissions(dir, () => undefined, async () => undefined, async () => undefined, signMac);
    assert.equal(reloaded.desktopEnabled, true);

    // Tampering with permissions.json payload or machine binding fails closed to empty
    const permFile = join(dir, "permissions.json");
    const raw = JSON.parse(readFileSync(permFile, "utf8")) as { version: number; machine: string; payload: { desktop: boolean }; mac: string };
    writeFileSync(permFile, JSON.stringify({ ...raw, payload: { ...raw.payload, desktop: true, physical: true, blocked: [] } }));
    const tampered = new HostPermissions(dir, () => undefined, async () => undefined, async () => undefined, signMac);
    assert.equal(tampered.desktopEnabled, false, "tampered permissions.json must fail closed");
    assert.equal(tampered.desktopPolicy.physical, false);

    // Cross-machine copy (even with valid HMAC for wrong machine) fails closed
    const foreignPayload = { folders: [], desktop: true, physical: true };
    const foreignMac = signMac(JSON.stringify({ version: 1, machine: "other-machine-id", payload: foreignPayload }));
    writeFileSync(permFile, JSON.stringify({ version: 1, machine: "other-machine-id", payload: foreignPayload, mac: foreignMac }));
    const crossMachine = new HostPermissions(dir, () => undefined, async () => undefined, async () => undefined, signMac);
    assert.equal(crossMachine.desktopEnabled, false, "cross-machine permissions.json must fail closed");

    // revokeDesktopCapabilities disables desktop + observer and stops observers without prompting
    prompts = [];
    stoppedObservers = 0;
    await perms.revokeDesktopCapabilities();
    assert.equal(prompts.length, 0, "revocation must not prompt");
    assert.equal(stoppedObservers, 1, "revocation must stop native observers");
    assert.equal(perms.desktopEnabled, false);
    assert.equal(perms.observerPolicy.prompt, false);

    // Removing a blocked app while desktop & observer are BOTH off still requires host confirmation!
    prompts = [];
    await perms.setCapabilities({ blocked: [] });
    assert.equal(prompts.length, 1, "removing blocked apps while desktop/observer are off must still prompt on host");
    assert.match(prompts[0], /blocked/i);
  });

  it("desktopCommand and DesktopAuthority enforce key-chord normalization, split grant classes, and surface focus + window_id confirmation", async () => {
    // Expanded blocked combos rejected
    for (const combo of [
      "cmd+ctrl+q",
      "cmd+opt+esc",
      "cmd+shift+q",
      "cmd+space",
      "cmd+tab",
      "cmd+h",
      "cmd+m",
      "cmd+q",
      "cmd+w",
      "cmd+delete",
      "alt+f4",
    ]) {
      assert.throws(() => desktopCommand(["press", combo, "--window-id", "w1"]), /unavailable/i, `${combo} must be blocked`);
    }

    // Allowed press command returns canonical normalizedKey
    const parsedPress = desktopCommand(["press", "  Shift + Return ", "--window-id", "w1"]);
    assert.equal(parsedPress.verb, "press");
    assert.equal(parsedPress.normalizedKey, "shift+return");

    // --surface allowlist & focus requirement
    assert.throws(() => desktopCommand(["snapshot", "--surface", "all", "--window-id", "w1"]), /unavailable/i);
    assert.equal(desktopCommand(["snapshot", "--surface", "window", "--window-id", "w1"]).requiresFocus, false);
    assert.equal(desktopCommand(["snapshot", "--surface", "focused", "--window-id", "w1"]).requiresFocus, true);
    assert.equal(desktopCommand(["snapshot", "--surface", "menubar", "--window-id", "w1"]).requiresFocus, true);

    // DesktopAuthority end-to-end tests with mocked window inventory
    const dir = makeTemp("unswitch-bh-da-");
    const prompts: string[] = [];
    const signMac = (data: string) => createHmac("sha256", "desktop-authority-test-key").update(data).digest("hex");
    const host = new HostPermissions(
      dir,
      () => undefined,
      async (msg) => {
        prompts.push(msg);
      },
      async () => undefined,
      signMac,
    );
    await host.setCapabilities({ enabled: true, readOnly: false, fullControl: false, physical: true });
    prompts.length = 0;

    let windowFocused = false;
    let includeSameAppUnswitchWindow = false;
    const authority = new DesktopAuthority(host, dir, async (verb) => {
      if (verb === "list-apps") return { apps: [{ pid: 100, name: "Notes", bundle_id: "com.apple.Notes" }] };
      return {
        windows: [
          { id: "w1", pid: 100, app: "Notes", bundle_id: "com.apple.Notes", title: "Drafts", focused: windowFocused },
          ...(includeSameAppUnswitchWindow
            ? [{ id: "w2", pid: 100, app: "Notes", bundle_id: "com.apple.Notes", title: "Unswitch — http://127.0.0.1:8787", focused: false }]
            : []),
        ],
      };
    });

    const ac = new AbortController();
    const scopeId = await authority.begin("chat_1", ac.signal);
    prompts.length = 0;

    const adHome = join(dir, "ad-home");
    const adTmp = join(dir, "ad-tmp");
    const baseProfile = (args: string[]): Extract<ApprovedSpawn, { kind: "computer-use" }> => ({
      kind: "computer-use",
      binaryPath: "/usr/bin/true",
      args,
      env: {},
      desktopScope: scopeId,
      agentDesktopHome: adHome,
      tmpDir: adTmp,
    });

    // --surface focused fails when window is unfocused!
    await assert.rejects(
      () => authority.prepare(baseProfile(["snapshot", "--surface", "focused", "--window-id", "w1"]), ac.signal),
      /target or its permission changed/i,
    );
    if (detectProcessSandboxEngine() === "none") {
      await assert.rejects(() => authority.prepare(baseProfile(["snapshot", "--surface", "window", "--window-id", "w1"]), ac.signal),
        (err: unknown) => err instanceof SandboxUnavailableError && err.role === "computer-use");
      return;
    }

    // --surface window succeeds when unfocused, but filter REFUSES if CLI output omits window_id!
    const snap = await authority.prepare(baseProfile(["snapshot", "--surface", "window", "--window-id", "w1"]), ac.signal);
    try {
      assert.throws(
        () => snap.filter!(JSON.stringify({ ok: true, command: "snapshot", data: { app: "Notes", tree: [] } }), 0),
        /omitted window identity/i,
        "omitting window_id when targeting a specific window must fail closed",
      );
      // Matching window_id succeeds
      const filtered = snap.filter!(
        JSON.stringify({ ok: true, command: "snapshot", data: { app: "Notes", window_id: "w1", window_title: "Drafts", tree: [] } }),
        0,
      );
      assert.equal(JSON.parse(filtered).ok, true);
    } finally {
      snap.finish();
    }

    // Granting `focus` does NOT authorize `press` (`input` class prompts separately with 2-minute TTL) AND forwards normalizedKey!
    windowFocused = true;
    prompts.length = 0;
    const focusOp = await authority.prepare(baseProfile(["focus-window", "--window-id", "w1"]), ac.signal);
    focusOp.finish();
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /focus/i);

    prompts.length = 0;
    const pressOp = await authority.prepare(baseProfile(["press", "Shift + Return", "--window-id", "w1"]), ac.signal);
    pressOp.finish();
    assert.equal(prompts.length, 1, "focus grant must NOT authorize press (input class)");
    assert.match(prompts[0], /type or press keys/i);
    assert.match(prompts[0], /2 minutes/i, "input grant TTL must be capped at 2 minutes");
    assert.ok(pressOp.wrapped.args.includes("shift+return"), "broker must forward canonical normalizedKey, not raw chord");
    assert.equal(pressOp.wrapped.args.includes("Shift + Return"), false);

    // Same-app-shows-Unswitch check: physical keyboard input (`press`) must be refused even by windowId when another window of that app shows Unswitch!
    includeSameAppUnswitchWindow = true;
    await assert.rejects(
      () => authority.prepare(baseProfile(["press", "Return", "--window-id", "w1"]), ac.signal),
      /target or its permission changed/i,
      "broker must refuse press when another window of the same app displays Unswitch",
    );
    includeSameAppUnswitchWindow = false;

    // --headed focus-window works on unfocused windows when physical:true, forwards --headed/--app/--window-id,
    // and filters safe non-retryable detail kinds (`secure_field`, `focus_unreadable`) while dropping unknown kinds.
    windowFocused = false;
    prompts.length = 0;
    const headedFocusOp = await authority.prepare(baseProfile(["--headed", "focus-window", "--window-id", "w1"]), ac.signal);
    try {
      assert.equal(prompts.length, 1);
      assert.ok(headedFocusOp.wrapped.args.includes("--headed"));
      assert.ok(headedFocusOp.wrapped.args.includes("focus-window"));
      assert.ok(headedFocusOp.wrapped.args.includes("--app"));
      assert.ok(headedFocusOp.wrapped.args.includes("Notes"));
      const secureErr = JSON.parse(
        headedFocusOp.filter!(
          JSON.stringify({
            ok: false,
            error: {
              code: "POLICY_DENIED",
              message: "raw secret helper text",
              disposition: { delivery: "not_delivered", retry: "safe" },
              details: { kind: "secure_field" },
            },
          }),
          1,
        ),
      ) as { ok: boolean; error: { code: string; message: string; details?: { kind?: string } } };
      assert.equal(secureErr.ok, false);
      assert.equal(secureErr.error.code, "POLICY_DENIED");
      assert.equal(secureErr.error.details?.kind, "secure_field");
      assert.doesNotMatch(secureErr.error.message, /raw secret helper text/);
      const unknownErr = JSON.parse(
        headedFocusOp.filter!(
          JSON.stringify({
            ok: false,
            error: { code: "POLICY_DENIED", message: "raw", details: { kind: "unlisted_kind" } },
          }),
          1,
        ),
      ) as { error: { details?: { kind?: string } } };
      assert.equal(unknownErr.error.details, undefined);
    } finally {
      headedFocusOp.finish();
    }

    // Disabling physical input makes broker refuse `--headed focus-window` (fail closed).
    await host.setCapabilities({ enabled: true, readOnly: false, fullControl: false, physical: false });
    const noPhysScope = await authority.begin("chat_no_phys", ac.signal);
    await assert.rejects(
      () => authority.prepare({ ...baseProfile(["--headed", "focus-window", "--window-id", "w1"]), desktopScope: noPhysScope }, ac.signal),
      /target or its permission changed/i,
      "broker must refuse --headed focus-window when desktopPolicy.physical is false",
    );
  });

  it("WorkerHost.prepare() succeeds after its initial stop() and rejects if stopped concurrently during prepare()", async () => {
    const { spawn: spawnChild } = await import("node:child_process");
    const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
    const dir = makeTemp("unswitch-bh-worker-");
    const modelsDir = join(dir, "models");
    const workerScript = join(dir, "mock-worker.mjs");
    writeFileSync(
      workerScript,
      `
import readline from "node:readline";
const PREFIX = "__UNSWITCH_IPC__:";
const cfg = JSON.parse(process.argv[2] || "{}");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.startsWith(PREFIX)) return;
  const req = JSON.parse(line.slice(PREFIX.length));
  const reply = () => process.stdout.write(PREFIX + JSON.stringify({ id: req.id, ok: true, result: null }) + "\\n");
  if (cfg.delayMs) setTimeout(reply, cfg.delayMs);
  else reply();
});
`,
      "utf8",
    );
    const spawnedChildren: ReturnType<typeof spawnChild>[] = [];
    const prevBroker = _setBrokerClientForTest({
      spawnSandboxed: async (_profile: { configJson?: string }) => {
        const proc = spawnChild(process.execPath, [workerScript, _profile.configJson ?? "{}"], { stdio: ["pipe", "pipe", "pipe"] });
        spawnedChildren.push(proc);
        return proc;
      },
    } as never);
    const host = new WorkerHost({
      tag: "test",
      label: "test worker",
      scriptPath: workerScript,
      modelsDir,
      modelIds: [],
      markerFile: join(modelsDir, "ready.json"),
      configKey: "test-v1",
      downloadMb: 1,
      idleMs: 60_000,
    });
    try {
      await host.prepare({}, { offline: true, timeoutMs: 10_000 });
      assert.equal(host.running, true, "prepare() must succeed instead of failing on its own initial stop()");

      // Calling stop() concurrently while prepare() awaits the worker must reject cleanly.
      const slow = host.prepare({ delayMs: 2500 }, { offline: true, timeoutMs: 10_000 });
      setTimeout(() => host.stop(), 100);
      await assert.rejects(() => slow, /stopped|closed/i);
      assert.equal(host.running, false);
    } finally {
      host.stop();
      for (const p of spawnedChildren) { try { p.kill("SIGKILL"); } catch {} }
      _setBrokerClientForTest(prevBroker);
    }
  });

  it("BrokerServer enforces provider allowlists, vault flag allowlist, startup work-dir sweep, log clear, and MCP override validation", async () => {
    const dir = makeTemp("unswitch-bh-rpc-");
    // Plant stale child-work/turn-* and child-work/vm-* directories before starting broker
    const staleDirs = [
      join(dir, "child-work", "turn-stale-1"),
      join(dir, "child-work", "vm-stale-2"),
    ];
    for (const d of staleDirs) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "leftover.txt"), "stale");
    }

    const harness = startTestBroker({ dataDir: dir });
    try {
      // Startup sweep deleted stale turn-*, vm-*, and .test-* directories
      for (const d of staleDirs) {
        assert.equal(existsSync(d), false, `expected stale directory to be swept on broker startup: ${d}`);
      }

      // llm.removeKey / llm.login / llm.renew / llm.checkAuth reject non-LLM vault keys
      await assert.rejects(() => harness.client.call("llm.removeKey", { providerId: "browser:sessions" }), /unsupported|unknown|provider/i);
      await assert.rejects(() => harness.client.call("llm.removeKey", { providerId: "garmin:api-key" }), /unsupported|unknown|provider/i);
      await assert.rejects(() => harness.client.call("llm.login", { providerId: "google" }), /oauth|unsupported|provider/i);
      await assert.rejects(() => harness.client.call("llm.renew", { providerId: "browser:sessions" }), /unsupported|unknown|provider/i);
      const renewOk = await harness.client.call<{ ok: boolean }>("llm.renew", { providerId: "openai" });
      assert.equal(renewOk.ok, true);
      await assert.rejects(() => harness.client.call("llm.checkAuth", { providerId: "evil:key" }), /unsupported|unknown|provider/i);

      // Vault secret ID allowlist + 16 KiB size cap + short-secret hint suppression (`F38`, `F285`)
      await assert.rejects(() => harness.client.call("vault.setSecret", { id: "bad/id..", value: "abc" }), /invalid|id/i);
      await assert.rejects(() => harness.client.call("vault.setSecret", { id: "custom:big", value: "abc" }), /invalid|id/i);
      await assert.rejects(() => harness.client.call("vault.setSecret", { id: "elevenlabs", value: "a".repeat(20_000) }), /large|size|limit/i);
      await harness.client.call("vault.setSecret", { id: "elevenlabs", value: "123456789012345" });
      const shortHint = await harness.client.call<string | null>("vault.hint", { id: "elevenlabs" });
      assert.equal(shortHint, null, "secrets shorter than 16 chars must not emit a hint");
      assert.equal(await harness.client.call<string | null>("vault.hint", { id: "custom:short" }), null, "non-allowlisted ids must not emit hints");

      // Direct mail/calendar RPCs reject invalid or prototype-property app names
      await assert.rejects(() => harness.client.call("direct.verifyMail", { app: "__proto__", host: "127.0.0.1" }), /unsupported|invalid|mail|app/i);
      await assert.rejects(() => harness.client.call("direct.verifyMail", { app: "toString", host: "127.0.0.1" }), /unsupported|invalid|mail|app/i);
      await assert.rejects(() => harness.client.call("direct.listAccounts", { app: "constructor" }), /unsupported|invalid|app/i);

      // mac.openWindow refuses unknown settings destinations (returns false)
      const openBad = await harness.client.call<boolean>("mac.openWindow", { destination: "shell" });
      assert.equal(openBad, false);

      // permissions.folders returns an array
      const folderList = await harness.client.call<unknown[]>("permissions.folders", {});
      assert.ok(Array.isArray(folderList));

      // sessions.verifyCookie rejects unknown/legacy keyless session tokens (broker-sessions check)
      const bogusStream = await harness.client.call<{ valid: boolean }>("sessions.verifyCookie", { cookieToken: "nonexistent-cookie-token" });
      assert.equal(bogusStream.valid, false);

      // vault.setFlag rejects runtime:device-id and non-boolean values
      await assert.rejects(() => harness.client.call("vault.setFlag", { key: "runtime:device-id", value: "forged" }), /flag|not allowed/i);
      await assert.rejects(() => harness.client.call("vault.setFlag", { key: "claude-code:linked", value: "yes" }), /boolean/i);
      const flagOk = await harness.client.call<{ ok: boolean }>("vault.setFlag", { key: "claude-code:linked", value: true });
      assert.equal(flagOk.ok, true);

      // Privacy: vault.resetDeviceId rotates the device id cleanly
      const resetId = await harness.client.call<{ ok: boolean }>("vault.resetDeviceId", {});
      assert.equal(resetId.ok, true);

      // Privacy: logs.clear returns cleanly
      const clearedLogs = await harness.client.call<{ ok: boolean }>("logs.clear", {});
      assert.equal(clearedLogs.ok, true);

      // mcpHttp.op rejects removed authTokenOverride (`F41`) and unenrolled endpoints (`F4`)
      await assert.rejects(
        () =>
          harness.client.call("mcpHttp.op", {
            action: "test",
            serverId: "srv_1",
            url: "https://example.com/mcp",
            authTokenOverride: "tok\r\nX-Injected: 1",
          }),
        /save the mcp connection token/i,
      );
    } finally {
      harness.close();
    }
  });

  it("never adopts top-level vault files from DATA_DIR and fails locked on keyring error even when vault.enc is absent", async () => {
    const dir = makeTemp("unswitch-bh-vault-");
    // Plant top-level vault.enc / vault.key in DATA_DIR (simulating a compromised runtime)
    writeFileSync(join(dir, "vault.enc"), "planted-vault");
    writeFileSync(join(dir, "vault.key"), "0".repeat(64));

    const vDir = vaultDir(dir);
    assert.equal(vDir, join(dir, "broker-private"));
    assert.equal(existsSync(vaultFile(dir, "vault.enc")), false, "top-level vault.enc must NEVER be adopted into broker-private");
    assert.equal(existsSync(vaultFile(dir, "vault.key")), false, "top-level vault.key must NEVER be adopted into broker-private");

    // When keyring reports an error while vault.enc does not exist yet, vault locks instead of generating a fresh key
    const failingKeyring: KeyringDriver = {
      backend: "macos-keychain",
      label: "Failing test keychain",
      available: () => true,
      loadKey: () => ({ status: "error", detail: "Keychain interaction not allowed" }),
      saveKey: () => false,
      deleteKey: () => undefined,
    };
    const vault = new EncryptedVaultStore(dir, { driver: failingKeyring, envKey: "" });
    await assert.rejects(() => vault.writeSecret("openai", "sk-test-123456"), /locked|keychain/i);
    assert.equal(vault.locked, true, "vault must transition to locked=true on keyring failure even when vault.enc does not exist");
    assert.equal(existsSync(vaultFile(dir, "vault.enc")), false, "no vault.enc may be written when keyring failed");
  });
});

describe("custom MCP servers over HTTP", { skip: process.platform === "win32" ? "Requires POSIX OS-isolated HTTP egress (macOS Seatbelt or Linux bwrap)" : false }, () => {
  /** A server that gives every client a session, and notes which ones were ended. */
  async function mcpServer(t: TestContext, list: (listing: number) => unknown) {
    const seen = { opened: 0, ended: [] as string[], listings: 0 };
    const server = createServer(async (req, res) => {
      if (req.method === "DELETE") {
        seen.ended.push(String(req.headers["mcp-session-id"]));
        res.writeHead(200).end();
        return;
      }
      if (req.method !== "POST") { res.writeHead(405).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const msg = JSON.parse(Buffer.concat(chunks).toString());
      if (!("id" in msg)) { res.writeHead(202).end(); return; }
      const headers: Record<string, string> = { "content-type": "application/json" };
      let result: unknown = {};
      if (msg.method === "initialize") {
        headers["mcp-session-id"] = `session-${++seen.opened}`;
        result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Fixture", version: "1" } };
      }
      if (msg.method === "tools/list") result = { tools: await list(++seen.listings) };
      res.writeHead(200, headers).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const { encoded, endpointKey, canonicalUrl } = encodeStoredEndpoint(`http://127.0.0.1:${address.port}/mcp`);
    const harness = startTestBroker({ dataDir: makeTemp("unswitch-bh-mcp-") });
    await harness.vault.writeSecret("mcp_endpoint:fixture", encoded);
    t.after(() => {
      harness.close();
      server.closeAllConnections();
      server.close();
    });
    const listTools = (signal?: AbortSignal) => harness.client.call<{ tools: { name: string }[] }>("mcpHttp.op",
      { action: "listTools", serverId: "fixture", url: canonicalUrl, endpointKey }, { signal });
    return { seen, listTools };
  }
  const inspect = [{ name: "inspect", inputSchema: { type: "object" } }];

  it("ends the session of a server whose list of tools is not valid", async (t) => {
    const { seen, listTools } = await mcpServer(t, () => [{ name: 7 }]);
    await assert.rejects(listTools(), /Invalid tool entry/);
    assert.deepEqual(seen.ended, ["session-1"]);
  });

  it("opens one session for calls that arrive together", async (t) => {
    const { seen, listTools } = await mcpServer(t, () => inspect);
    const answers = await Promise.all([listTools(), listTools(), listTools()]);
    assert.deepEqual(answers.map(({ tools }) => tools.map((tool) => tool.name)), [["inspect"], ["inspect"], ["inspect"]]);
    assert.deepEqual(seen, { opened: 1, ended: [], listings: 1 });
  });

  it("still answers a call that waited for one that was stopped", async (t) => {
    const listing = deferred(), stopped = deferred();
    const { seen, listTools } = await mcpServer(t, async (count) => {
      if (count === 1) {
        listing.resolve();
        await stopped.promise;
      }
      return inspect;
    });
    const controller = new AbortController();
    const first = listTools(controller.signal);
    await listing.promise;
    const second = listTools();
    controller.abort();
    await assert.rejects(first);
    assert.equal((await second).tools[0]?.name, "inspect");
    stopped.resolve();
    assert.equal(seen.opened, 2);
    assert.deepEqual(seen.ended, ["session-1"]);
  });
});
