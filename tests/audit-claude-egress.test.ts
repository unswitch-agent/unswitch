import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import assert from "node:assert/strict";
import { it } from "node:test";
import { once } from "node:events";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import tls from "node:tls";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { randomUUID, X509Certificate } from "node:crypto";
import { openClaudeEgress } from "../server/broker/claude-egress.ts";

it("binds subscription traffic to the approved provider and the run's single tool bridge", { timeout: 15_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-provider-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = path.join(root, "run");
  if (!["darwin", "linux"].includes(process.platform)) {
    await assert.rejects(() => openClaudeEgress(root, run, { action: "status" }, 1), /supported host sandbox/);
    assert.deepEqual(fs.readdirSync(root), []);
    return;
  }
  fs.mkdirSync(run);
  const bridgeToken = "ab".repeat(32);
  const dispatched: string[] = [];
  let cancelStream: (() => void) | undefined, endStream: (() => void) | undefined;
  const isCancelled = new Promise<void>(resolve => { cancelStream = resolve; });
  const fixture = http.createServer((req, res) => {
    dispatched.push(req.url!);
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" }); res.write("data: first\n\n");
      endStream = () => res.end("data: second\n\n");
    } else if (req.url === "/cancel") {
      res.writeHead(200); res.write("waiting"); res.on("close", () => cancelStream!());
    } else res.end("fixture");
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const port = (fixture.address() as AddressInfo).port;
  let allowed = true;
  const check = async () => { if (!allowed) throw new Error("Permission revoked"); };
  const gateway = await withProviderAuthority(check, () => openClaudeEgress(root, run, { action: "turn", model: "haiku", system: "", session: randomUUID(),
    tools: ["fixture"], bridgeToken }, port, async (input, init) => {
    const target = new URL(String(input));
    assert.equal(target.origin, "https://api.anthropic.com");
    return fetch(new URL(target.pathname, "http://127.0.0.1:" + port), init);
  }, data => {
    if (JSON.stringify(data).includes("synthetic-managed-value")) throw new Error("Blocked managed credential");
  }));
  const endpoint = gateway.socketPath ? { socketPath: gateway.socketPath } : { host: "127.0.0.1", port: gateway.port };
  let closed = false;
  t.after(() => { if (!closed) gateway.close(); fixture.closeAllConnections(); fixture.close(); });

  // Every authorized provider request goes to a fixture in this process. Nothing contacts an account.
  const ca = fs.readFileSync(gateway.env.NODE_EXTRA_CA_CERTS);
  assert.ok(new X509Certificate(ca).checkHost("api.anthropic.com"));
  assert.deepEqual(fs.readdirSync(run), ["provider.pem"]);
  assert.doesNotMatch(ca.toString(), /PRIVATE KEY/);
  assert.equal(fs.existsSync(path.join(root, "broker-private")), false);
  assert.deepEqual(fs.readdirSync(path.join(root, "child-work")), []);
  const url = new URL(gateway.env.HTTPS_PROXY);
  const auth = "Basic " + Buffer.from(url.username + ":" + url.password).toString("base64");

  async function connect(authority: string, credentials = auth) {
    const req = http.request({ ...endpoint, method: "CONNECT", path: authority, agent: false, headers: { "proxy-authorization": credentials } });
    const reply = once(req, "connect");
    req.end();
    const [response, socket] = await reply as [http.IncomingMessage, Socket];
    return { status: response.statusCode, socket };
  }
  for (const [authority, credentials] of [["fixture.example:443", auth], ["api.anthropic.com:443", "Basic fixture"]]) {
    const { status, socket } = await connect(authority, credentials);
    socket.destroy(); assert.equal(status, 403);
  }
  async function provider(path: string, host = "api.anthropic.com", body?: string) {
    const { status, socket } = await connect("api.anthropic.com:443");
    assert.equal(status, 200);
    const secure = tls.connect({ socket, servername: "api.anthropic.com", ca });
    await once(secure, "secureConnect");
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => secure;
    const req = http.request({ agent, host, path, method: body ? "POST" : "GET", headers: { host, "content-type": "application/json" } });
    req.end(body);
    const [res] = await once(req, "response") as [http.IncomingMessage];
    return res;
  }
  const blocked = await provider("/v1/messages", undefined, JSON.stringify({ messages: ["synthetic-managed-value"] }));
  assert.equal(blocked.statusCode, 403);
  blocked.resume();
  const mismatched = await provider("/fixture", "platform.claude.com");
  assert.equal(mismatched.statusCode, 403); mismatched.resume();
  assert.deepEqual(dispatched, []);

  const send = async (target: string) => {
    const req = http.request({ ...endpoint, agent: false, path: target, method: "POST" });
    const result = once(req, "response");
    req.end("fixture");
    const [response] = await result as [http.IncomingMessage];
    response.resume();
    return response.statusCode;
  };
  assert.equal(await send("/mcp/" + "cd".repeat(32)), 403);
  assert.equal(await send("/mcp/" + bridgeToken), 200);
  assert.deepEqual(dispatched, ["/mcp/" + bridgeToken]);

  allowed = false;
  const revoked = await provider("/queued");
  assert.equal(revoked.statusCode, 502); revoked.resume();
  assert.deepEqual(dispatched, ["/mcp/" + bridgeToken]);
  allowed = true;
  const stream = await provider("/stream");
  const [first] = await once(stream, "data");
  assert.match(first.toString(), /first/);
  const second = once(stream, "data"); endStream!();
  assert.match((await second)[0].toString(), /second/);
  const interrupted = await provider("/cancel");
  interrupted.on("error", () => {});
  gateway.close(); closed = true;
  await isCancelled;
  assert.deepEqual(dispatched.slice(1), ["/stream", "/cancel"]);
  if (gateway.socketPath) assert.equal(fs.existsSync(gateway.socketPath), false);
});

it("accepts only a complete subscription authorization URL with the provider-hosted callback", async () => {
  const { claudeSignInUrl } = await import("../server/engine/claude-code/auth.ts");
  const url = new URL("https://claude.com/cai/oauth/authorize");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", "https://platform.claude.com/oauth/code/callback");
  assert.equal(claudeSignInUrl("Open " + url), undefined);
  assert.equal(claudeSignInUrl("Open " + url + "\n"), url.href);
  assert.equal(claudeSignInUrl("Open " + url + "&redirect_uri=https://outside.example/\n"), undefined);
  url.searchParams.set("redirect_uri", "http://localhost:12345/callback");
  assert.equal(claudeSignInUrl("Open " + url + "\n"), undefined);
});

const compactLogin = "https://claude.ai/oauth/authorize?z-" + "A_b-".repeat(10) + "abc";

it("accepts the complete compact Claude link only at the exact manual authorization endpoint", async () => {
  const { claudeSignInUrl } = await import("../server/engine/claude-code/auth.ts");
  assert.equal(claudeSignInUrl("If the browser didn't open, visit:\n" + compactLogin + "\nPaste code here if prompted > "), compactLogin);
  assert.equal(claudeSignInUrl(compactLogin), undefined);
  const userInfo = new URL(compactLogin);
  userInfo.username = "fixture";
  for (const bad of [compactLogin.slice(0, -1), compactLogin + "1", compactLogin + "#fragment",
    compactLogin + "&redirect_uri=http://localhost/callback", compactLogin.replace("z-", "q-"),
    compactLogin.replace("claude.ai", "claude.ai.example"), userInfo.href,
    compactLogin.replace("/oauth/", "/other/"), compactLogin.replace("https:", "http:")]) {
    assert.equal(claudeSignInUrl(bad + "\n"), undefined);
  }
});

it("bounds Claude startup, waits for a split link and prompt, and forwards just one code before finishing", async t => {
  const { handleClaudeLogin } = await import("../server/engine/claude-code/auth.ts");
  const { registerSignInFlow, startSignIn, answerSignIn, signInState, cancelSignIn } = await import("../server/engine/signin.ts");
  const id = "fixture-split-login";
  const child = () => Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: t.mock.fn(() => true),
  });
  let cli = child();
  t.after(() => cancelSignIn(id));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  registerSignInFlow(id, { start: (update, signal, ask) => handleClaudeLogin(cli, update, signal, ask) });
  startSignIn(id);
  cli.stderr.write(compactLogin + "&other=value\nPaste code: ");
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  assert.equal(cli.kill.mock.callCount(), 1);
  assert.equal(signInState(id).status, "error");
  cli.stdout.write(compactLogin + "\nPaste code: ");
  assert.equal(signInState(id).url, undefined);

  cli = child();
  startSignIn(id);
  cli.stdout.write(compactLogin.slice(0, -2));
  assert.equal(signInState(id).status, "starting");
  cli.stdout.write(compactLogin.slice(-2) + "\n");
  cli.stderr.write("Paste code here if prompted > ");
  const { url, prompt } = signInState(id);
  assert.equal(url, compactLogin);
  assert.ok(prompt && prompt.kind === "secret");
  t.mock.timers.tick(60_000);
  assert.equal(cli.kill.mock.callCount(), 0);
  answerSignIn(id, prompt.id, " fixture-code#fixture-state ");
  answerSignIn(id, prompt.id, "duplicate");
  await Promise.resolve();
  assert.equal(cli.stdin.read().toString(), "fixture-code#fixture-state\n");
  assert.equal(signInState(id).status, "finishing");
  assert.equal(signInState(id).url, undefined);
  assert.equal(signInState(id).prompt, undefined);
  cli.emit("close", 0);
  await Promise.resolve();
  assert.equal(signInState(id).status, "done");
});

