import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Hono } from "hono";
import { browserRequestText, listenerProofText, REQUEST_KEY_HEADER } from "../shared/brand.ts";
import type { TestBrokerHarness } from "./helpers/broker-harness.ts";
import { pairTestBrowser } from "./helpers/signed-request.ts";

const tempDir = mkdtempSync(join(tmpdir(), "unswitch-gate-test-"));
process.env.UNSWITCH_DATA_DIR = tempDir;
process.env.NODE_ENV = "test";

type GateModule = typeof import("../server/security/gate.ts");
let gate: GateModule;
let harness: TestBrokerHarness;
let startTestBrokerFn: typeof import("./helpers/broker-harness.ts").startTestBroker;
let app: Hono;
let hostHeader: string;
let originHeader: string;
let launchKey: string;

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmacHex = (key: string, msg: string) => createHmac("sha256", key).update(msg).digest("hex");

before(async () => {
  ({ startTestBroker: startTestBrokerFn } = await import("./helpers/broker-harness.ts"));
  harness = startTestBrokerFn({ dataDir: tempDir });
  gate = await import("../server/security/gate.ts");
  hostHeader = `127.0.0.1:${gate.PORT}`;
  originHeader = `http://${hostHeader}`;
  launchKey = harness.broker.mintPairingToken();

  const { sessionRoutes } = await import("../server/routes/session.ts");

  app = new Hono();
  app.use("/api/*", gate.sameOriginOnly);
  app.use("/api/*", gate.sessionOnly);
  app.route("/api", sessionRoutes);
  app.get("/api/protected", (c) => c.json({ secret: 42 }));
  app.post("/api/mutate", (c) => c.json({ mutated: true }));
  app.get("/api/artifacts/:id/audio", (c) => c.json({ audio: true }));
  app.get("/api/artifacts/:id", (c) => c.json({ artifact: true }));

  app.use("/internal/*", gate.noBrowsers);
  app.post("/internal/mcp", (c) => c.json({ ok: true }));
  app.post("/internal/launcher-pair", gate.handleLauncherPair);
});

