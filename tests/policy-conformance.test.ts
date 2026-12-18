// The file-dispatch matrix and schedule registry cases live next to their real
// workers and engines in files-paths.test.ts and audit-schedules.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { browserRequestText, REQUEST_KEY_HEADER } from "../shared/brand.ts";
import { hmacHex, listenerProofFor, sha256Hex } from "./helpers/signed-request.ts";
import { buildMacProfile, SANDBOX_SIGNAL_RULES } from "../server/files/sandbox/macos.ts";
import { buildSignalMacProfile } from "../server/security/signal-sandbox.ts";
import { ALL_MAC_PROFILES, buildBrowserBuildMacProfile, buildCalendarMacProfile, buildEgressWorkerMacProfile, buildClaudeCodeMacProfile, buildComputerUseMacProfile,
  buildDesktopInputMacProfile, buildRuntimeMacProfile, buildGuestMacProfile, buildMlWorkerMacProfile, type MacProfileName } from "../server/security/process-sandbox.ts";
import { sanitizeLaunchEnvironment } from "../server/security/launch-environment.mjs";
import { resolveMasterKey } from "../server/store/keyring/index.ts";
import { models } from "../server/engine/models.ts";
import { BrowserSessions } from "../server/broker/browser-sessions.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { LauncherNonces } from "../server/security/launcher-nonce.ts";
import { loadSkillFromDir } from "../server/core/skills.ts";
import { isOutsideLink } from "../src/lib/outside-link.ts";
import { apiFetch, invalidateListenerProof } from "../src/lib/api.ts";
import { appOrigin, proveSession, openSession } from "../server/security/gate.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

process.env.NODE_ENV = "test";

const dataDir = fs.realpathSync(process.env.UNSWITCH_DATA_DIR!);
const work = path.join(dataDir, "work");
fs.mkdirSync(work, { recursive: true });
const own = path.dirname(process.execPath);