const installedCli = [process.env.UNSWITCH_TEST_CLAUDE_BIN, "/opt/homebrew/bin/claude", "/usr/local/bin/claude", "/usr/bin/claude"].find(file => file && fs.existsSync(file));
if (["darwin", "linux"].includes(process.platform) && installedCli) it("runs official sign-in through the native profile and checks a disposable code through the provider gateway", { timeout: 120_000 }, async t => {
  const { wrapClaudeCodeCommand } = await import("../server/security/process-sandbox.ts");
  const { spawnWrapped } = await import("../server/security/sandbox-platform.ts");
  const { handleClaudeLogin } = await import("../server/engine/claude-code/auth.ts");
  const { startSignIn, signInState, registerSignInFlow } = await import("../server/engine/signin.ts");
  const { providerRoutes } = await import("../server/routes/providers.ts");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-cli-fixture-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folders = Object.fromEntries(["config", "work", "tmp", "run", "home"].map(name => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { mode: 0o700 });
    return [name, dir];
  }));
  const gateway = await openClaudeEgress(root, folders.run, { action: "login" }, 1, async (input, init) => {
    const target = new URL(String(input));
    attempts.push({ host: target.host, path: target.pathname, method: init?.method });
    return fetch(new URL(target.pathname, "http://127.0.0.1:" + (fixture.address() as AddressInfo).port), init);
  });
  t.after(() => gateway.close());
  const env = { ...gateway.env, HOME: folders.home, TMPDIR: folders.tmp, CLAUDE_CONFIG_DIR: folders.config,
    PATH: "/usr/bin:/bin", BROWSER: "/usr/bin/false", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
  const invoke = (args: string[], login = false) => {
    const cmd = wrapClaudeCodeCommand(args, env, { binaryPath: installedCli, workDir: folders.work, runDir: folders.run,
      homeDir: folders.home, tmpDir: folders.tmp, claudeConfigDir: folders.config, dataDir: root, gatewayPort: gateway.port,
      gatewaySocket: gateway.socketPath, login });
    assert.equal(cmd.engine, process.platform === "darwin" ? "macos-seatbelt" : "linux-bwrap");
    const child = spawnWrapped(cmd, { cwd: folders.work, stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    return child;
  };
  const collect = async (args: string[]) => {
    const child = invoke(args);
    let output = "", error = "";
    child.stdout!.on("data", b => { output += b; });
    child.stderr!.on("data", b => { error += b; });
    await once(child, "close");
    assert.ok(output, error.slice(0, 300));
    return output;
  };
  assert.match(await collect(["--version"]), /\d+\.\d+\.\d+/);
  assert.equal(JSON.parse(await collect(["auth", "status", "--json"])).loggedIn, false);

  const marker = "disposable-fixture-code";
  const attempts: { host: string; path: string; method?: string }[] = [];
  let receivedMarker = false;
  const fixture = http.createServer((req, res) => {
    let body = "";
    req.on("data", b => { body += b; });
    req.on("end", () => {
      if (body.includes(marker)) receivedMarker = true;
      res.writeHead(400, { "content-type": "application/json" });
      res.end('{"error":"invalid_grant"}');
    });
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  t.after(() => { fixture.closeAllConnections(); fixture.close(); });
  const id = "fixture-claude-login";
  let childOutput = "";
  registerSignInFlow(id, { start: async (update, signal, ask) => {
    const child = invoke(["auth", "login"], true);
    const collect = (b: Buffer) => { childOutput += b; };
    child.stdout!.on("data", collect); child.stderr!.on("data", collect);
    await handleClaudeLogin(child, update, signal, ask);
  } });
  startSignIn(id);
  let state = signInState(id);
  for (let i = 0; i < 600 && !state.prompt && state.status !== "error"; i++) {
    await new Promise(r => setTimeout(r, 100));
    state = signInState(id);
  }
  assert.ok(state.prompt && state.url, "The real CLI must produce the manual authorization URL and prompt.");
  const url = new URL(state.url);
  if (!url.searchParams.has("redirect_uri")) assert.match(url.search, /^\?z-[A-Za-z0-9_-]{43}$/);
  else assert.equal(url.searchParams.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback");
  assert.equal(state.prompt.kind, "secret");
  const send = async (promptId: string) => providerRoutes.request("/providers/" + id + "/signin/answer", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ promptId, value: marker + "#" + (url.searchParams.get("state") ?? "fixture-state") }),
  });
  await send("stale-prompt");
  assert.equal(signInState(id).prompt?.id, state.prompt.id);
  const response = await send(state.prompt.id);
  assert.equal(response.status, 200);
  assert.ok(!(await response.text()).includes(marker));
  await t.waitFor(() => assert.equal(signInState(id).status, "error"), { timeout: 15_000 });
  assert.ok(receivedMarker, "The isolated CLI must exchange the disposable code through the trusted gateway.");
  assert.equal(signInState(id).url, undefined);
  assert.equal(signInState(id).prompt, undefined);
  assert.ok(attempts.some(req => ["api.anthropic.com", "platform.claude.com"].includes(req.host) && req.path.endsWith("/oauth/token") && req.method === "POST"));
  assert.ok(!childOutput.includes(marker), "The CLI cannot echo the submitted code.");
  assert.ok(!JSON.stringify(signInState(id)).includes(marker));
  assert.equal(JSON.parse(await collect(["auth", "status", "--json"])).loggedIn, false);
});

if (["darwin", "linux"].includes(process.platform) && installedCli) it("links a fresh private Claude profile after paste, verifies once, and signs out through the broker", { timeout: 60_000 }, async t => {
  const { Hono } = await import("hono");
  const { registerClaudeCodeProvider } = await import("../server/engine/claude-code/index.ts");
  const { isClaudeCodeLinked } = await import("../server/engine/claude-code/auth.ts");
  const { signInState, cancelSignIn } = await import("../server/engine/signin.ts");
  const { providerRoutes } = await import("../server/routes/providers.ts");
  const { sessionRoutes } = await import("../server/routes/session.ts");
  const { PORT, sameOriginOnly, sessionOnly } = await import("../server/security/gate.ts");
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const { pairTestBrowser } = await import("./helpers/signed-request.ts");
  const { claudeConfigDir } = await import("../server/broker/claude-invocation.ts");
  const { DATA_DIR } = await import("../server/store/db.ts");
  const marker = "fixture-login-code";
  const access = "synthetic-claude-access";
  const identity = {
    account: { uuid: "00000000-0000-4000-8000-000000000001", email: "fixture@example.test", email_address: "fixture@example.test", has_claude_pro: true, has_claude_max: false, display_name: "Fixture", created_at: "2026-01-01T00:00:00Z" },
    organization: { uuid: "00000000-0000-4000-8000-000000000002", organization_type: "claude_pro", billing_type: "stripe_subscription", rate_limit_tier: "default_claude_ai", name: "Fixture" },
  };
  const sent: string[] = [];
  const requests: string[] = [];
  let exchanged = false;
  const harness = startTestBroker({
    spawnPolicy: { findClaude: () => installedCli, env: { HOME: DATA_DIR, PATH: "/usr/bin:/bin", USER: "alice", SHELL: "/bin/zsh", LANG: "en_US.UTF-8" } },
    reviewPermissionForTest: async () => assert.fail("Unexpected general model permission"),
    providerFetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url.hostname + url.pathname);
      if (url.pathname.endsWith("/oauth/token")) {
        const body = await new Response(init?.body).json();
        exchanged = body.code === marker && body.redirect_uri === "https://platform.claude.com/oauth/code/callback";
        return Response.json({ ...identity, access_token: access, token_type: "Bearer", refresh_token: "synthetic-refresh",
          expires_in: 28800, scope: "user:inference user:profile user:sessions:claude_code" });
      }
      if (url.pathname.endsWith("/profile")) return Response.json(identity);
      if (url.pathname === "/v1/messages") {
        if (new Headers(init?.headers).get("authorization") !== "Bearer " + access) return new Response(null, { status: 401 });
        const body = await new Response(init?.body).json();
        sent.push(JSON.stringify(body.messages));
        const block = { type: "text", text: "ready" };
        const message = { type: "message", id: "msg_fixture_0001", model: body.model, role: "assistant",
          content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } };
        if (!body.stream) return Response.json({ ...message, content: [block], stop_reason: "end_turn" });
        const events = [
          { type: "message_start", message },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ready" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
          { type: "message_stop" },
        ];
        return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
          { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname.endsWith("/policy_limits") || url.pathname.endsWith("/settings")) return new Response(null, { status: 404 });
      return Response.json({});
    },
  });
  const id = "claude-code";
  t.after(() => { cancelSignIn(id); harness.close(); });
  registerClaudeCodeProvider();
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", providerRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, harness.broker.mintPairingToken());
  const call = async (action: string, body?: object, method = "POST") => {
    const res = await browser.request("/api/providers/claude-code/" + action,
      { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(marker) && !text.includes(access));
    return JSON.parse(text);
  };
  await call("signin");
  await t.waitFor(() => assert.ok(signInState(id).prompt || signInState(id).status === "error"), { timeout: 15_000 });
  const { prompt, url } = signInState(id);
  assert.ok(prompt && url && prompt.kind === "secret", signInState(id).error);
  const state = new URL(url).searchParams.get("state") ?? "fixture-state";
  await call("signin/answer", { promptId: prompt.id, value: marker + "#" + state });
  await t.waitFor(() => assert.ok(["done", "error"].includes(signInState(id).status)), { timeout: 15_000 });
  assert.equal(exchanged, true, requests.join(", "));
  assert.equal(signInState(id).status, "done", requests.join(", "));
  assert.equal(isClaudeCodeLinked(), true);
  assert.equal(signInState(id).url, undefined);
  const credentials = path.join(claudeConfigDir(DATA_DIR), ".credentials.json");
  assert.equal(fs.statSync(credentials).mode & 0o077, 0);
  const { result, providers } = await call("verify", { modelId: "sonnet" });
  assert.equal(result.ok, true, JSON.stringify({ result, requests }));
  assert.equal(providers.find((p: { id: string }) => p.id === id).status, "ready");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Reply with the single word: ready/);
  await assert.rejects(harness.client.spawnSandboxed({ kind: "claude-code", invocation: { action: "verify", model: "sonnet" } }), /expired/);
  const out = await call("key", undefined, "DELETE");
  assert.equal(out.providers.find((p: { id: string }) => p.id === id).status, "needs-setup");
  assert.equal(isClaudeCodeLinked(), false);
  assert.ok(!fs.existsSync(credentials) || !fs.readFileSync(credentials, "utf8").includes(access));
});