after(() => {
  harness?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const redeem = (k: string) =>
  app.request(`http://${hostHeader}/api/session`, {
    method: "POST",
    headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
    body: JSON.stringify({ k }),
  });

/** The request key each paired browser was handed, by its cookie pair. A real page keeps it in localStorage. */
const requestKeys = new Map<string, string>();

/** Records the request key from a pairing response and returns the browser's `name=value` cookie pair. */
async function paired(res: Response): Promise<string> {
  const cookiePair = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const { requestKey } = (await res.clone().json()) as { requestKey?: string };
  assert.match(requestKey ?? "", /^[a-f0-9]{64}$/, "pairing hands the page a request key");
  requestKeys.set(cookiePair, requestKey as string);
  return cookiePair;
}

/** Signs a request using the real v2 `/api/session/prove` + per-request `challenge.digest.mac` protocol. */
async function signWith(
  cookieHeader: string,
  method: string,
  path: string,
  body = "",
  keyOverride?: string,
): Promise<{ cookie: string; [REQUEST_KEY_HEADER]: string }> {
  const key = keyOverride ?? requestKeys.get(cookieHeader) ?? "";
  const nonce = randomBytes(32).toString("hex");
  const proveRes = await app.request(`${originHeader}/api/session/prove`, {
    method: "POST",
    headers: { host: hostHeader, origin: originHeader, cookie: cookieHeader, "content-type": "application/json" },
    body: JSON.stringify({ nonce, version: 2 }),
  });
  if (proveRes.status !== 200) {
    return { cookie: cookieHeader, [REQUEST_KEY_HEADER]: `${"0".repeat(64)}.${sha256Hex(body)}.${"0".repeat(64)}` };
  }
  const { proofs, challenge } = (await proveRes.json()) as { proofs: string[]; challenge: string };
  const keyHash = sha256Hex(key);
  if (!keyOverride) {
    const combined = sha256Hex(nonce + challenge);
    assert.ok(proofs.includes(hmacHex(keyHash, listenerProofText(combined, originHeader))));
  }
  const url = new URL(path.startsWith("http") ? path : `${originHeader}${path}`);
  const target = `${url.pathname}${url.search}`;
  const digest = sha256Hex(body);
  const mac = hmacHex(keyHash, browserRequestText(challenge, originHeader, method.toUpperCase(), target, digest));
  return { cookie: cookieHeader, [REQUEST_KEY_HEADER]: `${challenge}.${digest}.${mac}` };
}

async function signedRequest(
  cookiePair: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; cookieHeader?: string; keyOverride?: string } = {},
) {
  const method = (init.method ?? "GET").toUpperCase();
  const body = init.body ?? "";
  const auth = await signWith(init.cookieHeader ?? cookiePair, method, path, body, init.keyOverride);
  return app.request(`http://${hostHeader}${path}`, {
    method,
    headers: { host: hostHeader, ...auth, ...init.headers },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

/** Pairs a new browser and returns its `name=value` cookie pair. */
async function pairBrowser(): Promise<string> {
  const res = await redeem(harness.broker.mintPairingToken());
  assert.equal(res.status, 200);
  return paired(res);
}

// Runs under the tsx CLI in a child process, the way the Mac launcher starts the broker/runtime. It knows
// the launcher secret only if takeLauncherSecret() read it from standard input and handed it to the broker.
const LAUNCHER_STDIN_CHILD = `
import { fstatSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

process.env.NODE_ENV = "test";
const [repo, nonce, proof] = process.argv.slice(2);
const stdin = fstatSync(0).isFIFO() ? "fifo" : "other";
const { takeLauncherSecret } = await import(pathToFileURL(repo + "/server/security/secret-pipe.ts").href);
const { startTestBroker } = await import(pathToFileURL(repo + "/tests/helpers/broker-harness.ts").href);
const launcherSecret = takeLauncherSecret();
const harness = startTestBroker({ dataDir: process.env.UNSWITCH_DATA_DIR, launcherSecret });
const gate = await import(pathToFileURL(repo + "/server/security/gate.ts").href);
const { Hono } = createRequire(repo + "/package.json")("hono");
const app = new Hono();
app.post("/internal/launcher-pair", gate.handleLauncherPair);
const host = "127.0.0.1:" + gate.PORT;
const res = await app.request("http://" + host + "/internal/launcher-pair", {
  method: "POST",
  headers: { host, "content-type": "application/json" },
  body: JSON.stringify({ nonce, proof, mint: false }),
});
const reply = await res.json();
harness.close();
console.log(JSON.stringify({ status: res.status, proof: reply.proof ?? null, stdin, flag: process.env.UNSWITCH_LAUNCHER_SECRET_STDIN ?? null }));
`;

describe("runtime security gate", () => {
  it("blocks untrusted Host and Origin headers (DNS rebinding / CSRF)", async () => {
    const badHost = await app.request("http://evil.example/api/session", { headers: { host: "evil.example" } });
    assert.equal(badHost.status, 403);

    const badOrigin = await app.request(`http://${hostHeader}/api/session`, {
      headers: { host: hostHeader, origin: "https://attacker.example" },
    });
    assert.equal(badOrigin.status, 403);

    const crossSite = await app.request(`http://${hostHeader}/api/session`, {
      headers: { host: hostHeader, "sec-fetch-site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);
  });

  it("allows /api/session without session cookie and requires cookie on /api/health and protected routes", async () => {
    const sessionCheck = await app.request(`http://${hostHeader}/api/session`, { headers: { host: hostHeader } });
    assert.equal(sessionCheck.status, 200);

    // Unused /api/health route is no longer exempt from sessionOnly (`F232`).
    const health = await app.request(`http://${hostHeader}/api/health`, { headers: { host: hostHeader } });
    assert.equal(health.status, 401);

    const blocked = await app.request(`http://${hostHeader}/api/protected`, { headers: { host: hostHeader } });
    assert.equal(blocked.status, 401);
  });

  it("exchanges the launch key for an HttpOnly SameSite=Strict cookie and enforces v2 per-request HMAC proofs", async () => {
    const wrong = await app.request(`http://${hostHeader}/api/session`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
      body: JSON.stringify({ k: "0".repeat(64) }),
    });
    assert.equal(wrong.status, 401);

    const ok = await app.request(`http://${hostHeader}/api/session`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
      body: JSON.stringify({ k: launchKey }),
    });
    assert.equal(ok.status, 200);
    const setCookie = ok.headers.get("set-cookie") ?? "";
    assert.match(setCookie, new RegExp(`^${gate.COOKIE_NAME}=`));
    assert.match(setCookie, /_\d+=/, "Cookie name must be port-scoped");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = await paired(ok);
    assert.equal(cookiePair, setCookie.split(";")[0]);

    // Pairing link token must be single-use: replaying the same launch key must fail with 401.
    const replay = await app.request(`http://${hostHeader}/api/session`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
      body: JSON.stringify({ k: launchKey }),
    });
    assert.equal(replay.status, 401);

    // Raw requestKey (without v2 challenge-response proof) and v1 /api/session/prove are rejected.
    const rawKeyRejected = await app.request(`http://${hostHeader}/api/protected`, {
      headers: { host: hostHeader, cookie: cookiePair, [REQUEST_KEY_HEADER]: requestKeys.get(cookiePair) ?? "" },
    });
    assert.equal(rawKeyRejected.status, 401, "raw requestKey header must never be accepted");

    const v1Prove = await app.request(`${originHeader}/api/session/prove`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader, cookie: cookiePair, "content-type": "application/json" },
      body: JSON.stringify({ nonce: randomBytes(32).toString("hex") }),
    });
    assert.equal(v1Prove.status, 400, "v1 /api/session/prove without version: 2 must be rejected");

    // Signed v2 request succeeds, and replaying the exact same single-use signature fails.
    const authOnce = await signWith(cookiePair, "GET", "/api/protected");
    const authed = await app.request(`http://${hostHeader}/api/protected`, {
      headers: { host: hostHeader, ...authOnce },
    });
    assert.equal(authed.status, 200);
    const replayedSig = await app.request(`http://${hostHeader}/api/protected`, {
      headers: { host: hostHeader, ...authOnce },
    });
    assert.equal(replayedSig.status, 401, "single-use v2 challenge cannot be replayed");

    // The cookie on its own opens nothing: this is what another local program that was handed the
    // cookie could send. It needs a valid v2 signature too, and a wrong or forged header is no better.
    const cookieOnly = async (headers: Record<string, string> = {}, method = "GET", path = "/api/protected") =>
      (await app.request(`http://${hostHeader}${path}`, { method, headers: { host: hostHeader, cookie: cookiePair, ...headers } })).status;
    assert.equal(await cookieOnly(), 401, "a replayed cookie with no request key is refused");
    assert.equal(await cookieOnly({ [REQUEST_KEY_HEADER]: "0".repeat(64) }), 401);
    assert.equal(await cookieOnly({ [REQUEST_KEY_HEADER]: "not-a-key" }), 401);
    assert.equal(await cookieOnly({ origin: originHeader, "sec-fetch-site": "same-origin" }), 401, "headers anyone can forge do not stand in for the key");
    assert.equal(await cookieOnly({}, "POST", "/api/mutate"), 401, "and it cannot change anything");
    const probe = await app.request(`http://${hostHeader}/api/session`, { headers: { host: hostHeader, cookie: cookiePair } });
    assert.deepEqual(await probe.json(), { ok: false }, "the page is told it is not signed in, so it asks to be paired");
    assert.deepEqual(await (await signedRequest(cookiePair, "/api/session")).json(), { ok: true });

    // Pair a second browser session via /api/session/pair, verify distinct cookies, revoke others, then logout.
    const pairRes = await signedRequest(cookiePair, "/api/session/pair", {
      method: "POST",
      headers: { origin: originHeader, "content-type": "application/json" },
      body: JSON.stringify({ target: "local" }),
    });
    assert.equal(pairRes.status, 200);
    const { url: pairUrl } = (await pairRes.json()) as { url: string };
    const secondKey = new URL(pairUrl).hash.replace(/^#k=/, "");
    const ok2 = await app.request(`http://${hostHeader}/api/session`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
      body: JSON.stringify({ k: secondKey }),
    });
    assert.equal(ok2.status, 200);
    const cookiePair2 = await paired(ok2);
    assert.notEqual(cookiePair2, cookiePair, "Each browser must get a distinct session token");
    // A key from one browser does not open another browser's session.
    assert.equal(
      (await signedRequest(cookiePair, "/api/protected", { keyOverride: requestKeys.get(cookiePair2) ?? "" })).status,
      401,
    );

    // Removed unused GET /api/sessions route returns 404 (`F232`) and dead broker sessions.list RPC is removed.
    assert.equal((await signedRequest(cookiePair, "/api/sessions")).status, 404);
    await assert.rejects(
      () => harness.client.call("sessions.list", { cookieToken: cookiePair.split("=")[1] }),
      /Unknown broker method/,
    );
    assert.equal((await signedRequest(cookiePair2, "/api/protected")).status, 200);

    const revokeRes = await signedRequest(cookiePair, "/api/session/revoke-others", {
      method: "POST",
      headers: { origin: originHeader, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(revokeRes.status, 200);
    // Second browser is now revoked while first stays active.
    assert.equal((await signedRequest(cookiePair2, "/api/protected")).status, 401);
    assert.equal((await signedRequest(cookiePair, "/api/protected")).status, 200);

    // The session store must live inside the encrypted vault, never in a plaintext file.
    assert.equal(existsSync(join(tempDir, "broker-private", "vault.enc")), true);
    assert.equal(existsSync(join(tempDir, "session-secret")), false);

    // Non-JSON mutation must be rejected with 415.
    const formPost = await signedRequest(cookiePair, "/api/mutate", {
      method: "POST",
      headers: { origin: originHeader, "content-type": "application/x-www-form-urlencoded", "content-length": "3" },
      body: "a=1",
    });
    assert.equal(formPost.status, 415);

    // Logging out invalidates the current browser session.
    const logoutRes = await signedRequest(cookiePair, "/api/session/logout", {
      method: "POST",
      headers: { origin: originHeader, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(logoutRes.status, 200);
    assert.equal((await signedRequest(cookiePair, "/api/protected")).status, 401);
  });

  it("opens the paired browser origin on the Fast-Forward hotkey and reuses its session", async (t) => {
    const { focusUnswitchWindow } = await import("../plugins/fastforward/observer-bridge.ts");
    const { macWindowAddress } = await import("../server/broker/mac-ui.ts");
    const prevPlatform = process.env.UNSWITCH_HOST_PLATFORM;
    t.after(() => {
      if (prevPlatform === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
      else process.env.UNSWITCH_HOST_PLATFORM = prevPlatform;
    });

    const browser = await pairTestBrowser(app, gate.appOrigin(), harness.broker.mintPairingToken());

    process.env.UNSWITCH_HOST_PLATFORM = "darwin";
    const open = t.mock.method(harness.client, "call", async () => true);
    focusUnswitchWindow();
    open.mock.restore();
    assert.equal(open.mock.callCount(), 1);
    const [method, params] = open.mock.calls[0].arguments;
    assert.equal(method, "mac.openWindow");
    const address = macWindowAddress(params?.destination);
    assert.equal(address, browser.origin + "/");

    const session = await browser.request(new URL("/api/session", address).href);
    assert.deepEqual(await session.json(), { ok: true });

    process.env.UNSWITCH_HOST_PLATFORM = "win32";
    const winOpen = t.mock.method(harness.client, "call", async () => ({ focused: true }));
    focusUnswitchWindow();
    winOpen.mock.restore();
    assert.equal(winOpen.mock.callCount(), 1);
    assert.equal(winOpen.mock.calls[0].arguments[0], "agentDesktop.focusApp");
  });

  it("authenticates packaged Mac launcher pairing via HMAC-SHA256 with anti-replay nonces", async () => {
    const secret = randomBytes(32).toString("hex");
    const launcherHarness = startTestBrokerFn({ dataDir: tempDir, launcherSecret: secret });
    try {
      const nonce = Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex");
      const badProof = "0".repeat(64);
      const denied = await app.request(`http://${hostHeader}/internal/launcher-pair`, {
        method: "POST",
        headers: { host: hostHeader, "content-type": "application/json" },
        body: JSON.stringify({ nonce, proof: badProof }),
      });
      assert.equal(denied.status, 401);

      const goodProof = createHmac("sha256", secret).update(`pair:${nonce}`).digest("hex");
      const ok = await app.request(`http://${hostHeader}/internal/launcher-pair`, {
        method: "POST",
        headers: { host: hostHeader, "content-type": "application/json" },
        body: JSON.stringify({ nonce, proof: goodProof }),
      });
      assert.equal(ok.status, 200);
      const body = (await ok.json()) as { ok: boolean; token: string; proof: string };
      assert.equal(body.ok, true);
      assert.match(body.token, /^[a-f0-9]{64}$/);
      assert.equal(body.proof, createHmac("sha256", secret).update(`reply:${nonce}:${body.token}`).digest("hex"));

      // Replaying the same nonce is rejected.
      const replay = await app.request(`http://${hostHeader}/internal/launcher-pair`, {
        method: "POST",
        headers: { host: hostHeader, "content-type": "application/json" },
        body: JSON.stringify({ nonce, proof: goodProof }),
      });
      assert.equal(replay.status, 401);

      // The minted token exchanges cleanly for a session cookie.
      const exchanged = await app.request(`http://${hostHeader}/api/session`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
        body: JSON.stringify({ k: body.token }),
      });
      assert.equal(exchanged.status, 200);
    } finally {
      launcherHarness.close();
    }
  });

  it("rejects browser headers on internal non-browser endpoints", async () => {
    const cli = await app.request(`http://${hostHeader}/internal/mcp`, {
      method: "POST",
      headers: { host: hostHeader },
    });
    assert.equal(cli.status, 200);

    const browser = await app.request(`http://${hostHeader}/internal/mcp`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader },
    });
    assert.equal(browser.status, 403);
  });

  it("reads exactly one bounded line as the launcher secret", async () => {
    const { readSecretLine } = await import("../server/security/secret-pipe.ts");
    const hex64 = /^[a-f0-9]{64}$/;
    const file = join(tempDir, "launcher-secret-line");
    const readFrom = (contents: string, check: (fd: number) => void) => {
      writeFileSync(file, contents);
      const fd = openSync(file, "r");
      try {
        check(fd);
      } finally {
        closeSync(fd);
      }
    };
    const rest = Buffer.alloc(8192);

    const secret = randomBytes(32).toString("hex");
    readFrom(`${secret}\nNEXT`, (fd) => {
      assert.equal(readSecretLine(fd, hex64), secret);
      assert.equal(rest.subarray(0, readSync(fd, rest, 0, rest.length, null)).toString(), "NEXT", "nothing after the newline may be consumed");
    });
    readFrom(secret, (fd) => assert.equal(readSecretLine(fd, hex64), secret, "end-of-file also ends the line"));
    readFrom("not-a-secret\n", (fd) => assert.equal(readSecretLine(fd, hex64), null));
    readFrom("", (fd) => assert.equal(readSecretLine(fd, hex64), null));
    // A line with no end is given up on after a fixed number of bytes instead of being read to the end.
    readFrom("a".repeat(4096), (fd) => {
      assert.equal(readSecretLine(fd, hex64), null);
      assert.equal(readSync(fd, rest, 0, rest.length, null), 4096 - 256);
    });
  });

  it(
    "takes the launcher secret from an inherited pipe through the tsx CLI, without waiting for end-of-file",
    { skip: process.platform === "win32", timeout: 60_000 },
    async () => {
      const secret = randomBytes(32).toString("hex");
      const nonce = Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex");
      const proof = createHmac("sha256", secret).update(`check:${nonce}`).digest("hex");
      const childDir = mkdtempSync(join(tmpdir(), "unswitch-gate-child-"));
      const script = join(childDir, "launcher-stdin-child.mts");
      const fifo = join(childDir, "stdin.fifo");
      writeFileSync(script, LAUNCHER_STDIN_CHILD);
      execFileSync("mkfifo", [fifo]);
      // Opened for reading and writing, so a write end stays open for the whole run: the child never
      // sees end-of-file, like the runtime of a launcher that forgot to close its end of the pipe.
      const fd = openSync(fifo, constants.O_RDWR);
      // Its own process group, so the wrapper and the runtime behind it can be cleaned up together.
      const child = spawn(process.execPath, [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), script, process.cwd(), nonce, proof], {
        env: { ...process.env, UNSWITCH_DATA_DIR: childDir, UNSWITCH_LAUNCHER_SECRET_STDIN: "1" },
        stdio: [fd, "pipe", "pipe"],
        detached: true,
      });
      try {
        writeSync(fd, `${secret}\n`);
        let out = "";
        let err = "";
        child.stdout?.on("data", (chunk) => (out += chunk));
        child.stderr?.on("data", (chunk) => (err += chunk));
        const code = await new Promise<number | string | null>((resolve) => {
          const timer = setTimeout(() => resolve("still waiting on standard input after 30 seconds"), 30_000);
          child.on("close", (exitCode) => {
            clearTimeout(timer);
            resolve(exitCode);
          });
        });
        assert.equal(code, 0, err);
        const reply = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as { status: number; proof: string | null; stdin: string; flag: string | null };
        assert.equal(reply.stdin, "fifo");
        assert.equal(reply.status, 200, "the runtime must know the secret that was written to its standard input");
        assert.equal(reply.proof, createHmac("sha256", secret).update(`ok:${nonce}`).digest("hex"));
        assert.equal(reply.flag, null, "the flag variable is removed once the line has been read");
      } finally {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group has already exited.
        }
        closeSync(fd);
        rmSync(childDir, { recursive: true, force: true });
      }
    },
  );

  it("answers 503 without spending the pairing token while the vault is locked", async () => {
    const key = harness.broker.mintPairingToken();

    Object.defineProperty(harness.vault, "locked", { configurable: true, get: () => true });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const refused = await redeem(key);
        assert.equal(refused.status, 503);
        assert.equal(refused.headers.get("set-cookie"), null);
        const body = (await refused.json()) as { error: string; code: string };
        assert.equal(body.code, "vault-locked");
        assert.match(body.error, /could not unlock its encrypted vault/);
        assert.match(body.error, /Unlock your system keychain, then restart/);
        assert.match(body.error, /vault file has not been changed/);
      }
    } finally {
      delete (harness.vault as { locked?: boolean }).locked;
    }
    assert.equal(harness.vault.locked, false);

    // The same token still pairs once the vault can be written.
    const ok = await redeem(key);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("set-cookie") ?? "", new RegExp(`^${gate.COOKIE_NAME}=[a-f0-9]{64};`));
  });

  it("refuses mutations that the browser marks as a navigation, even with no body", async () => {
    const cookie = await pairBrowser();
    const send = (method: string, path: string, headers: Record<string, string>) =>
      signedRequest(cookie, path, { method, headers });
    const sameOrigin = { origin: originHeader, "sec-fetch-site": "same-origin" };

    // An HTML form posted from the app's own origin: same-origin, but a navigation.
    const form = { ...sameOrigin, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1" };
    assert.equal((await send("POST", "/api/mutate", form)).status, 403);
    assert.equal((await send("POST", "/api/session/logout", form)).status, 403);
    assert.equal((await send("GET", "/api/protected", {})).status, 200, "the refused logout left the session alone");
    // A form aimed at a frame is still a navigation; either header alone is enough.
    assert.equal((await send("POST", "/api/mutate", { ...sameOrigin, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" })).status, 403);
    assert.equal((await send("DELETE", "/api/mutate", { ...sameOrigin, "sec-fetch-dest": "document" })).status, 403);

    // The app's own fetch calls, clients that are not browsers, and page loads are unaffected.
    assert.equal((await send("POST", "/api/mutate", { ...sameOrigin, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" })).status, 200);
    assert.equal((await send("POST", "/api/mutate", {})).status, 200);
    assert.equal((await send("GET", "/api/protected", { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })).status, 200);
  });

  it("closes an established stream on revocation and binds its ticket to the issuing browser", async () => {
    const first = await pairBrowser(), second = await pairBrowser();
    const post = (path: string, cookie: string) =>
      signedRequest(cookie, path, {
        method: "POST",
        headers: { origin: originHeader, "content-type": "application/json" },
        body: "{}",
      });
    const ticket = async (cookie: string) => ((await (await post("/api/events/ticket", cookie)).json()) as { ticket: string }).ticket;
    const stream = (t: string, cookie: string) => app.request(originHeader + "/api/events?ticket=" + t, { headers: { host: hostHeader, cookie } });
    assert.equal((await stream(await ticket(first), second)).status, 401);
    const response = await stream(await ticket(second), second);
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /hello/);
    assert.equal((await post("/api/session/revoke-others", first)).status, 200);
    assert.equal((await reader.read()).done, true);
    assert.equal((await post("/api/events/ticket", second)).status, 401);
    assert.equal((await post("/api/events/ticket", first)).status, 200);
  });

  it("frees the place of a stream whose tab stopped reading", async () => {
    const { emit, LOCAL_USER } = await import("../server/store/db.ts");
    const cookie = await pairBrowser();
    const post = (path: string) => signedRequest(cookie, path, {
      method: "POST", headers: { origin: originHeader, "content-type": "application/json" }, body: "{}" });
    const { ticket } = (await (await post("/api/events/ticket")).json()) as { ticket: string };
    const before = gate.activeStreamCount().total;
    const response = await app.request(`${originHeader}/api/events?ticket=${ticket}`, { headers: { host: hostHeader, cookie } });
    assert.equal(response.status, 200);
    assert.equal(gate.activeStreamCount().total, before + 1);
    // Nothing reads the response, so the stream is stuck on one of the first events while the others arrive.
    for (const count of [5, 510]) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (let n = 0; n < count; n++) emit(LOCAL_USER, { type: "notes.changed", path: `Note ${n}.md` });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(gate.activeStreamCount().total, before);
    assert.ok(response.body, "the tab still holds its connection");
  });

  it("opens the event stream only with a one-time ticket, and lets generated audio through on its ticket", async () => {
    const cookie = await pairBrowser();
    // The same gate in front of plain stand-in routes, so no real event stream is left open by the test.
    const { Hono } = await import("hono");
    const mini = new Hono();
    mini.use("/api/*", gate.sameOriginOnly);
    mini.use("/api/*", gate.sessionOnly);
    mini.get("/api/*", (c) => c.json({ ok: true }));
    const get = async (path: string, headers: Record<string, string> = {}) =>
      (await mini.request(`http://${hostHeader}${path}`, { headers: { host: hostHeader, ...headers } })).status;

    // An EventSource cannot send the key. The cookie alone does not open the stream; a ticket does, once.
    assert.equal(await get("/api/events", { cookie }), 401);
    assert.equal(await get(`/api/events?ticket=${"0".repeat(64)}`, { cookie }), 401);
    const ticket = gate.mintStreamTicket(cookie.split("=")[1]);
    assert.equal(await get(`/api/events?ticket=${ticket}`), 401, "a ticket without the cookie is not enough");
    const second = gate.mintStreamTicket(cookie.split("=")[1]);
    const head = await mini.request(`${originHeader}/api/events?ticket=${second}`, { method: "HEAD", headers: { host: hostHeader, cookie } });
    assert.equal(head.status, 405);
    assert.equal(head.headers.get("allow"), "GET");
    assert.equal(await get(`/api/events?ticket=${second}`, { cookie }), 200);
    assert.equal(await get(`/api/events?ticket=${second}`, { cookie }), 401, "a ticket works once");
    assert.equal(await get(`/api/events?ticket=${ticket}`, { cookie }), 401, "and trying one without the cookie spends it");
    // The ticket is only for the stream.
    assert.equal(await get(`/api/protected?ticket=${gate.mintStreamTicket(cookie.split("=")[1])}`, { cookie }), 401);

    // An <audio> element cannot send the key either; it uses an artifact- and session-bound ticket.
    assert.equal(await get("/api/artifacts/art_1/audio", { cookie }), 401, "cookie alone no longer opens audio artifacts");
    assert.equal(await get("/api/artifacts/art_1/audio"), 401);
    assert.equal(await get("/api/artifacts/%zz/audio"), 400);
    const audioTicket = gate.mintAudioTicket(cookie.split("=")[1], "art_1");
    assert.equal(await get(`/api/artifacts/art_1/audio?ticket=${audioTicket}`, { cookie }), 200);
    assert.equal(await get(`/api/artifacts/art_1/audio?ticket=${audioTicket}`, { cookie }), 200, "reusable for HTTP Range requests within TTL");
    assert.equal(await get(`/api/artifacts/art_2/audio?ticket=${audioTicket}`, { cookie }), 401, "bound to the exact artifact id");
    assert.equal(await get(`/api/artifacts/art_1/audio?ticket=${audioTicket}`), 401, "bound to the issuing session cookie");
    assert.equal(await get("/api/artifacts/art_1", { cookie }), 401, "nothing beside it does");
    assert.equal(await get("/api/artifacts/art_1/audio/../../export", { cookie }), 401);
  });

  it("selects the cookie matching the signed request when two share the session name, and bounds the launcher-pair body", async () => {
    const cookie = await pairBrowser();
    const send = async (cookieHeader: string) =>
      (await signedRequest(cookie, "/api/protected", { cookieHeader, keyOverride: requestKeys.get(cookie) })).status;
    assert.equal(await send(cookie), 200);
    const planted = `${gate.COOKIE_NAME}=${"a".repeat(64)}`;
    assert.equal(await send(`${planted}; ${cookie}`), 200, "a shadow cookie cannot lock out the paired browser");
    assert.equal(await send(`${cookie}; ${planted}`), 200);
    assert.equal(await send(`other=1; ${cookie}`), 200);

    // Read before any authentication, so it must stay small.
    const big = await app.request(`http://127.0.0.1:${gate.PORT}/internal/launcher-pair`, {
      method: "POST",
      headers: { host: `127.0.0.1:${gate.PORT}`, "content-type": "application/json" },
      body: JSON.stringify({ nonce: "a".repeat(64), proof: "b".repeat(64), padding: "x".repeat(100_000) }),
    });
    assert.ok(big.status === 401 || big.status === 404, `an oversized body is treated as no body (got ${big.status})`);
  });

  it("re-sends the session cookie with a fresh Max-Age when the server extends the session", async (t) => {
    const cookie = await pairBrowser();
    const visit = () => signedRequest(cookie, "/api/protected");

    const sameMinute = await visit();
    assert.equal(sameMinute.status, 200);
    assert.equal(sameMinute.headers.get("set-cookie"), null, "an ordinary request does not re-send the cookie");

    const start = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: start + 16 * 60 * 1000 });
    try {
      const extended = await visit();
      assert.equal(extended.status, 200);
      const setCookie = extended.headers.get("set-cookie") ?? "";
      assert.equal(setCookie.split(";")[0], cookie, "the same session token is sent back, not a new one");
      assert.match(setCookie, /Max-Age=34560000/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      assert.equal((await visit()).headers.get("set-cookie"), null, "only the request that extended the session re-sends it");

      // The session probe extends the session too, so it must also re-send the cookie.
      t.mock.timers.setTime(start + 32 * 60 * 1000);
      const probe = await signedRequest(cookie, "/api/session");
      assert.deepEqual(await probe.json(), { ok: true });
      assert.equal((probe.headers.get("set-cookie") ?? "").split(";")[0], cookie);

      // Logging out on a request that would also extend the session must clear the cookie, not renew it.
      t.mock.timers.setTime(start + 48 * 60 * 1000);
      const logout = await signedRequest(cookie, "/api/session/logout", {
        method: "POST",
        headers: { origin: originHeader, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(logout.status, 200);
      assert.deepEqual(logout.headers.getSetCookie().map((value) => /Max-Age=(\d+)/.exec(value)?.[1]), ["0"]);
      assert.equal((await visit()).status, 401);
    } finally {
      t.mock.timers.reset();
    }
  });

  it(
    "prints the pairing link without a terminal only when UNSWITCH_PRINT_PAIRING_LINK=1, and a fresh one on SIGUSR2",
    { timeout: 20_000 },
    async () => {
      const { pairingLinkNotice, printPairingLinkOnSignal, shouldPrintPairingLink } = await import("../server/security/gate-helpers.ts");
      const optIn = { UNSWITCH_PRINT_PAIRING_LINK: "1" };
      assert.equal(shouldPrintPairingLink(false, {}, true), false, "a production runtime without a terminal stays silent by default");
      assert.equal(shouldPrintPairingLink(false, { UNSWITCH_PRINT_PAIRING_LINK: "0" }, true), false);
      assert.equal(shouldPrintPairingLink(false, optIn, true), true);
      assert.equal(shouldPrintPairingLink(true, {}, true), true);
      assert.equal(shouldPrintPairingLink(false, {}, false), true);

      const printed: string[] = [];
      const print = () => void printed.push(pairingLinkNotice(harness.broker.mintPairingToken()));
      // The test runner starts test files with Node's own SIGUSR2 diagnostic report switched on,
      // which would write report files into the working directory: off while this test signals itself.
      const report = process.report;
      const reportOnSignal = report?.reportOnSignal ?? false;
      if (report) report.reportOnSignal = false;
      const others = process.listeners("SIGUSR2");
      try {
        assert.equal(printPairingLinkOnSignal(print, {}), false, "no signal handler without the opt-in");
        assert.equal(printPairingLinkOnSignal(print, optIn, "win32"), false, "no signal handler on Windows");
        assert.equal(process.listenerCount("SIGUSR2"), others.length);
        if (process.platform === "win32") return;

        assert.equal(printPairingLinkOnSignal(print, optIn), true);
        for (const expected of [1, 2]) {
          process.kill(process.pid, "SIGUSR2");
          while (printed.length < expected) await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        for (const listener of process.listeners("SIGUSR2")) {
          if (!others.includes(listener)) process.removeListener("SIGUSR2", listener);
        }
        if (report) report.reportOnSignal = reportOnSignal;
      }
      const keys = printed.map((text) => /#k=([a-f0-9]{64})/.exec(text)?.[1] ?? "");
      assert.match(keys[0], /^[a-f0-9]{64}$/);
      assert.notEqual(keys[1], keys[0], "each signal prints a fresh link");
      assert.equal((await redeem(keys[1])).status, 200);
      assert.equal((await redeem(keys[0])).status, 200, "the earlier link stays valid until it expires or is used");
    },
  );

  it("returns 413 on oversized signed bodies, finds real cookie past >8 planted cookies, and isolates per-cookie challenges", async () => {
    const key1 = harness.broker.mintPairingToken();
    const cookie1 = await paired(await redeem(key1));
    const key2 = harness.broker.mintPairingToken();
    const cookie2 = await paired(await redeem(key2));

    // 1. Oversized signed JSON body (> 2 MiB) returns 413 instead of 401
    const bigBody = JSON.stringify({ payload: "x".repeat(2 * 1024 * 1024 + 64) });
    const bigHeaders = await signWith(cookie1, "POST", "/api/mutate", bigBody);
    const bigRes = await app.request(`${originHeader}/api/mutate`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader, "content-type": "application/json", ...bigHeaders },
      body: bigBody,
    });
    assert.equal(bigRes.status, 413, "oversized signed body must return 413");

    // 2. Real cookie positioned AFTER 10 planted decoy cookies still succeeds on /api/session/prove
    const decoys = Array.from({ length: 10 }, (_, i) => `${gate.COOKIE_NAME}=${i.toString(16).padStart(64, "0")}`).join("; ");
    const buriedProve = await app.request(`${originHeader}/api/session/prove`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader, cookie: `${decoys}; ${cookie1}`, "content-type": "application/json" },
      body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
    });
    assert.equal(buriedProve.status, 200, "valid cookie past 10 planted cookies must succeed");

    // 3. Flooding challenges with cookie1 does NOT starve cookie2
    for (let i = 0; i < 80; i++) {
      const r = await app.request(`${originHeader}/api/session/prove`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, cookie: cookie1, "content-type": "application/json" },
        body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
      });
      assert.equal(r.status, 200);
    }
    const headers2 = await signWith(cookie2, "GET", "/api/protected");
    const res2 = await app.request(`${originHeader}/api/protected`, {
      headers: { host: hostHeader, origin: originHeader, ...headers2 },
    });
    assert.equal(res2.status, 200, "second paired browser must not be starved by another session's challenges");

    // 4. Cookieless /api/session/prove probes do NOT consume the proof miss limiter
    for (let i = 0; i < 15; i++) {
      const r = await app.request(`${originHeader}/api/session/prove`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
        body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
      });
      assert.equal(r.status, 401);
    }
  });

  it("scopes launcher hasSessions check to the current app origin", async () => {
    const isoDir = mkdtempSync(join(tmpdir(), "unswitch-gate-origin-"));
    const secret = randomBytes(32).toString("hex");
    const isoHarness = startTestBrokerFn({ dataDir: isoDir, launcherSecret: secret });
    try {
      const otherOrigin = originHeader;
      assert.notEqual(otherOrigin, gate.appOrigin());

      // Pair one browser pinned to another origin (`PORT`), not `gate.appOrigin()` (`WEB_PORT`).
      const otherRes = await app.request(`http://${hostHeader}/api/session`, {
        method: "POST",
        headers: { host: hostHeader, origin: otherOrigin, "content-type": "application/json" },
        body: JSON.stringify({ k: isoHarness.broker.mintPairingToken() }),
      });
      assert.equal(otherRes.status, 200);

      const check1Nonce = Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex");
      const check1 = await app.request(`http://${hostHeader}/internal/launcher-pair`, {
        method: "POST",
        headers: { host: hostHeader, "content-type": "application/json" },
        body: JSON.stringify({
          nonce: check1Nonce,
          proof: createHmac("sha256", secret).update(`check:${check1Nonce}`).digest("hex"),
          mint: false,
        }),
      });
      assert.equal(check1.status, 200);
      assert.equal(((await check1.json()) as { hasSessions?: boolean }).hasSessions, false);

      // Pair a browser pinned to `gate.appOrigin()`.
      const currentRes = await app.request(`http://${hostHeader}/api/session`, {
        method: "POST",
        headers: { host: hostHeader, origin: gate.appOrigin(), "content-type": "application/json" },
        body: JSON.stringify({ k: isoHarness.broker.mintPairingToken() }),
      });
      assert.equal(currentRes.status, 200);

      const check2Nonce = Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex");
      const check2 = await app.request(`http://${hostHeader}/internal/launcher-pair`, {
        method: "POST",
        headers: { host: hostHeader, "content-type": "application/json" },
        body: JSON.stringify({
          nonce: check2Nonce,
          proof: createHmac("sha256", secret).update(`check:${check2Nonce}`).digest("hex"),
          mint: false,
        }),
      });
      assert.equal(check2.status, 200);
      assert.equal(((await check2.json()) as { hasSessions?: boolean }).hasSessions, true);
    } finally {
      isoHarness.close();
      rmSync(isoDir, { recursive: true, force: true });
    }
  });

  it("supports code-matched, host-confirmed session recovery and refuses missing origin, cancel, replay, and locked vault", async () => {
    // 1. Missing Origin is rejected before hitting broker.
    const noOriginRes = await app.request(`http://${hostHeader}/api/session/recover/start`, {
      method: "POST",
      headers: { host: hostHeader, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(noOriginRes.status, 403);

    // 2. Host dialog cancelled -> 403 recovery-cancelled and no session cookie.
    const cancelDir = mkdtempSync(join(tmpdir(), "unswitch-gate-recover-cancel-"));
    const cancelPrompts: string[] = [];
    const cancelHarness = startTestBrokerFn({
      dataDir: cancelDir,
      confirmHostPermission: async (msg) => {
        cancelPrompts.push(msg);
        throw new Error("Cancelled");
      },
    });
    try {
      const startCancel = await app.request(`${originHeader}/api/session/recover/start`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(startCancel.status, 200);
      const started = (await startCancel.json()) as { ok: boolean; recoveryId: string; code: string; expiresInSeconds: number };
      assert.equal(started.ok, true);
      assert.match(started.recoveryId, /^[a-f0-9]{64}$/);
      assert.match(started.code, /^\d{3}-\d{3}$/);

      const doneCancel = await app.request(`${originHeader}/api/session/recover/complete`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
        body: JSON.stringify({ recoveryId: started.recoveryId }),
      });
      assert.equal(doneCancel.status, 403);
      assert.equal(doneCancel.headers.get("set-cookie"), null);
      assert.equal(((await doneCancel.json()) as { code?: string }).code, "recovery-cancelled");
      assert.equal(cancelPrompts.length, 1);
      assert.ok(cancelPrompts[0].includes(started.code));
      assert.ok(cancelPrompts[0].includes(originHeader));
    } finally {
      cancelHarness.close();
      rmSync(cancelDir, { recursive: true, force: true });
    }

    // 3. Host dialog confirmed -> mints session cookie + requestKey, rejects replay, and locked vault returns 503 without prompting.
    const okDir = mkdtempSync(join(tmpdir(), "unswitch-gate-recover-ok-"));
    const okPrompts: string[] = [];
    const okHarness = startTestBrokerFn({
      dataDir: okDir,
      confirmHostPermission: async (msg) => {
        okPrompts.push(msg);
      },
    });
    try {
      const startOk = await app.request(`${originHeader}/api/session/recover/start`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(startOk.status, 200);
      const started = (await startOk.json()) as { ok: boolean; recoveryId: string; code: string };

      const doneOk = await app.request(`${originHeader}/api/session/recover/complete`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
        body: JSON.stringify({ recoveryId: started.recoveryId }),
      });
      assert.equal(doneOk.status, 200);
      assert.equal(okPrompts.length, 1);
      assert.ok(okPrompts[0].includes(started.code));
      const cookiePair = await paired(doneOk);
      const signed = await signWith(cookiePair, "GET", "/api/protected");
      const protectedRes = await app.request(`${originHeader}/api/protected`, {
        headers: { host: hostHeader, origin: originHeader, ...signed },
      });
      assert.equal(protectedRes.status, 200);

      // Replaying consumed recoveryId fails cleanly with 401.
      const replayRes = await app.request(`${originHeader}/api/session/recover/complete`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
        body: JSON.stringify({ recoveryId: started.recoveryId }),
      });
      assert.equal(replayRes.status, 401);
      assert.equal(((await replayRes.json()) as { code?: string }).code, "recovery-invalid");

      // Locked vault returns 503 vault-locked without opening a host prompt.
      Object.defineProperty(okHarness.vault, "locked", { configurable: true, get: () => true });
      const lockedRes = await app.request(`${originHeader}/api/session/recover/start`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(lockedRes.status, 503);
      assert.equal(((await lockedRes.json()) as { code?: string }).code, "vault-locked");
      assert.equal(okPrompts.length, 1);
    } finally {
      okHarness.close();
      rmSync(okDir, { recursive: true, force: true });
    }
  });

  // Keep these rate-limit tests last: they saturate the failure limiters for a minute.
  it("rate-limits both /api/session and /api/session/prove at 10 misses before hitting broker IPC while keeping paired browsers working", async () => {
    const pairedKey = harness.broker.mintPairingToken();
    const validCookie = await paired(await redeem(pairedKey));
    // Warm knownValidCookieHashes with one valid prove
    const warm = await app.request(`${originHeader}/api/session/prove`, {
      method: "POST",
      headers: { host: hostHeader, origin: originHeader, cookie: validCookie, "content-type": "application/json" },
      body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
    });
    assert.equal(warm.status, 200);

    // 1. /api/session/prove pre-IPC rate limit for unknown bad cookies
    const proveStatuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await app.request(`${originHeader}/api/session/prove`, {
        method: "POST",
        headers: { host: hostHeader, origin: originHeader, cookie: `${gate.COOKIE_NAME}=${"f".repeat(64)}`, "content-type": "application/json" },
        body: JSON.stringify({ nonce: randomBytes(32).toString("hex"), version: 2 }),
      });
      proveStatuses.push(res.status);
    }
    assert.ok(proveStatuses.every((s) => s === 401 || s === 429), proveStatuses.join(","));
    assert.equal(proveStatuses[10], 429, "11th prove miss is rejected with 429 before crossing IPC");
    assert.equal(proveStatuses[11], 429);

    // Paired browser MUST still prove and make authenticated calls despite unknown-cookie miss saturation
    const validHeaders = await signWith(validCookie, "GET", "/api/protected");
    const validRes = await app.request(`${originHeader}/api/protected`, {
      headers: { host: hostHeader, origin: originHeader, ...validHeaders },
    });
    assert.equal(validRes.status, 200, "paired browser must NOT be locked out by unknown-cookie proof misses");

    // 2. /api/session miss rate limit: invalid keys hit 429 after 10 misses, while valid tokens still succeed (`F241`).
    const valid = harness.broker.mintPairingToken();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt++) statuses.push((await redeem(randomBytes(32).toString("hex"))).status);
    assert.ok(statuses.every((status) => status === 401 || status === 429), statuses.join(","));
    assert.equal(statuses.at(-1), 429, "11th invalid pairing attempt is rejected with 429");
    assert.equal((await redeem(valid)).status, 200, "valid pairing token must still succeed despite invalid-key miss saturation");
  });
});