test("R6 provider discovery ignores ambient credentials and the production vault requires the OS keyring", async () => {
  const fixture: Record<string, string> = { OPENAI_API_KEY: "example-only", EXAMPLE_TOKEN: "example-only", HTTPS_PROXY: "http://fixture:example@proxy.example", LANG: "C" };
  assert.deepEqual(sanitizeLaunchEnvironment(fixture, "darwin"), ["EXAMPLE_TOKEN", "HTTPS_PROXY", "OPENAI_API_KEY"]);
  assert.deepEqual(fixture, { LANG: "C", UNSWITCH_LAUNCH_SECRET_WARNING: "1" });
  assert.throws(() => sanitizeLaunchEnvironment({ UNSWITCH_MASTER_KEY: "example" }, "darwin"), /Keychain/);
  assert.throws(() => resolveMasterKey(work, { driver: null }), /No OS keyring/);
  assert.equal(fs.existsSync(path.join(work, "broker-private/vault.key")), false);
  assert.doesNotMatch(fs.readFileSync(".env.example", "utf8"), /^\s*#?\s*\w*(API_KEY|TOKEN|SECRET|MASTER_KEY)\s*=/m);
  const prior = process.env.OPENAI_API_KEY;
  try {
    process.env.OPENAI_API_KEY = "fixture-is-not-a-provider-credential";
    assert.ok(!(await models.checkAuth("openai")), "provider registry consulted an ambient credential");
  } finally {
    if (prior === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prior;
  }
});

test("R7 all host profiles confine signals, writes and access to Keychain", () => {
  const profiles: Record<MacProfileName, string> = {
    signal: buildSignalMacProfile(own, process.execPath, work),
    guest: buildGuestMacProfile(own, process.execPath, work),
    runtime: buildRuntimeMacProfile({ dataDir }),
    files: buildMacProfile([], path.resolve("server/files/worker.mjs"), [dataDir]),
    egress: buildEgressWorkerMacProfile(path.resolve("server/egress/http-worker.mjs"), { dataDir }),
    claude: buildClaudeCodeMacProfile({ dataDir, binaryPath: process.execPath, workDir: work, gatewayPort: 41234 }),
    desktop: buildComputerUseMacProfile({ dataDir }),
    "desktop-input": buildDesktopInputMacProfile({ dataDir, binaryPath: process.execPath }),
    calendar: buildCalendarMacProfile(process.execPath, dataDir),
    ml: buildMlWorkerMacProfile({ dataDir, workerPath: process.execPath, cacheDir: work }),
    "browser-build": buildBrowserBuildMacProfile({
      dataDir,
      workDir: work,
      baseBundleDir: own,
      mke2fsPath: "/usr/sbin/mke2fs",
      debugfsPath: "/usr/sbin/debugfs",
      lz4Path: "/usr/bin/lz4",
    }),
  };
  for (const name of ALL_MAC_PROFILES) {
    const profile = profiles[name];
    for (const rule of SANDBOX_SIGNAL_RULES) assert.ok(profile.includes(rule), name);
    assert.match(profile, /com\.apple\.SecurityServer/, name);
    assert.match(profile, /\(deny (?:default\)|file-write\*\))/, name);
  }
});

if (process.platform === "darwin") test("R7 the live guest host cannot read the broker canary, signal its parent or open a TCP socket", async () => {
  const vault = path.join(dataDir, "broker-private");
  fs.mkdirSync(vault, { recursive: true });
  const canary = path.join(vault, "boundary-canary");
  fs.writeFileSync(canary, "private");
  const listener = net.createServer(socket => socket.destroy());
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  try {
    const port = (listener.address() as net.AddressInfo).port;
    const script = `const fs=require("node:fs"), net=require("node:net");
      const args=process.argv.slice(1);
      function denied(fn) { try { fn(); return false } catch(err) { return err.code==="EPERM" || err.code==="EACCES" } }
      if (!denied(()=>fs.readFileSync(args[0])) || !denied(()=>process.kill(Number(args[1]),0))) process.exit(2);
      const socket=net.connect(Number(args[2]),"127.0.0.1");
      socket.once("connect",()=>process.exit(3));
      socket.once("error",err=>process.exit(err.code==="EPERM" || err.code==="EACCES" ? 0 : 4));
    `;
    const run = spawnSync("/usr/bin/sandbox-exec", ["-p", buildGuestMacProfile(own, process.execPath, work), process.execPath,
      "--disable-sigusr1", "-e", script, canary, String(process.pid), String(port)],
      { cwd: work, env: { HOME: work, TMPDIR: work }, timeout: 8000, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  } finally { listener.close(); }
});

test("R8 the browser proves the listener before a keyed call and proves it again after a transport failure", async t => {
  const harness = startTestBroker({ dataDir });
  t.after(() => harness.close());
  const app = new Hono();
  app.post("/api/session", openSession);
  app.post("/api/session/prove", proveSession);
  const pair = await app.request("/api/session", { method: "POST", body: JSON.stringify({ k: harness.broker.mintPairingToken() }) });
  const { requestKey } = await pair.json();
  const cookie = pair.headers.get("set-cookie")!.split(";")[0];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: () => requestKey }, location: { origin: appOrigin() } } });
  t.after(() => { invalidateListenerProof(); if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  let valid = false;
  let disconnected = false;
  let proofs = 0;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (url === "/api/session/prove") {
      proofs++;
      assert.equal(headers.has(REQUEST_KEY_HEADER), false);
      if (!valid) return Response.json({ proofs: ["wrong"] });
      // A browser adds these two to a same-origin POST by itself.
      headers.set("cookie", cookie);
      headers.set("origin", appOrigin());
      return app.request(url, { ...init, headers });
    }
    assert.match(headers.get(REQUEST_KEY_HEADER) ?? "", /^[a-f0-9]{64}(\.[a-f0-9]{64}){2}$/);
    assert.ok(!headers.get(REQUEST_KEY_HEADER)!.includes(requestKey));
    calls++;
    if (disconnected) throw new Error("Connection lost");
    return Response.json({ ok: true });
  });
  await assert.rejects(apiFetch("/api/bootstrap"), /prove/);
  assert.equal(calls, 0);
  valid = true;
  await Promise.all([apiFetch("/api/bootstrap"), apiFetch("/api/events/ticket")]);
  assert.equal(proofs, 3);
  disconnected = true;
  await assert.rejects(apiFetch("/api/bootstrap"), /lost/);
  valid = false;
  await assert.rejects(apiFetch("/api/bootstrap"), /prove/);
  assert.equal(calls, 3);
});

test("R8 a proof relayed from the runtime on another port never releases the request key", async t => {
  const harness = startTestBroker({ dataDir });
  t.after(() => harness.close());
  const app = new Hono();
  app.post("/api/session", openSession);
  app.post("/api/session/prove", proveSession);
  const pair = await app.request("/api/session", { method: "POST", body: JSON.stringify({ k: harness.broker.mintPairingToken() }) });
  const { requestKey } = await pair.json();
  const cookie = pair.headers.get("set-cookie")!.split(";")[0];
  // The page was loaded from a port this runtime no longer answers on; something else holds that port now.
  const real = appOrigin(), stale = "http://localhost:1";
  const nonce = randomBytes(32).toString("hex");
  const ask = (origin?: string) => app.request("/api/session/prove", { method: "POST",
    headers: { cookie, "content-type": "application/json", ...(origin === undefined ? {} : { origin }) }, body: JSON.stringify({ nonce, version: 2 }) });

  // The listener signs for its own origin only, so the relay cannot ask for a proof naming the page's.
  for (const origin of [stale, undefined, "null", real + "/", real.replace("http:", "https:")]) {
    assert.equal((await ask(origin)).status, 400, String(origin));
  }
  const answered = await ask(real);
  assert.equal(answered.status, 200);
  const proved = (await answered.json()) as { proofs: string[]; challenge: string };
  assert.match(proved.challenge, /^[a-f0-9]{64}$/);
  assert.deepEqual(proved.proofs, [listenerProofFor(requestKey, sha256Hex(nonce + proved.challenge), real)]);
  assert.notEqual(listenerProofFor(requestKey, nonce, real), listenerProofFor(requestKey, nonce, stale));

  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: { getItem: () => requestKey }, location: { origin: stale } } });
  t.after(() => { invalidateListenerProof(); if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); });
  invalidateListenerProof();
  let relayed = 0;
  let keyed = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (url !== "/api/session/prove") { keyed++; return Response.json({ ok: true }); }
    assert.equal(headers.has(REQUEST_KEY_HEADER), false);
    relayed++;
    // The relay forwards the page's cookie and challenge, naming the one origin the real listener accepts.
    headers.set("cookie", cookie);
    headers.set("origin", real);
    const reply = await app.request(url, { ...init, headers });
    assert.equal(reply.status, 200);
    return reply;
  });
  await assert.rejects(apiFetch("/api/bootstrap"), /prove/);
  await assert.rejects(apiFetch("/api/events/ticket"), /prove/);
  assert.equal(relayed, 2);
  assert.equal(keyed, 0);
});

test("R8 the broker signs a listener proof for a loopback page origin only, and differently for each", () => {
  const sessions = new BrowserSessions(new EncryptedVaultStore(fs.mkdtempSync(path.join(dataDir, "session-proof-"))));
  const paired = sessions.exchangePairingToken(sessions.mintPairingToken(), "Fixture browser", "http://localhost:8787");
  assert.ok(paired.ok);
  const pairedIp = sessions.exchangePairingToken(sessions.mintPairingToken(), "Fixture IP browser", "http://127.0.0.1:8787");
  assert.ok(pairedIp.ok);
  const nonce = randomBytes(32).toString("hex");
  const here = sessions.listenerProof(paired.rawToken, nonce, "http://localhost:8787");
  assert.equal(here, listenerProofFor(paired.requestKey, nonce, "http://localhost:8787"));
  // Origin-pinned sessions must refuse cross-port and cross-host proofs.
  assert.equal(sessions.listenerProof(paired.rawToken, nonce, "http://localhost:8788"), null);
  assert.equal(sessions.listenerProof(paired.rawToken, nonce, "http://127.0.0.1:8787"), null);
  const ipProof = sessions.listenerProof(pairedIp.rawToken, nonce, "http://127.0.0.1:8787");
  assert.equal(ipProof, listenerProofFor(pairedIp.requestKey, nonce, "http://127.0.0.1:8787"));
  assert.notEqual(here, ipProof);
  for (const origin of ["", "null", "localhost:8787", "https://localhost:8787", "http://localhost", "http://localhost:8787/", "http://localhost:08787",
    "http://localhost:8787@outside.example", "http://outside.example:8787", "http://LOCALHOST:8787"]) {
    assert.equal(sessions.listenerProof(paired.rawToken, nonce, origin), null, origin);
  }
  assert.equal(sessions.listenerProof(randomBytes(32).toString("hex"), nonce, "http://localhost:8787"), null);
});

test("the session limit evicts the least recently used browser and reset invalidates outstanding invitations", t => {
  const vault = new EncryptedVaultStore(fs.mkdtempSync(path.join(dataDir, "session-limit-")));
  const sessions = new BrowserSessions(vault);
  let now = Date.now();
  t.mock.method(Date, "now", () => now++);
  const pairOrigin = "http://127.0.0.1:8787";
  function pair() {
    const result = sessions.exchangePairingToken(sessions.mintPairingToken(), "Fixture browser", pairOrigin);
    assert.ok(result.ok);
    return result;
  }
  const active = pair();
  const idle = pair();
  for (let i = 2; i < 24; i++) pair();
  now += 16 * 60_000;
  const { challenge } = sessions.issueChallenge([active.rawToken], randomBytes(32).toString("hex"), pairOrigin)!;
  const digest = sha256Hex("");
  const mac = hmacHex(sha256Hex(active.requestKey), browserRequestText(challenge, pairOrigin, "GET", "/api/bootstrap", digest));
  assert.equal(sessions.verifyRequest(active.rawToken, challenge, pairOrigin, "GET", "/api/bootstrap", digest, mac).valid, true);
  const issuedByIdle = sessions.mintPairingToken(60_000, sessions.listSessions(idle.rawToken).find(s => s.current)!.id);
  const issuedByActive = sessions.mintPairingToken(60_000, sessions.listSessions(active.rawToken).find(s => s.current)!.id);
  pair();
  assert.equal(sessions.exchangePairingToken(issuedByIdle, "Expired delegation", pairOrigin).ok, false);
  assert.equal(sessions.exchangePairingToken(issuedByActive, "Current delegation", pairOrigin).ok, true);
  assert.ok(sessions.verifyCookie(active.rawToken).valid);
  assert.equal(sessions.verifyCookie(idle.rawToken).valid, false);
  const invitation = sessions.mintPairingToken();
  sessions.clearPairingTokens();
  assert.equal(sessions.exchangePairingToken(invitation, "Late browser", pairOrigin).ok, false);
  assert.ok(sessions.verifyCookie(active.rawToken).valid);
});

test("launcher nonces expire even with a valid authenticator, and previously accepted ones cannot be replayed", () => {
  const nonce = (time: number) => time.toString(16).padStart(12, "0") + randomBytes(24).toString("hex");
  const now = Date.now(), nonces = new LauncherNonces(), fresh = nonce(now);
  assert.equal(nonces.accept(nonce(now - 60_001), now), false);
  assert.equal(nonces.accept(nonce(now + 5_001), now), false);
  assert.equal(nonces.accept(fresh, now), true);
  assert.equal(nonces.accept(fresh, now), false);
});

test("shared link policy rejects local aliases in chat and notes, and only built-in skills can enable themselves", () => {
  for (const host of ["localhost.", "sub.localhost.", "[::]", "[::1]", "[::ffff:127.0.0.2]", "[::ffff:7f00:1]", "127.1"]) {
    assert.equal(isOutsideLink("http://" + host + "/api"), false, host);
  }
  assert.equal(isOutsideLink("https://example.com"), true);
  fs.writeFileSync(path.join(work, "SKILL.md"), "---\nid: example\nname: Test\ndescription: Test\ndefaultEnabled: true\n---\nDo the task.\n");
  assert.equal(loadSkillFromDir(work, "example", "user")?.defaultEnabled, false);
  assert.equal(loadSkillFromDir(work, "example", "built-in")?.defaultEnabled, true);
});
